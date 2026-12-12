import { z } from "zod";

export const cliOutputFormatSchema = z.enum(["human", "json", "yaml", "toml"]);
export type CliOutputFormat = z.infer<typeof cliOutputFormatSchema>;

export const cliSchema = z
  .object({
    output: z
      .object({
        interactive: cliOutputFormatSchema.optional(),
        non_interactive: cliOutputFormatSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const toolNameSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^[a-zA-Z0-9_.:-]+$/,
    "tool names may contain letters, digits, _, ., :, and - only",
  );

export function createHookSchema(maxTools: number) {
  return z
    .object({
      allow_tools: z.array(toolNameSchema).max(maxTools).optional(),
      block_tools: z.array(toolNameSchema).max(maxTools).optional(),
      enabled: z.boolean().optional(),
    })
    .strict()
    .superRefine((value, context) => {
      const allowed = new Set(
        (value.allow_tools ?? []).map((tool) => tool.toLowerCase()),
      );
      for (const tool of value.block_tools ?? [])
        if (allowed.has(tool.toLowerCase()))
          context.addIssue({
            code: "custom",
            message: `hook tool "${tool}" cannot be both allowed and blocked`,
            path: ["block_tools"],
          });
    });
}

const positiveInteger = z.number().int().positive();

export const httpSchema = z
  .object({
    host: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    session_sweep_interval_ms: positiveInteger.optional(),
    session_timeout_ms: positiveInteger.optional(),
  })
  .strict();

const worktreesModeSchema = z.enum(["include", "request", "ignore"]);

export const workspaceSchema = z
  .object({
    roots: z.array(z.string().min(1)).min(1).optional(),
    worktrees: worktreesModeSchema.optional(),
  })
  .strict();

export type WorktreesMode = z.infer<typeof worktreesModeSchema>;
