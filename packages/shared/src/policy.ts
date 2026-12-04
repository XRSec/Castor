import { z } from "zod";

export const PolicyDecisionSchema = z.enum(["allow", "ask", "deny"]);

export type PolicyDecision = z.infer<typeof PolicyDecisionSchema>;

export const PolicyRuleSchema = z.object({
  id: z.string().min(1),
  decision: PolicyDecisionSchema,
  serverPattern: z.string().default("*"),
  toolPattern: z.string().min(1),
  description: z.string().optional(),
});

export type PolicyRule = z.infer<typeof PolicyRuleSchema>;

export const PolicyConfigSchema = z.object({
  version: z.literal(1),
  defaultDecision: PolicyDecisionSchema.default("ask"),
  rules: z.array(PolicyRuleSchema),
});

export type PolicyConfig = z.infer<typeof PolicyConfigSchema>;

export interface PolicyEvaluationInput {
  serverName: string;
  toolName: string;
  rawText?: string;
}

export interface PolicyEvaluationResult {
  decision: PolicyDecision;
  matchedRule?: string;
  reason: string;
}

/**
 * Case-insensitive wildcard glob matcher supporting `*` (0+ chars) and `?` (1 char).
 */
export function wildcardMatch(pattern: string, value: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  const regex = new RegExp(`^${escaped}$`, "is");
  return regex.test(value);
}

/**
 * Evaluates a tool invocation against a PolicyConfig.
 * First matching rule wins; falls back to config.defaultDecision.
 */
export function evaluatePolicy(
  config: PolicyConfig,
  input: PolicyEvaluationInput,
): PolicyEvaluationResult {
  for (const rule of config.rules) {
    const serverMatches = wildcardMatch(rule.serverPattern, input.serverName);
    const toolMatches = wildcardMatch(rule.toolPattern, input.toolName);
    if (serverMatches && toolMatches) {
      return {
        decision: rule.decision,
        matchedRule: rule.id,
        reason:
          rule.description ??
          `Matched rule "${rule.id}" (${rule.serverPattern}:${rule.toolPattern} -> ${rule.decision})`,
      };
    }
  }

  return {
    decision: config.defaultDecision,
    reason: `No rule matched ${input.serverName}:${input.toolName}; using defaultDecision "${config.defaultDecision}"`,
  };
}
