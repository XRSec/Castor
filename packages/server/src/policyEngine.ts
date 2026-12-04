import fs from "node:fs";
import {
  evaluatePolicy,
  PolicyConfigSchema,
  type PolicyConfig,
  type PolicyEvaluationInput,
  type PolicyEvaluationResult,
} from "@castor/shared";

const SAFE_FALLBACK_POLICY: PolicyConfig = {
  version: 1,
  defaultDecision: "ask",
  rules: [],
};

export class PolicyEngine {
  private readonly policyPath: string;
  private config: PolicyConfig;
  private lastMtimeMs: number | null = null;
  private policyVersion = 1;

  constructor(policyPath: string) {
    this.policyPath = policyPath;
    this.config = SAFE_FALLBACK_POLICY;
    this.loadIfChanged(true);
  }

  getPolicyPath(): string {
    return this.policyPath;
  }

  getVersion(): number {
    this.loadIfChanged(false);
    return this.policyVersion;
  }

  getConfig(): PolicyConfig {
    this.loadIfChanged(false);
    return this.config;
  }

  loadIfChanged(initial = false): boolean {
    try {
      const stat = fs.statSync(this.policyPath);
      if (this.lastMtimeMs !== null && stat.mtimeMs === this.lastMtimeMs) {
        return false;
      }

      const rawText = fs.readFileSync(this.policyPath, "utf8");
      const parsed = PolicyConfigSchema.parse(JSON.parse(rawText));
      const hadPriorLoad = this.lastMtimeMs !== null;
      this.config = parsed;
      this.lastMtimeMs = stat.mtimeMs;
      if (!initial && hadPriorLoad) {
        this.policyVersion += 1;
      }
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(
        `[castor:policy] Failed to load policy from ${this.policyPath}: ${msg}`,
      );
      return false;
    }
  }

  evaluate(input: PolicyEvaluationInput): PolicyEvaluationResult {
    this.loadIfChanged(false);
    return evaluatePolicy(this.config, input);
  }
}
