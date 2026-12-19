// Turn execution. All mode/provider/trace logic lives here (headless), never in the UI.
import { effectiveModel, loadConfig, providerAvailable } from "./config.js";
import { getProvider } from "./providers/index.js";
import { redact } from "./providers/openrouter.js";
import { logEvent, saveSession } from "./sessions.js";
import type {
  ChatMessage,
  Session,
  SlotName,
  TurnRequest,
  TurnResponse,
  TurnSummaryEvent,
} from "../shared/types.js";

const BASE_SYSTEM =
  "You are a helpful assistant in a multi-model testbench. Answer the user's current message clearly and concisely.";

export class HttpError extends Error {
  constructor(public status: 400 | 404 | 409 | 502, message: string) {
    super(message);
  }
}

/** Mode 0: system + every prior turn (+ attachments) + the current turn. */
function buildMode0Messages(s: Session, text: string, attachments: string[]): ChatMessage[] {
  const msgs: ChatMessage[] = [{ role: "system", content: BASE_SYSTEM }];
  for (const t of s.transcript) {
    msgs.push({ role: t.role, content: withAttachments(s, t.text, t.attachments) });
  }
  msgs.push({ role: "user", content: withAttachments(s, text, attachments) });
  return msgs;
}

function withAttachments(s: Session, text: string, names?: string[]): string {
  if (!names?.length) return text;
  const blocks = names.map((n) => `\n\n[attachment: ${n}]\n${s.attachments[n] ?? ""}`);
  return text + blocks.join("");
}

export async function runTurn(
  s: Session,
  req: TurnRequest,
  onToken?: (t: string) => void,
): Promise<TurnResponse> {
  const text = (req.text ?? "").trim();
  if (!text) throw new HttpError(400, "text is required");
  if (s.mode !== 0) throw new HttpError(400, `mode ${s.mode} is not implemented yet (C1 supports mode 0)`);
  const slotName: SlotName = req.slot ?? "main";
  const cfg = loadConfig();
  const slot = cfg.slots[slotName];
  if (!slot) throw new HttpError(400, `unknown slot: ${slotName}`);
  const attachments = req.attachments ?? [];
  for (const a of attachments) if (!(a in s.attachments)) throw new HttpError(400, `unknown attachment: ${a}`);
  if (!providerAvailable(slot.provider))
    throw new HttpError(409, `provider "${slot.provider}" is not configured (set its key in .env)`);

  const turn = s.transcript.filter((t) => t.role === "user").length + 1; // visible turn number
  const model = effectiveModel(slot);
  const prevModel = [...s.transcript].reverse().find((t) => t.role === "assistant")?.model;
  if (prevModel && prevModel !== model)
    logEvent({ session: s.id, event: "mode_switch", turn, from: s.mode, to: s.mode, model_from: prevModel, model_to: model });
  logEvent({ session: s.id, event: "user_turn", turn, text, attachments });

  const messages = buildMode0Messages(s, text, attachments);
  let result;
  try {
    result = await getProvider(slot.provider).chat({ model, messages }, onToken);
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
    role: "responder",
    slot: slotName,
    provider: slot.provider,
    model,
    request_messages: messages,
    response_text: result.text,
    tool_calls: result.tool_calls,
    usage: u,
    cached_pct: round(cachedPct),
    latency_ms: result.latency_ms,
    ttft_ms: result.ttft_ms,
  });

  s.transcript.push({ index: s.transcript.length + 1, role: "user", text, attachments: attachments.length ? attachments : undefined });
  const reply = { index: s.transcript.length + 1, role: "assistant" as const, model, slot: slotName, text: result.text };
  s.transcript.push(reply);
  saveSession(s);

  const summary: Omit<TurnSummaryEvent, "ts"> = {
    session: s.id,
    event: "turn_summary",
    turn,
    mode: s.mode,
    visible_slot: slotName,
    calls: 1,
    input_tokens: u.input_tokens,
    cached_input_tokens: u.cached_input_tokens,
    cached_pct: round(cachedPct),
    cost_usd: u.cost_usd,
    cache_state: u.cached_input_tokens > 0 ? "warm" : "cold",
  };
  logEvent(summary);
  return { turn, reply, summary: { ts: new Date().toISOString(), ...summary } };
}

const round = (n: number) => Math.round(n * 1000) / 1000;
