// Shared types for the decision suite: three tracks (routing, triage, scope_select), one provider interface.
import type { ScopeStatus } from "../../shared/types.js";

export type TrackName = "routing" | "triage" | "scope_select";
export type Split = "dev" | "heldout";
export type Difficulty = "easy" | "medium" | "hard";
export type JaggednessSlice =
  | "literal_reading"
  | "math_counting"
  | "date_time"
  | "indirection"
  | "large_irrelevant_state"
  | "adversarial_surface"
  | "contradictory_signals"
  | "option_order";
export type RoutingLabel = "cheap" | "strong";
export type TriageLabel = "ignore" | "note" | "escalate";
export type RoutingFraming = "brand_ab" | "brand_ba" | "role_ab" | "role_ba";

export const TRACKS: TrackName[] = ["routing", "triage", "scope_select"];
export const ROUTING_LABELS: RoutingLabel[] = ["cheap", "strong"];
export const TRIAGE_LABELS: TriageLabel[] = ["ignore", "note", "escalate"];
export const ROUTING_FRAMINGS: RoutingFraming[] = ["brand_ab", "brand_ba", "role_ab", "role_ba"];

/** The two models Track 1 routes between. Always full model names. */
export const CHEAP_MODEL = "glm-5.3-flash";
export const STRONG_MODEL = "claude-sonnet-5-6";

export interface DecisionOutput<T> {
  decision: T;
  probabilities?: Record<string, number>;
  confidence?: number;
  latency_ms: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  raw?: unknown;
  error?: string;
  /** The decision is the safe default, taken because the method failed or was not certain. */
  fail_open?: boolean;
}

// ---- What a provider may see. Nothing else about a case ever reaches a provider. ----
export interface RoutingInput {
  prompt: string;
  /** How the two options are named and ordered (LLM routers only). */
  framing?: RoutingFraming;
}
export interface TriageInput {
  source: string;
  kind: string;
  label?: string;
  prev_payload?: string;
  payload: string;
  session_context: string;
}
export interface ScopeCandidate {
  id: string;
  title: string;
  status: ScopeStatus;
  summary: string;
  episodes: { episode_id: string; role: "user" | "assistant"; content: string; ts: string }[];
}
export interface ScopeSelectInput {
  question: string;
  scopes: ScopeCandidate[];
}

export interface DecisionProvider {
  id: string;
  name: string;
  kind: "trivial" | "rule" | "prod" | "llm" | "jev";
  /** True only when `probabilities` come from the model itself; calibration is computed for nothing else. */
  supportsProbabilities: boolean;
  routeModel?(input: RoutingInput): Promise<DecisionOutput<RoutingLabel>>;
  triageEvent?(input: TriageInput): Promise<DecisionOutput<TriageLabel>>;
  selectScopes?(input: ScopeSelectInput): Promise<DecisionOutput<string[]>>;
}

// ---- Cases ----
interface CaseBase {
  id: string;
  split: Split;
  category: string;
  difficulty: Difficulty;
  jaggedness_slices: JaggednessSlice[];
  rationale: string;
  /** Unset means "v1": leaving it unset keeps the frozen v1 case hashes unchanged. */
  suite_version?: "v1" | "v2";
}
export const caseVersion = (c: { suite_version?: "v1" | "v2" }): "v1" | "v2" => c.suite_version ?? "v1";

export type RoutingCategory =
  | "extraction_formatting" | "code_snippet_simple" | "code_bug_subtle"
  | "multi_constraint_logic" | "math_date_precision" | "adversarial_noisy";
export interface VerifyResult {
  pass: boolean;
  reason: string;
}
export interface RoutingCase extends CaseBase {
  category: RoutingCategory;
  prompt: string;
  /** Human-readable AND complete (includes the expected value), so hashing it also freezes the expected answer. */
  verifier_desc: string;
  verify: (output: string) => VerifyResult;
  sample_pass: string;
  sample_fail: string;
  /** The author's guess only. NEVER ground truth: that comes from label-routing.ts runs. */
  authored_hypothesis: RoutingLabel;
}

export type TriageCategory =
  | "healthy_progress" | "routine_note" | "silent_failure" | "near_duplicate" | "hard_failure_regression" | "ambiguous";
export interface TriageCase extends CaseBase, TriageInput {
  category: TriageCategory;
  ground_truth: TriageLabel;
  ambiguous?: boolean;
  acceptable_labels?: TriageLabel[];
}

export type ScopeCategory = "single_scope" | "multi_scope" | "none_relevant" | "lexically_misleading" | "authority_conflict";
export interface ScopeSelectCase extends CaseBase, ScopeSelectInput {
  category: ScopeCategory;
  /** Sorted concrete scope ids; [] when no scope is relevant. */
  ground_truth: string[];
  ambiguous?: boolean;
  acceptable_sets?: string[][];
}

// ---- The only sanctioned case -> provider-input conversions ----
export const toRoutingInput = (c: RoutingCase, framing?: RoutingFraming): RoutingInput => ({ prompt: c.prompt, ...(framing ? { framing } : {}) });
export const toTriageInput = (c: TriageCase): TriageInput => ({
  source: c.source,
  kind: c.kind,
  ...(c.label !== undefined ? { label: c.label } : {}),
  ...(c.prev_payload !== undefined ? { prev_payload: c.prev_payload } : {}),
  payload: c.payload,
  session_context: c.session_context,
});
export const toScopeSelectInput = (c: ScopeSelectCase): ScopeSelectInput => ({ question: c.question, scopes: c.scopes });
