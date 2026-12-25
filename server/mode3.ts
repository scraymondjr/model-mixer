// Mode 3 (rolling summary + active window). Headless; see SPEC section 6.
//
// Responder prompt:
//   [system]  base system prompt
//   [user]    [Summary of earlier conversation] + summary text      (only when non-empty)
//   user/assistant pairs of the last window_turns visible turns     (active window)
//   [user]    current user turn + its attachments
// Turns older than the active window are never sent raw; they only reach the model via the summary.
//
// Turn numbering: a "visible turn" n is the n-th user message plus its assistant reply (1-based).
// summary.covers_through_turn = last visible turn folded into the summary. For turn N the window is
// turns max(1, N - window_turns) .. N - 1, and the summary must cover 1 .. N - window_turns - 1.
import { effectiveModel, loadConfig, providerAvailable } from "./config.js";
import {
  BASE_SYSTEM, HttpError, callModel, estTokens, logModelSwitch, newStats, nextTurnNumber, turnSummary, withAttachments,
  type TurnStats,
} from "./common.js";
import { renderVerbatimArtifacts } from "./artifacts.js";
import { logEvent, saveSession } from "./sessions.js";
import type { ChatMessage, RollingSummary, Session, SlotName, Turn, TurnResponse } from "../shared/types.js";

export const SUMMARIZER_PROMPT = `Update the running summary of a conversation. Input: PREVIOUS SUMMARY and NEW TURNS that are leaving the active window.
Write an updated summary of at most 500 tokens with these labeled parts:
GOAL / CONSTRAINTS / DECISIONS (with reasons) / FACTS ESTABLISHED / TRIED AND REJECTED (what and why) / USER PREFERENCES (style, format, tone) / OPEN QUESTIONS / CURRENT ARTIFACT (name + one-line state).
Keep exact values the user gave (numbers, names, limits, phrases). Keep rejected approaches so they are not suggested again. Drop small talk. Output only the summary.`;
export const SUMMARY_HEADER = "[Summary of earlier conversation]";
export const ARTIFACTS_HEADER = "[Session artifacts (verbatim; copy these exactly, never reconstruct them)]";
export const MODE3_SYSTEM = BASE_SYSTEM;

export const summarizerPrompt = (target: number) =>
  target === 500 ? SUMMARIZER_PROMPT : SUMMARIZER_PROMPT.replace("at most 500 tokens", `at most ${target} tokens`);

export interface VisibleTurn {
  n: number;
  user: Turn;
  assistant?: Turn;
}

/** Group the transcript into visible turns (user message + following assistant reply). */
export function visibleTurns(transcript: Turn[]): VisibleTurn[] {
  const out: VisibleTurn[] = [];
  for (const t of transcript) {
    if (t.role === "user") out.push({ n: out.length + 1, user: t });
    else if (out.length && !out[out.length - 1]!.assistant) out[out.length - 1]!.assistant = t;
  }
  return out;
}

/** The last `windowTurns` completed visible turns. */
export function activeWindow(s: Session, windowTurns: number): VisibleTurn[] {
  const done = visibleTurns(s.transcript).filter((v) => v.assistant);
  return windowTurns > 0 ? done.slice(-windowTurns) : [];
}

/** The ONLY prompt the Mode 3 responder sees. */
export function buildMode3Messages(s: Session, text: string, attachments: string[], windowTurns: number): ChatMessage[] {
  const msgs: ChatMessage[] = [{ role: "system", content: MODE3_SYSTEM }];
  const sum = s.summary?.text.trim();
  if (sum) msgs.push({ role: "user", content: `${SUMMARY_HEADER}\n${sum}` });
  // M5: URLs / paths / named code blocks go in verbatim (mirrors Mode 2's artifact binding), so the model copies
  // them instead of reconstructing them from a lossy summary. Artifacts whose text is already in the raw window
  // or the current turn are skipped (no duplication).
  const win = activeWindow(s, windowTurns);
  const raw = [...win.map((v) => `${withAttachments(s, v.user.text, v.user.attachments)}\n${v.assistant!.text}`), withAttachments(s, text, attachments)].join("\n");
  const needed = (s.artifacts ?? []).filter((a) => !raw.includes(a.content ?? a.value));
  if (needed.length) msgs.push({ role: "user", content: `${ARTIFACTS_HEADER}\n${renderVerbatimArtifacts(needed)}` });
  for (const v of win) {
    msgs.push({ role: "user", content: withAttachments(s, v.user.text, v.user.attachments) });
    msgs.push({ role: "assistant", content: v.assistant!.text });
  }
  msgs.push({ role: "user", content: withAttachments(s, text, attachments) });
  return msgs;
}

export function buildSummarizerMessages(s: Session, prev: string, turns: VisibleTurn[], target: number): ChatMessage[] {
  const block = turns
    .map((v) =>
      `--- T${v.n} USER ---\n${withAttachments(s, v.user.text, v.user.attachments)}` +
      (v.assistant ? `\n--- T${v.n} ASSISTANT ---\n${v.assistant.text}` : ""),
    )
    .join("\n\n");
  return [
    { role: "system", content: summarizerPrompt(target) },
    { role: "user", content: `PREVIOUS SUMMARY:\n${prev.trim() || "(none)"}\n\nNEW TURNS (leaving the active window):\n${block}` },
  ];
}

/** Hard cap: cut at a line boundary so the summary is <= target estimated tokens. */
export function enforceSummaryCap(text: string, target: number): { text: string; trimmed: boolean } {
  const t = text.trim();
  if (estTokens(t) <= target) return { text: t, trimmed: false };
  const marker = "\n[summary trimmed to the token cap]";
  const budget = target * 4 - marker.length;
  let cut = t.slice(0, Math.max(0, budget));
  const nl = cut.lastIndexOf("\n");
  if (nl > budget / 2) cut = cut.slice(0, nl);
  return { text: cut.trimEnd() + marker, trimmed: true };
}

/**
 * Fold visible turns (covers_through_turn, through] into the summary via the cheap slot.
 * Failures are logged (callModel writes an error event) and leave the summary unchanged; the next
 * turn retries because covers_through_turn did not advance.
 */
async function refreshSummary(s: Session, turn: number, stats: TurnStats, through: number, target: number): Promise<void> {
  const prev = s.summary;
  const from = (prev?.covers_through_turn ?? 0) + 1;
  if (through < from) return;
  const turns = visibleTurns(s.transcript).filter((v) => v.n >= from && v.n <= through);
  if (!turns.length) return;
  const messages = buildSummarizerMessages(s, prev?.text ?? "", turns, target);
  let next: RollingSummary | undefined;
  let trimmed = false;
  let empty = false;
  try {
    await callModel(s, turn, stats, {
      role: "summarizer",
      slot: "cheap",
      messages,
      temperature: 0,
      max_tokens: target * 2,
      extras: (r) => {
        const capped = enforceSummaryCap(typeof r.text === "string" ? r.text : "", target);
        if (!capped.text) {
          // An empty reply is a failed refresh, never a new summary: keep the old one and do not advance.
          empty = true;
          return { summary_text: prev?.text ?? "", summary_covers_through_turn: prev?.covers_through_turn ?? 0 };
        }
        trimmed = capped.trimmed;
        next = { text: capped.text, covers_through_turn: through, approx_tokens: estTokens(capped.text), updated_at_turn: turn };
        return { summary_text: next.text, summary_covers_through_turn: through };
      },
    });
  } catch {
    return;
  }
  if (empty) {
    logEvent({
      session: s.id,
      event: "error",
      turn,
      message: `summarizer returned an empty summary for turns ${from}-${through}; the previous summary is kept and the next turn retries`,
    });
    return;
  }
  if (!next) return;
  s.summary = next;
  logEvent({
    session: s.id,
    event: "summary_update",
    turn,
    mode: 3,
    from_turn: from,
    covers_through_turn: through,
    previous_covers_through_turn: prev?.covers_through_turn ?? 0,
    approx_tokens: next.approx_tokens,
    trimmed,
  });
}

export async function runMode3Turn(
  s: Session,
  req: { text: string; slot: SlotName; attachments: string[] },
  onToken?: (t: string) => void,
): Promise<TurnResponse> {
  const cfg = loadConfig();
  const windowTurns = Math.max(0, cfg.defaults.window_turns);
  const target = Math.max(50, cfg.defaults.summary_target_tokens);
  if (!providerAvailable(cfg.slots.cheap.provider))
    throw new HttpError(409, `provider "${cfg.slots.cheap.provider}" (cheap, the summarizer) is not configured`);
  const turn = nextTurnNumber(s);
  const model = effectiveModel(cfg.slots[req.slot]);
  logModelSwitch(s, turn, model);
  logEvent({ session: s.id, event: "user_turn", turn, text: req.text, attachments: req.attachments });
  const stats = newStats();

  // Catch-up (normally a no-op): after a mid-session switch into Mode 3 or a failed refresh, turns
  // that already left the window are summarized before the responder runs, so none goes missing.
  await refreshSummary(s, turn, stats, turn - 1 - windowTurns, target);

  const messages = buildMode3Messages(s, req.text, req.attachments, windowTurns);
  const win = activeWindow(s, windowTurns).map((v) => v.n);
  const result = await callModel(s, turn, stats, {
    role: "responder",
    slot: req.slot,
    messages,
    onToken,
    extras: () => ({
      summary_text: s.summary?.text ?? "",
      summary_covers_through_turn: s.summary?.covers_through_turn ?? 0,
      window: win,
    }),
  });

  s.transcript.push({ index: s.transcript.length + 1, role: "user", text: req.text, attachments: req.attachments.length ? req.attachments : undefined });
  const reply = { index: s.transcript.length + 1, role: "assistant" as const, model, slot: req.slot, text: result.text };
  s.transcript.push(reply);

  // Turns that will be outside the next turn's window are folded into the summary now, before the
  // turn returns, so the next turn (and GET /api/sessions/:id) always sees a consistent summary.
  await refreshSummary(s, turn, stats, turn - windowTurns, target);
  saveSession(s);

  const summary = turnSummary(s, turn, req.slot, stats, result.usage.cached_input_tokens);
  logEvent(summary);
  return {
    turn,
    reply,
    summary: { ts: new Date().toISOString(), ...summary },
    ...(s.summary ? { rolling_summary: s.summary } : {}),
  };
}
