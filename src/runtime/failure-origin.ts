// Private attribution does not change the public throwable or its serialized properties.
const STAGES = Object.freeze({
  "read.range": "read",
  "read.batch": "read",
  "write.guard": "write",
  "write.preflight": "preflight",
  "write.commit": "commit",
  "patch.read": "read",
  "patch.preflight": "preflight",
  "patch.worker": "worker",
  "patch.commit": "commit",
  "rename.link_probe": "rename",
  "rename.link": "rename",
  "process.failure": "process",
  unknown: "unknown",
} as const);
export type FailureSite = keyof typeof STAGES;
export function failureSite(value: unknown): FailureSite {
  return typeof value === "string" && Object.hasOwn(STAGES, value)
    ? (value as FailureSite)
    : "unknown";
}
export function failureStage(site: FailureSite) {
  return STAGES[site];
}

const EXPECTED_CODES = new Set([
  "approval_required",
  "approval_denied",
  "path_denied",
  "path_outside_root",
  "workspace_mismatch",
  "workspace_required",
  "intelligence_budget_exceeded",
  "intelligence_refresh_timeout",
  "reference_verification_failed",
  "graph_budget_exhausted",
  "document_too_large",
  "document_not_regular",
  "deprecated_root_environment",
  "aborted",
  "timeout",
  "tool_stalled",
  "use_file_patch",
  "generation_unavailable",
  "cross_repository_federation_required",
  "graph_node_not_found",
  "invalid_graph_cursor",
  "patch_strategy_unavailable",
  "patch_strategy_arguments",
  "patch_strategy_required",
  "write_strategy_unsupported",
  "sql_assistance_not_applicable",
  "sql_validation_rejected",
  "duplicate_target",
  "ast_match_count",
  "ast_rewrite_overlap",
  "ast_preview_error",
  "aider_matcher_disabled",
  "invalid_text_encoding",
  "lock_aborted",
  "lock_deadline",
  "lock_fenced",
  "cross_root_ast_request",
  "configuration_path_missing",
  "configuration_missing",
  "configuration_path_duplicate",
  "configuration_empty_patch",
  "configuration_invalid",
  "document_format_unsupported",
  "invalid_document_selector",
  "document_result_too_large",
  "document_source_too_large",
  "read_mode_unavailable",
  "ast_capability_unavailable",
  "candidate_parse_error",
  "approval_persistence_required",
  "approval_persistence_busy",
  "approval_persistence_conflict",
  "approval_challenge_limit",
  "workspace_ambiguous",
  "stale_hash",
  "stale_or_missing_hash",
  "missing_hash",
  "stale_preview_receipt",
  "preview_receipt_expired",
  "preview_receipt_invalid",
  "preview_receipt_mismatch",
  "permission_denied",
  "file_not_found",
  "file_changed",
  "command_timeout",
  "command_invalid_output",
  "aider_ambiguous",
  "aider_no_match",
  "unified_diff_no_match",
  "patch_timeout",
  "patch_queue_full",
  "git_output_limit_exceeded",
  "file_too_large",
  "preview_receipt_unknown",
  "preview_receipt_file_mismatch",
  "preview_receipt_session_mismatch",
  "preview_receipt_sql_changed",
  "preview_receipt_reserved",
  "preview_receipt_workspace_changed",
  "preview_receipt_configuration_changed",
  "preview_receipt_integrity",
  "preview_receipt_limit",
  "workspace_not_found",
  "workspace_revision_invalid",
  "workspace_read_only",
  "InputRequiredSignal",
  "ambiguous_match",
  "patch_ambiguous",
  "patch_no_match",
  "immutable_revision",
  "revision_immutable",
  "configuration_mcp_disabled",
  "configuration_migration_required",
  "cancelled",
  "operation_aborted",
  "EACCES",
  "EPERM",
  "ENOENT",
  "AbortError",
]);
const READ_GUARDS = new Set(["line_range_invalid", "line_limit", "byte_limit"]);
const LINK_CODES = new Set([
  "EXDEV",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EEXIST",
]);

export function allowedReason(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (EXPECTED_CODES.has(value) ||
      READ_GUARDS.has(value) ||
      value === "structural_overwrite" ||
      LINK_CODES.has(value) ||
      value === "unexpected_error")
  );
}

interface Classification {
  code: string;
  outcome: "operational_error" | "unexpected_error";
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function classify(error: unknown): Classification {
  const value = record(error);
  const candidate =
    typeof value.code === "string"
      ? value.code
      : value.name === "AbortError" || value.name === "InputRequiredSignal"
        ? value.name
        : undefined;
  const { stage, reason, osCode } = record(value.details);
  if (
    candidate === "execution_failed" &&
    typeof reason === "string" &&
    ((stage === "read" && READ_GUARDS.has(reason)) ||
      (stage === "write" && reason === "structural_overwrite"))
  )
    return { code: reason, outcome: "operational_error" };
  if (
    stage === "rename" &&
    typeof candidate === "string" &&
    candidate === osCode &&
    LINK_CODES.has(candidate)
  )
    return { code: candidate, outcome: "operational_error" };
  return typeof candidate === "string" && EXPECTED_CODES.has(candidate)
    ? { code: candidate, outcome: "operational_error" }
    : { code: "unexpected_error", outcome: "unexpected_error" };
}

const WORKER_FAULTS = new Set([
  "patch_pack_selection",
  "patch_worker_start",
  "patch_worker_error",
  "patch_worker_exit",
  "patch_worker_protocol",
]);

export function failureReason(
  site: FailureSite,
  reason: unknown,
  code: string,
): string {
  if (
    site === "patch.worker" &&
    typeof reason === "string" &&
    WORKER_FAULTS.has(reason)
  )
    return reason;
  return code;
}

type Origin = Readonly<Classification & { site: FailureSite; reason: string }>;
const origins = new WeakMap<object, Origin>();

export function markFailure<T>(error: T, site: FailureSite): T {
  if (typeof error === "object" && error && !origins.has(error)) {
    const failure = telemetryFailure(error);
    let reason = failure.code;
    if (site === "patch.worker") {
      try {
        reason = failureReason(site, record(error).code, failure.code);
      } catch {
        // Keep the safe fallback even when a worker failure has hostile accessors.
      }
    }
    origins.set(
      error,
      Object.freeze({ site: failureSite(site), reason, ...failure }),
    );
  }
  return error;
}

export function telemetryFailure(error: unknown): Classification {
  try {
    const origin = failureChain(error).findLast((item) => item.origin)?.origin;
    if (origin) return { code: origin.code, outcome: origin.outcome };
    return classify(error);
  } catch {
    // Throwing property accessors must never replace the original failure.
    return { code: "unexpected_error", outcome: "unexpected_error" };
  }
}

export function failureChain(error: unknown) {
  const chain: { value: Record<string, unknown>; origin?: Origin }[] = [];
  const seen = new Set<object>();
  while (
    error &&
    typeof error === "object" &&
    chain.length < 8 &&
    !seen.has(error)
  ) {
    seen.add(error);
    const value = record(error);
    chain.push({ value, origin: origins.get(value) });
    try {
      error = value.cause;
    } catch {
      break;
    }
  }
  return chain;
}
