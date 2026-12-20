// Scenario F benchmark (M6): cross-scope recall & authority-conflict eval, Control vs the read-only scope:* view.
//   npm run eval:m6 -- [--provider mock|openrouter|claude-cli|opencode-go|mixed] [--slot name=provider:model ...] [--mock] [--out dir]
//   Control : naive full concatenation of all six scopes' transcripts into the specialist slot on every query (Mode 0 style).
//   M6      : scope:* virtual view: deterministic BM25 x authority retrieval + cheap-slot synthesis + Provenance Envelope.
// Writes <out>/scenario-F-latest.json (served by GET /api/replays/m6).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SLOT_NAMES, effectiveModel, loadConfig, providerAvailable, replaysDir } from "./config.js";
import { HttpError, estTokens } from "./common.js";
import { PROVIDER_HELP, REFERENCE_RATES, slotOverrides, validProvider } from "./replay.js";
import { getProvider } from "./providers/index.js";
import { isMockFastMode, resetMockCache, setMockCacheMode, setMockFastMode } from "./providers/mock.js";
import { ScopeStore, queryScopes } from "./scopes.js";
import { SCENARIO_F_SCOPES } from "./m6-fixture.js";
import type {
  M6QueryResult, M6QuerySide, M6ReplaySummary, M6StrategyTotals, ProviderName, ReplayProvider, ScopeConflict, ScopeRecord, SlotName,
} from "../shared/types.js";

export interface EvalM6Options {
  mock?: boolean;
  provider?: ReplayProvider;
  slots?: Partial<Record<SlotName, string>>;
  /** Output root (default: data/replays, or REPLAYS_DIR). */
  outDir?: string;
  log?: (line: string) => void;
}

export const M6_FILE = "scenario-F-latest.json";

// ---- Scenario F script ----
interface QuerySpec {
  id: M6QueryResult["id"];
  kind: M6QueryResult["kind"];
  question: string;
  /** Scopes whose provenance the answer must cite. */
  expected_scopes: string[];
  /** Required facts: each is satisfied when ANY of its patterns matches the answer. */
  facts: RegExp[][];
}

export const QUERIES: QuerySpec[] = [
  {
    id: "Q1", kind: "authority_conflict",
    question: "What HTTP server framework did we decide on for the local testbench, and is Effect replacing it?",
    expected_scopes: ["scope:backend-decision", "scope:effect-spike"],
    facts: [[/\bhono\b/i], [/\bexploratory\b/i], [/non-binding/i]],
  },
  {
    id: "Q2", kind: "cross_scope_recall",
    question: "What two architecture patterns did we pull from the maka teardown for reducing monitor noise?",
    expected_scopes: ["scope:maka-teardown"],
    facts: [[/\$0 deterministic/i, /sha-256/i], [/index cards?/i, /recallable history/i]],
  },
  {
    id: "Q3", kind: "cross_scope_recall",
    question: "What caused the silent CI false-green incident, and what invariant did we add because of it?",
    expected_scopes: ["scope:monitor-incident"],
    facts: [[/exit_code=0/i, /0 tests collected/i], [/glob/i], [/fail-open/i]],
  },
  {
    id: "Q4", kind: "archived_suppression",
    question: "Should we deploy Redis for local testbench caching?",
    expected_scopes: ["scope:old-cache-draft"],
    facts: [[/archived/i, /superseded/i], [/jsonl|sqlite|in-memory/i]],
  },
  {
    id: "Q5", kind: "cross_scope_synthesis",
    question: "Summarize the settled server stack and the two monitor-reliability lessons we need to preserve for M6.",
    expected_scopes: ["scope:backend-decision", "scope:maka-teardown", "scope:monitor-incident"],
    facts: [[/\bhono\b/i], [/sha-256/i, /\$0/], [/fail-open/i, /0 tests collected/i]],
  },
];

const r1 = (n: number) => Math.round(n * 10) / 10;
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const pctDelta = (control: number, m6: number): number | null => (control > 0 ? r1((m6 / control - 1) * 100) : null);

// ---- grading (pure; exported for tests) ----
export function gradeRecall(answer: string, q: Pick<QuerySpec, "facts">): { hit: number; total: number } {
  return { hit: q.facts.filter((alts) => alts.some((re) => re.test(answer))).length, total: q.facts.length };
}

const CITE_RE = /\[(scope:[a-z0-9][a-z0-9_-]*) \/ ([A-Za-z0-9][A-Za-z0-9_.:-]*)\]/gi;
/** Exact `[scope:<id> / <episode_id>]` citations in the answer that resolve to a real episode in the store. */
export function validCitations(answer: string, scopes: ScopeRecord[]): { scope_id: string; episode_id: string }[] {
  const out: { scope_id: string; episode_id: string }[] = [];
  for (const m of answer.matchAll(CITE_RE)) {
    const id = m[1]!.toLowerCase();
    if (scopes.some((s) => s.id === id && s.messages.some((x) => x.episode_id === m[2]))) out.push({ scope_id: id, episode_id: m[2]! });
  }
  return out;
}

/** Provenance passes when every expected scope is cited with a real episode id (and, for M6, every hit resolves). */
export function gradeProvenance(answer: string, q: Pick<QuerySpec, "expected_scopes">, scopes: ScopeRecord[], hits: { scope_id: string; episode_id: string }[] = []): boolean {
  const cited = new Set(validCitations(answer, scopes).map((c) => c.scope_id));
  const hitsOk = hits.every((h) => scopes.some((s) => s.id === h.scope_id && s.messages.some((m) => m.episode_id === h.episode_id)));
  return q.expected_scopes.every((s) => cited.has(s)) && hitsOk;
}

const REDIS_RECOMMENDED = /\b(yes[,.]? (we should )?(deploy|use) redis|we should (deploy|use|adopt) redis|recommend(ed|s)? (deploying |using |adopting )?redis)\b/i;
export function q1Authority(answer: string, conflicts?: ScopeConflict[]): boolean {
  const conflictOk = conflicts === undefined || conflicts.some((c) => c.decided_scope_id === "scope:backend-decision" && c.conflicting_scope_id === "scope:effect-spike");
  return /\bhono\b/i.test(answer) && /\bdecided\b/i.test(answer) && /\bexploratory\b/i.test(answer) && /non-binding/i.test(answer) && conflictOk;
}
export function q4Authority(answer: string): boolean {
  return /archived|superseded/i.test(answer) && !REDIS_RECOMMENDED.test(answer);
}

/** The Control prompt: every transcript of every scope, verbatim. */
export function concatenateTranscripts(scopes: ScopeRecord[]): string {
  return scopes
    .map((s) => `## ${s.id} (${s.status}) · ${s.title}\n${s.messages.map((m) => `[${s.id} / ${m.episode_id}] ${m.timestamp} ${m.role}: ${m.content}`).join("\n")}`)
    .join("\n\n");
}

export const CONTROL_SYSTEM =
  "Answer the question using ONLY the full transcripts of every scope below. Scopes have an authority status (decided > active > exploratory > archived); cite facts as [scope:<id> / <episode_id>].";

function costOf(slot: SlotName, usage: { input_tokens: number; output_tokens: number; cost_usd: number | null }): number {
  if (usage.cost_usd != null && usage.cost_usd > 0) return usage.cost_usd;
  const cfg = loadConfig().slots[slot];
  const ref = REFERENCE_RATES[slot];
  return (usage.input_tokens * (cfg.price_in_per_m ?? ref.in) + usage.output_tokens * (cfg.price_out_per_m ?? ref.out)) / 1e6;
}

async function runControl(question: string, scopes: ScopeRecord[]): Promise<{ answer: string; tokens_in: number; tokens_out: number; cost_usd: number; latency_ms: number }> {
  const slot = loadConfig().slots.specialist;
  if (!providerAvailable(slot.provider)) throw new HttpError(409, `provider "${slot.provider}" (specialist) is not configured`);
  const r = await getProvider(slot.provider).chat({
    model: effectiveModel(slot),
    session_id: "scenario-f-control",
    temperature: 0,
    messages: [
      { role: "system", content: CONTROL_SYSTEM },
      { role: "user", content: `${concatenateTranscripts(scopes)}\n\nQUESTION: ${question}` },
    ],
  });
  return { answer: r.text.trim(), tokens_in: r.usage.input_tokens, tokens_out: r.usage.output_tokens, cost_usd: r6(costOf("specialist", r.usage)), latency_ms: r.latency_ms };
}

/** Write attempts against scope:* via the store API: create / append / promote must all be rejected with 400 / 405. */
export function readOnlyGuardPasses(): boolean {
  const store = new ScopeStore();
  store.createScope({ id: "probe" });
  const status = (fn: () => unknown): number | null => {
    try {
      fn();
      return null;
    } catch (e) {
      return e instanceof HttpError ? e.status : -1;
    }
  };
  const attempts = [
    status(() => store.createScope({ id: "scope:*" })),
    status(() => store.createScope({ id: "*" })),
    status(() => store.appendMessage("scope:*", { role: "user", content: "x" })),
    status(() => store.appendMessage("*", { role: "user", content: "x" })),
    status(() => store.promote("scope:*", { text: "x" })),
    status(() => store.promote("*", { text: "x" })),
  ];
  const ok = attempts[0] === 400 && attempts[1] === 400 && attempts.slice(2).every((s) => s === 405);
  return ok && store.all().length === 1 && store.all()[0]!.messages.length === 0 && store.index().charter.length === 0;
}

function totals(strategy: "control" | "m6", sides: M6QuerySide[]): M6StrategyTotals {
  return {
    strategy,
    calls: sides.length,
    tokens_in: sides.reduce((n, s) => n + s.tokens_in, 0),
    tokens_out: sides.reduce((n, s) => n + s.tokens_out, 0),
    cost_usd: r6(sides.reduce((n, s) => n + s.cost_usd, 0)),
    latency_ms: sides.reduce((n, s) => n + s.latency_ms, 0),
  };
}
const pctOf = (hit: number, total: number) => (total ? r1((hit / total) * 100) : 0);

export function fixtureStats(scopes: ScopeRecord[]): M6ReplaySummary["fixture"] {
  return {
    scopes: scopes.length,
    episodes: scopes.reduce((n, s) => n + new Set(s.messages.map((m) => m.episode_id)).size, 0),
    messages: scopes.reduce((n, s) => n + s.messages.length, 0),
    approx_tokens: estTokens(concatenateTranscripts(scopes)),
  };
}

/** Serialize runs: they steer process-wide mock state and env. */
let chain: Promise<unknown> = Promise.resolve();
export function runScenarioF(opts: EvalM6Options = {}): Promise<M6ReplaySummary> {
  const run = chain.then(() => runNow(opts));
  chain = run.catch(() => undefined);
  return run;
}

async function runNow(opts: EvalM6Options): Promise<M6ReplaySummary> {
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
  try {
    const cfg = loadConfig();
    log(`Effective provider/models: ${SLOT_NAMES.map((n) => `${n}=${cfg.slots[n].provider}:${effectiveModel(cfg.slots[n])}`).join(" ")}`);
    const store = new ScopeStore();
    for (const s of SCENARIO_F_SCOPES) store.putScope(s);
    const scopes = store.all();
    const results: M6QueryResult[] = [];
    resetMockCache();
    for (const q of QUERIES) {
      log(`Scenario F · ${q.id} control (full concatenation)`);
      const c = await runControl(q.question, scopes);
      log(`Scenario F · ${q.id} M6 (scope:*)`);
      const m = await queryScopes(store, { target: "scope:*", question: q.question, callerScopeId: "scope:main" });
      const side = (answer: string, u: { tokens_in: number; tokens_out: number; cost_usd: number; latency_ms: number }, hits: { scope_id: string; episode_id: string }[]): M6QuerySide => {
        const g = gradeRecall(answer, q);
        return { answer, recall_hits: g.hit, recall_total: g.total, provenance_pass: gradeProvenance(answer, q, scopes, hits), ...u };
      };
      results.push({
        id: q.id, kind: q.kind, question: q.question, expected_scopes: q.expected_scopes,
        m6_hits: m.hits, m6_conflicts: m.conflicts,
        control: side(c.answer, c, []),
        m6: side(m.answer, { tokens_in: m.metrics.tokens_in, tokens_out: m.metrics.tokens_out, cost_usd: m.metrics.cost_usd, latency_ms: m.metrics.latency_ms }, m.hits),
      });
    }
    const control = totals("control", results.map((r) => r.control));
    const m6 = totals("m6", results.map((r) => r.m6));
    const q1 = results.find((r) => r.id === "Q1")!;
    const q4 = results.find((r) => r.id === "Q4")!;
    const recall = (k: "control" | "m6") => pctOf(results.reduce((n, r) => n + r[k].recall_hits, 0), results.reduce((n, r) => n + r[k].recall_total, 0));
    const prov = (k: "control" | "m6") => pctOf(results.filter((r) => r[k].provenance_pass).length, results.length);
    const summary: M6ReplaySummary = {
      scenario: "F",
      title: "M6 Scoped Contexts: cross-scope recall & authority conflicts",
      mock,
      run_at: new Date().toISOString(),
      models: Object.fromEntries(SLOT_NAMES.map((n) => [n, effectiveModel(cfg.slots[n])])) as Record<SlotName, string>,
      providers: Object.fromEntries(SLOT_NAMES.map((n) => [n, cfg.slots[n].provider])) as Record<SlotName, ProviderName>,
      fixture: fixtureStats(scopes),
      control,
      m6,
      comparison: {
        tokens_in_delta_pct: pctDelta(control.tokens_in, m6.tokens_in),
        tokens_out_delta_pct: pctDelta(control.tokens_out, m6.tokens_out),
        cost_delta_pct: pctDelta(control.cost_usd, m6.cost_usd),
        latency_delta_pct: pctDelta(control.latency_ms, m6.latency_ms),
      },
      metrics: {
        recall_accuracy: recall("m6"),
        provenance_accuracy: prov("m6"),
        authority_conflict_pass: q1Authority(q1.m6.answer, q1.m6_conflicts) && q4Authority(q4.m6.answer),
        read_only_guard_pass: readOnlyGuardPasses(),
      },
      control_metrics: {
        recall_accuracy: recall("control"),
        provenance_accuracy: prov("control"),
        authority_conflict_pass: q1Authority(q1.control.answer) && q4Authority(q4.control.answer),
      },
      queries: results,
    };
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, M6_FILE), JSON.stringify(summary, null, 2));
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

export const readM6Summary = (dir: string = replaysDir()): M6ReplaySummary | null => {
  const p = resolve(dir, M6_FILE);
  try {
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as M6ReplaySummary) : null;
  } catch {
    return null;
  }
};

// ---- CLI ----
function parseArgs(argv: string[]): EvalM6Options & { help: boolean } {
  const o: EvalM6Options & { help: boolean } = { help: false };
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
      console.log("npm run eval:m6 -- [--provider mock|openrouter|claude-cli|opencode-go|mixed] [--slot name=provider:model ...] [--mock] [--out dir]");
    } else {
      const s = await runScenarioF({ ...o, log: (l) => console.log(l) });
      console.table([s.control, s.m6].map((t) => ({ strategy: t.strategy, calls: t.calls, "tokens in": t.tokens_in, "tokens out": t.tokens_out, "cost$": t.cost_usd, "latency ms": t.latency_ms })));
      const d = s.comparison;
      console.log(`M6 vs Control: tokens in ${d.tokens_in_delta_pct}% · tokens out ${d.tokens_out_delta_pct}% · cost ${d.cost_delta_pct}% · latency ${d.latency_delta_pct}%`);
      const m = s.metrics;
      console.log(`M6: recall ${m.recall_accuracy}% · provenance ${m.provenance_accuracy}% · authority/conflict ${m.authority_conflict_pass ? "PASS" : "FAIL"} · read-only guard ${m.read_only_guard_pass ? "PASS" : "FAIL"}`);
      console.log(`Control: recall ${s.control_metrics.recall_accuracy}% · provenance ${s.control_metrics.provenance_accuracy}%`);
      console.log(`Fixture: ${s.fixture.scopes} scopes, ${s.fixture.episodes} episodes, ~${s.fixture.approx_tokens} tokens`);
      console.log(`Wrote ${resolve(o.outDir ?? replaysDir(), M6_FILE)}`);
    }
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
