// Turn execution. All mode/provider/trace logic lives here (headless), never in the UI.
import { SLOT_NAMES, effectiveModel, loadConfig, providerAvailable } from "./config.js";
import { BASE_SYSTEM, HttpError, cacheStateFor, callModel, newStats, nextTurnNumber, round, withAttachments } from "./common.js";
import { runMode1Turn } from "./mode1.js";
import { runMode2Turn } from "./mode2.js";
import { runMode3Turn } from "./mode3.js";
import { recordArtifacts } from "./artifacts.js";
import { autoName, logEvent, saveSession, setSessionName } from "./sessions.js";
import type { ChatMessage, Session, SlotName, TurnRequest, TurnResponse, TurnSummaryEvent } from "../shared/types.js";

export { HttpError };

/** Mode 0: system + every prior turn (+ attachments) + the current turn. */
function buildMode0Messages(s: Session, text: string, attachments: string[]): ChatMessage[] {
  const msgs: ChatMessage[] = [{ role: "system", content: BASE_SYSTEM }];
  for (const t of s.transcript) {
    msgs.push({ role: t.role, content: withAttachments(s, t.text, t.attachments) });
  }
  msgs.push({ role: "user", content: withAttachments(s, text, attachments) });
  return msgs;
}

export async function runTurn(
  s: Session,
  req: TurnRequest,
  onToken?: (t: string) => void,
): Promise<TurnResponse> {
  // The body is untrusted JSON: check the types before using them (a wrong type is a 400, never a 500).
  const raw = req as { text?: unknown; slot?: unknown; attachments?: unknown };
  if (raw.text !== undefined && raw.text !== null && typeof raw.text !== "string") throw new HttpError(400, "text must be a string");
  const text = (raw.text ?? "").trim();
  if (!text) throw new HttpError(400, "text is required");
  if (![0, 1, 2, 3].includes(s.mode)) throw new HttpError(400, `unknown mode ${String(s.mode)}`);
  if (raw.slot !== undefined && raw.slot !== null && (typeof raw.slot !== "string" || !SLOT_NAMES.includes(raw.slot as SlotName)))
    throw new HttpError(400, `unknown slot: ${typeof raw.slot === "string" ? raw.slot.slice(0, 40) : typeof raw.slot}`);
  const slotName: SlotName = (raw.slot as SlotName | null | undefined) ?? "main";
  const cfg = loadConfig();
  const slot = cfg.slots[slotName];
  if (raw.attachments !== undefined && raw.attachments !== null && (!Array.isArray(raw.attachments) || raw.attachments.some((a) => typeof a !== "string")))
    throw new HttpError(400, "attachments must be an array of attachment names");
  const attachments = (raw.attachments as string[] | null | undefined) ?? [];
  // Own properties only: "toString" / "constructor" are not attachments.
  for (const a of attachments) if (!Object.hasOwn(s.attachments, a)) throw new HttpError(400, `unknown attachment: ${a}`);
  if (!providerAvailable(slot.provider))
    throw new HttpError(409, `provider "${slot.provider}" is not configured (set its key in .env)`);

  if (!s.name) setSessionName(s, autoName(text), "auto");

  // M5 artifact registry, captured centrally so every mode behaves the same (deterministic, no LLM call):
  // user text + attachments before the turn runs (so the responder can already be bound to them), the reply after.
  const turnNo = nextTurnNumber(s);
  recordArtifacts(s, text, turnNo, "user");
  for (const a of attachments) recordArtifacts(s, Object.hasOwn(s.attachments, a) ? (s.attachments[a] ?? "") : "", turnNo, "attachment");
  const res = await runModeTurn(s, { text, slot: slotName, attachments }, onToken);
  recordArtifacts(s, res.reply.text, res.turn, "assistant");
  saveSession(s);
  return res;
}

async function runModeTurn(
  s: Session,
  { text, slot: slotName, attachments }: { text: string; slot: SlotName; attachments: string[] },
  onToken?: (t: string) => void,
): Promise<TurnResponse> {
  if (s.mode === 1) return runMode1Turn(s, { text, slot: slotName, attachments }, onToken);
  if (s.mode === 2) return runMode2Turn(s, { text, slot: slotName, attachments }, onToken);
  if (s.mode === 3) return runMode3Turn(s, { text, slot: slotName, attachments }, onToken);

  const model = effectiveModel(loadConfig().slots[slotName]);
  const turn = s.transcript.filter((t) => t.role === "user").length + 1; // visible turn number
  const prevModel = [...s.transcript].reverse().find((t) => t.role === "assistant")?.model;
  if (prevModel && prevModel !== model)
    logEvent({ session: s.id, event: "mode_switch", turn, from: s.mode, to: s.mode, model_from: prevModel, model_to: model });
  logEvent({ session: s.id, event: "user_turn", turn, text, attachments });

  const stats = newStats();
  const messages = buildMode0Messages(s, text, attachments);
  const result = await callModel(s, turn, stats, { role: "responder", slot: slotName, messages, onToken });
  const u = result.usage;

  s.transcript.push({ index: s.transcript.length + 1, role: "user", text, attachments: attachments.length ? attachments : undefined });
  const reply = { index: s.transcript.length + 1, role: "assistant" as const, model, slot: slotName, text: result.text };
  s.transcript.push(reply);
  saveSession(s);

  const cachedPct = u.input_tokens > 0 ? u.cached_input_tokens / u.input_tokens : 0;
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
    cache_state: cacheStateFor(u.cached_input_tokens),
  };
  logEvent(summary);
  return { turn, reply, summary: { ts: new Date().toISOString(), ...summary } };
}
