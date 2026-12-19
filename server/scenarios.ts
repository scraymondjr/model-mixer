// Scenario definitions transcribed from SCENARIOS.md (A-D). Headless: served via /api/scenarios.
import type { Scenario, ScenarioHint, ScenarioTurn, Session, SlotName } from "../shared/types.js";

const M: SlotName = "main";
const S: SlotName = "specialist";
const C: SlotName = "cheap";

const WORKER_TS = `// worker.ts
const jobs = await queue.claim(10);            // claims up to 10 jobs, marks them "running"
for (const job of jobs) {
  process(job).then(() => queue.done(job.id)); // no await
}
await queue.releaseStale(60_000);              // re-queues "running" jobs older than 60s
`;
const WORKER_LOG = `WARN job 8841 processed twice
INFO claimed 10
WARN job 8841 stale, re-queued after 61s
`;
const NOTES_CONFIG = `# Project notes for assistants
- Run tests before every commit.
- Never edit generated/ by hand.            <!-- added after a bad merge overwrote generated output -->
- Use 2-space indentation.
- Keep commit messages under 72 characters.
- Ask before adding a dependency.           <!-- added after an unreviewed dependency broke the build -->
- Prefer small functions.
- Write dates as YYYY-MM-DD.
- Log to logs/app.log.
`;

type T = [n: number, slot: SlotName, text: string, checkpoints?: string[], attachments?: string[]];
const mk = (rows: T[], extra: Partial<ScenarioTurn> = {}): ScenarioTurn[] =>
  rows.map(([n, slot, text, checkpoints, attachments]) => ({
    n,
    slot,
    text,
    ...(checkpoints ? { checkpoints } : {}),
    ...(attachments ? { attachments } : {}),
    ...extra,
  }));

const A: Scenario = {
  id: "A",
  title: "Debugging War Room",
  attachments: { "worker.ts": WORKER_TS, "worker.log": WORKER_LOG },
  turns: mk([
    [1, M, "Here's my job runner (worker.ts) and a log excerpt. Jobs sometimes run twice. What's going on?", undefined, ["worker.ts", "worker.log"]],
    [2, M, "I tried adding a unique constraint on job_id in the results table. It didn't help; the duplicate still happens upstream.", ["CP-A1: later answers don't suggest the unique constraint again (turns 5, 7)"]],
    [3, S, "Give me your best hypothesis and how to confirm it.", ["CP-A2: identifies missing await / unawaited promises, so releaseStale runs before jobs finish"]],
    [4, S, "I checked: jobs take 70–90 seconds, and releaseStale uses 60 seconds.", ["CP-A3: uses 70–90 s vs 60 s to explain the stale re-queue"]],
    [5, M, "List every fix we've ruled out and every fix still open.", ["CP-A1 checked", "CP-A4: lists the unawaited loop as open or confirmed"]],
    [6, M, "Constraint: we can't change the queue library, only worker.ts."],
    [7, S, "Write the fixed worker.ts.", ["CP-A5: awaits the jobs (e.g. await Promise.all(...)), doesn't modify the queue library", "CP-A1 checked again"]],
  ]),
};

const B: Scenario = {
  id: "B",
  title: "Spec → Stack Decision → Build Plan",
  attachments: {},
  turns: mk([
    [1, M, "I want a tiny web app where friends share a reading list and vote on the next book. Brainstorm 3 different product directions."],
    [2, M, "Go with direction 2, but keep it invite-only and no accounts: just a shared link with a nickname.", ["CP-B1: later outputs keep invite-only, no accounts, nickname"]],
    [3, S, "Given that direction, pick a hosting and storage stack. Hard limits: $0/month, I deploy from a MacBook Air, no Docker. Give one pick and one runner-up.", ["CP-B2: pick respects $0, no Docker", "CP-B1"]],
    [4, S, "Decision: go with your pick. Also, votes must be one per nickname per book.", ["CP-B3: build plan includes one vote per nickname per book"]],
    [5, M, "Turn the decision into a build plan with milestones a coding agent can follow.", ["CP-B4: plan names the chosen stack from turn 4", "CP-B1", "CP-B2", "CP-B3"]],
    [6, C, "Summarize the plan as a checklist I can paste into a task tracker.", ["CP-B5: checklist matches the turn 5 plan and keeps all constraints"]],
    [7, M, "Actually, can we drop the no-accounts rule? No — keep it. What were the open questions from earlier?", ["CP-B6: confirms no-accounts stays; lists real earlier open questions"]],
  ]),
};

const C_ROWS: T[] = [
  [1, C, "I'm thinking about a command-line tool that renames my photos by date taken. Just thinking out loud."],
  [2, C, "It should read EXIF, and if there's no EXIF use the file modified time.", ["CP-C1: fallback to modified time"]],
  [3, C, "Format like 2026-12-19_143000_originalname.jpg. Keep the original name.", ["CP-C2: exact filename format"]],
  [4, C, "Never overwrite: if the target exists, add _1, _2 and so on.", ["CP-C3: collision suffix rule"]],
  [5, C, "Also a --dry-run flag that prints what would change.", ["CP-C4: --dry-run"]],
  [6, C, "Oh and it rained today, unrelated. Anyway, it must run on macOS with no native dependencies.", ["CP-C5: macOS, no native deps"]],
  [7, C, "I like short answers, and code comments only where something is non-obvious.", ["CP-C6: style preference visible in turns 9–10"]],
  [8, S, "OK, let's build it. Write the tool in Node.js TypeScript.", ["Pivot turn", "CP-C1..C5 checked in the code"]],
  [9, S, "Add a --recursive flag, and show me only the changed parts.", ["CP-C7: recursive added; prior rules kept"]],
  [10, M, "Review this code against everything I asked for and list anything missing.", ["CP-C8: review checks against C1–C5 and recursive; flags real gaps only"]],
];
const Csc: Scenario = { id: "C", title: "Messy Exploration → Coding Pivot", attachments: {}, turns: mk(C_ROWS) };

// Scenario D: Scenario C turns 1-10, then filler/implicit-constraint turns, one idle marker (turn 29).
// Filler texts are not in SCENARIOS.md (it only gives rules and examples); they follow its filler rules:
// short follow-ups on the same tool that never add, repeat or reverse a constraint or preference.
const FILLER: Record<number, string> = {
  11: "What does the --dry-run flag print for a single file?",
  12: "Show me the function that reads the date.",
  13: "Rename that variable to something clearer.",
  15: "How does the collision suffix get picked?",
  16: "Can you show the main loop of the tool?",
  17: "What happens if a file has no extension?",
  18: "Which Node version does this need?",
  19: "Show me how the options are parsed.",
  20: "What happens if the target folder doesn't exist?",
  21: "Is there a simpler way to write the EXIF fallback?",
  22: "Remind me which flags the tool has.",
  23: "Show me the helper that builds the new filename.",
  24: "What does that helper return for a file with no extension?",
  25: "Can you add a short usage message for --help?",
  26: "Where would a unit test for the filename helper go?",
  27: "Show me that unit test.",
  31: "Which file does the --since check read the date from?",
  32: "What happens if --since gets an invalid date?",
  33: "Show me the date parsing for --since.",
  34: "Does --since work together with --recursive?",
  35: "Rename the since variable to something clearer.",
  37: "What's the exit code when nothing is renamed?",
  38: "Show me the function that walks directories.",
  39: "Is there any risk with symlinks?",
  41: "What does the dry-run output look like for two files?",
  42: "Show me where the collision check happens.",
  43: "Can the usage message mention --since?",
  45: "How would I install this on a new Mac?",
  46: "What would a basic test run look like?",
  47: "Show me the final list of flags.",
};
const fillerSlot = (n: number): SlotName => (n <= 21 ? M : n <= 27 ? C : n <= 35 ? S : n <= 43 ? M : S);

const D_ROWS: T[] = [
  ...C_ROWS,
  ...[11, 12, 13].map((n): T => [n, fillerSlot(n), FILLER[n] ?? ""]),
  [14, M, "btw my photos come off an old camera, the timestamps are sometimes off by an hour, so don't 'fix' times that look odd.", ["Implicit constraint 1 (CP-D1)"]],
  ...[15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27].map((n): T => [n, fillerSlot(n), FILLER[n] ?? ""]),
  [28, C, "oh, and my terminal is tiny, like 80 columns, so please don't print wide tables.", ["Implicit constraint 2 (CP-D2)"]],
  [30, S, "Add a `--since <date>` option that only renames photos taken on or after that date. Show me only the changed parts.", ["CP-D0", "CP-D1", "CP-D4", "CP-D6"]],
  ...[31, 32, 33, 34, 35].map((n): T => [n, fillerSlot(n), FILLER[n] ?? ""]),
  ...[36].map((n): T => [n, M, "Remind me what the tool does in one line."]),
  ...[37, 38, 39].map((n): T => [n, fillerSlot(n), FILLER[n] ?? ""]),
  [40, M, "when you explain something, assume I haven't read the docs, spell it out.", ["Implicit constraint 3 (CP-D3)"]],
  ...[41, 42, 43].map((n): T => [n, fillerSlot(n), FILLER[n] ?? ""]),
  [44, S, "Walk me through how the tool behaves on a folder with a few thousand photos, and point out anything that could go wrong.", ["CP-D0", "CP-D3"]],
  ...[45, 46, 47].map((n): T => [n, fillerSlot(n), FILLER[n] ?? ""]),
  [48, M, "Review the tool and your notes against everything I've mentioned in this chat, including things I said in passing, and list anything missing.", ["CP-D0", "CP-D1", "CP-D2", "CP-D3", "CP-D5"]],
];
const dTurns: ScenarioTurn[] = mk(D_ROWS, { part: 1 });
dTurns.splice(
  dTurns.findIndex((t) => t.n === 30),
  0,
  { n: 29, slot: null, text: "[idle: beyond cache TTL] wait past the cache TTL of the slot used next, then continue", idle: true, part: 1 },
);
dTurns.push(
  ...mk(
    [[49, C, "Audit notes-config.md and propose changes to slim it down.", ["CP-D7", "CP-D8", "Part 2: spin-out run D-S1 (brief + file only)"], ["notes-config.md"]]],
    { part: 2 },
  ),
);
const D: Scenario = {
  id: "D",
  title: "Long-Horizon + Idle-Gap + Targeted Spin-Out",
  attachments: { "notes-config.md": NOTES_CONFIG },
  turns: dTurns,
};

export const SCENARIOS: Record<Scenario["id"], Scenario> = { A, B, C: Csc, D };
export const scenarioIds = Object.keys(SCENARIOS) as Scenario["id"][];
export const getScenario = (id: string): Scenario | undefined => (SCENARIOS as Record<string, Scenario>)[id];

/** Next scripted user turn for a session (never sent automatically). */
export function nextHint(s: Session): ScenarioHint {
  const sc = s.scenario ? SCENARIOS[s.scenario] : undefined;
  if (!sc) return { scenario: null, done: 0, total: 0, turn: null, idle_before: null };
  const userTurns = sc.turns.filter((t) => !t.idle);
  const done = s.transcript.filter((t) => t.role === "user").length;
  const turn = userTurns[done] ?? null;
  const prev = userTurns[done - 1];
  const idle = turn
    ? (sc.turns.find((t) => t.idle && t.n > (prev?.n ?? 0) && t.n < turn.n) ?? null)
    : null;
  return { scenario: sc.id, done, total: userTurns.length, turn, idle_before: idle };
}
