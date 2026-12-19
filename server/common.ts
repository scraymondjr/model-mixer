// Shared helpers for turn execution (headless; used by Mode 0 and Mode 1).
import { effectiveModel, loadConfig } from "./config.js";
import { getProvider } from "./providers/index.js";
import { redact } from "./providers/openrouter.js";
import { logEvent } from "./sessions.js";
import type { CallEvent, ChatMessage, ChatResult, Session, SlotName, ToolDef } from "../shared/types.js";

export const BASE_SYSTEM =
  "You are a helpful assistant in a multi-model testbench. Answer the user's current message clearly and concisely.";

export class HttpError extends Error {
  constructor(public status: 400 | 404 | 409 | 502, message: string) {
    super(message);
  }
}

export const round = (n: number) => Math.round(n * 1000) / 1000;

export function withAttachments(s: Session, text: string, names?: string[]): string {
  if (!names?.length) return text;
  const blocks = names.map((n) => `\n\n[attachment: ${n}]\n${s.attachments[n] ?? ""}`);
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
  Pick<CallEvent, "hop" | "delegation_index" | "tool_call_id" | "ask_model_args" | "slot_overridden_from" | "need_context" | "skipped_files">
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
    onToken?: (t: string) => void;
    extras?: (r: ChatResult) => CallExtras;
  },
): Promise<ChatResult> {
  const slot = loadConfig().slots[opts.slot];
  const model = effectiveModel(slot);
  let result: ChatResult;
  try {
    result = await getProvider(slot.provider).chat(
      { model, messages: opts.messages, ...(opts.tools ? { tools: opts.tools } : {}) },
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
