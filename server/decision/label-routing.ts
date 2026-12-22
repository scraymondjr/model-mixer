// npm run decision:label [-- --resume] [--target-cheap-runs=N]: empirical ground truth for Track 1. LIVE model calls.
// Each task runs N times (default 10) on the cheap model and 2x on the strong one (a 3rd time if the two runs disagree).
// --resume keeps every stored run and only tops up what is missing; strong is never re-run once it has 2 runs.
import { createClaudeCliProvider } from "../providers/claude-cli.js";
import { getProvider } from "../providers/index.js";
import type { Provider } from "../providers/types.js";
import { REFERENCE_RATES } from "../replay.js";
import { caseHash } from "./quality.js";
import { dataFile, parseFlags, pool, readJson, runMain, writeJson } from "./runner-util.js";
import { ROUTING_CASES } from "./suite-routing.js";
import { CHEAP_MODEL, STRONG_MODEL, type RoutingCase, type RoutingLabel } from "./types.js";

export interface LabelRun { pass: boolean; reason: string; latency_ms: number; input_tokens: number; output_tokens: number; cost_usd: number; output: string }
export interface RoutingLabelEntry {
  case_hash: string;
  /** The primary rule (RELIABILITY_RULE). null: neither model is reliable enough, or neither does. */
  label: RoutingLabel | null;
  cheap: { pass_rate: number; mean_cost_usd: number; runs: LabelRun[] };
  strong: { pass_rate: number; mean_cost_usd: number; runs: LabelRun[] };
}
export interface RoutingLabelsFile {
  models: { cheap: string; strong: string };
  updated_at: string;
  reliability_rule: string;
  cases: Record<string, RoutingLabelEntry>;
}
export const labelsPath = () => dataFile("routing-labels.json");

export const TARGET_CHEAP_RUNS = 10;
/** Pre-committed: route cheap only if the risk of a silent retry is at most 20%. Not chosen for class balance. */
export const PRIMARY_CHEAP_THRESHOLD = 0.8;
export const RELIABILITY_RULE =
  "Primary rule, fixed before any Jev call: cheap if the cheap model passes >= 80% of 10 runs (<= 20% silent-retry risk); " +
  "else strong if the strong model passes >= 80% of its runs; else neither. The threshold is justified by retry risk, not class balance. " +
  "Disclosure: v1 used a post-hoc 3/3 rule over 3 cheap runs (the initial > 50% rule was tightened after seeing the labels).";

/**
 * The label under any reliability rule. A model qualifies when its pass rate is >= threshold (> threshold if `strict`).
 * `maxCheapRuns` scores only the first N cheap runs, so the 3-run v1 rules can be reproduced; strong always uses all runs.
 */
export function deriveRoutingLabel(entry: RoutingLabelEntry, opts: { threshold: number; maxCheapRuns?: number; strict?: boolean }): RoutingLabel | null {
  const ok = (runs: LabelRun[]) => {
    const rate = runs.filter((r) => r.pass).length / runs.length;
    return runs.length > 0 && (opts.strict ? rate > opts.threshold : rate >= opts.threshold);
  };
  return ok(entry.cheap.runs.slice(0, opts.maxCheapRuns)) ? "cheap" : ok(entry.strong.runs) ? "strong" : null;
}

async function attempt(p: Provider, model: string, c: RoutingCase): Promise<LabelRun> {
  const r = await p.chat({ model, messages: [{ role: "user", content: c.prompt }], max_tokens: 8192, session_id: "decision-label" });
  const ref = REFERENCE_RATES[model === STRONG_MODEL ? "main" : "cheap"];
  const u = r.usage;
  const cost = u.cost_usd ?? ((u.input_tokens - u.cached_input_tokens) * ref.in + u.cached_input_tokens * ref.cachedIn + u.output_tokens * ref.out) / 1e6;
  return { ...c.verify(r.text), latency_ms: r.latency_ms, input_tokens: u.input_tokens, output_tokens: u.output_tokens, cost_usd: cost, output: r.text };
}
const summarize = (runs: LabelRun[]) => ({
  pass_rate: runs.filter((r) => r.pass).length / runs.length,
  mean_cost_usd: runs.reduce((n, r) => n + r.cost_usd, 0) / runs.length,
  runs,
});

/**
 * Adds whatever runs `existing` is missing. Throws when any call fails: an outage must never be recorded as a wrong
 * answer, and the caller keeps the existing entry.
 */
export async function labelCase(c: RoutingCase, cheap: Provider, strong: Provider, o: { existing?: RoutingLabelEntry; targetCheapRuns?: number } = {}): Promise<RoutingLabelEntry> {
  const a: LabelRun[] = [...(o.existing?.cheap.runs ?? [])];
  while (a.length < (o.targetCheapRuns ?? TARGET_CHEAP_RUNS)) a.push(await attempt(cheap, CHEAP_MODEL, c));
  const b: LabelRun[] = [...(o.existing?.strong.runs ?? [])];
  if (b.length < 2) {
    while (b.length < 2) b.push(await attempt(strong, STRONG_MODEL, c));
    if (b[0]!.pass !== b[1]!.pass) b.push(await attempt(strong, STRONG_MODEL, c));
  }
  const entry: RoutingLabelEntry = { case_hash: caseHash(c), label: null, cheap: summarize(a), strong: summarize(b) };
  entry.label = deriveRoutingLabel(entry, { threshold: PRIMARY_CHEAP_THRESHOLD });
  return entry;
}

export async function labelRouting(o: { resume?: boolean; targetCheapRuns?: number; cheap?: Provider; strong?: Provider; cases?: RoutingCase[]; log?: (s: string) => void } = {}): Promise<{ file: RoutingLabelsFile; failed: string[] }> {
  const log = o.log ?? (() => {});
  const cheap = o.cheap ?? getProvider("opencode-go");
  const strong = o.strong ?? createClaudeCliProvider();
  const cases = o.cases ?? ROUTING_CASES;
  const target = o.targetCheapRuns ?? TARGET_CHEAP_RUNS;
  const old = o.resume ? readJson<RoutingLabelsFile>(labelsPath()) : null;
  const file: RoutingLabelsFile = { models: { cheap: CHEAP_MODEL, strong: STRONG_MODEL }, updated_at: "", reliability_rule: RELIABILITY_RULE, cases: {} };
  // Every still-valid entry goes in up front, so a failed or interrupted top-up never drops paid runs.
  for (const c of cases) {
    const e = old?.cases[c.id];
    if (e?.case_hash === caseHash(c)) file.cases[c.id] = { ...e, label: deriveRoutingLabel(e, { threshold: PRIMARY_CHEAP_THRESHOLD }) };
  }
  const todo = cases.filter((c) => {
    const e = file.cases[c.id];
    return !e || e.cheap.runs.length < target || e.strong.runs.length < 2;
  });
  log(`${cases.length - todo.length} already complete, ${todo.length} to run`);
  const save = () => {
    file.updated_at = new Date().toISOString();
    writeJson(labelsPath(), file);
  };
  if (old) save();
  const failed: string[] = [];
  await pool(todo, async (c) => {
    try {
      const e = await labelCase(c, cheap, strong, { existing: file.cases[c.id], targetCheapRuns: target });
      file.cases[c.id] = e;
      save();
      log(`${c.id}: ${e.label ?? "NEITHER"} (cheap ${e.cheap.runs.filter((r) => r.pass).length}/${e.cheap.runs.length}, strong ${e.strong.runs.filter((r) => r.pass).length}/${e.strong.runs.length}; guess was ${c.authored_hypothesis})`);
    } catch (e) {
      failed.push(c.id);
      log(`${c.id}: not labeled, ${(e as Error).message}`);
    }
  });
  return { file, failed };
}

await runMain(import.meta.url, async () => {
  const flags = parseFlags(process.argv.slice(2), ["resume", "target-cheap-runs"]);
  const target = Number(flags["target-cheap-runs"] ?? TARGET_CHEAP_RUNS);
  if (!Number.isInteger(target) || target < 1) throw new Error("--target-cheap-runs must be a positive integer");
  const { file, failed } = await labelRouting({ resume: flags.resume === true, targetCheapRuns: target, log: console.log });
  const n = (l: RoutingLabel | null, split: string) => ROUTING_CASES.filter((c) => c.split === split && file.cases[c.id]?.label === l).length;
  for (const s of ["dev", "heldout"]) console.log(`${s}: cheap ${n("cheap", s)}, strong ${n("strong", s)}, neither ${n(null, s)}`);
  console.log(`Wrote ${labelsPath()}`);
  if (failed.length) throw new Error(`${failed.length} case(s) not labeled because of call errors; rerun with --resume`);
});
