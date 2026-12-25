// Replay runner (SPEC section 9). Headless: used by the CLI (`npm run replay`), the scoreboard API and tests.
//   npm run replay -- --scenario A --modes 0,1,2,3 [--forced-delegation] [--cache cold|warm|post_ttl] [--mock]
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SLOT_NAMES, effectiveModel, isProviderName, loadConfig, parseSlotSpecs, replaysDir } from "./config.js";
import { HttpError, setCacheStateLabel } from "./common.js";
import { GRADER, gradeScenario, type Replies } from "./grading.js";
import { SCENARIOS, scenarioIds } from "./scenarios.js";
import { createSession, deleteSession, loadSession, logEvent, readEvents, readRawJsonl } from "./sessions.js";
import { computeTotals } from "./totals.js";
import { runTurn } from "./turns.js";
import { isMockFastMode, resetMockCache, setMockCacheMode, setMockFastMode } from "./providers/mock.js";
import type {
  CacheState, CallEvent, CheckpointResult, ReplayMode, ReplayModeSummary, ReplayRunRequest, ReplayScenarioSummary,
  ProviderName, ReplayProvider, Scenario, SlotName, TraceEvent, TurnSummaryEvent,
} from "../shared/types.js";

export interface ReplayOptions {
  scenario: Scenario["id"] | "all";
  modes: string[];
  forcedDelegation?: boolean;
  cache?: CacheState;
  mock?: boolean;
  /** Force every slot onto this provider for the run (MMCL_FORCE_PROVIDER). Ignored when mock is set. */
  provider?: ReplayProvider;
  /** Per-slot overrides "provider:model" (MMCL_SLOT_OVERRIDES). Beat `provider`; MMCL_FORCE_MOCK / mock beat both. */
  slots?: Partial<Record<SlotName, string>>;
  /** Output root (default: data/replays, or REPLAYS_DIR). */
  outDir?: string;
  log?: (line: string) => void;
}

export const PROVIDER_HELP = "mock, openrouter, claude-cli, opencode-go or mixed";
export const validProvider = (p: unknown) => p === "mixed" || isProviderName(p);
const MODE_ORDER: ReplayMode[] = ["0", "1", "1-forced", "2", "3"];
export const CACHE_STATES: CacheState[] = ["cold", "warm", "post_ttl"];

/**
 * Reference per-million-token rates (in / cached in / out) used for est_cost_usd. They apply when the slot's
 * config/models.json prices are null; they let mock runs (actual cost $0) still be compared on cost.
 */
export const REFERENCE_RATES: Record<SlotName, { in: number; cachedIn: number; out: number }> = {
  main: { in: 3, cachedIn: 0.3, out: 15 },
  specialist: { in: 2, cachedIn: 0.5, out: 8 },
  cheap: { in: 0.15, cachedIn: 0.0375, out: 0.6 },
};

/** Normalize --modes (+ --forced-delegation) into the list of runs, in scoreboard order. */
export function resolveModes(modes: string[], forced: boolean): ReplayMode[] {
  const set = new Set<ReplayMode>();
  for (const raw of modes) {
    const m = raw.trim().toLowerCase();
    if (m === "1f" || m === "1-forced" || m === "1_forced") set.add("1-forced");
    else if (m === "0" || m === "1" || m === "2" || m === "3") set.add(m);
    else throw new HttpError(400, `bad mode "${raw}" (use 0, 1, 1-forced, 2, 3)`);
  }
  if (forced && set.has("1")) {
    // Alone, Mode 1 + --forced-delegation means Mode 1-forced; next to other modes both variants run.
    const others = [...set].filter((m) => m !== "1" && m !== "1-forced");
    if (others.length === 0) set.delete("1");
    set.add("1-forced");
  }
  if (set.size === 0) throw new HttpError(400, "no modes given");
  return MODE_ORDER.filter((m) => set.has(m));
}

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const r1 = (n: number) => Math.round(n * 10) / 10;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Input tokens read per output token written (2 decimals); null when nothing was written. */
export const rereadPerWritten = (input: number, output: number): number | null =>
  output > 0 ? Math.round((input / output) * 100) / 100 : null;

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const v = [...values].sort((a, b) => a - b);
  return v[Math.min(v.length - 1, Math.ceil(p * v.length) - 1)]!;
}

/** Reference (cached pricing) cost of one call. Config prices win over REFERENCE_RATES when set. */
export function estCallCost(c: CallEvent): number {
  const slot = loadConfig().slots[c.slot];
  const ref = REFERENCE_RATES[c.slot];
  const pin = slot.price_in_per_m ?? ref.in;
  const pcached = slot.price_cached_in_per_m ?? ref.cachedIn;
  const pout = slot.price_out_per_m ?? ref.out;
  const uncached = Math.max(0, c.usage.input_tokens - c.usage.cached_input_tokens);
  return (uncached * pin + c.usage.cached_input_tokens * pcached + c.usage.output_tokens * pout) / 1e6;
}

type Partial_ = Omit<
  ReplayModeSummary,
  "cost_vs_mode0_pct" | "est_cost_vs_mode0_pct" | "input_tokens_vs_mode0_pct" | "checkpoints_passed" | "checkpoints_total" |
  "cost_per_passed_checkpoint" | "est_cost_per_passed_checkpoint"
>;

/** Totals for one run, counting EVERY call (responder, orchestrator, specialist, retries, extractor, summarizer). */
export function metricsFromEvents(events: TraceEvent[]): Pick<
  Partial_,
  | "visible_turns" | "total_calls" | "calls_per_visible_turn" | "input_tokens" | "cached_input_tokens" | "output_tokens"
  | "reread_per_written" | "cached_pct" | "median_latency_ms" | "p90_latency_ms" | "total_cost_usd" | "est_cost_usd" | "delegation_rate"
> {
  const t = computeTotals(events);
  const wall = new Map<number, number>(); // visible turn -> summed latency of every hop
  let est = 0;
  for (const e of events) {
    if (e.event !== "call") continue;
    wall.set(e.turn, (wall.get(e.turn) ?? 0) + e.latency_ms);
    est += estCallCost(e);
  }
  const summaries = events.filter((e): e is TurnSummaryEvent => e.event === "turn_summary");
  const m1 = summaries.filter((e) => e.delegated !== undefined);
  const lat = summaries.map((e) => wall.get(e.turn) ?? 0);
  return {
    visible_turns: t.visible_turns,
    total_calls: t.calls,
    calls_per_visible_turn: t.calls_per_visible_turn,
    input_tokens: t.input_tokens,
    cached_input_tokens: t.cached_input_tokens,
    output_tokens: t.output_tokens,
    reread_per_written: rereadPerWritten(t.input_tokens, t.output_tokens),
    cached_pct: t.cached_pct,
    median_latency_ms: Math.round(percentile(lat, 0.5)),
    p90_latency_ms: Math.round(percentile(lat, 0.9)),
    total_cost_usd: r6(t.cost_usd ?? 0),
    est_cost_usd: r6(est),
    delegation_rate: m1.length ? r3(m1.filter((e) => e.delegated).length / m1.length) : null,
  };
}

interface ModeRun {
  summary: Partial_;
  checkpoints: CheckpointResult[];
}

/** Run one scenario in one mode: fresh session, scripted turns in order, trace copied to outDir. */
async function runMode(sc: Scenario, mode: ReplayMode, o: Required<Pick<ReplayOptions, "cache" | "mock">> & { dir: string; log: (l: string) => void }): Promise<ModeRun> {
  resetMockCache(); // every mode starts from a cold cache (SCENARIOS.md fairness notes)
  setMockCacheMode(o.cache);
  setCacheStateLabel(o.cache === "cold" ? "cold" : null);
  const forced = mode === "1-forced";
  const s0 = createSession(mode === "1-forced" ? 1 : (Number(mode) as 0 | 1 | 2 | 3), sc.id, sc.attachments, forced, `Replay ${sc.id} · mode ${mode}`);
  const replies: Replies = {};
  try {
    const turns = sc.turns;
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i]!;
      const s = loadSession(s0.id)!;
      if (t.idle) {
        if (o.cache !== "post_ttl") continue; // gap only matters when the run is labelled post_ttl
        const next = turns.slice(i + 1).find((x) => !x.idle);
        const slot = next?.slot ?? null;
        const ttl = loadConfig().slots[slot ?? "main"].cache_ttl_s;
        const t0 = Date.now();
        if (o.mock) resetMockCache(); // the TTL "expired": the provider forgets every prefix
        else await sleep((ttl + 1) * 1000); // real providers: genuinely wait past the TTL
        logEvent({
          session: s.id,
          event: "idle_gap",
          turn: s.transcript.filter((x) => x.role === "user").length,
          marker: t.n,
          slot,
          cache_ttl_s: ttl,
          simulated: o.mock,
          waited_ms: Date.now() - t0,
          cache_state: "post_ttl",
        });
        setCacheStateLabel("post_ttl");
        continue;
      }
      const res = await runTurn(s, { text: t.text, slot: t.slot ?? "main", attachments: t.attachments ?? [] });
      replies[t.n] = res.reply.text;
      if (t.n % 10 === 0 || i === turns.length - 1) o.log(`  ${sc.id}/${mode}: turn ${t.n}/${turns[turns.length - 1]!.n}`);
    }
    mkdirSync(resolve(o.dir, sc.id), { recursive: true });
    const traceRel = `${sc.id}/${mode}.jsonl`;
    writeFileSync(resolve(o.dir, traceRel), readRawJsonl(s0.id) ?? "");
    const cfg = loadConfig();
    const models = Object.fromEntries(SLOT_NAMES.map((n) => [n, effectiveModel(cfg.slots[n])])) as Record<SlotName, string>;
    return {
      summary: {
        mode,
        scenario: sc.id,
        cache_state: o.cache,
        mock: o.mock,
        run_at: new Date().toISOString(),
        models,
        providers: Object.fromEntries(SLOT_NAMES.map((n) => [n, cfg.slots[n].provider])) as Record<SlotName, ProviderName>,
        trace_file: traceRel,
        ...metricsFromEvents(readEvents(s0.id)),
      },
      checkpoints: gradeScenario(sc.id, replies),
    };
  } finally {
    deleteSession(s0.id);
  }
}

const CSV_COLS: (keyof ReplayModeSummary)[] = [
  "scenario", "mode", "cache_state", "mock", "run_at", "visible_turns", "total_calls", "calls_per_visible_turn",
  "input_tokens", "cached_input_tokens", "output_tokens", "reread_per_written", "cached_pct", "median_latency_ms", "p90_latency_ms",
  "total_cost_usd", "est_cost_usd", "cost_vs_mode0_pct", "est_cost_vs_mode0_pct", "input_tokens_vs_mode0_pct",
  "delegation_rate", "checkpoints_passed", "checkpoints_total", "cost_per_passed_checkpoint", "est_cost_per_passed_checkpoint",
];
export const toCsv = (rows: ReplayModeSummary[]) =>
  [CSV_COLS.join(","), ...rows.map((r) => CSV_COLS.map((c) => (r[c] === null || r[c] === undefined ? "" : String(r[c]))).join(","))].join("\n") + "\n";

const pct = (v: number, base: number | undefined) => (base && base > 0 ? r1((v / base) * 100) : null);

/** Fill the "vs Mode 0" and per-checkpoint fields once every mode of the scenario is known. */
function finalize(partials: Partial_[], scores: Record<string, CheckpointResult[]>): ReplayModeSummary[] {
  const base = partials.find((p) => p.mode === "0");
  const useActual = (base?.total_cost_usd ?? 0) > 0;
  return partials.map((p) => {
    const cps = scores[p.mode] ?? [];
    const passed = cps.filter((c) => c.passed).length;
    const costNow = useActual ? p.total_cost_usd : p.est_cost_usd;
    return {
      ...p,
      cost_vs_mode0_pct: base ? pct(costNow, useActual ? base.total_cost_usd : base.est_cost_usd) : null,
      est_cost_vs_mode0_pct: base ? pct(p.est_cost_usd, base.est_cost_usd) : null,
      input_tokens_vs_mode0_pct: base ? pct(p.input_tokens, base.input_tokens) : null,
      checkpoints_passed: passed,
      checkpoints_total: cps.length,
      cost_per_passed_checkpoint: passed > 0 ? r6(p.total_cost_usd / passed) : null,
      est_cost_per_passed_checkpoint: passed > 0 ? r6(p.est_cost_usd / passed) : null,
    };
  });
}

function readJson<T>(path: string): T | null {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null;
  } catch {
    return null;
  }
}

interface ScoresFile {
  scenario: Scenario["id"];
  grader: string;
  note: string;
  cache_state: CacheState;
  mock: boolean;
  run_at: string;
  modes: Record<string, { passed: number; total: number; checkpoints: CheckpointResult[] }>;
}

/** Serialize replays: they steer process-wide mock state (cache, fast mode, cache label). */
let chain: Promise<unknown> = Promise.resolve();

/** Replays queued or running. While > 0 the process-wide provider overrides may be in effect. */
let activeReplays = 0;
/**
 * True from the moment a replay is requested until it settles. The HTTP API uses it to keep live-session
 * requests (which would silently pick up the replay's forced provider / mock) and a second replay out.
 */
export const isReplayRunning = (): boolean => activeReplays > 0;

export function runReplay(opts: ReplayOptions): Promise<ReplayScenarioSummary[]> {
  activeReplays++;
  const run = chain.then(() => runReplayNow(opts)).finally(() => {
    activeReplays--;
  });
  chain = run.catch(() => undefined);
  return run;
}

async function runReplayNow(opts: ReplayOptions): Promise<ReplayScenarioSummary[]> {
  const cache = opts.cache ?? "warm";
  if (!CACHE_STATES.includes(cache)) throw new HttpError(400, `bad cache "${String(cache)}"`);
  if (opts.provider !== undefined && !validProvider(opts.provider)) throw new HttpError(400, `bad provider "${String(opts.provider)}" (${PROVIDER_HELP})`);
  const overrides = slotOverrides(opts.slots);
  const mock = opts.mock ?? opts.provider === "mock";
  const modes = resolveModes(opts.modes, opts.forcedDelegation ?? false);
  const ids = opts.scenario === "all" ? scenarioIds : [opts.scenario];
  for (const id of ids) if (!SCENARIOS[id]) throw new HttpError(400, `bad scenario "${String(id)}" (A, B, C, D or all)`);
  const dir = opts.outDir ?? replaysDir();
  const log = opts.log ?? (() => {});

  const prevFast = isMockFastMode();
  const prevForce = process.env.MMCL_FORCE_MOCK;
  const prevProvider = process.env.MMCL_FORCE_PROVIDER;
  const prevSlots = process.env.MMCL_SLOT_OVERRIDES;
  // "mixed" = no forcing; an inherited MMCL_FORCE_PROVIDER must not leak into the run either.
  if (!mock && opts.provider) {
    if (opts.provider === "mixed") delete process.env.MMCL_FORCE_PROVIDER;
    else process.env.MMCL_FORCE_PROVIDER = opts.provider;
  }
  if (overrides) process.env.MMCL_SLOT_OVERRIDES = JSON.stringify(overrides);
  if (mock) {
    process.env.MMCL_FORCE_MOCK = "1";
    setMockFastMode(true);
  }
  try {
    const cfg = loadConfig();
    log(`Effective provider/models: ${SLOT_NAMES.map((n) => `${n}=${cfg.slots[n].provider}:${effectiveModel(cfg.slots[n])}`).join(" ")}`);
    for (const id of ids) {
      const sc = SCENARIOS[id];
      log(`Scenario ${id} · ${sc.title} · modes ${modes.join(",")} · cache ${cache}${mock ? " · mock" : ""}`);
      const runs: ModeRun[] = [];
      for (const mode of modes) runs.push(await runMode(sc, mode, { cache, mock, dir, log }));

      // Carry over earlier modes of this scenario that are comparable (same cache state and mock flag).
      const sdir = resolve(dir, id);
      const prev = readJson<ReplayScenarioSummary>(resolve(sdir, "summary.json"));
      const prevScores = readJson<ScoresFile>(resolve(sdir, "scores.json"));
      const carried = (prev?.modes ?? []).filter((m) => !modes.includes(m.mode) && m.cache_state === cache && m.mock === mock);
      const scoreMap: ScoresFile["modes"] = {};
      for (const m of carried) if (prevScores?.modes[m.mode]) scoreMap[m.mode] = prevScores.modes[m.mode]!;
      for (const r of runs) {
        const passed = r.checkpoints.filter((c) => c.passed).length;
        scoreMap[r.summary.mode] = { passed, total: r.checkpoints.length, checkpoints: r.checkpoints };
      }
      const partials = [...carried.map((m) => m as Partial_), ...runs.map((r) => r.summary)].sort(
        (a, b) => MODE_ORDER.indexOf(a.mode) - MODE_ORDER.indexOf(b.mode),
      );
      const rows = finalize(partials, Object.fromEntries(Object.entries(scoreMap).map(([k, v]) => [k, v.checkpoints])));
      const summary: ReplayScenarioSummary = {
        scenario: id,
        title: sc.title,
        cache_state: cache,
        mock,
        run_at: new Date().toISOString(),
        modes: rows,
      };
      const scores: ScoresFile = {
        scenario: id,
        grader: GRADER,
        note: mock
          ? "Mock run: canned replies verify plumbing only; checkpoint results are NOT a fidelity measure."
          : "Keyword heuristics, a first-pass score; review the traces for real fidelity.",
        cache_state: cache,
        mock,
        run_at: summary.run_at,
        modes: scoreMap,
      };
      mkdirSync(sdir, { recursive: true });
      writeFileSync(resolve(sdir, "summary.json"), JSON.stringify(summary, null, 2));
      writeFileSync(resolve(sdir, "summary.csv"), toCsv(rows));
      writeFileSync(resolve(sdir, "scores.json"), JSON.stringify(scores, null, 2));
    }
  } finally {
    if (prevProvider === undefined) delete process.env.MMCL_FORCE_PROVIDER;
    else process.env.MMCL_FORCE_PROVIDER = prevProvider;
    if (prevSlots === undefined) delete process.env.MMCL_SLOT_OVERRIDES;
    else process.env.MMCL_SLOT_OVERRIDES = prevSlots;
    setCacheStateLabel(null);
    setMockCacheMode("warm");
    setMockFastMode(prevFast);
    if (mock) {
      if (prevForce === undefined) delete process.env.MMCL_FORCE_MOCK;
      else process.env.MMCL_FORCE_MOCK = prevForce;
    }
  }
  return readReplaySummaries(dir).filter((s) => ids.includes(s.scenario));
}

export function slotOverrides(slots: ReplayOptions["slots"]) {
  if (!slots || Object.keys(slots).length === 0) return undefined;
  try {
    return parseSlotSpecs(slots);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
}

/** All stored scenario summaries, sorted A, B, C, D. */
export function readReplaySummaries(dir: string = replaysDir()): ReplayScenarioSummary[] {
  return scenarioIds
    .map((id) => readJson<ReplayScenarioSummary>(resolve(dir, id, "summary.json")))
    .filter((s): s is ReplayScenarioSummary => s !== null);
}

export const readReplaySummary = (id: string, dir: string = replaysDir()) =>
  readReplaySummaries(dir).find((s) => s.scenario === id) ?? null;

/** Request body of POST /api/replays/run -> ReplayOptions (with the documented defaults). */
export function optionsFromRequest(body: ReplayRunRequest): ReplayOptions {
  const scenario = body.scenario ?? "A";
  if (scenario !== "all" && !SCENARIOS[scenario]) throw new HttpError(400, "scenario must be A, B, C, D or all");
  if (body.modes !== undefined && (!Array.isArray(body.modes) || body.modes.some((m) => typeof m !== "string")))
    throw new HttpError(400, "modes must be an array of strings");
  if (body.cache !== undefined && !CACHE_STATES.includes(body.cache)) throw new HttpError(400, "cache must be cold, warm or post_ttl");
  for (const k of ["forced_delegation", "mock"] as const)
    if (body[k] !== undefined && typeof body[k] !== "boolean") throw new HttpError(400, `${k} must be a boolean`);
  const modes = body.modes ?? ["0", "1", "2", "3"];
  resolveModes(modes, body.forced_delegation ?? true); // validate early
  if (body.provider !== undefined && !validProvider(body.provider)) throw new HttpError(400, `provider must be ${PROVIDER_HELP}`);
  if (body.slots !== undefined && (body.slots === null || typeof body.slots !== "object" || Array.isArray(body.slots)))
    throw new HttpError(400, "slots must be an object of slot -> provider:model");
  slotOverrides(body.slots); // validate early
  const hasSlots = Object.keys(body.slots ?? {}).length > 0;
  return {
    scenario, modes, forcedDelegation: body.forced_delegation ?? true, cache: body.cache ?? "warm",
    mock: body.mock ?? ((body.provider === undefined && !hasSlots) || body.provider === "mock"),
    ...(body.provider ? { provider: body.provider } : {}),
    ...(hasSlots ? { slots: body.slots } : {}),
  };
}

// ---- CLI ----
function parseArgs(argv: string[]): ReplayOptions & { help: boolean } {
  const o: ReplayOptions & { help: boolean } = { scenario: "A", modes: ["0", "1", "2", "3"], help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--scenario") o.scenario = val().toUpperCase() as ReplayOptions["scenario"];
    else if (a === "--modes") o.modes = val().split(",").filter(Boolean);
    else if (a === "--forced-delegation") o.forcedDelegation = true;
    else if (a === "--cache") o.cache = val() as CacheState;
    else if (a === "--mock") o.mock = true;
    else if (a === "--provider") o.provider = val() as ReplayProvider;
    else if (a === "--slot") {
      const v = val();
      const eq = v.indexOf("=");
      if (eq <= 0) throw new Error(`--slot needs <name>=<provider>:<model>, got "${v}"`);
      o.slots = { ...o.slots, [v.slice(0, eq)]: v.slice(eq + 1) };
    }
    else if (a === "--claude-sub") o.provider = "claude-cli";
    else if (a === "--out") o.outDir = resolve(val());
    else if (a === "--help" || a === "-h") o.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (o.scenario.toString().toLowerCase() === "all") o.scenario = "all";
  return o;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const o = parseArgs(process.argv.slice(2));
    if (o.help) {
      console.log("npm run replay -- --scenario A|B|C|D|all --modes 0,1,2,3 [--forced-delegation] [--cache cold|warm|post_ttl] [--mock] [--provider mock|openrouter|claude-cli|opencode-go|mixed | --claude-sub] [--slot name=provider:model ...] [--out dir]");
    } else {
      const out = await runReplay({ ...o, log: (l) => console.log(l) });
      for (const s of out) {
        console.log(`\nScenario ${s.scenario} (${s.cache_state}${s.mock ? ", mock" : ""})`);
        console.table(
          s.modes.map((m) => ({
            mode: m.mode, calls: m.total_calls, "calls/turn": m.calls_per_visible_turn, input: m.input_tokens, "cached%": m.cached_pct, "re-reads": m.reread_per_written,
            "cost$": m.total_cost_usd, "est$": m.est_cost_usd, "vs M0 %": m.cost_vs_mode0_pct, "deleg": m.delegation_rate,
            cps: `${m.checkpoints_passed}/${m.checkpoints_total}`,
          })),
        );
      }
      console.log(`Wrote ${o.outDir ?? replaysDir()}`);
    }
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
