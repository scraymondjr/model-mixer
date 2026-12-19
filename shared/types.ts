// Types shared by the headless server and the thin UI client (types only, no logic).

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
export interface ToolDef {
  type: "function";
  function: { name: string; description?: string; parameters?: unknown };
}
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}
export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDef[];
  response_format?: { type: "json_schema"; json_schema: object };
  max_tokens?: number;
  temperature?: number;
  cache_hint?: "auto";
}
export interface Usage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cost_usd: number | null;
  cache_reported: boolean;
}
export interface ChatResult {
  text: string;
  tool_calls: ToolCall[];
  usage: Usage;
  latency_ms: number;
  ttft_ms: number | null;
  raw_request: unknown;
  raw_response: unknown;
}

export type Mode = 0 | 1 | 2 | 3;
export type SlotName = "main" | "specialist" | "cheap";
export type ProviderName = "mock" | "openrouter";

export interface SlotConfig {
  provider: ProviderName;
  model: string;
  /** Model id used when provider is switched to openrouter. */
  openrouter_model?: string;
  price_in_per_m: number | null;
  price_cached_in_per_m: number | null;
  price_out_per_m: number | null;
  cache_ttl_s: number;
}
export interface Defaults {
  mode: Mode;
  window_turns: number;
  summary_target_tokens: number;
  max_delegations_per_turn: number;
  budget_usd: number;
}
export interface ModelsConfig {
  slots: Record<SlotName, SlotConfig>;
  defaults: Defaults;
}

export interface Turn {
  index: number;
  role: "user" | "assistant";
  model?: string;
  slot?: SlotName;
  text: string;
  attachments?: string[];
}
export interface Session {
  id: string;
  created: string;
  mode: Mode;
  scenario?: "A" | "B" | "C" | "D";
  transcript: Turn[];
  attachments: Record<string, string>;
}

// ---- Trace events (SPEC section 8) ----
interface BaseEvent {
  ts: string;
  session: string;
}
export interface UserTurnEvent extends BaseEvent {
  event: "user_turn";
  turn: number;
  text: string;
  attachments: string[];
}
export interface CallEvent extends BaseEvent {
  event: "call";
  turn: number;
  mode: Mode;
  role: "responder" | "orchestrator" | "specialist" | "extractor" | "summarizer";
  slot: SlotName;
  provider: ProviderName;
  model: string;
  request_messages: ChatMessage[];
  response_text: string;
  tool_calls: ToolCall[];
  usage: Usage;
  cached_pct: number;
  latency_ms: number;
  ttft_ms: number | null;
}
export interface TurnSummaryEvent extends BaseEvent {
  event: "turn_summary";
  turn: number;
  mode: Mode;
  visible_slot: SlotName;
  calls: number;
  input_tokens: number;
  cached_input_tokens: number;
  cached_pct: number;
  cost_usd: number | null;
  cache_state: "cold" | "warm" | "post_ttl";
}
export interface ModeSwitchEvent extends BaseEvent {
  event: "mode_switch";
  turn: number;
  from: Mode;
  to: Mode;
  model_from?: string;
  model_to?: string;
}
export interface ErrorEvent extends BaseEvent {
  event: "error";
  turn: number;
  message: string;
}
export type TraceEvent = UserTurnEvent | CallEvent | TurnSummaryEvent | ModeSwitchEvent | ErrorEvent;

// ---- HTTP API payloads ----
export interface ConfigResponse {
  slots: Record<SlotName, SlotConfig & { available: boolean }>;
  defaults: Defaults;
  providers: Record<ProviderName, { available: boolean }>;
}
export interface TurnRequest {
  text: string;
  slot?: SlotName;
  attachments?: string[];
}
export interface TurnResponse {
  turn: number;
  reply: Turn;
  summary: TurnSummaryEvent;
}

// ---- Scenarios (SCENARIOS.md) ----
export interface ScenarioTurn {
  n: number;
  /** Suggested slot; null for idle markers. */
  slot: SlotName | null;
  text: string;
  /** Names of scenario attachments to attach on this turn. */
  attachments?: string[];
  /** Checkpoint labels from SCENARIOS.md, for the human tester. */
  checkpoints?: string[];
  /** Idle marker: wait past the cache TTL before continuing (no user turn). */
  idle?: boolean;
  /** Scenario D part 2 (spin-out) turn. */
  part?: 1 | 2;
}
export interface Scenario {
  id: "A" | "B" | "C" | "D";
  title: string;
  attachments: Record<string, string>;
  turns: ScenarioTurn[];
}
export interface ScenarioHint {
  scenario: Scenario["id"] | null;
  /** Number of scripted user turns already sent. */
  done: number;
  total: number;
  turn: ScenarioTurn | null;
  /** An idle marker sits between the last sent turn and `turn`. */
  idle_before: ScenarioTurn | null;
}

export interface SessionListItem {
  id: string;
  created: string;
  mode: Mode;
  turns: number;
  scenario?: Scenario["id"];
}
export interface SessionTotals {
  calls: number;
  visible_turns: number;
  input_tokens: number;
  cached_input_tokens: number;
  cached_pct: number;
  output_tokens: number;
  cost_usd: number | null;
  calls_per_visible_turn: number;
  /** Sum of per-call latency_ms (hops run sequentially). */
  wall_time_ms: number;
}
