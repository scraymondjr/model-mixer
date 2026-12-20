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
  /** Human-readable label (UI/API only; never sent to models). */
  name?: string;
  scenario?: "A" | "B" | "C" | "D";
  /** Mode 1 only: Mode 1-forced (main writes the brief, the turn's scripted slot answers from it). */
  forced_delegation?: boolean;
  transcript: Turn[];
  attachments: Record<string, string>;
  /**
   * Mode 1: the orchestrator's (main's) append-only conversation after the system prompt, including
   * assistant tool_calls messages and role "tool" results. Later turns append after it so main's
   * prefix stays warm-cached. The visible transcript stays user/assistant only.
   */
  orchestrator_messages?: ChatMessage[];
  /** Number of transcript entries already mirrored into orchestrator_messages. */
  orchestrator_synced?: number;
}

/** ask_model tool arguments (SPEC section 6, field names verbatim). */
export interface AskModelArgs {
  slot: SlotName;
  task: string;
  brief: string;
  files?: string[];
  context_excerpt?: string;
  verbatim_constraints?: string[];
  output_format?: string;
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
  // ---- Mode 1 extras (optional) ----
  /** Orchestrator hop index within the turn (0-based). */
  hop?: number;
  /** Specialist: 1-based index of the executed ask_model call within the turn. */
  delegation_index?: number;
  /** Specialist: the ask_model tool call that produced this call. */
  tool_call_id?: string;
  ask_model_args?: AskModelArgs;
  /** Specialist: the slot the orchestrator asked for, when Mode 1-forced overrode it. */
  slot_overridden_from?: string;
  /** Specialist: the reply started with "need_context:" (loop-back to the orchestrator). */
  need_context?: boolean;
  /** Specialist: file names in the brief that are not session attachments (skipped). */
  skipped_files?: string[];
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
  /**
   * Mode 1 only. Plain: at least one ask_model call to a non-main slot was executed and its
   * (non need_context) answer fed main's final answer. Forced: the scripted slot produced the
   * visible answer from the brief (false when the orchestrator had to answer as a fallback).
   */
  delegated?: boolean;
  forced_delegation?: boolean;
  /** Mode 1 only: executed ask_model calls this turn (incl. need_context retries). */
  delegations?: number;
  /** Mode 1 only: ask_model calls refused because max_delegations_per_turn was reached. */
  delegations_refused?: number;
}
export interface ModeSwitchEvent extends BaseEvent {
  event: "mode_switch";
  turn: number;
  from: Mode;
  to: Mode;
  model_from?: string;
  model_to?: string;
  forced_from?: boolean;
  forced_to?: boolean;
}
export interface SessionRenameEvent extends BaseEvent {
  event: "session_rename";
  turn: number;
  from?: string;
  to: string;
  source: "rename" | "auto";
}
export interface ErrorEvent extends BaseEvent {
  event: "error";
  turn: number;
  message: string;
}
export type TraceEvent = UserTurnEvent | CallEvent | TurnSummaryEvent | ModeSwitchEvent | SessionRenameEvent | ErrorEvent;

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
  name?: string;
  mode: Mode;
  forced_delegation: boolean;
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
