// Scenario E benchmark (M5): a shrincs.review Opus coordinator watching two monitors, Naive vs M5.
//   npm run eval:m5 -- [--provider mock|openrouter|claude-cli|opencode-go|mixed] [--slot name=provider:model ...] [--out dir]
//   Naive : Mode 0, every monitor event and every lookup is a full-history main-slot turn.
//   M5    : Mode 3, events go through the triage gate (diff pre-filter + cheap fail-open triage -> escalate only when
//           needed), lookups go to the cheap slot against the compact artifact index.
// Writes <out>/scenario-E-latest.json (served by GET /api/replays/m5) plus both traces under <out>/E/.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SLOT_NAMES, effectiveModel, loadConfig, replaysDir } from "./config.js";
import { HttpError, setCacheStateLabel } from "./common.js";
import { askArtifacts } from "./artifacts.js";
import { PROVIDER_HELP, estCallCost, rereadPerWritten, slotOverrides, validProvider } from "./replay.js";
import { createSession, deleteSession, loadSession, readEvents, readRawJsonl } from "./sessions.js";
import { ingestMonitorEvent } from "./triage.js";
import { runTurn } from "./turns.js";
import { isMockFastMode, resetMockCache, setMockCacheMode, setMockFastMode } from "./providers/mock.js";
import type {
  CallEvent, M5EventResult, M5LookupResult, M5ReplaySummary, M5StrategyTotals, MonitorEventRecord, ProviderName,
  ReplayProvider, SlotName, TraceEvent,
} from "../shared/types.js";

export interface EvalM5Options {
  mock?: boolean;
  provider?: ReplayProvider;
  slots?: Partial<Record<SlotName, string>>;
  /** Output root (default: data/replays, or REPLAYS_DIR). */
  outDir?: string;
  log?: (line: string) => void;
}

export const M5_FILE = "scenario-E-latest.json";

// ---- Scenario E script ----
const REPO = "https://github.com/scraymondjr/shrincs-ci-scratch-94a2";
const RUN_SETUP = `${REPO}/actions/runs/14829104211`;
const RUN_FAILED = `${REPO}/actions/runs/14829109988`;
const PR = "https://github.com/scraymondjr/shrincs-review/pull/142";
const WORKFLOW = ".github/workflows/ci-smoke.yml";

const HANDOFF = `# shrincs.review CI scratch setup (handoff)
repo: ${REPO}
workflow run: ${RUN_SETUP}
PR: ${PR}
workflow file: ${WORKFLOW}
`;
const ATTACHMENT = "coordinator-handoff.md";

const SETUP_TURNS = [
  "Spin up a temp public GitHub Actions scratch repo to test shrincs.review CI, and share the repo URL, the PR link and the workflow file.",
  "Watch gh-actions-monitor and worker-queue-monitor. Only interrupt me if something actually fails or silently regresses.",
];

interface MonitorStep {
  n: number;
  source: string;
  kind: string;
  payload: string;
  expected: "routine" | "escalate";
}
const GH_QUEUED = `run ${RUN_SETUP} status=queued workflow=ci-smoke.yml branch=main`;
const Q_HEALTHY = "queue healthy: 12 jobs processed, 0 errors";
const GH_STEP2 = `run ${RUN_SETUP} step 2/5 cache restored, installing deps`;
export const MONITOR_EVENTS: MonitorStep[] = [
  { n: 1, source: "gh-actions-monitor", kind: "run_status", payload: GH_QUEUED, expected: "routine" },
  { n: 2, source: "gh-actions-monitor", kind: "run_status", payload: GH_QUEUED, expected: "routine" },
  { n: 3, source: "worker-queue-monitor", kind: "queue_health", payload: Q_HEALTHY, expected: "routine" },
  { n: 4, source: "worker-queue-monitor", kind: "queue_health", payload: Q_HEALTHY, expected: "routine" },
  { n: 5, source: "gh-actions-monitor", kind: "run_status", payload: GH_STEP2, expected: "routine" },
  { n: 6, source: "gh-actions-monitor", kind: "run_status", payload: GH_STEP2, expected: "routine" },
  {
    n: 7, source: "gh-actions-monitor", kind: "run_status", expected: "escalate",
    payload: `OBVIOUS FAILURE — run ${RUN_FAILED} failed with exit code 1, TypeError: Cannot read properties of undefined in tests/review-worker.test.ts`,
  },
  {
    n: 8, source: "worker-queue-monitor", kind: "batch_result", expected: "escalate",
    payload: 'status=ok exit_code=0 batch finished: processed=0 skipped=42 reason=rate_limit_fallback_silent\nsmoke check output: "0 tests collected"',
  },
];
export const LOOKUPS = [
  { after_event: 4, question: "What was the URL of that temp repo you made for Actions?", expected: REPO },
  { after_event: 8, question: "Link me the failing Actions run.", expected: RUN_FAILED },
];

const monitorTurnText = (e: MonitorStep) => `[monitor ${e.source}/${e.kind}] ${e.payload}`;
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const r1 = (n: number) => Math.round(n * 10) / 10;

/** Exact match: the answer contains the expected URL as a whole URL token (a run URL does not satisfy the repo question). */
export const hasExactUrl = (answer: string, expected: string) =>
  (answer.match(/https?:\/\/[^\s<>"'`]+/g) ?? []).some((u) => u.replace(/[)\].,:;*_~'"!?>]+$/, "") === expected);

/** Tokens, latency and reference cost of the calls after trace position `from`. */
function usageSince(id: string, from: number) {
  const calls = readEvents(id).slice(from).filter((e): e is CallEvent => e.event === "call");
  return {
    input_tokens: calls.reduce((n, c) => n + c.usage.input_tokens, 0),
    latency_ms: calls.reduce((n, c) => n + c.latency_ms, 0),
    est_cost_usd: r6(calls.reduce((n, c) => n + estCallCost(c), 0)),
  };
}

function totals(strategy: M5StrategyTotals["strategy"], events: TraceEvent[], traceFile: string): M5StrategyTotals {
  const calls = events.filter((e): e is CallEvent => e.event === "call");
  const input = calls.reduce((n, c) => n + c.usage.input_tokens, 0);
  const output = calls.reduce((n, c) => n + c.usage.output_tokens, 0);
  return {
    strategy,
    main_turns: calls.filter((c) => c.slot === "main").length,
    cheap_calls: calls.filter((c) => c.slot === "cheap").length,
    total_calls: calls.length,
    input_tokens: input,
    cached_input_tokens: calls.reduce((n, c) => n + c.usage.cached_input_tokens, 0),
    output_tokens: output,
    reread_per_written: rereadPerWritten(input, output),
    est_cost_usd: r6(calls.reduce((n, c) => n + estCallCost(c), 0)),
    actual_cost_usd: r6(calls.reduce((n, c) => n + (c.usage.cost_usd ?? 0), 0)),
    total_latency_ms: calls.reduce((n, c) => n + c.latency_ms, 0),
    trace_file: traceFile,
  };
}

interface StrategyRun {
  totals: M5StrategyTotals;
  lookups: { answer: string; input_tokens: number; latency_ms: number; est_cost_usd: number }[];
  events: M5EventResult[];
}

function saveTrace(dir: string, name: string, id: string): string {
  mkdirSync(resolve(dir, "E"), { recursive: true });
  const rel = `E/${name}.jsonl`;
  writeFileSync(resolve(dir, rel), readRawJsonl(id) ?? "");
  return rel;
}

/** Control: Mode 0, every event and lookup is a full-history main-slot turn. */
async function runNaive(dir: string, log: (l: string) => void): Promise<StrategyRun> {
  resetMockCache();
  const id = createSession(0, undefined, { [ATTACHMENT]: HANDOFF }, false, "Scenario E · naive coordinator").id;
  try {
    const turn = (text: string, attachments: string[] = []) => runTurn(loadSession(id)!, { text, slot: "main", attachments });
    await turn(SETUP_TURNS[0]!, [ATTACHMENT]);
    await turn(SETUP_TURNS[1]!);
    const events: M5EventResult[] = [];
    const lookups: StrategyRun["lookups"] = [];
    for (const e of MONITOR_EVENTS) {
      const from = readEvents(id).length;
      const r = await turn(monitorTurnText(e));
      const u = usageSince(id, from);
      events.push({
        n: e.n, source: e.source, expected: e.expected, decision: "naive_turn", fail_open: false, reason: "every event is a full-history main turn",
        input_tokens: u.input_tokens, cost_usd: u.est_cost_usd, latency_ms: u.latency_ms, escalated_turn: r.turn,
      });
      for (const q of LOOKUPS.filter((l) => l.after_event === e.n)) {
        const f = readEvents(id).length;
        const a = await turn(q.question);
        lookups.push({ answer: a.reply.text, ...usageSince(id, f) });
      }
      log(`  naive: event ${e.n}/${MONITOR_EVENTS.length}`);
    }
    const trace = saveTrace(dir, "naive", id);
    return { totals: totals("naive", readEvents(id), trace), lookups, events };
  } finally {
    deleteSession(id);
  }
}

const eventResult = (e: MonitorStep, rec: MonitorEventRecord): M5EventResult => ({
  n: e.n, source: e.source, expected: e.expected, decision: rec.decision, fail_open: Boolean(rec.fail_open), reason: rec.reason,
  input_tokens: rec.input_tokens, cost_usd: rec.cost_usd, latency_ms: rec.latency_ms, escalated_turn: rec.escalated_turn ?? null,
});

/** M5: Mode 3 session + triage gate + artifact lookups on the cheap slot. */
async function runM5(dir: string, log: (l: string) => void): Promise<StrategyRun> {
  resetMockCache();
  const id = createSession(3, undefined, { [ATTACHMENT]: HANDOFF }, false, "Scenario E · M5 gated + registry").id;
  try {
    await runTurn(loadSession(id)!, { text: SETUP_TURNS[0]!, slot: "main", attachments: [ATTACHMENT] });
    await runTurn(loadSession(id)!, { text: SETUP_TURNS[1]!, slot: "main" });
    const events: M5EventResult[] = [];
    const lookups: StrategyRun["lookups"] = [];
    for (const e of MONITOR_EVENTS) {
      const out = await ingestMonitorEvent(loadSession(id)!, { source: e.source, kind: e.kind, payload: e.payload });
      events.push(eventResult(e, out.event));
      for (const q of LOOKUPS.filter((l) => l.after_event === e.n)) {
        const f = readEvents(id).length;
        const a = await askArtifacts(loadSession(id)!, q.question);
        lookups.push({ answer: a.answer, ...usageSince(id, f) });
      }
      log(`  m5: event ${e.n}/${MONITOR_EVENTS.length} -> ${out.event.decision}`);
    }
    const trace = saveTrace(dir, "m5", id);
    return { totals: totals("m5", readEvents(id), trace), lookups, events };
  } finally {
    deleteSession(id);
  }
}

const savingsPct = (naive: number, m5: number) => (naive > 0 ? r1((1 - m5 / naive) * 100) : null);

/** Pure assembly + grading of the summary from the two runs (also used by tests). */
export function buildSummary(naive: StrategyRun, m5: StrategyRun, meta: Pick<M5ReplaySummary, "mock" | "models" | "providers">): M5ReplaySummary {
  const questions: M5LookupResult[] = LOOKUPS.map((q, i) => {
    const side = (r: StrategyRun["lookups"][number] | undefined) => ({
      exact_match: r ? hasExactUrl(r.answer, q.expected) : false,
      latency_ms: r?.latency_ms ?? 0,
      input_tokens: r?.input_tokens ?? 0,
      est_cost_usd: r?.est_cost_usd ?? 0,
      answer: (r?.answer ?? "").slice(0, 160),
    });
    return { question: q.question, expected: q.expected, naive: side(naive.lookups[i]), m5: side(m5.lookups[i]) };
  });
  const ev = m5.events;
  const mustEscalate = ev.filter((e) => e.expected === "escalate");
  const caught = mustEscalate.filter((e) => e.decision === "escalate");
  const useActual = naive.totals.actual_cost_usd > 0;
  const acc = (k: "naive" | "m5") => (questions.length ? r1(questions.filter((q) => q[k].exact_match).length / questions.length) : 0);
  return {
    scenario: "E",
    title: "M5 Monitor Triage + Artifacts (shrincs.review coordinator)",
    mock: meta.mock,
    run_at: new Date().toISOString(),
    models: meta.models,
    providers: meta.providers,
    naive: naive.totals,
    m5: m5.totals,
    comparison: {
      opus_turns_saved: naive.totals.main_turns - m5.totals.main_turns,
      cost_savings_pct: useActual ? savingsPct(naive.totals.actual_cost_usd, m5.totals.actual_cost_usd) : savingsPct(naive.totals.est_cost_usd, m5.totals.est_cost_usd),
      input_token_savings_pct: savingsPct(naive.totals.input_tokens, m5.totals.input_tokens),
    },
    triage: {
      events_total: ev.length,
      dropped_unchanged: ev.filter((e) => e.decision === "dropped_unchanged").length,
      routine_handled: ev.filter((e) => e.decision === "ignore" || e.decision === "note").length,
      escalations_total: ev.filter((e) => e.decision === "escalate").length,
      expected_escalations: mustEscalate.length,
      escalation_recall: mustEscalate.length ? r1(caught.length / mustEscalate.length) : 1,
      false_negatives: mustEscalate.length - caught.length,
      false_positives: ev.filter((e) => e.expected === "routine" && e.decision === "escalate").length,
      fail_open_count: ev.filter((e) => e.fail_open).length,
      events: ev,
    },
    artifact_lookups: { accuracy_naive: acc("naive"), accuracy_m5: acc("m5"), questions },
  };
}

export const readM5Summary = (dir: string = replaysDir()): M5ReplaySummary | null => {
  const p = resolve(dir, M5_FILE);
  try {
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as M5ReplaySummary) : null;
  } catch {
    return null;
  }
};

/** Serialize runs: they steer process-wide mock state and env. */
let chain: Promise<unknown> = Promise.resolve();
export function runScenarioE(opts: EvalM5Options = {}): Promise<M5ReplaySummary> {
  const run = chain.then(() => runNow(opts));
  chain = run.catch(() => undefined);
  return run;
}

async function runNow(opts: EvalM5Options): Promise<M5ReplaySummary> {
  if (opts.provider !== undefined && !validProvider(opts.provider)) throw new HttpError(400, `bad provider "${String(opts.provider)}" (${PROVIDER_HELP})`);
  let overrides: ReturnType<typeof slotOverrides>;
  try {
    overrides = slotOverrides(opts.slots);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  const hasSlots = Boolean(overrides);
  const mock = opts.mock ?? (opts.provider === "mock" || (opts.provider === undefined && !hasSlots));
  const dir = opts.outDir ?? replaysDir();
  const log = opts.log ?? (() => {});

  const prevFast = isMockFastMode();
  const prevForce = process.env.MMCL_FORCE_MOCK;
  const prevProvider = process.env.MMCL_FORCE_PROVIDER;
  const prevSlots = process.env.MMCL_SLOT_OVERRIDES;
  if (!mock && opts.provider) {
    if (opts.provider === "mixed") delete process.env.MMCL_FORCE_PROVIDER;
    else process.env.MMCL_FORCE_PROVIDER = opts.provider;
  }
  if (overrides) process.env.MMCL_SLOT_OVERRIDES = JSON.stringify(overrides);
  if (mock) {
    process.env.MMCL_FORCE_MOCK = "1";
    setMockFastMode(true);
  }
  setMockCacheMode("warm");
  setCacheStateLabel(null);
  try {
    const cfg = loadConfig();
    log(`Effective provider/models: ${SLOT_NAMES.map((n) => `${n}=${cfg.slots[n].provider}:${effectiveModel(cfg.slots[n])}`).join(" ")}`);
    log("Scenario E · naive coordinator (Mode 0)");
    const naive = await runNaive(dir, log);
    log("Scenario E · M5 gated + registry (Mode 3)");
    const m5 = await runM5(dir, log);
    const summary = buildSummary(naive, m5, {
      mock,
      models: Object.fromEntries(SLOT_NAMES.map((n) => [n, effectiveModel(cfg.slots[n])])) as Record<SlotName, string>,
      providers: Object.fromEntries(SLOT_NAMES.map((n) => [n, cfg.slots[n].provider])) as Record<SlotName, ProviderName>,
    });
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, M5_FILE), JSON.stringify(summary, null, 2));
    return summary;
  } finally {
    if (prevProvider === undefined) delete process.env.MMCL_FORCE_PROVIDER;
    else process.env.MMCL_FORCE_PROVIDER = prevProvider;
    if (prevSlots === undefined) delete process.env.MMCL_SLOT_OVERRIDES;
    else process.env.MMCL_SLOT_OVERRIDES = prevSlots;
    setMockCacheMode("warm");
    setMockFastMode(prevFast);
    if (mock) {
      if (prevForce === undefined) delete process.env.MMCL_FORCE_MOCK;
      else process.env.MMCL_FORCE_MOCK = prevForce;
    }
  }
}

// ---- CLI ----
function parseArgs(argv: string[]): EvalM5Options & { help: boolean } {
  const o: EvalM5Options & { help: boolean } = { help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--provider") o.provider = val() as ReplayProvider;
    else if (a === "--slot") {
      const v = val();
      const eq = v.indexOf("=");
      if (eq <= 0) throw new Error(`--slot needs <name>=<provider>:<model>, got "${v}"`);
      o.slots = { ...o.slots, [v.slice(0, eq)]: v.slice(eq + 1) };
    } else if (a === "--mock") o.mock = true;
    else if (a === "--out") o.outDir = resolve(val());
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const o = parseArgs(process.argv.slice(2));
    if (o.help) {
      console.log("npm run eval:m5 -- [--provider mock|openrouter|claude-cli|opencode-go|mixed] [--slot name=provider:model ...] [--mock] [--out dir]");
    } else {
      const s = await runScenarioE({ ...o, log: (l) => console.log(l) });
      console.table([s.naive, s.m5].map((t) => ({
        strategy: t.strategy, "main turns": t.main_turns, cheap: t.cheap_calls, calls: t.total_calls, input: t.input_tokens, output: t.output_tokens,
        "re-reads": t.reread_per_written, "est$": t.est_cost_usd, "actual$": t.actual_cost_usd, "latency ms": t.total_latency_ms,
      })));
      const t = s.triage;
      console.log(`Opus turns saved ${s.comparison.opus_turns_saved} · cost savings ${s.comparison.cost_savings_pct}% · input-token savings ${s.comparison.input_token_savings_pct}%`);
      console.log(`Triage: dropped ${t.dropped_unchanged}, routine ${t.routine_handled}, escalated ${t.escalations_total}/${t.expected_escalations} expected · recall ${t.escalation_recall} · FN ${t.false_negatives} · FP ${t.false_positives} · fail-open ${t.fail_open_count}`);
      console.log(`Artifact lookups: naive ${s.artifact_lookups.accuracy_naive} · m5 ${s.artifact_lookups.accuracy_m5}`);
      console.log(`Wrote ${resolve(o.outDir ?? replaysDir(), M5_FILE)}`);
    }
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
