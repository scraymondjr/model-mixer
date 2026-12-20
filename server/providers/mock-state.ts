// Deterministic mock behaviour for the Mode 2 extractor and the Mode 3 summarizer.
// Rule-based "understanding" of user sentences: good enough to exercise patch ops (add / update /
// tombstone with source_turn), reversals and summary sections in offline runs of Scenarios A-D.
// It reads ONLY the user turns it is given (never the canned assistant replies) and drops small talk.

const est = (s: string) => Math.ceil(s.length / 4);
const oneLine = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export type Kind = "reversal" | "preference" | "ruled_out" | "decision" | "constraint" | "fact" | "hypothesis" | "question";

const RE: [Kind, RegExp][] = [
  ["reversal", /\b(actually|scratch that|switch to|instead of|reverse|change of plan|no longer|forget the|drop the)\b/i],
  ["preference", /\b(i like|i prefer|i'd prefer|i'd like answers|short answers|code comments|my terminal|terminal is|columns|assume i|spell it out|tone)\b/i],
  ["ruled_out", /\b(i tried|we tried|tried adding|didn't help|did not help|didn't work|did not work|doesn't work|ruled out|no luck)\b/i],
  ["decision", /(\bdecision\b|\bdecided\b|\bgo with\b|\blet's build\b|\blet's use\b|\bwe'll use\b|\bwe will use\b|\bwe chose\b|\b(write|build) (it|the \w+) in\b)/i],
  ["constraint", /(\bmust\b|\bnever\b|\balways\b|\bonly\b|\bcan't\b|\bcannot\b|\bdon't\b|\bdo not\b|\bno more than\b|\bat most\b|\bhard limits?\b|\bconstraint\b|\bkeep it\b|\bkeep the\b|\bshould\b|\bno docker\b|\$0|\binvite-only\b|\bformat like\b|--[a-z][a-z-]*|\bwithout\b|\bone per\b)/i],
  ["fact", /(\bi checked\b|\bconfirmed\b|\bturns out\b|\bi measured\b|\btakes? \d|\d+\s*(?:–|-)\s*\d+\s*(?:s|sec|seconds)\b|\b\d+\s*(?:s|sec|seconds|ms|minutes)\b|\btimestamps are\b|\buses \d)/i],
  ["hypothesis", /\b(i think|i suspect|maybe|might be|probably|my guess)\b/i],
];
const QUESTION_RE = /^(should|which|whether|do we|can we|is it|what about|how should)\b/i;
/** Imperative requests ("List every fix…", "Turn the decision into…") are asks, not state. */
const REQUEST_RE = /^(list|give|show|write|summari[sz]e|turn|review|explain|walk|remind|audit|tell|brainstorm|pick|describe|compare)\b/i;
const WRITE_IN_RE = /\b(write|build) (it|the \w+) in\b/i;
const GOAL_RE = /\b(i want|i'm thinking|i am thinking|i need|we need|help me|goal|we are building|we're building|sometimes|keeps|fails?|broken|bug)\b/i;
/** Leading discourse markers dropped from stored item text. */
const tidy = (c: string) => {
  const t = c.replace(/^(?:(?:also|anyway|ok|okay|oh and|oh|and|so|btw|but|well),?\s+)+/i, "");
  return t ? t[0]!.toUpperCase() + t.slice(1) : c;
};

/** Clauses of a user message (attachments stripped): sentences, split further on ", but" / ";". */
export function clauses(text: string): string[] {
  const body = text.split("\n\n[attachment: ")[0]!.replace(/\s+/g, " ").trim();
  return body
    .split(/(?<=[.!?])\s+/)
    .flatMap((s) => s.split(/,\s*but\s+|;\s+/i))
    .map((s) => s.trim())
    .filter(Boolean);
}

/** "No — keep it" / "never mind" cancels a reversal in the same message. */
const cancelled = (text: string) => /\bno\s*[—–-]+\s*keep it\b|\bnever ?mind\b|\bno,? keep it\b/i.test(text);

export function classify(clause: string, msg: string): Kind | null {
  if (cancelled(clause)) return null; // "No — keep it": the earlier state stands, nothing to record
  const request = REQUEST_RE.test(tidy(clause));
  if (request && WRITE_IN_RE.test(clause)) return "decision";
  for (const [k, re] of RE) {
    if (!re.test(clause)) continue;
    if (request && k !== "constraint") continue;
    if (clause.endsWith("?") && k !== "reversal") continue; // a question is not a constraint/fact/decision
    if (k === "reversal" && cancelled(msg)) return null;
    return k;
  }
  if (clause.endsWith("?") && QUESTION_RE.test(clause)) return "question";
  return null;
}

const STOP = new Set(
  "that this with from have what your there their about would could should which when into than then them they were been also just like only some more most very will shall want make made over such each other because after before these those where while still keep must never always instead actually switch reverse drop rule rules".split(" "),
);
export const words = (s: string) =>
  new Set((s.toLowerCase().match(/[a-z0-9$][a-z0-9$-]{2,}/g) ?? []).filter((w) => (w.length >= 4 || /\d|\$/.test(w)) && !STOP.has(w)));
const overlap = (a: string, b: string) => {
  const wb = words(b);
  let n = 0;
  for (const w of words(a)) if (wb.has(w)) n++;
  return n;
};
const firstGoalSentence = (text: string) => {
  const sentences = text.split("\n\n[attachment: ")[0]!.split(/(?<=[.!?])\s+/).filter((x) => x.trim());
  return oneLine(sentences.find((x) => GOAL_RE.test(x)) ?? sentences[0] ?? "", 160);
};
const attachmentsOf = (content: string) =>
  [...content.matchAll(/\n\n\[attachment: ([^\]\n]+)\]\n([\s\S]*?)(?=\n\n\[attachment: |$)/g)].map((m) => ({ name: m[1]!, content: m[2]! }));

// ---------------------------------------------------------------------------------------------
// Mode 2 extractor
// ---------------------------------------------------------------------------------------------

interface Item {
  id: string;
  text?: string;
  name?: string;
  status?: string;
  content_chars?: number;
}
type State = Record<string, unknown> & { goal?: string };

/** Mock extractor: parses CURRENT STATE / USER TURN from the prompt and returns {"ops":[...]} only. */
export function mockExtract(user: string): string {
  const stateM = /CURRENT STATE[^\n]*:\n([\s\S]*?)\n\nUSER TURN \(turn (\d+)\):\n/.exec(user);
  const userStart = user.indexOf("\n\nUSER TURN (turn ");
  const replyStart = user.indexOf("\n\nASSISTANT REPLY (turn ");
  if (!stateM || userStart < 0 || replyStart < 0) return JSON.stringify({ ops: [] });
  let state: State = {};
  try {
    state = JSON.parse(stateM[1]!) as State;
  } catch {
    /* empty state */
  }
  const turn = Number(stateM[2]);
  const userContent = user.slice(user.indexOf("\n", userStart + 2) + 1, replyStart);
  const list = (k: string) => (Array.isArray(state[k]) ? (state[k] as Item[]) : []);
  const ops: Record<string, unknown>[] = [];
  const st = turn;

  if (!state.goal) {
    const g = firstGoalSentence(userContent);
    if (g) ops.push({ op: "update", key: "goal", value: g, source_turn: st });
  }

  const msg = userContent.split("\n\n[attachment: ")[0]!;
  for (const c of clauses(msg)) {
    const kind = classify(c, msg);
    const text = oneLine(tidy(c), 200);
    const prevOp = ops[ops.length - 1];
    if (kind === "ruled_out" && words(c).size <= 2 && prevOp?.key === "ruled_out" && prevOp.op === "add") {
      (prevOp.value as { reason: string }).reason = `user: "${text}"`; // "It didn't help" explains the previous item
      continue;
    }
    switch (kind) {
      case "reversal": {
        // Tombstone the best-matching constraint/decision/preference, then add the new item.
        let best: { key: string; id: string; score: number } | null = null;
        for (const key of ["decisions", "constraints", "preferences"])
          for (const it of list(key)) {
            const score = overlap(c, it.text ?? "");
            if (score > 0 && (!best || score > best.score)) best = { key, id: it.id, score };
          }
        if (best) {
          ops.push({ op: "tombstone", key: best.key, id: best.id, reason: `user reversed it at turn ${turn}: "${oneLine(c, 120)}"`, source_turn: st });
          ops.push({ op: "add", key: best.key, value: best.key === "decisions" ? { text, rationale: `reversal at turn ${turn}` } : text, source_turn: st });
        } else ops.push({ op: "add", key: "decisions", value: { text, rationale: "stated by the user" }, source_turn: st });
        break;
      }
      case "preference":
        ops.push({ op: "add", key: "preferences", value: text, source_turn: st });
        break;
      case "ruled_out": {
        ops.push({ op: "add", key: "ruled_out", value: { text, reason: "user reported it did not help" }, source_turn: st });
        for (const h of list("hypotheses"))
          if (h.status !== "unlikely" && overlap(c, h.text ?? "") >= 2)
            ops.push({ op: "update", key: "hypotheses", id: h.id, value: { status: "unlikely", evidence: text }, source_turn: st });
        break;
      }
      case "decision":
        ops.push({ op: "add", key: "decisions", value: { text, rationale: "stated by the user" }, source_turn: st });
        for (const q of list("open_questions"))
          if (overlap(c, q.text ?? "") >= 2)
            ops.push({ op: "tombstone", key: "open_questions", id: q.id, reason: `answered by the decision at turn ${turn}`, source_turn: st });
        break;
      case "constraint":
        ops.push({ op: "add", key: "constraints", value: text, source_turn: st });
        break;
      case "fact": {
        ops.push({ op: "add", key: "confirmed_facts", value: text, source_turn: st });
        for (const h of list("hypotheses"))
          if (h.status === "open" && overlap(c, h.text ?? "") >= 2)
            ops.push({ op: "update", key: "hypotheses", id: h.id, value: { status: "likely", evidence: text }, source_turn: st });
        break;
      }
      case "hypothesis":
        ops.push({ op: "add", key: "hypotheses", value: { text, status: "open", evidence: "" }, source_turn: st });
        break;
      case "question":
        ops.push({ op: "add", key: "open_questions", value: text, source_turn: st });
        break;
      default:
        break; // small talk / plain requests: nothing to record
    }
  }

  for (const a of attachmentsOf(userContent)) {
    const existing = list("artifacts").find((x) => x.name === a.name);
    if (!existing) ops.push({ op: "add", key: "artifacts", value: { name: a.name, content: a.content }, source_turn: st });
    else if (existing.content_chars !== a.content.length)
      ops.push({ op: "update", key: "artifacts", id: existing.id, value: { content: a.content }, source_turn: st });
  }
  return JSON.stringify({ ops });
}

// ---------------------------------------------------------------------------------------------
// Mode 3 summarizer
// ---------------------------------------------------------------------------------------------

const SECTIONS = [
  ["GOAL", "GOAL"],
  ["CONSTRAINTS", "CONSTRAINTS"],
  ["DECISIONS", "DECISIONS (with reasons)"],
  ["FACTS ESTABLISHED", "FACTS ESTABLISHED"],
  ["TRIED AND REJECTED", "TRIED AND REJECTED (what and why)"],
  ["USER PREFERENCES", "USER PREFERENCES (style, format, tone)"],
  ["OPEN QUESTIONS", "OPEN QUESTIONS"],
  ["CURRENT ARTIFACT", "CURRENT ARTIFACT (name + one-line state)"],
] as const;
type Label = (typeof SECTIONS)[number][0];
/** Sections trimmed first when over budget; GOAL, CONSTRAINTS, DECISIONS and PREFERENCES are never dropped. */
const DROPPABLE: Label[] = ["OPEN QUESTIONS", "FACTS ESTABLISHED", "TRIED AND REJECTED", "CURRENT ARTIFACT"];

function parseSummary(text: string): Map<Label, string[]> {
  const out = new Map<Label, string[]>(SECTIONS.map(([l]) => [l, []]));
  let cur: Label | null = null;
  for (const line of text.split("\n")) {
    const head = SECTIONS.find(([l]) => line.startsWith(`${l}:`) || line.startsWith(`${l} (`));
    if (head) {
      cur = head[0];
      const rest = line.slice(line.indexOf(":") + 1).trim();
      if (rest && rest !== "(none)") out.get(cur)!.push(rest);
      continue;
    }
    const item = line.replace(/^\s*-\s*/, "").trim();
    if (cur && item && item !== "(none)" && line.trimStart().startsWith("-")) out.get(cur)!.push(item);
  }
  return out;
}

function renderSummary(sec: Map<Label, string[]>): string {
  return SECTIONS.map(([l, title]) => {
    const items = sec.get(l)!;
    if (l === "GOAL") return `${title}: ${items[0] ?? "(none)"}`;
    return `${title}:\n${items.length ? items.map((x) => `- ${x}`).join("\n") : "- (none)"}`;
  }).join("\n");
}

/** Mock summarizer: previous summary + aged-out user turns -> labelled summary, <= `budget` tokens. */
export function mockSummarize(system: string, user: string): string {
  const budget = Math.min(Number(/at most (\d+) tokens/.exec(system)?.[1] ?? 500), 500) - 20;
  const prevM = /PREVIOUS SUMMARY:\n([\s\S]*?)\n\nNEW TURNS[^\n]*:\n/.exec(user);
  const prev = prevM && prevM[1]!.trim() !== "(none)" ? prevM[1]! : "";
  const sec = parseSummary(prev);
  const turnsBlock = user.slice((prevM?.index ?? 0) + (prevM?.[0].length ?? 0));
  const parts = [...turnsBlock.matchAll(/--- T(\d+) (USER|ASSISTANT) ---\n([\s\S]*?)(?=\n--- T\d+ (?:USER|ASSISTANT) ---\n|\n\n--- T\d+ |$)/g)];

  for (const [, nStr, role, content] of parts) {
    if (role !== "USER") continue; // canned mock replies carry no facts
    const n = Number(nStr);
    const msg = content!.split("\n\n[attachment: ")[0]!;
    if (!sec.get("GOAL")!.length) {
      const g = firstGoalSentence(msg);
      if (g) sec.get("GOAL")!.push(`${g} (T${n})`);
    }
    for (const c of clauses(msg)) {
      const kind = classify(c, msg);
      const item = `(T${n}) ${oneLine(tidy(c), 160)}`;
      const rej = sec.get("TRIED AND REJECTED")!;
      if (kind === "ruled_out" && words(c).size <= 2 && rej.length && rej[rej.length - 1]!.startsWith(`(T${n}) `)) {
        rej[rej.length - 1] = rej[rej.length - 1]!.replace(/ — why: .*$/, ` — why: user: "${oneLine(c, 60)}"`);
        continue;
      }
      const push = (l: Label, x: string) => {
        if (!sec.get(l)!.some((y) => y.replace(/^\(T\d+\)\s*/, "") === x.replace(/^\(T\d+\)\s*/, ""))) sec.get(l)!.push(x);
      };
      switch (kind) {
        case "reversal": {
          let best: { l: Label; i: number; score: number } | null = null;
          for (const l of ["DECISIONS", "CONSTRAINTS", "USER PREFERENCES"] as Label[])
            sec.get(l)!.forEach((x, i) => {
              const score = overlap(c, x);
              if (score > 0 && (!best || score > best.score)) best = { l, i, score };
            });
          const b = best as { l: Label; i: number } | null;
          if (b) {
            const [old] = sec.get(b.l)!.splice(b.i, 1);
            push("TRIED AND REJECTED", `${old} — reversed by the user at T${n}`);
            push(b.l, `${item}${b.l === "DECISIONS" ? " — reason: user changed course" : ""}`);
          } else push("DECISIONS", `${item} — reason: stated by the user`);
          break;
        }
        case "preference": push("USER PREFERENCES", item); break;
        case "ruled_out": push("TRIED AND REJECTED", `${item} — why: user reported it did not help`); break;
        case "decision": push("DECISIONS", `${item} — reason: stated by the user`); break;
        case "constraint": push("CONSTRAINTS", item); break;
        case "fact": push("FACTS ESTABLISHED", item); break;
        case "hypothesis": push("OPEN QUESTIONS", `${item} (hypothesis, unconfirmed)`); break;
        case "question": push("OPEN QUESTIONS", item); break;
        default: break; // small talk dropped
      }
    }
    for (const a of attachmentsOf(content!)) {
      const arts = sec.get("CURRENT ARTIFACT")!.filter((x) => !x.startsWith(`${a.name} `));
      arts.push(`${a.name} — attached at T${n} (${a.content.split("\n").length} lines)`);
      sec.set("CURRENT ARTIFACT", arts);
    }
  }

  // Budget: drop the oldest droppable items first, then shorten items. Constraints/decisions stay.
  let out = renderSummary(sec);
  for (const l of DROPPABLE) {
    while (est(out) > budget && sec.get(l)!.length) {
      sec.get(l)!.shift();
      out = renderSummary(sec);
    }
  }
  for (let cap = 120; est(out) > budget && cap >= 40; cap -= 20) {
    for (const [l] of SECTIONS) sec.set(l, sec.get(l)!.map((x) => oneLine(x, cap)));
    out = renderSummary(sec);
  }
  return out;
}
