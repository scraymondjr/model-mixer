// Shared helpers for turn execution (headless; used by Modes 0-3).
import { effectiveModel, loadConfig } from "./config.js";
import { getProvider } from "./providers/index.js";
import { redact } from "./providers/openrouter.js";
import { logEvent } from "./sessions.js";
import type {
  CacheState, CallEvent, ChatMessage, ChatRequest, ChatResult, Session, SlotName, ToolDef, TurnSummaryEvent,
} from "../shared/types.js";

export const BASE_SYSTEM =
  "You are a helpful assistant in a multi-model testbench. Answer the user's current message clearly and concisely.";

export class HttpError extends Error {
  constructor(public status: 400 | 403 | 404 | 405 | 409 | 415 | 502, message: string) {
    super(message);
  }
}

/**
 * Cache-state label for turn_summary. Normally derived from the responder's cached tokens; the replay
 * runner pins it ("cold" for cold runs, "post_ttl" after an idle gap beyond the cache TTL).
 */
let cacheStateLabel: CacheState | null = null;
export const setCacheStateLabel = (l: CacheState | null): void => {
  cacheStateLabel = l;
};
export const cacheStateFor = (cachedTokens: number): CacheState =>
  cacheStateLabel ?? (cachedTokens > 0 ? "warm" : "cold");

export const round = (n: number) => Math.round(n * 1000) / 1000;

/** Approximate token count used for budgets (compaction threshold, summary cap): ceil(chars / 4). */
export const estTokens = (text: string) => Math.ceil(text.length / 4);

/** Visible turn number of the turn about to run (1-based). */
export const nextTurnNumber = (s: Session) => s.transcript.filter((t) => t.role === "user").length + 1;

/** Log a per-turn model switch (same mode, different model than the previous reply), as in Mode 0. */
export function logModelSwitch(s: Session, turn: number, model: string): void {
  const prevModel = [...s.transcript].reverse().find((t) => t.role === "assistant")?.model;
  if (prevModel && prevModel !== model)
    logEvent({ session: s.id, event: "mode_switch", turn, from: s.mode, to: s.mode, model_from: prevModel, model_to: model });
}

/** turn_summary over every call of the turn; cache_state follows the visible responder call. */
export function turnSummary(
  s: Session,
  turn: number,
  visibleSlot: SlotName,
  stats: TurnStats,
  responderCached: number,
): Omit<TurnSummaryEvent, "ts"> {
  return {
    session: s.id,
    event: "turn_summary",
    turn,
    mode: s.mode,
    visible_slot: visibleSlot,
    calls: stats.calls,
    input_tokens: stats.input,
    cached_input_tokens: stats.cached,
    cached_pct: stats.input > 0 ? round(stats.cached / stats.input) : 0,
    cost_usd: stats.anyCost ? stats.cost : null,
    cache_state: cacheStateFor(responderCached),
  };
}

export function withAttachments(s: Session, text: string, names?: string[]): string {
  if (!names?.length) return text;
  const blocks = names.map((n) => `\n\n[attachment: ${n}]\n${Object.hasOwn(s.attachments, n) ? s.attachments[n] : ""}`);
  return text + blocks.join("");
}

/** Per-turn accumulator over every model call (feeds turn_summary). */
export interface TurnStats {
  calls: number;
  input: number;
  cached: number;
  cost: number;
  anyCost: boolean;
  firstCached: number | null;
}
export const newStats = (): TurnStats => ({ calls: 0, input: 0, cached: 0, cost: 0, anyCost: false, firstCached: null });

type CallExtras = Partial<
  Pick<
    CallEvent,
    | "hop" | "delegation_index" | "tool_call_id" | "ask_model_args" | "slot_overridden_from" | "need_context" | "skipped_files"
    | "state_snapshot" | "state_after" | "summary_text" | "summary_covers_through_turn" | "window"
  >
>;

/** One model call: send, log a "call" event with the exact request messages, accumulate stats. */
export async function callModel(
  s: Session,
  turn: number,
  stats: TurnStats,
  opts: {
    role: CallEvent["role"];
    slot: SlotName;
    messages: ChatMessage[];
    tools?: ToolDef[];
    response_format?: ChatRequest["response_format"];
    json_schema?: ChatRequest["json_schema"];
    temperature?: number;
    max_tokens?: number;
    onToken?: (t: string) => void;
    extras?: (r: ChatResult) => CallExtras;
  },
): Promise<ChatResult> {
  const slot = loadConfig().slots[opts.slot];
  const model = effectiveModel(slot);
  let result: ChatResult;
  try {
    result = await getProvider(slot.provider).chat(
      {
        model,
        session_id: s.id,
        messages: opts.messages,
        ...(opts.tools ? { tools: opts.tools } : {}),
        ...(opts.json_schema ? { json_schema: opts.json_schema } : {}),
        ...(opts.response_format ? { response_format: opts.response_format } : {}),
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(opts.max_tokens !== undefined ? { max_tokens: opts.max_tokens } : {}),
      },
      opts.onToken,
    );
  } catch (e) {
    const message = redact((e as Error).message);
    logEvent({ session: s.id, event: "error", turn, message });
    throw new HttpError(502, message);
  }
  const u = result.usage;
  const cachedPct = u.input_tokens > 0 ? u.cached_input_tokens / u.input_tokens : 0;
  logEvent({
    session: s.id,
    event: "call",
    turn,
    mode: s.mode,
    role: opts.role,
    slot: opts.slot,
    provider: slot.provider,
    model,
    request_messages: opts.messages,
    response_text: result.text,
    tool_calls: result.tool_calls,
    usage: u,
    cached_pct: round(cachedPct),
    latency_ms: result.latency_ms,
    ttft_ms: result.ttft_ms,
    ...(opts.extras?.(result) ?? {}),
  });
  stats.calls++;
  stats.input += u.input_tokens;
  stats.cached += u.cached_input_tokens;
  if (stats.firstCached === null) stats.firstCached = u.cached_input_tokens;
  if (u.cost_usd != null) {
    stats.cost += u.cost_usd;
    stats.anyCost = true;
  }
  return result;
}
