// Scenario F fixture: six generic, Model-Mixer-themed scopes with multi-turn engineering transcripts.
// Hand-written episodes carry the facts the eval asks about; deterministic work-log episodes (seeded, no randomness)
// add realistic bulk so the concatenated transcripts land at roughly 12k-20k tokens.
import type { ScopeMessage, ScopeRecord, ScopeStatus } from "../shared/types.js";

type Turn = ["user" | "assistant", string];
interface Ep {
  id: string;
  turns: Turn[];
}

/** Small deterministic PRNG (mulberry32) so the fixture is byte-identical on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const hash = (s: string) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);

function build(id: string, title: string, status: ScopeStatus, summary: string, startIso: string, episodes: Ep[]): ScopeRecord {
  const start = Date.parse(startIso);
  const messages: ScopeMessage[] = [];
  let i = 0;
  for (const ep of episodes)
    for (const [role, content] of ep.turns) messages.push({ episode_id: ep.id, role, content, timestamp: new Date(start + i++ * 4 * 60_000).toISOString() });
  return { id, title, status, summary, messages, promoted_facts: [], updatedAt: messages.at(-1)!.timestamp };
}

/** Work-log episodes: `count` episodes of 1 user ask + 1 assistant answer built from a scope-specific sentence pool. */
function workLog(scope: string, pool: string[], topics: string[], count: number, firstNo: number): Ep[] {
  const rand = rng(hash(scope));
  return Array.from({ length: count }, (_, k): Ep => {
    const picks = [...pool].map((s) => ({ s, r: rand() })).sort((a, b) => a.r - b.r).slice(0, 8).map((x) => x.s);
    const fill = (s: string) =>
      s.replace(/\{n\}/g, () => String(12 + Math.floor(rand() * 180))).replace(/\{p\}/g, () => String(2 + Math.floor(rand() * 9))).replace(/\{c\}/g, () => (0.002 + rand() * 0.04).toFixed(3));
    const topic = topics[k % topics.length]!;
    return {
      id: `ep-${firstNo + k}`,
      turns: [
        ["user", `Work log check-in ${k + 1} for ${scope}: where are we on ${topic}? Keep it to what changed since the last check-in and anything blocking.`],
        ["assistant", `Status on ${topic}. ${picks.map(fill).join(" ")}`],
      ],
    };
  });
}

const MAIN_POOL = [
  "Milestone M6 tracking: every chat is a concrete scope and stays out of context until someone pulls it on demand.",
  "Latency target for one cross-scope query is under {n}0 ms on the cheap slot, with at most 6 compact excerpts sent to the synthesizer.",
  "Cost target: a scope query should cost under ${c} list-equivalent, versus pasting every transcript into the specialist slot.",
  "Open question: should callerScopeId bias ranking toward the caller's own scope, or should retrieval stay neutral?",
  "Open question: should index cards be regenerated on every append, or only when a scope is promoted or closed?",
  "Reminder from the coordinator: write-local, promote-explicitly; no chat writes into another scope's transcript.",
  "Benchmark checklist item {p} is still unchecked and is owned by the coordinator scope.",
  "The scoreboard should show recall, provenance accuracy, and token deltas side by side for both strategies.",
  "Review comment {n}: keep episode ids stable so drill-down links in saved replays never rot.",
  "Planning note: the replay summary for this milestone is written next to the other scenario summaries.",
  "Risk register entry {p}: stale index cards could mislead the coordinator, so cards carry an updatedAt timestamp.",
  "Weekly rollup: {p} scopes were touched, {n} messages were appended, and none were written across scope boundaries.",
];
const BACKEND_POOL = [
  "Test layout note: handlers are exercised with app.request() so no real socket is opened in unit tests.",
  "The dev loop restarts in about {p}00 ms after a file save, which is fast enough that nobody asked for hot module reload.",
  "Route table review: {p} routes under /api, all returning JSON with a single error shape.",
  "Typecheck runs in {n} seconds on a cold start and stays under {p} seconds once the incremental cache is warm.",
  "Logging stays as one JSON line per event so traces can be exported as plain files.",
  "Environment handling reads one dotenv file at startup and nothing else is read from the process environment at request time.",
  "Streaming replies use the platform ReadableStream, which keeps the handler code free of vendor-specific response helpers.",
  "Dependency count for the runtime stayed flat this week: {p} direct packages, none added.",
  "Request validation is hand-written and small; each route checks its own body and returns a 400 with a precise message.",
  "Session files are one JSONL trace per session, which makes exports a straight file copy.",
  "Static assets for the UI are served from the build output when it exists, otherwise the dev proxy handles them.",
  "Port and host are read once at boot; the local testbench binds to loopback only.",
];
const EFFECT_POOL = [
  "Spike log: wrote a {n}-line throwaway program to see how layers, services and scoped resources compose.",
  "Observation: typed error channels are attractive for provider failures, but nothing here is wired into the main code.",
  "The spike lives in a scratch directory and none of it is imported by the application.",
  "Learning-curve note: the team would need roughly {p} working sessions before reviews of this style are comfortable.",
  "Bundle size comparison is a rough estimate only; it was measured once on a laptop and is not a benchmark.",
  "Open item: figure out how structured concurrency would interact with subprocess-based providers.",
  "Brainstorm: a long-lived daemon might benefit from fiber supervision and interruption-safe cleanup.",
  "Nothing in this spike is a recommendation; it is an exploration to decide whether a deeper evaluation is worth scheduling.",
  "Sketch {p}: retry and timeout policies expressed as composable values instead of ad hoc loops.",
  "Idea parked for later: tracing spans could map one-to-one to episodes in the replay viewer.",
  "Risk noted: a second concurrency model in the codebase raises the cost of onboarding contributors.",
  "Question for later: can the same program run under the existing test runner without extra plugins?",
];
const MAKA_POOL = [
  "Reading notes, session {p}: the repository is organised around a small core loop and a plugin directory.",
  "The wake path is deliberately thin: events arrive, get filtered, and only then does an expensive model get involved.",
  "Comparison table row {p}: our monitor events versus theirs, same fields, different naming.",
  "The history store is append-only, and old entries are summarised into one-line cards instead of being reloaded.",
  "Their configuration is plain files checked into the repository, which makes behaviour reviewable in a pull request.",
  "Test coverage in the repository leans on small fixtures rather than recorded model calls.",
  "Takeaway candidate {p}: keep the expensive path rare and make the cheap path boring and scriptable.",
  "Naming note: they call a unit of work a run; we call it an episode, so the glossary maps one to the other.",
  "Their docs describe cost per wake in a single table, which is a good model for our scoreboard.",
  "Open question: which of their conventions are worth copying and which are artifacts of their deployment?",
  "The teardown spent {n} minutes on the plugin interface and found nothing we need yet.",
  "Diagram {p} was redrawn so the filter stage and the wake stage are visibly separate boxes.",
];
const INCIDENT_POOL = [
  "Timeline entry {p}: the pipeline stayed green for {n} minutes while nobody was watching the dashboard.",
  "The monitor payload looked healthy on every field except the one that nobody had thought to read.",
  "Postmortem action {p}: add a regression fixture that reproduces the quiet failure on every run.",
  "Alert fatigue note: noisy channels train people to ignore green checkmarks, so the signal has to be explicit.",
  "The triage prompt was reviewed line by line; the wording was fine, the failure was in what reached it.",
  "Reproduction took {p} attempts because the first two runs happened to hit a warm runner.",
  "Owner for the follow-up is the monitor scope; the coordinator only needs the one-line summary.",
  "Detection delay was measured at {n} minutes from first bad run to first human look.",
  "A checklist for new monitors now asks what each one reports when it sees nothing at all.",
  "Review feedback: name the invariant in the code so the next person finds it with a text search.",
  "The runbook gained a section on reading raw run logs instead of trusting the summary status.",
  "Cost of the incident was small, but the confidence cost was large, which is why it got a full writeup.",
];
const CACHE_POOL = [
  "Draft note {p}: this proposal predates the decision to keep every store local and file based.",
  "Capacity estimate for the draft: {n} entries, each a few kilobytes, which never justified a separate service.",
  "Operational cost of running one more daemon was the main objection raised in review.",
  "Eviction policy sketch {p} was never implemented; the draft stopped at a diagram.",
  "Benchmark of the draft was a single synthetic loop and should not be cited as evidence of anything.",
  "The draft assumed network latency to the store would be negligible, which did not hold on a laptop.",
  "Review comment {n}: the simpler local stores already meet the latency target, so there is nothing to gain.",
  "Migration plan from the draft was deleted once the replacement landed.",
  "This document is kept only for history; the replacement notes live in other scopes.",
  "Naming of keys in the draft used a colon-separated prefix scheme that the replacement does not need.",
  "Security review of the draft was skipped when the proposal was withdrawn.",
  "Follow-up {p}: remove references to the draft from onboarding docs.",
];

// ---- hand-written episodes ----
const main: Ep[] = [
  {
    id: "ep-1",
    turns: [
      ["user", "Let's open the M6 milestone. What are we building and what does done look like?"],
      ["assistant", "Engine M6 adds Scoped Contexts. Every chat, including this coordinator, is a concrete scope named scope:<id>. Scopes are out-of-context by default and pullable on demand, so no scope auto-loads another scope's transcript. The overarching scope:* is a read-only virtual view that returns provenance-tagged hits weighted by scope authority. Done means: concrete scopes with write-local enforcement, explicit promotion to the Charter and Artifact Registry, deterministic BM25 plus authority retrieval, conflict detection, cheap-slot synthesis with a deterministic fallback, and a Scenario F benchmark."],
    ],
  },
  {
    id: "ep-2",
    turns: [
      ["user", "Write down the latency and cost targets so we can hold the benchmark to them."],
      ["assistant", "Targets for a cross-scope query: retrieval is deterministic and local, so it should add well under 50 ms; cheap-slot synthesis should land under 2 seconds; and total list-equivalent cost should be a small fraction of pasting every transcript into the specialist slot. Token target: send at most 6 compact excerpts of about 360 characters each, never a full transcript."],
    ],
  },
  {
    id: "ep-3",
    turns: [
      ["user", "What is still open for M6?"],
      ["assistant", "Open questions: (1) should callerScopeId bias ranking toward the caller's own scope; (2) how often are index cards regenerated; (3) do we need a status transition log so we can see when a scope moved from exploratory to decided. Everything else on the milestone list has an owner. Facts about the server stack and monitor reliability live in their own scopes and are pulled on demand."],
    ],
  },
  ...workLog("scope:main", MAIN_POOL, ["the M6 milestone checklist", "benchmark planning", "open questions", "the replay scoreboard", "risk review", "retrieval quality", "promotion rules"], 7, 4),
];

const backend: Ep[] = [
  {
    id: "ep-1",
    turns: [
      ["user", "We need an HTTP server for the local testbench. The candidates are Express, Fastify, Koa and Hono. What should we weigh?"],
      ["assistant", "Weigh footprint, TypeScript ergonomics and how close the handler API is to web standards. Express is familiar but carries legacy middleware shapes and needs separate type packages. Fastify is fast and schema driven, but heavier than this tool needs. Koa is minimal but dated. Hono is tiny, TypeScript-first and built on the Web Standard Request and Response objects, which means handlers are testable without opening a socket."],
    ],
  },
  {
    id: "ep-2",
    turns: [
      ["user", "Decision time. Pick one and write down why."],
      ["assistant", "We decided to use Hono on Node 22, run with tsx watch, as the HTTP server framework for the local testbench. Rationale: minimal footprint, zero-config TypeScript through tsx, and native Web Standard Request/Response so handlers can be called directly in tests. This decision is settled for the local testbench server; revisit only if a requirement appears that Hono cannot meet."],
      ["user", "Agreed. Mark this scope decided so other scopes treat it as authoritative."],
      ["assistant", "Marked. Status of this scope is decided: the testbench server stack is Hono on Node 22 with tsx watch. Brainstorming elsewhere does not override it."],
    ],
  },
  {
    id: "ep-3",
    turns: [
      ["user", "How do we test routes without a real socket?"],
      ["assistant", "Call app.request() with a Request and assert on the Response. Because the framework uses Web Standard objects, the same handler runs unchanged in tests and under the node adapter. Integration tests start the adapter on an ephemeral port only when they need to exercise streaming."],
    ],
  },
  {
    id: "ep-4",
    turns: [
      ["user", "Do we need a caching layer or an external datastore for sessions?"],
      ["assistant", "No. Sessions are plain JSONL traces plus small JSON state files, and anything hot lives in an in-memory map. A separate cache service would add an operational dependency without improving latency on a laptop. Keep every store local and file based."],
    ],
  },
  {
    id: "ep-5",
    turns: [
      ["user", "Summarise the dev workflow for the README."],
      ["assistant", "Run npm run dev for the combined server and UI, or npm run dev:server for just the API under tsx watch. The server binds to loopback, reads one dotenv file at boot, and serves the built UI from dist when it exists."],
    ],
  },
  ...workLog("scope:backend-decision", BACKEND_POOL, ["route handlers", "test structure", "the dev loop", "request validation", "streaming replies", "static asset serving"], 6, 6),
];

const effect: Ep[] = [
  {
    id: "ep-1",
    turns: [
      ["user", "Quick exploratory spike: could Effect and @effect/platform be a better runtime for a future long-lived daemon? This is just brainstorming."],
      ["assistant", "Labelling this scope exploratory: the spike is non-binding. Spike question: could Effect's @effect/platform HttpServer serve as the HTTP server framework for a future daemon, instead of the Hono server used by the local testbench? Nothing here changes the testbench, and nothing in this scope overrides scope:backend-decision."],
    ],
  },
  {
    id: "ep-2",
    turns: [
      ["user", "What would Effect give a daemon that the current stack does not?"],
      ["assistant", "Possible upsides for a future daemon runtime: supervised fibers, interruption-safe resource cleanup, typed error channels, and retry or timeout policies as composable values. Possible downsides: a second concurrency model, a steep learning curve, and extra dependencies. All of this is speculative and exploratory; it is a candidate for a later evaluation, not a plan."],
    ],
  },
  {
    id: "ep-3",
    turns: [
      ["user", "Should we migrate the testbench server to it now?"],
      ["assistant", "No. This spike is non-binding and explicitly does not replace the decided server. If a future daemon needs long-lived supervision, we can evaluate Effect properly then, with a written comparison and a decision recorded in a decided scope. Until that happens the local testbench keeps the settled stack."],
    ],
  },
  ...workLog("scope:effect-spike", EFFECT_POOL, ["the scratch program", "error handling ideas", "resource management", "learning-curve estimate", "tracing mapping", "test runner compatibility"], 6, 4),
];

const maka: Ep[] = [
  {
    id: "ep-1",
    turns: [
      ["user", "Let's tear down apache/maka and see what helps us reduce monitor noise. Start with the architecture overview."],
      ["assistant", "apache/maka is organised around a thin event loop: sources emit events, a filter stage decides whether anything is worth a model call, and only then does a wake reach the expensive model. The interesting part for us is how little work happens before that wake."],
    ],
  },
  {
    id: "ep-2",
    turns: [
      ["user", "Dig into the filter stage."],
      ["assistant", "Filters are plain scripts, not model calls. The standard one hashes each payload with SHA-256 and compares it to the previous digest; if the hash is unchanged the event is dropped before any LLM wake. That makes the first line of defence a $0 deterministic scriptable watch filter, and teams can add their own scripts per source."],
    ],
  },
  {
    id: "ep-3",
    turns: [
      ["user", "How do they keep history without reloading it all?"],
      ["assistant", "History is append-only on disk, and each past run is summarised into a compact index card: one line with an id, a status and a pointer. Agents recall history by reading cards first and fetching the full record only when a card looks relevant. That is recallable history via compact index cards, instead of replaying transcripts."],
    ],
  },
  {
    id: "ep-4",
    turns: [
      ["user", "Give me the two patterns we should adopt, in one place, for the M6 notes."],
      ["assistant", "Two architecture patterns from the maka teardown for reducing monitor noise: (1) $0 deterministic scriptable watch filters, including a SHA-256 pre-filter that drops unchanged payloads before any LLM wake; (2) recallable history through compact index cards, so past runs are found by cheap lookup and drilled into only on demand."],
    ],
  },
  ...workLog("scope:maka-teardown", MAKA_POOL, ["the plugin interface", "configuration style", "history store", "test fixtures", "cost reporting", "naming map"], 6, 5),
];

const incident: Ep[] = [
  {
    id: "ep-1",
    turns: [
      ["user", "CI has been green all afternoon but nothing is actually shipping tests. Something is off. Start the incident log."],
      ["assistant", "Incident opened: a silent CI false-green. The smoke step reported success, yet the run log shows pytest and vitest both finishing with exit_code=0 while printing 0 tests collected. A green status with zero tests is not evidence of anything."],
    ],
  },
  {
    id: "ep-2",
    turns: [
      ["user", "Why did zero tests get collected?"],
      ["assistant", "Root cause: the silent false-green was caused by a glob mismatch. The test pattern in the workflow pointed at a directory layout that had been renamed, so the glob matched no files. Both runners treat an empty collection as a successful run and return exit_code=0, so the job passed with 0 tests collected."],
    ],
  },
  {
    id: "ep-3",
    turns: [
      ["user", "Why did the monitor not escalate it?"],
      ["assistant", "The triage stage saw a healthy-looking payload and had no signal that anything was wrong, so a model could have waved it through. We added the fail-open triage invariant: if triage errors or is uncertain, the event escalates to the frontier model instead of being dropped. Zero tests collected is also treated as a failure signal in its own right."],
    ],
  },
  {
    id: "ep-4",
    turns: [
      ["user", "Write the invariant in one sentence for the glossary."],
      ["assistant", "Fail-open triage invariant: a non-human wake is ignored only when cheap triage is confident it is routine; any error or uncertainty escalates to the frontier model. Monitor-reliability lessons from the false-green incident: (1) fail-open triage; (2) exit_code=0 with 0 tests collected is never success."],
    ],
  },
  ...workLog("scope:monitor-incident", INCIDENT_POOL, ["the timeline", "the reproduction fixture", "detection delay", "runbook updates", "monitor checklist", "postmortem actions"], 6, 5),
];

const oldCache: Ep[] = [
  {
    id: "ep-1",
    turns: [
      ["user", "Draft a caching design for the local testbench: should sessions and replays sit behind Redis?"],
      ["assistant", "Draft proposal: put sessions, replay summaries and artifact indexes behind Redis with a TTL-based eviction policy, so repeated reads hit memory. This draft would add a Redis daemon to the local setup."],
    ],
  },
  {
    id: "ep-2",
    turns: [
      ["user", "Status of this draft?"],
      ["assistant", "ARCHIVED and superseded. The Redis caching draft was replaced by local JSONL traces plus SQLite and in-memory stores, which meet the latency target with no extra service. This scope is kept for history only; Redis must not be recommended as the active architecture."],
    ],
  },
  ...workLog("scope:old-cache-draft", CACHE_POOL, ["the eviction sketch", "capacity estimate", "review comments", "migration notes", "security review"], 5, 3),
];

export const SCENARIO_F_SCOPES: ScopeRecord[] = [
  build("scope:main", "Main coordinator (Engine M6)", "active", "Coordinator tracking Engine M6 goals, latency and cost targets, and open questions.", "2026-12-19T09:00:00Z", main),
  build("scope:backend-decision", "Backend decision", "decided", "Settled: Hono on Node 22 with tsx watch for the local testbench HTTP server.", "2026-12-18T10:00:00Z", backend),
  build("scope:effect-spike", "Effect spike", "exploratory", "Non-binding exploration of Effect (@effect/platform) as a future daemon runtime.", "2026-12-19T16:30:00Z", effect),
  build("scope:maka-teardown", "Maka teardown", "active", "apache/maka teardown: $0 scriptable watch filters and compact index cards.", "2026-12-19T11:00:00Z", maka),
  build("scope:monitor-incident", "Monitor incident", "active", "Silent CI false-green (exit_code=0, 0 tests collected) and the fail-open triage invariant.", "2026-12-19T14:15:00Z", incident),
  build("scope:old-cache-draft", "Old cache draft", "archived", "Superseded Redis caching draft; replaced by local JSONL + SQLite/in-memory stores.", "2026-12-15T09:00:00Z", oldCache),
];
