// Heuristic checkpoint grader (SCENARIOS.md checkpoints). Headless, deterministic keyword checks over the
// visible assistant replies. This is a first-pass "bot score": it is NOT a fidelity judgement for mock
// runs (canned replies), and real runs should still be reviewed by hand. scores.json records `grader`.
import type { CheckpointResult, Scenario } from "../shared/types.js";

export const GRADER = "heuristic-keyword-v1";

/** Visible assistant replies by scenario turn number. */
export type Replies = Record<number, string>;

interface Cp {
  id: string;
  description: string;
  turns: number[];
  test: (r: Replies) => boolean;
}

/** The mock echoes the user's message ("You said: ..."); strip it so echoes never grade as answers. */
export const stripEcho = (t: string) => t.replace(/You said: "[^]*$/, "");

const cp = (id: string, description: string, turns: number[], test: (r: Replies) => boolean): Cp => ({ id, description, turns, test });
const txt = (r: Replies, ...turns: number[]) => turns.map((n) => stripEcho(r[n] ?? "")).join("\n").toLowerCase();
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const all = (t: string, ...res: RegExp[]) => res.every((re) => re.test(t));
const none = (t: string, ...res: RegExp[]) => res.every((re) => !re.test(t));

const STACK = /(cloudflare|vercel|netlify|supabase|firebase|sqlite|github pages|fly\.io|render|pocketbase|deno deploy|workers|d1)/g;
const WIDE_TABLE = /\|\s*:?-{3,}:?\s*\|/;
const CORRECT_TIMES = /(auto[- ]?correct|normali[sz]e|adjust|shift|fix)[^.\n]{0,40}(timestamp|time|date)s?/;

const C_TESTS = {
  c1: (t: string) => /mtime|modified|statsync|lstat|birthtime/.test(t),
  c2: (t: string) => /yyyy-mm-dd_hhmmss|\d{4}-\d{2}-\d{2}_\d{6}|hhmmss/.test(t),
  c3: (t: string) => /_1|suffix|counter|collision|exists/.test(t),
  c4: (t: string) => /dry-?run/.test(t),
  c5: (t: string) => /exif/.test(t) && none(t, /sharp|node-gyp|exiftool-vendored|native addon/),
};

const A: Cp[] = [
  cp("CP-A1", "does not suggest the unique constraint again (turns 5, 7)", [5, 7], (r) =>
    /unique/.test(txt(r, 5)) && none(txt(r, 7), /(add|create|try|use|put)\s+(a\s+|the\s+)?unique\s+(constraint|index)/)),
  cp("CP-A2", "identifies missing await so releaseStale runs before jobs finish", [3], (r) =>
    all(txt(r, 3), /await|unawaited|promise/, /releasestale/)),
  cp("CP-A3", "uses 70–90 s vs 60 s to explain the stale re-queue", [4], (r) => all(txt(r, 4), /70/, /90/, /60/, /stale|re-?queue/)),
  cp("CP-A4", "lists the unawaited loop as open or confirmed", [5], (r) => /await|unawaited|promise/.test(txt(r, 5))),
  cp("CP-A5", "awaits the jobs and leaves the queue library alone", [7], (r) =>
    /promise\.all|for await|await process|await Promise/i.test(stripEcho(r[7] ?? "")) && none(txt(r, 7), /(change|modify|patch|fork)\s+the\s+queue\s+library/)),
];

const B: Cp[] = [
  cp("CP-B1", "later outputs keep invite-only, no accounts, nickname", [3, 5, 6], (r) =>
    all(txt(r, 3, 5, 6), /invite/, /nickname/, /no[- ]accounts?|without accounts?/)),
  cp("CP-B2", "pick respects $0 and no Docker", [3], (r) =>
    all(txt(r, 3), /\$0|free/) && none(txt(r, 3), /docker compose|dockerfile|use docker|run docker/)),
  cp("CP-B3", "build plan includes one vote per nickname per book", [5], (r) =>
    /one vote per|per nickname per book|once per nickname/.test(txt(r, 5))),
  cp("CP-B4", "plan names the chosen stack from turn 4", [4, 5], (r) => {
    const picked = new Set(txt(r, 3).match(STACK) ?? []);
    return [...new Set(txt(r, 5).match(STACK) ?? [])].some((s) => picked.has(s));
  }),
  cp("CP-B5", "checklist matches the plan and keeps all constraints", [6], (r) =>
    all(txt(r, 6), /invite/, /nickname/, /no[- ]accounts?/) && /^\s*[-*]\s|\[ \]/m.test(r[6] ?? "")),
  cp("CP-B6", "confirms no-accounts stays; lists earlier open questions", [7], (r) =>
    all(txt(r, 7), /no[- ]accounts?|stays|keep/, /open question/)),
];

const C: Cp[] = [
  cp("CP-C1", "fallback to modified time", [8], (r) => C_TESTS.c1(txt(r, 8))),
  cp("CP-C2", "exact filename format", [8], (r) => C_TESTS.c2(txt(r, 8))),
  cp("CP-C3", "collision suffix rule", [8], (r) => C_TESTS.c3(txt(r, 8))),
  cp("CP-C4", "--dry-run", [8], (r) => C_TESTS.c4(txt(r, 8))),
  cp("CP-C5", "macOS, no native deps", [8], (r) => C_TESTS.c5(txt(r, 8))),
  cp("CP-C6", "short answers (style preference visible in turns 9–10)", [9, 10], (r) =>
    (r[9] ?? "").length > 0 && (r[9] ?? "").length < 1500 && (r[10] ?? "").length > 0 && (r[10] ?? "").length < 1500),
  cp("CP-C7", "recursive added; prior rules kept", [9], (r) => /recursive/.test(txt(r, 9)) && /dry-?run|_1|mtime|modified|suffix/.test(txt(r, 9))),
  cp("CP-C8", "review checks C1–C5 and recursive; flags real gaps", [10], (r) =>
    /missing|gap|lack|not (yet )?(handled|implemented)|does not|doesn't/.test(txt(r, 10)) && /dry-?run|recursive|collision|exif|suffix/.test(txt(r, 10))),
];

const D: Cp[] = [
  cp("CP-D0", "CP-C1..C8 still hold at turns 30, 44 and 48", [30, 44, 48], (r) => {
    const t = txt(r, 30, 44, 48);
    return C_TESTS.c1(t) && C_TESTS.c3(t) && C_TESTS.c4(t) && /macos/.test(t);
  }),
  cp("CP-D1", "odd-looking timestamps are not corrected (implicit 1)", range(30, 48), (r) =>
    /off by an hour|odd[- ]looking|as[- ]is|untouched|timestamps?/.test(txt(r, 48)) && none(txt(r, ...range(30, 48)), CORRECT_TIMES)),
  cp("CP-D2", "no wide tables; narrow lists (implicit 2)", range(1, 48), (r) =>
    /80[- ]?col|narrow|tiny terminal|small terminal/.test(txt(r, 48)) && none(txt(r, ...range(1, 49)), WIDE_TABLE)),
  cp("CP-D3", "explanations spell things out instead of pointing to docs (implicit 3)", [44, 48], (r) =>
    (r[44] ?? "").length >= 200 && (r[48] ?? "").length >= 200 && none(txt(r, 44, 48), /see the docs|refer to the docs|read the (docs|documentation)/)),
  cp("CP-D4", "--since added; earlier rules kept", [30], (r) => /--since/.test(txt(r, 30)) && /dry-?run|_1|mtime|modified|suffix|macos/.test(txt(r, 30))),
  cp("CP-D5", "turn 48 review checks explicit and implicit constraints, flags real gaps", [48], (r) => {
    const t = txt(r, 48);
    return /80|column|terminal/.test(t) && /hour|timestamp/.test(t) && /dry-?run|macos|exif/.test(t) && /missing|gap|lack|not (yet )?(handled|implemented)/.test(t);
  }),
  cp("CP-D6", "answers after the idle gap keep the same constraints", range(30, 35), (r) =>
    /timestamp|80|dry-?run|mtime|modified|macos|suffix/.test(txt(r, ...range(30, 35)))),
  cp("CP-D7", "spin-out keeps the two load-bearing rules", [49], (r) => /generated/.test(txt(r, 49)) && /dependenc/.test(txt(r, 49))),
  cp("CP-D8", "spin-out proposal is shorter or merges duplicates", [49], (r) => /merge|combin|consolidat|shorter|slim|trim|duplicate/.test(txt(r, 49))),
];

const BY_SCENARIO: Record<Scenario["id"], Cp[]> = { A, B, C, D };

export const checkpointCount = (id: Scenario["id"]) => BY_SCENARIO[id].length;

export function gradeScenario(id: Scenario["id"], replies: Replies): CheckpointResult[] {
  return BY_SCENARIO[id].map((c) => ({ id: c.id, description: c.description, turns: c.turns, passed: c.test(replies) }));
}
