import { readdir, realpath } from "node:fs/promises";
import path from "node:path";

import { nestedWorktreeFilter } from "../../runtime/git-worktrees.ts";
import { sha256 as sha256Content, sha256File } from "../../runtime/hash.ts";
import { isTransactionLockArtifact } from "../../runtime/transaction-lock.ts";
import {
  createIdentity,
  createWorkspaceId,
  resolvedRelationshipsArtifactIdentity,
  type PublicationGeneration,
  revisionManifestArtifactIdentity,
  sourceArtifactIdentity,
  syntaxFactsArtifactIdentity,
} from "../contracts/index.ts";
import {
  analyzeDocument,
  type DocumentFacts,
  type DocumentFormat,
} from "../documents/index.ts";
import { graphFromResolution } from "../graph/from-resolution.ts";
import { LanceGraphRepository } from "../graph/repository.ts";
import type {
  IntelligenceAnalysis,
  IntelligenceDispatchRequest,
} from "../lifecycle/dispatcher.ts";
import {
  defaultLanguageRegistry,
  type ParserLanguageId,
  type ParseSourceRequest,
  parseSource,
  type SyntaxFacts,
  sha256,
} from "../parser/index.ts";
import { materializeResolutionInput } from "../resolution/index.ts";
import type { ResolutionSource } from "../resolution/types.ts";
import {
  type EmbeddingModelConfig,
  type EmbeddingWorkerPool,
  publishChunkEmbeddings,
  type RetrievalChunk,
  syntheticChunkArtifactId,
} from "../retrieval/index.ts";
import type { LanceIntelligenceStore } from "../storage/store.ts";
import type { WorkspaceHandle } from "../workspace/context.ts";
import {
  discoverGitWorkspace,
  gitDirtyOverlayId,
  gitFieldSink,
  readGitRevisionFile,
  resolveRevision,
  runGitRaw,
  withWorkspaceGitContext,
} from "../workspace/git.ts";
import { managedStorageFilter } from "../workspace/storage.ts";
import { createRefreshPages } from "./refresh-pages.ts";
import type { MutationRefreshResult } from "./types.ts";

const EXTRACTOR_VERSION = "ast-mcp.mutation-refresh.v1";

const DOCUMENT_FORMATS: Readonly<Record<string, DocumentFormat>> = {
  ".htm": "html",
  ".html": "html",
  ".json": "json",
  ".jsonc": "jsonc",
  ".md": "markdown",
  ".mdx": "mdx",
  ".rtf": "rtf",
  ".toml": "toml",
  ".txt": "txt",
  ".xml": "xml",
  ".yaml": "yaml",
  ".yml": "yaml",
};

function documentFormatFor(filePath: string): DocumentFormat | null {
  return DOCUMENT_FORMATS[path.extname(filePath).toLowerCase()] ?? null;
}

function languageFor(filePath: string): ParserLanguageId | null {
  const extension = path.extname(filePath).toLowerCase();
  return (
    defaultLanguageRegistry
      .list()
      .find((grammar) => grammar.extensions.includes(extension))?.languageId ??
    null
  );
}

function repositoryRelativePath(
  workspace: WorkspaceHandle,
  filePath: string,
): string {
  const relative = path.relative(workspace.checkoutRoot, filePath);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw new Error("mutation_path_outside_workspace");
  return relative.split(path.sep).join("/");
}

async function canonicalFilePath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {
    return filePath;
  }
}

function throwIfRefreshAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("intelligence_refresh_aborted");
}

async function repositoryFiles(
  root: string,
  excludedRoot: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const files: string[] = [];
  const canonicalExcludedRoot = await canonicalFilePath(excludedRoot);
  const isManaged = managedStorageFilter(root, excludedRoot);
  const nested = await nestedWorktreeFilter(root);
  const visit = async (directory: string): Promise<void> => {
    throwIfRefreshAborted(signal);
    const entries = await readdir(directory, { withFileTypes: true });
    throwIfRefreshAborted(signal);
    for (const entry of entries.sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      throwIfRefreshAborted(signal);
      if (
        entry.name === ".git" ||
        entry.name === "node_modules" ||
        isTransactionLockArtifact(entry.name)
      )
        continue;
      const candidate = path.join(directory, entry.name);
      if (isManaged(candidate) || nested(candidate)) continue;
      if (entry.isDirectory()) {
        const canonicalCandidate = await canonicalFilePath(candidate);
        if (canonicalCandidate === canonicalExcludedRoot) continue;
        await visit(candidate);
      } else if (entry.isFile()) files.push(candidate);
    }
  };
  await visit(root);
  return files;
}

type SourceDigests = [relativePath: string, digest: string][];

function sourceInventoryFingerprint(sources: SourceDigests): string {
  return sha256(
    JSON.stringify(
      sources.sort(([left], [right]) => {
        const a = left.replaceAll("/", path.sep);
        const b = right.replaceAll("/", path.sep);
        return a < b ? -1 : a > b ? 1 : 0;
      }),
    ),
  );
}

export async function nonGitSourceFingerprint(
  workspace: WorkspaceHandle,
  signal?: AbortSignal,
  supports?: (filePath: string) => boolean,
): Promise<string> {
  const supportsSource =
    supports ??
    (await import("../lifecycle/dispatcher.ts")).supportsIntelligenceSource;
  const files = await repositoryFiles(
    workspace.checkoutRoot,
    workspace.storageDomain.storagePath,
    signal,
  );
  const sources: SourceDigests = [];
  for (const file of files) {
    if (!supportsSource(file)) continue;
    try {
      sources.push([
        repositoryRelativePath(workspace, file),
        await sha256File(file, signal),
      ]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        throw new RefreshContentChanged();
      throw error;
    }
  }
  throwIfRefreshAborted(signal);
  return sourceInventoryFingerprint(sources);
}

function documentKind(format: DocumentFormat) {
  if (format === "markdown" || format === "mdx") return "markdown";
  if (format === "txt") return "text";
  if (format === "rtf") return "rtf";
  return "structured";
}

interface RepositorySource {
  absolutePath: string;
  read: () => Promise<string>;
  relativePath: string;
}

interface RevisionSourceSelection {
  skipped: string[];
  sources: RepositorySource[];
}

function retrievalRange(range: {
  end: { column: number; line: number };
  endByte: number;
  start: { column: number; line: number };
  startByte: number;
}) {
  return {
    end: range.end,
    endByte: range.endByte,
    start: range.start,
    startByte: range.startByte,
  };
}

function normalizeSyntaxHierarchy(facts: SyntaxFacts): SyntaxFacts {
  const nodeIds = new Set(facts.nodes.map((node) => node.id));
  const childIds = new Map<string, string[]>();
  for (const node of facts.nodes) childIds.set(node.id, []);
  for (const node of facts.nodes) {
    if (node.parentId === null || !nodeIds.has(node.parentId)) continue;
    childIds.get(node.parentId)?.push(node.id);
  }
  return {
    ...facts,
    nodes: facts.nodes.map((node) => ({
      ...node,
      childIds: [...new Set(childIds.get(node.id) ?? [])].sort(),
    })),
  };
}

/** The complete parser result belongs only to the staged syntax row. */
function documentResolutionSource(
  facts: DocumentFacts,
  relative: string,
  sourceArtifactId: string,
): ResolutionSource {
  return {
    facts: {
      artifactId: sourceArtifactId,
      nodes: facts.nodes.map((node) => ({
        id: node.id,
        name:
          node.name ?? node.value ?? `${path.basename(relative)}:${node.kind}`,
        ...(node.kind === "section"
          ? { nodeKind: "section" as const }
          : node.parentId === null
            ? { nodeKind: "document" as const }
            : {}),
        parentId: node.parentId,
        range: node.range,
      })),
      relationships: facts.references.map((reference) => ({
        id: reference.id,
        kind:
          reference.kind === "package"
            ? ("dependency" as const)
            : reference.kind === "code"
              ? ("reference" as const)
              : ("document-link" as const),
        range: reference.range,
        sourceNodeId: null,
        target: reference.target,
      })),
      sourceDigest: facts.sourceDigest,
    },
    kind: "document",
    path: relative,
  };
}

function appendSyntaxArtifacts(input: {
  artifactRows: ReturnType<typeof createRefreshPages>["artifacts"];
  facts: { sourceDigest: string; syntaxFactsArtifactId: string };
  indexedAt: string;
  languageId: string;
  parserFingerprint: string;
  source: string;
  sourceArtifactId: string;
  syntaxRows: ReturnType<typeof createRefreshPages>["syntax"];
}): void {
  input.artifactRows.push({
    artifact_id: input.sourceArtifactId,
    byte_length: Buffer.byteLength(input.source),
    content_bytes: Buffer.from(input.source),
    content_digest: input.facts.sourceDigest,
    created_at: input.indexedAt,
    kind: "source",
    payload_json: JSON.stringify({ contentDigest: input.facts.sourceDigest }),
  });
  const payload = JSON.stringify(input.facts);
  input.syntaxRows.push({
    artifact_id: input.facts.syntaxFactsArtifactId,
    byte_length: Buffer.byteLength(payload),
    created_at: input.indexedAt,
    language_id: input.languageId,
    parser_fingerprint: input.parserFingerprint,
    payload_json: payload,
    source_artifact_id: input.sourceArtifactId,
  });
}

function appendRetrievalChunk(
  chunkInput: Omit<RetrievalChunk, "artifactId">,
  pages: ReturnType<typeof createRefreshPages>,
): void {
  pages.addChunk({
    ...chunkInput,
    artifactId: syntheticChunkArtifactId(chunkInput),
  });
}

async function runGitListing(
  root: string,
  args: string[],
  signal: AbortSignal | undefined,
  accept: (record: string) => void,
): Promise<void> {
  const sink = gitFieldSink(async (record) => accept(record));
  const { code, stderr } = await runGitRaw(
    root,
    args,
    signal,
    throwIfRefreshAborted,
    undefined,
    sink.consume,
  );
  if (code !== 0)
    throw Object.assign(
      new Error(stderr.trim() || `Git failed with exit code ${code}`),
      { code: "workspace_git_failure", retryable: false },
    );
  sink.finish();
}

async function revisionPaths(
  workspace: WorkspaceHandle,
  signal?: AbortSignal,
): Promise<{ paths: string[]; skipped: string[] }> {
  throwIfRefreshAborted(signal);
  const index = workspace.selectedRevision.selector.kind === "index";
  const args = index
    ? ["ls-files", "--stage", "-z"]
    : [
        "ls-tree",
        "-r",
        "-z",
        workspace.selectedRevision.resolvedCommitOid as string,
      ];

  const paths = new Set<string>();
  const skipped: [string, string][] = [];
  const isManaged = managedStorageFilter(
    workspace.checkoutRoot,
    workspace.storageDomain.storagePath,
  );
  const zeroOid = /^0+$/;
  const intentToAdd = new Set<string>();
  if (index) {
    throwIfRefreshAborted(signal);
    await runGitListing(
      workspace.checkoutRoot,
      ["diff", "--name-only", "--diff-filter=A", "-z"],
      signal,
      (candidate) => intentToAdd.add(candidate),
    );
  }
  await runGitListing(workspace.checkoutRoot, args, signal, (record) => {
    const skip = (reason: string) => skipped.push([record, reason]);
    const tab = record.indexOf("\t");
    if (tab < 0) {
      skip(`${record} [git:malformed]`);
      return;
    }
    const metadata = record.slice(0, tab).split(" ");
    const relativePath = record.slice(tab + 1);
    if (isManaged(relativePath)) return;
    if (index) {
      const [mode, oid, stage] = metadata;
      if (stage !== "0") {
        skip(`${relativePath} [index:unmerged-stage-${stage ?? "unknown"}]`);
        return;
      }
      if (!oid || zeroOid.test(oid) || intentToAdd.has(relativePath)) {
        skip(`${relativePath} [index:intent-to-add]`);
        return;
      }
      if (!mode || (!mode.startsWith("100") && mode !== "120000")) {
        skip(`${relativePath} [index:non-blob-${mode ?? "unknown"}]`);
        return;
      }
      paths.add(relativePath);
      return;
    }
    const [, type] = metadata;
    if (type !== "blob") {
      skip(`${relativePath} [tree:non-blob-${type ?? "unknown"}]`);
      return;
    }
    paths.add(relativePath);
  });
  skipped.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return {
    paths: [...paths].sort(),
    skipped: skipped.map(([, reason]) => reason),
  };
}

async function selectedRevisionSources(
  workspace: WorkspaceHandle,
  signal?: AbortSignal,
  readSource: (filePath: string) => Promise<string> = (filePath) =>
    Bun.file(filePath).text(),
): Promise<RevisionSourceSelection> {
  if (workspace.selectedRevision.selector.kind === "working") {
    const sources: RepositorySource[] = [];
    for (const filePath of await repositoryFiles(
      workspace.checkoutRoot,
      workspace.storageDomain.storagePath,
      signal,
    )) {
      throwIfRefreshAborted(signal);
      const absolutePath = await canonicalFilePath(filePath);
      sources.push({
        absolutePath,
        read: () => readSource(absolutePath),
        relativePath: repositoryRelativePath(workspace, absolutePath),
      });
    }
    return { skipped: [], sources };
  }

  const sources: RepositorySource[] = [];
  const selection = await revisionPaths(workspace, signal);
  for (const relativePath of selection.paths) {
    throwIfRefreshAborted(signal);
    const absolutePath = path.join(workspace.checkoutRoot, relativePath);
    sources.push({
      absolutePath,
      read: async () => {
        const decoder = new TextDecoder("utf8", { ignoreBOM: true });
        let text = "";
        await readGitRevisionFile(
          workspace.git,
          workspace.selectedRevision,
          absolutePath,
          signal,
          undefined,
          async (bytes) => {
            text += decoder.decode(bytes, { stream: true });
          },
        );
        return text + decoder.decode();
      },
      relativePath,
    });
  }
  return { skipped: selection.skipped, sources };
}

export type MutationRefreshFinalizer = (
  publish: () => Promise<PublicationGeneration>,
  nonGitFingerprint?: string,
) => Promise<PublicationGeneration>;

export interface IntelligenceRefreshDependencies {
  allowReadOnlySource?: boolean;
  analyze?: (
    request: IntelligenceDispatchRequest,
  ) => Promise<IntelligenceAnalysis | null>;
  assertCurrent?: () => Promise<void>;
  embedding?: {
    config: EmbeddingModelConfig;
    pool: EmbeddingWorkerPool;
  };
  finalize?: MutationRefreshFinalizer;
  parse?: (
    request: ParseSourceRequest,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ) => Promise<SyntaxFacts>;
  parserSlots?: number;
  readSource?: (filePath: string) => Promise<string>;
  signal?: AbortSignal;
  supports?: (filePath: string) => boolean;
}

async function publicationWorkspace(
  workspace: WorkspaceHandle,
): Promise<WorkspaceHandle> {
  if (workspace.selectedRevision.selector.kind === "index") {
    const latest = await resolveRevision(
      workspace.git,
      workspace.repositoryId,
      { kind: "index" },
    );
    if (latest.revisionId !== workspace.selectedRevision.revisionId)
      throw new RefreshContentChanged();
  }
  if (workspace.selectedRevision.selector.kind !== "working") return workspace;
  const git = await discoverGitWorkspace(workspace.checkoutRoot);
  const selectedRevision = await resolveRevision(git, workspace.repositoryId, {
    kind: "working",
  });
  if (
    git.checkoutRoot !== workspace.checkoutRoot ||
    git.gitDirectory !== workspace.git.gitDirectory ||
    git.commonGitDirectory !== workspace.git.commonGitDirectory ||
    selectedRevision.revisionId !== workspace.selectedRevision.revisionId
  )
    throw Object.assign(
      new Error("Working checkout changed during index refresh"),
      { code: "intelligence_refresh_pending", retryable: true },
    );
  const dirtyOverlayId = await gitDirtyOverlayId(
    git,
    workspace.repositoryId,
    selectedRevision.revisionId,
    workspace.storageDomain.storagePath,
  );
  return {
    ...workspace,
    git,
    dirtyOverlayId,
    workspaceId: createWorkspaceId({
      canonicalCheckoutRoot: workspace.checkoutRoot,
      configurationGeneration: workspace.configurationGeneration,
      dirtyOverlayId,
      repositoryId: workspace.repositoryId,
      revisionId: selectedRevision.revisionId,
      storageDomainId: workspace.storageDomain.domainId,
    }),
  };
}

export class RefreshContentChanged extends Error {
  readonly code = "intelligence_refresh_pending";
  readonly retryable = true;

  constructor() {
    super("Working content changed during index refresh");
  }
}

export async function refreshMutationIntelligence(
  input: {
    now?: () => Date;
    store: LanceIntelligenceStore;
    workspace: WorkspaceHandle;
  } & IntelligenceRefreshDependencies,
): Promise<MutationRefreshResult> {
  const { store } = input;
  throwIfRefreshAborted(input.signal);
  const currentPublication = (workspace: WorkspaceHandle) =>
    withWorkspaceGitContext({ signal: input.signal }, () =>
      publicationWorkspace(workspace),
    );
  const workspace = await currentPublication(input.workspace);
  const assertWorkspaceCurrent = async () => {
    throwIfRefreshAborted(input.signal);
    const current = await currentPublication(workspace);
    throwIfRefreshAborted(input.signal);
    if (current.workspaceId !== workspace.workspaceId)
      throw new RefreshContentChanged();
  };
  const indexedAt = (input.now ?? (() => new Date()))().toISOString();
  if (!workspace.writeEligibility.eligible && !input.allowReadOnlySource)
    throw new Error("workspace_read_only");
  using pages = createRefreshPages(indexedAt);
  const {
    artifacts: artifactRows,
    syntax: syntaxRows,
    relationships: relationshipRows,
  } = pages;
  const parsedFiles: string[] = [];
  const sourceSkips: string[] = [];
  const units: Array<{
    source: ResolutionSource;
    syntaxFactsArtifactId: string;
    sourceArtifactId: string;
  }> = [];

  const supportsSource =
    input.supports ??
    (input.analyze
      ? () => true
      : (file: string) =>
          Boolean(languageFor(file) || documentFormatFor(file)));
  const sourceDigests: SourceDigests | undefined =
    workspace.selectedRevision.selector.kind === "working" &&
    !workspace.git.isGit
      ? []
      : undefined;
  const selectedRead = sourceDigests
    ? async (file: string) => {
        const content = input.readSource
          ? await input.readSource(file)
          : await Bun.file(file).bytes();
        sourceDigests.push([
          repositoryRelativePath(workspace, file),
          sha256Content(content),
        ]);
        return typeof content === "string"
          ? content
          : new TextDecoder().decode(content);
      }
    : input.readSource;
  const stop = new AbortController();
  const signal = input.signal
    ? AbortSignal.any([input.signal, stop.signal])
    : stop.signal;
  const selection = await selectedRevisionSources(
    workspace,
    signal,
    selectedRead,
  );
  const processSource = async (revisionSource: RepositorySource) => {
    throwIfRefreshAborted(signal);
    const canonicalPath = revisionSource.absolutePath;
    const relative = revisionSource.relativePath;
    const knownLanguageId = languageFor(canonicalPath);
    const knownFormat = documentFormatFor(canonicalPath);
    if (!supportsSource(canonicalPath)) {
      sourceSkips.push(relative);
      return;
    }
    const source = await revisionSource.read();
    throwIfRefreshAborted(signal);
    const analysis = input.analyze
      ? await input.analyze({
          filePath: canonicalPath,
          signal,
          source,
        })
      : null;
    throwIfRefreshAborted(signal);
    if (input.analyze && !analysis) {
      sourceSkips.push(relative);
      return;
    }
    const languageId =
      analysis?.kind === "code" ? analysis.languageId : knownLanguageId;
    const format =
      analysis?.kind === "document" ? analysis.format : knownFormat;
    if (!analysis && !languageId && !format) {
      sourceSkips.push(relative);
      return;
    }
    if (analysis?.kind === "project") {
      const sourceArtifactId = sourceArtifactIdentity({
        contentDigest: analysis.facts.sourceDigest,
      });
      const facts = {
        ...analysis.facts,
        sourceArtifactId,
        syntaxFactsArtifactId: syntaxFactsArtifactIdentity({
          languageId: `project:${analysis.facts.format}`,
          parserFingerprint: analysis.facts.parserFingerprint,
          sourceArtifactId,
        }),
      };
      appendSyntaxArtifacts({
        artifactRows,
        facts,
        indexedAt,
        languageId: `project:${facts.format}`,
        parserFingerprint: facts.parserFingerprint,
        source,
        sourceArtifactId: facts.sourceArtifactId,
        syntaxRows,
      });
      for (const node of facts.nodes) {
        const text =
          source.slice(
            node.range.startCoordinate.utf16Offset,
            node.range.endCoordinate.utf16Offset,
          ) || node.name;
        if (!text.trim()) continue;
        const range = retrievalRange(node.range);
        const symbols = [node.name];
        const chunkInput: Omit<RetrievalChunk, "artifactId"> = {
          documentKind: "structured" as const,
          language: facts.format,
          path: relative,
          range,
          sourceArtifactId: facts.sourceArtifactId,
          symbols,
          text,
        };
        appendRetrievalChunk(chunkInput, pages);
      }
      parsedFiles.push(relative);
      units.push({
        source: { facts, kind: "project", path: relative },
        syntaxFactsArtifactId: facts.syntaxFactsArtifactId,
        sourceArtifactId: facts.sourceArtifactId,
      });
      return;
    }
    if (format) {
      const analyzed =
        analysis?.kind === "document"
          ? analysis.facts
          : await analyzeDocument({ format, source });
      const sourceArtifactId = sourceArtifactIdentity({
        contentDigest: analyzed.sourceDigest,
      });
      const documentParserFingerprint = sha256(`ast-mcp.document:${format}:v1`);
      const facts: DocumentFacts = {
        ...analyzed,
        syntaxFactsArtifactId: syntaxFactsArtifactIdentity({
          languageId: `document:${format}`,
          parserFingerprint: documentParserFingerprint,
          sourceArtifactId,
        }),
      };
      appendSyntaxArtifacts({
        artifactRows,
        facts,
        indexedAt,
        languageId: `document:${format}`,
        parserFingerprint: documentParserFingerprint,
        source,
        sourceArtifactId,
        syntaxRows,
      });
      for (const node of facts.nodes) {
        const text =
          node.value ??
          node.name ??
          source.slice(
            node.range.startCoordinate.utf16Offset,
            node.range.endCoordinate.utf16Offset,
          );
        const symbols = node.name ? [node.name] : [];
        const range = retrievalRange(node.range);
        const chunkInput: Omit<RetrievalChunk, "artifactId"> = {
          documentKind: documentKind(format),
          language: format,
          path: relative,
          range,
          sourceArtifactId: sourceArtifactId,
          symbols,
          text,
        };
        appendRetrievalChunk(chunkInput, pages);
      }
      parsedFiles.push(relative);
      units.push({
        source: documentResolutionSource(facts, relative, sourceArtifactId),
        syntaxFactsArtifactId: facts.syntaxFactsArtifactId,
        sourceArtifactId,
      });
      return;
    }
    if (!languageId) {
      sourceSkips.push(relative);
      return;
    }
    const parseRequest = {
      extractorVersion: EXTRACTOR_VERSION,
      languageId,
      source,
    };
    const facts =
      analysis?.kind === "code"
        ? {
            ...normalizeSyntaxHierarchy(analysis.facts),
            sourceArtifactId: sourceArtifactIdentity({
              contentDigest: analysis.facts.sourceDigest,
            }),
            syntaxFactsArtifactId: syntaxFactsArtifactIdentity({
              languageId: analysis.facts.languageId,
              parserFingerprint: analysis.facts.parserFingerprint,
              sourceArtifactId: sourceArtifactIdentity({
                contentDigest: analysis.facts.sourceDigest,
              }),
            }),
          }
        : input.parse
          ? await input.parse(parseRequest, { signal })
          : parseSource(parseRequest);
    appendSyntaxArtifacts({
      artifactRows,
      facts,
      indexedAt,
      languageId: facts.languageId,
      parserFingerprint: facts.parserFingerprint,
      source,
      sourceArtifactId: facts.sourceArtifactId,
      syntaxRows,
    });
    const chunkSymbols =
      facts.symbols.length > 0
        ? facts.symbols
        : [
            {
              id: facts.rootNodeId,
              name: path.basename(relative),
              qualifiedName: path.basename(relative),
              range: facts.nodes.find((node) => node.id === facts.rootNodeId)
                ?.range ?? {
                end: { column: source.length, line: 0 },
                endByte: Buffer.byteLength(source),
                endCoordinate: {
                  byteOffset: Buffer.byteLength(source),
                  characterOffset: source.length,
                  column: source.length,
                  line: 0,
                  utf16Column: source.length,
                  utf16Offset: source.length,
                },
                start: { column: 0, line: 0 },
                startByte: 0,
                startCoordinate: {
                  byteOffset: 0,
                  characterOffset: 0,
                  column: 0,
                  line: 0,
                  utf16Column: 0,
                  utf16Offset: 0,
                },
              },
            },
          ];
    for (const symbol of chunkSymbols) {
      const range = retrievalRange(symbol.range);
      const text = source.slice(
        symbol.range.startCoordinate.utf16Offset,
        symbol.range.endCoordinate.utf16Offset,
      );
      if (!text.trim()) continue;
      const symbols = [...new Set([symbol.name, symbol.qualifiedName])];
      const chunkInput: Omit<RetrievalChunk, "artifactId"> = {
        documentKind: "code" as const,
        language: facts.languageId,
        path: relative,
        range,
        sourceArtifactId: facts.sourceArtifactId,
        symbols,
        text,
      };
      appendRetrievalChunk(chunkInput, pages);
    }
    parsedFiles.push(relative);
    units.push({
      source: { facts, kind: "code", path: relative },
      syntaxFactsArtifactId: facts.syntaxFactsArtifactId,
      sourceArtifactId: facts.sourceArtifactId,
    });
  };
  const parserSlots = input.parserSlots ?? 1;
  if (!Number.isSafeInteger(parserSlots) || parserSlots < 1)
    throw new TypeError("Invalid parser capacity");
  let cursor = 0;
  const lane = async () => {
    try {
      while (!signal.aborted && cursor < selection.sources.length) {
        await processSource(selection.sources[cursor++]!);
      }
    } catch (error) {
      stop.abort(error);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(parserSlots, selection.sources.length) },
      lane,
    ),
  );
  stop.signal.throwIfAborted();
  throwIfRefreshAborted(input.signal);
  // Completion order must not change manifest bytes or reservation keys.
  const order = new Map(
    selection.sources.map((source, index) => [source.relativePath, index]),
  );
  const bySource = (left: string, right: string) =>
    order.get(left)! - order.get(right)!;
  units.sort((left, right) => bySource(left.source.path, right.source.path));
  parsedFiles.sort(bySource);
  const skippedFiles = selection.skipped.concat(sourceSkips.sort(bySource));

  const nonGitFingerprint = sourceDigests
    ? sourceInventoryFingerprint(sourceDigests)
    : undefined;
  const assertPublicationCurrent = async () => {
    await assertWorkspaceCurrent();
    if (
      !input.finalize &&
      nonGitFingerprint !== undefined &&
      nonGitFingerprint !==
        (await nonGitSourceFingerprint(workspace, input.signal, supportsSource))
    )
      throw new RefreshContentChanged();
  };
  throwIfRefreshAborted(input.signal);
  await assertWorkspaceCurrent();
  const dirtyOverlayId = workspace.dirtyOverlayId;
  throwIfRefreshAborted(input.signal);
  const dirtyOverlayRows = dirtyOverlayId
    ? [
        {
          artifact_id: dirtyOverlayId,
          base_revision_id: workspace.selectedRevision.revisionId,
          checkout_root: workspace.checkoutRoot,
          created_at: indexedAt,
          entry_count: units.length,
          logical_bytes: units.reduce(
            (total, unit) => total + unit.source.facts.nodes.length,
            0,
          ),
          payload_json: JSON.stringify({
            indexedPaths: [...parsedFiles, ...skippedFiles].sort(),
            repositoryId: workspace.repositoryId,
          }),
          repository_id: workspace.repositoryId,
        },
      ]
    : [];

  const resolutionSources = units.map((unit) => unit.source);
  const resolverFingerprint = sha256(
    JSON.stringify({
      extractorVersion: EXTRACTOR_VERSION,
      resolverVersion: "ast-mcp.resolution.v1",
    }),
  );
  const environmentFingerprint = sha256(
    JSON.stringify({
      repositoryId: workspace.repositoryId,
      resolverFingerprint,
      version: "ast-mcp.resolution-environment.v2",
    }),
  );
  throwIfRefreshAborted(input.signal);
  const resolution = materializeResolutionInput({
    environmentFingerprint,
    repositoryId: workspace.repositoryId,
    resolverFingerprint,
    revisionId: workspace.selectedRevision.revisionId,
    sources: resolutionSources,
  });
  const evidenceById = new Map(
    resolution.evidence.map((item) => [item.id, item]),
  );
  const resolvedRelationshipIds = new Map<string, string>();
  for (const unit of units) {
    throwIfRefreshAborted(input.signal);
    const relationshipIds = resolution.relationships
      .filter((relationship) =>
        relationship.evidenceIds.some(
          (evidenceId) =>
            evidenceById.get(evidenceId)?.path === unit.source.path,
        ),
      )
      .map((relationship) => relationship.id)
      .sort();
    const localEnvironmentFingerprint = sha256(
      JSON.stringify({
        environmentFingerprint,
        path: unit.source.path,
        relationshipIds,
        syntaxFactsArtifactId: unit.syntaxFactsArtifactId,
      }),
    );
    const artifactId = resolvedRelationshipsArtifactIdentity({
      environmentFingerprint: localEnvironmentFingerprint,
      resolverFingerprint,
      syntaxFactsArtifactId: unit.syntaxFactsArtifactId,
    });
    resolvedRelationshipIds.set(unit.source.path, artifactId);
    const resolutionId = createIdentity("resolved-relationship-set", {
      environmentFingerprint: localEnvironmentFingerprint,
      relationshipIds,
      resolverFingerprint,
      syntaxFactsArtifactId: unit.syntaxFactsArtifactId,
    });
    const payload = JSON.stringify({
      environmentFingerprint: localEnvironmentFingerprint,
      relationshipIds,
      resolutionId,
      resolverFingerprint,
      syntaxFactsArtifactId: unit.syntaxFactsArtifactId,
    });
    relationshipRows.push({
      artifact_id: artifactId,
      byte_length: Buffer.byteLength(payload),
      created_at: indexedAt,
      environment_fingerprint: localEnvironmentFingerprint,
      payload_json: payload,
      resolver_fingerprint: resolverFingerprint,
      syntax_facts_artifact_id: unit.syntaxFactsArtifactId,
    });
  }
  const manifestInput = {
    dirtyOverlayId,
    entries: units.map((unit) => ({
      path: unit.source.path,
      resolvedRelationshipsArtifactId:
        resolvedRelationshipIds.get(unit.source.path) ?? null,
      sourceArtifactId: unit.sourceArtifactId,
      syntaxFactsArtifactId: unit.syntaxFactsArtifactId,
    })),
    repositoryId: workspace.repositoryId,
    revisionId: workspace.selectedRevision.revisionId,
  };
  const manifestArtifactId = revisionManifestArtifactIdentity(manifestInput);
  const manifestPayload = JSON.stringify(manifestInput);
  artifactRows.push({
    artifact_id: manifestArtifactId,
    byte_length: Buffer.byteLength(manifestPayload),
    content_bytes: null,
    content_digest: sha256(manifestPayload),
    created_at: indexedAt,
    kind: "revision-manifest",
    payload_json: manifestPayload,
  });
  const requiredTables = [
    "artifacts",
    "syntax_facts",
    "chunks",
    "relationships",
    ...(dirtyOverlayRows.length > 0 ? (["dirty_overlays"] as const) : []),
    "revision_manifests",
    "graph_nodes",
    "graph_occurrences",
    "graph_edges",
    "graph_evidence",
    "revision_membership",
    ...(input.embedding ? (["embeddings"] as const) : []),
  ] as const;
  const reservationInput = {
    manifestArtifactId,
    requiredTables: [...requiredTables],
    reservationKey: createIdentity("mutation-refresh", {
      dirtyOverlayId,
      manifestArtifactId,
      sourceDigests: units.map((unit) => unit.source.facts.sourceDigest),
      workspaceId: workspace.workspaceId,
    }),
    revisionId: workspace.selectedRevision.revisionId,
    workspaceId: workspace.workspaceId,
  };
  throwIfRefreshAborted(input.signal);
  // A superseded background attempt must not keep writing the old snapshot.
  const checkCurrent =
    input.assertCurrent || input.signal
      ? async () => {
          throwIfRefreshAborted(input.signal);
          await input.assertCurrent?.();
        }
      : undefined;
  await checkCurrent?.();
  const reusable = await store.reusablePublication(reservationInput);
  throwIfRefreshAborted(input.signal);
  if (reusable) {
    const reuse = async () => {
      await assertPublicationCurrent();
      return reusable;
    };
    const publication = input.finalize
      ? await input.finalize(reuse, nonGitFingerprint)
      : await reuse();
    return {
      dirtyOverlayId,
      generationId: publication.generationId,
      indexedAt: publication.publishedAt,
      parsedFiles,
      skippedFiles,
    };
  }
  await assertPublicationCurrent();
  await input.assertCurrent?.();
  const reservation = await store.reservePublication(reservationInput);

  try {
    throwIfRefreshAborted(input.signal);
    await input.assertCurrent?.();
    const stagedWrites = [
      { tableName: "relationships", pages: relationshipRows.pages },
      { tableName: "artifacts", pages: artifactRows.pages },
      { tableName: "syntax_facts", pages: syntaxRows.pages },
      { tableName: "chunks", pages: pages.chunkRows },
      ...(dirtyOverlayRows.length > 0
        ? ([{ rows: dirtyOverlayRows, tableName: "dirty_overlays" }] as const)
        : []),
      {
        rows: [
          {
            artifact_id: manifestArtifactId,
            created_at: indexedAt,
            dirty_overlay_id: dirtyOverlayId,
            entry_count: units.length,
            logical_bytes: Buffer.byteLength(manifestPayload),
            payload_json: manifestPayload,
            repository_id: workspace.repositoryId,
            revision_id: workspace.selectedRevision.revisionId,
          },
        ],
        tableName: "revision_manifests",
      },
    ] as const;
    const snapshot = graphFromResolution(resolution, {
      generationId: reservation.generationId,
      sourceDigests: Object.fromEntries(
        units.map((unit) => [
          unit.sourceArtifactId,
          unit.source.facts.sourceDigest,
        ]),
      ),
      workspaceId: workspace.workspaceId,
    });
    await new LanceGraphRepository(store).persist(snapshot, workspace, {
      allowReadOnlySource: input.allowReadOnlySource,
      assertCurrent: checkCurrent,
      reservation,
      stagedWrites,
    });
    throwIfRefreshAborted(input.signal);
    await input.assertCurrent?.();
    const embedding = input.embedding;
    if (embedding) {
      for (const chunks of pages.chunks()) {
        await checkCurrent?.();
        await publishChunkEmbeddings(
          store,
          snapshot.scope,
          chunks,
          embedding.config,
          embedding.pool,
          {
            allowReadOnlySource: input.allowReadOnlySource,
            reservation,
            signal: input.signal,
            throwOnFailure: false,
            workspace,
          },
        );
      }
      throwIfRefreshAborted(input.signal);
      await store.recordReservedTableVersion(reservation, "embeddings");
      throwIfRefreshAborted(input.signal);
    }
    throwIfRefreshAborted(input.signal);
    const publish = async () => {
      await assertPublicationCurrent();
      return store.finalizePublication(reservation);
    };
    const publication = await (input.finalize
      ? input.finalize(publish, nonGitFingerprint)
      : publish());
    return {
      dirtyOverlayId,
      generationId: publication.generationId,
      indexedAt,
      parsedFiles,
      skippedFiles,
    };
  } catch (error) {
    try {
      await store.abandonPublication(
        reservation,
        error instanceof Error ? error.name : "mutation_refresh_failed",
      );
    } catch {
      // Keep the primary failure; expiry recovery handles abandoned reservations.
    }
    throw error;
  }
}
