// Mode 1 (orchestrator + scoped brief) and Mode 1-forced. Headless; see SPEC section 6.
import { SLOT_NAMES, effectiveModel, loadConfig, providerAvailable } from "./config.js";
import { BASE_SYSTEM, HttpError, cacheStateFor, callModel, newStats, round, withAttachments } from "./common.js";
import { logEvent, saveSession } from "./sessions.js";
import type {
  AskModelArgs, ChatMessage, Session, SlotName, ToolCall, ToolDef, TurnResponse, TurnSummaryEvent,
} from "../shared/types.js";

/** ask_model tool definition, verbatim from SPEC section 6. */
export const ASK_MODEL_TOOL: ToolDef = {
  type: "function",
  function: {
    name: "ask_model",
    description:
      "Delegate a focused subtask to another model. It cannot see this chat, so the brief must be self-contained: goal, constraints, relevant facts already established, and the expected output format.",
    parameters: {
      type: "object",
      required: ["slot", "task", "brief"],
      properties: {
        slot: { type: "string", enum: ["specialist", "cheap", "main"] },
        task: { type: "string", description: "One-line label, e.g. 'critique the spec' or 'extract table from log'." },
        brief: { type: "string", description: "Self-contained instructions and context for the specialist." },
        files: { type: "array", items: { type: "string" }, description: "Attachment names to include verbatim." },
        context_excerpt: { type: "string", description: "Optional short quote of earlier decisions the specialist needs." },
        verbatim_constraints: {
          type: "array",
          items: { type: "string" },
          description:
            "Constraints, preferences and decisions the specialist must respect, quoted word for word from the chat with their turn number, e.g. 'T7: I like short answers'. Quote them; do not paraphrase.",
        },
        output_format: { type: "string", description: "e.g. 'bulleted issues ranked by severity' or 'JSON {decision, reasons}'." },
      },
    },
  },
};

/** Orchestrator system prompt (appended to base), verbatim from SPEC section 6. */
export const ORCHESTRATOR_PROMPT =
  "You can delegate to other models with ask_model. Delegate when a subtask benefits from a different model (deep critique, bulk extraction, independent code review) or when the material is long and noisy. The specialist cannot see this conversation: put every constraint, decision and fact it needs into the brief, quoting constraints, preferences and decisions word for word (with turn numbers) in verbatim_constraints rather than paraphrasing them, and attach files by name instead of pasting long text when possible. Keep briefs tight. Use the specialist's answer critically, and tell the user briefly what you delegated.";

/**
 * Mode 1-forced addendum. Kept turn-independent (no slot name) so main's system prompt, and thus its
 * cached prefix, is identical on every forced turn. The harness routes the call to the scripted slot.
 */
export const FORCED_PROMPT =
  "[forced_delegation] Forced-delegation mode is ON. You must NOT answer the current user turn yourself. Call ask_model exactly once for the current turn with a self-contained brief (task, brief, files, verbatim_constraints, context_excerpt, output_format). The harness routes the call to this turn's scripted model (it overrides the slot field) and shows that model's reply to the user verbatim; you will not rewrite it. If the reply starts with \"need_context:\", call ask_model again with the missing context added to context_excerpt.";

export const SPECIALIST_SYSTEM =
  "You are a specialist model answering one delegated task. You cannot see the conversation that produced it: use only the task, brief, verbatim constraints, context excerpt and attached files below, and respect every verbatim constraint exactly. If essential context is missing, do not guess: reply with a single line starting with \"need_context: <what is missing>\".";

export const NEED_CONTEXT_RE = /^\s*need_context\s*:/i;

export function orchestratorSystem(forced: boolean): string {
  return `${BASE_SYSTEM}\n\n${ORCHESTRATOR_PROMPT}${forced ? `\n\n${FORCED_PROMPT}` : ""}`;
}

/**
 * The ONLY prompt a delegated model sees: specialist system + one user message built from the
 * ask_model args and the attachments named in `files`. Never the transcript or other attachments.
 */
export function buildSpecialistMessages(
  attachments: Record<string, string>,
  args: AskModelArgs,
): { messages: ChatMessage[]; skipped: string[] } {
  const parts: string[] = [`Task: ${args.task}`, `Brief:\n${args.brief}`];
  const vc = args.verbatim_constraints ?? [];
  if (vc.length) parts.push(`Verbatim constraints (respect word for word):\n${vc.map((c) => `- ${c}`).join("\n")}`);
  if (args.context_excerpt?.trim()) parts.push(`Context excerpt:\n${args.context_excerpt}`);
  if (args.output_format?.trim()) parts.push(`Output format: ${args.output_format}`);
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const f of args.files ?? []) {
    if (seen.has(f)) continue;
    seen.add(f);
    if (Object.prototype.hasOwnProperty.call(attachments, f)) parts.push(`[attachment: ${f}]\n${attachments[f]}`);
    else skipped.push(f);
  }
  return {
    messages: [
      { role: "system", content: SPECIALIST_SYSTEM },
      { role: "user", content: parts.join("\n\n") },
    ],
    skipped,
  };
}

/** Validate/normalize raw ask_model arguments. Returns an error string when unusable. */
export function parseAskModelArgs(raw: string): AskModelArgs | string {
  let j: unknown;
  try {
    j = JSON.parse(raw || "{}");
  } catch {
    return "arguments are not valid JSON";
  }
  if (!j || typeof j !== "object") return "arguments must be an object";
  const a = j as Record<string, unknown>;
  if (typeof a.slot !== "string" || !SLOT_NAMES.includes(a.slot as SlotName))
    return `slot must be one of ${SLOT_NAMES.join(", ")}`;
  if (typeof a.task !== "string" || !a.task.trim()) return "task is required";
  if (typeof a.brief !== "string" || !a.brief.trim()) return "brief is required";
  const strArr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);
  const out: AskModelArgs = { slot: a.slot as SlotName, task: a.task, brief: a.brief };
  const files = strArr(a.files);
  if (files) out.files = files;
  if (typeof a.context_excerpt === "string") out.context_excerpt = a.context_excerpt;
  const vc = strArr(a.verbatim_constraints);
  if (vc) out.verbatim_constraints = vc;
  if (typeof a.output_format === "string") out.output_format = a.output_format;
  return out;
}

/** Mirror transcript turns not yet in the orchestrator conversation (e.g. after Mode 0 turns). */
function syncedOrchestratorMessages(s: Session): ChatMessage[] {
  const msgs = [...(s.orchestrator_messages ?? [])];
  for (const t of s.transcript.slice(s.orchestrator_synced ?? 0))
    msgs.push({ role: t.role, content: withAttachments(s, t.text, t.attachments) });
  return msgs;
}

export async function runMode1Turn(
  s: Session,
  req: { text: string; slot: SlotName; attachments: string[] },
  onToken?: (t: string) => void,
): Promise<TurnResponse> {
  const cfg = loadConfig();
  const cap = Math.max(0, cfg.defaults.max_delegations_per_turn ?? 2);
  const forced = Boolean(s.forced_delegation);
  // Plain Mode 1: main orchestrates and answers; the per-turn pick only matters in forced mode.
  const scripted: SlotName = req.slot;
  if (!providerAvailable(cfg.slots.main.provider))
    throw new HttpError(409, `provider "${cfg.slots.main.provider}" (main, the orchestrator) is not configured`);

  const turn = s.transcript.filter((t) => t.role === "user").length + 1;
  logEvent({ session: s.id, event: "user_turn", turn, text: req.text, attachments: req.attachments });

  const stats = newStats();
  const system = orchestratorSystem(forced);
  const convo = syncedOrchestratorMessages(s);
  convo.push({ role: "user", content: withAttachments(s, req.text, req.attachments) });

  let delegations = 0;
  let refused = 0;
  let usedNonMain = false; // plain: a non-main slot answered a brief (not need_context)
  let forcedAnswer: string | null = null;
  let finalText: string | null = null;
  const maxHops = cap + 3; // every hop either ends the turn or executes/refuses tool calls

  for (let hop = 0; hop < maxHops && finalText === null && forcedAnswer === null; hop++) {
    const messages: ChatMessage[] = [{ role: "system", content: system }, ...convo];
    const r = await callModel(s, turn, stats, { role: "orchestrator", slot: "main", messages, tools: [ASK_MODEL_TOOL], extras: () => ({ hop }) });
    const asst: ChatMessage = { role: "assistant", content: r.text };
    if (r.tool_calls.length) asst.tool_calls = r.tool_calls;
    convo.push(asst);
    if (!r.tool_calls.length) {
      finalText = r.text;
      break;
    }
    const lastHop = hop === maxHops - 1;
    let executedThisHop = 0;
    const handleToolCall = async (tc: ToolCall): Promise<string> => {
      if (tc.function.name !== "ask_model") return `error: unknown tool "${tc.function.name}"; only ask_model is available.`;
      if (forcedAnswer !== null || (forced && executedThisHop > 0))
        return "not executed: Mode 1-forced runs one ask_model call per hop.";
      const parsed = parseAskModelArgs(tc.function.arguments);
      if (typeof parsed === "string") return `error: invalid ask_model arguments: ${parsed}`;
      if (delegations >= cap) {
        refused++;
        return `delegation cap reached (max_delegations_per_turn = ${cap}): this ask_model call was not executed. Answer the user yourself with what you already have.`;
      }
      const slot: SlotName = forced ? scripted : parsed.slot;
      const overridden = forced && parsed.slot !== scripted ? parsed.slot : undefined;
      const args: AskModelArgs = { ...parsed, slot };
      if (!providerAvailable(cfg.slots[slot].provider))
        return `error: slot "${slot}" provider "${cfg.slots[slot].provider}" is not configured; answer yourself or pick another slot.`;
      const { messages, skipped } = buildSpecialistMessages(s.attachments, args);
      delegations++;
      executedThisHop++;
      const sr = await callModel(s, turn, stats, {
        role: "specialist",
        slot,
        messages,
        extras: (res) => ({
          delegation_index: delegations,
          tool_call_id: tc.id,
          ask_model_args: args,
          ...(overridden ? { slot_overridden_from: overridden } : {}),
          ...(skipped.length ? { skipped_files: skipped } : {}),
          need_context: NEED_CONTEXT_RE.test(res.text),
        }),
      });
      const note = skipped.length ? `\n\n[harness note: unknown files skipped (not attachments in this session): ${skipped.join(", ")}]` : "";
      if (NEED_CONTEXT_RE.test(sr.text)) return sr.text.trim() + note;
      if (forced) forcedAnswer = sr.text;
      else if (slot !== "main") usedNonMain = true;
      return sr.text + note;
    };
    for (const tc of r.tool_calls) {
      const content = lastHop
        ? "not executed: orchestrator hop limit reached for this turn."
        : await handleToolCall(tc);
      convo.push({ role: "tool", tool_call_id: tc.id, content });
    }
    if (lastHop && forcedAnswer === null) finalText = r.text || "(orchestrator stopped: hop limit reached without a final answer)";
  }

  // Persist the orchestrator conversation (stable, append-only prefix for main's cache).
  s.transcript.push({
    index: s.transcript.length + 1,
    role: "user",
    text: req.text,
    attachments: req.attachments.length ? req.attachments : undefined,
  });
  const delegated = forced ? forcedAnswer !== null : usedNonMain;
  const visibleSlot: SlotName = forcedAnswer !== null ? scripted : "main";
  const reply = {
    index: s.transcript.length + 1,
    role: "assistant" as const,
    model: effectiveModel(cfg.slots[visibleSlot]),
    slot: visibleSlot,
    text: forcedAnswer ?? finalText ?? "",
  };
  s.transcript.push(reply);
  s.orchestrator_messages = convo;
  s.orchestrator_synced = s.transcript.length;
  saveSession(s);
  if (onToken && forcedAnswer !== null) onToken(forcedAnswer);

  const summary: Omit<TurnSummaryEvent, "ts"> = {
    session: s.id,
    event: "turn_summary",
    turn,
    mode: 1,
    visible_slot: visibleSlot,
    calls: stats.calls,
    input_tokens: stats.input,
    cached_input_tokens: stats.cached,
    cached_pct: stats.input > 0 ? round(stats.cached / stats.input) : 0,
    cost_usd: stats.anyCost ? stats.cost : null,
    cache_state: cacheStateFor(stats.firstCached ?? 0),
    delegated,
    forced_delegation: forced,
    delegations,
    delegations_refused: refused,
  };
  logEvent(summary);
  return { turn, reply, summary: { ts: new Date().toISOString(), ...summary } };
}
