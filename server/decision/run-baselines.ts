// npm run decision:baselines [-- --track=routing|triage|scope_select] [--resume]: all baselines on dev and held-out.
// LIVE model calls for the LLM baselines. Never creates a Jev provider.
import type { Provider } from "../providers/types.js";
import { PRIMARY_CHEAP_THRESHOLD, RELIABILITY_RULE, TARGET_CHEAP_RUNS, deriveRoutingLabel, labelsPath, type RoutingLabelsFile } from "./label-routing.js";
import {
  computeFamilyBiasReport, computeNoiseFloor, computePowerAnalysis, computeRoutingMetrics, computeScopeMetrics, computeTriageMetrics, pairedComparison, sliceMetrics, wilsonCI,
} from "./metrics.js";
import {
  createCheapLlmJudgeProvider, createCurrentProdProvider, createFixedRuleProvider, createLeadSelfRouterProvider, createTrivialAlwaysStrongProvider,
  createTrivialMajorityProvider, promptFingerprint,
} from "./providers.js";
import { SUITES, caseHash, sha256, verifyFrozenHeldout, type AnyCase } from "./quality.js";
import { dataFile, parseFlags, pct, pool, readJson, runMain, showCI, writeJson } from "./runner-util.js";
import {
  CHEAP_MODEL, ROUTING_FRAMINGS, STRONG_MODEL, TRACKS, caseVersion, toRoutingInput, toScopeSelectInput, toTriageInput, type DecisionOutput, type DecisionProvider, type RoutingCase, type RoutingFraming,
  type RoutingLabel, type ScopeSelectCase, type Split, type TrackName, type TriageCase, type TriageLabel,
} from "./types.js";

type Out = DecisionOutput<RoutingLabel | TriageLabel | string[]>;
interface Saved { key: string; output: Out }
interface ResultsFile {
  updated_at: string;
  heldout_hashes: Record<string, string>;
  /** "<track>/<provider>/<repeat or framing>/<case id>" -> output. */
  outputs: Record<string, Saved>;
  report: Partial<Record<TrackName, unknown>>;
}
export const resultsPath = () => dataFile("baseline-results.json");
const LLM_REPEATS = 2;
const FAMILY_PROBE_CASES = 16;
/** [challenger, baseline], scored on held-out. delta > 0 means the challenger is better. */
const PAIRS: Record<TrackName, [string, string][]> = {
  routing: [["cheap-llm-judge", "fixed-rule"], ["lead-self-router", "fixed-rule"], ["lead-self-router", "cheap-llm-judge"]],
  triage: [["cheap-llm-judge", "fixed-rule"], ["cheap-llm-judge", "current-prod"], ["current-prod", "fixed-rule"]],
  scope_select: [["cheap-llm-judge", "fixed-rule"], ["cheap-llm-judge", "current-prod"], ["fixed-rule", "current-prod"]],
};
/** Routing label rules reported next to each other. The primary one is v2_10run_reliable80. */
export const THRESHOLD_RULES: Record<string, { threshold: number; strict?: boolean; maxCheapRuns?: number }> = {
  v1_3run_majority: { threshold: 0.5, strict: true, maxCheapRuns: 3 },
  v1_3run_allpass: { threshold: 1, maxCheapRuns: 3 },
  v2_10run_majority: { threshold: 0.5, strict: true },
  v2_10run_reliable80: { threshold: PRIMARY_CHEAP_THRESHOLD },
  v2_10run_allpass: { threshold: 1 },
};

const supports = (p: DecisionProvider, t: TrackName) => (t === "routing" ? p.routeModel : t === "triage" ? p.triageEvent : p.selectScopes) !== undefined;
/** Whether this method calls a model on this track (production scope retrieval does not). */
const usesLlm = (p: DecisionProvider, t: TrackName) => p.kind === "llm" || (p.kind === "prod" && t !== "scope_select");
function invoke(p: DecisionProvider, t: TrackName, c: AnyCase, framing?: RoutingFraming): Promise<Out> {
  if (t === "routing") return p.routeModel!(toRoutingInput(c as RoutingCase, framing));
  return t === "triage" ? p.triageEvent!(toTriageInput(c as TriageCase)) : p.selectScopes!(toScopeSelectInput(c as ScopeSelectCase));
}
const quantile = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))] ?? NaN;

export async function runBaselines(o: { track?: TrackName; resume?: boolean; cheap?: Provider; lead?: Provider; log?: (s: string) => void } = {}): Promise<ResultsFile> {
  const log = o.log ?? (() => {});
  const tracks = o.track ? [o.track] : TRACKS;
  const manifest = verifyFrozenHeldout();
  const labels = tracks.includes("routing") ? readJson<RoutingLabelsFile>(labelsPath()) : null;
  const labelOf = (c: AnyCase) => labels?.cases[c.id];
  // Truth is always re-derived from the stored runs under the primary rule, never read from the stored label.
  const primaryLabel = (c: AnyCase) => deriveRoutingLabel(labelOf(c)!, { threshold: PRIMARY_CHEAP_THRESHOLD });
  if (tracks.includes("routing")) {
    const missing = SUITES.routing.filter((c) => labelOf(c)?.case_hash !== caseHash(c));
    if (missing.length) throw new Error(`${missing.length} routing case(s) have no current empirical label; run npm run decision:label -- --resume first (or pass --track=triage or --track=scope_select)`);
    const short = SUITES.routing.filter((c) => labelOf(c)!.cheap.runs.length < TARGET_CHEAP_RUNS);
    if (short.length) throw new Error(`${short.length} routing case(s) have fewer than ${TARGET_CHEAP_RUNS} cheap runs; run npm run decision:label -- --resume first (or pass --track=triage or --track=scope_select)`);
  }
  const devRouting = SUITES.routing.filter((c) => c.split === "dev").map((c) => (labels ? primaryLabel(c) : null));
  const majority: RoutingLabel = devRouting.filter((l) => l === "cheap").length >= devRouting.filter((l) => l === "strong").length ? "cheap" : "strong";
  const providers = [
    createTrivialMajorityProvider(majority), createTrivialAlwaysStrongProvider(), createFixedRuleProvider(),
    createCurrentProdProvider({ cheap: o.cheap, lead: o.lead }), createCheapLlmJudgeProvider({ provider: o.cheap }), createLeadSelfRouterProvider({ provider: o.lead }),
  ];

  // Always start from the existing file, so a --track run keeps the other tracks; without --resume the selected tracks are redone.
  const prev = readJson<ResultsFile>(resultsPath());
  const file: ResultsFile = { updated_at: "", heldout_hashes: Object.fromEntries(TRACKS.map((t) => [t, manifest.hashes[t].heldout])), outputs: {}, report: { ...prev?.report } };
  for (const [k, v] of Object.entries(prev?.outputs ?? {})) if (o.resume || !tracks.includes(k.split("/")[0] as TrackName)) file.outputs[k] = v;
  const prompts = promptFingerprint();
  const save = () => {
    file.updated_at = new Date().toISOString();
    writeJson(resultsPath(), file);
  };

  for (const t of tracks) {
    const jobs: { id: string; key: string; run: () => Promise<Out> }[] = [];
    const cases: AnyCase[] = SUITES[t];
    const add = (p: DecisionProvider, variant: string, c: AnyCase, framing?: RoutingFraming) => {
      const id = `${t}/${p.id}/${variant}/${c.id}`;
      const key = sha256(caseHash(c) + prompts);
      const have = file.outputs[id];
      // Free methods are always recomputed (their code may have changed); errors are retried.
      if (usesLlm(p, t) && have?.key === key && !have.output.error) return;
      jobs.push({ id, key, run: () => invoke(p, t, c, framing) });
    };
    const active = providers.filter((p) => supports(p, t));
    // Production Track 1 IS the lead self-router, so its answers are shared below instead of being paid for twice.
    const runnable = active.filter((p) => !(t === "routing" && p.kind === "prod"));
    for (const p of runnable) for (let r = 1; r <= (usesLlm(p, t) ? LLM_REPEATS : 1); r++) for (const c of cases) add(p, `run${r}`, c);
    // Every second held-out case, which covers all six categories.
    const probe = cases.filter((c) => c.split === "heldout").filter((_, i) => i % 2 === 0).slice(0, FAMILY_PROBE_CASES);
    const probed = t === "routing" ? runnable.filter((p) => usesLlm(p, t)) : [];
    for (const p of probed) for (const f of ROUTING_FRAMINGS) for (const c of probe) add(p, f, c, f);

    log(`${t}: ${jobs.length} decision(s) to run`);
    let done = 0;
    await pool(jobs, async (j) => {
      const output = await j.run();
      file.outputs[j.id] = { key: j.key, output };
      if (output.error) log(`  ${j.id}: ${output.error}`);
      // The file is rewritten as a whole, so save in small batches.
      if (++done % 10 === 0) save();
    });

    const get = (p: DecisionProvider, variant: string, c: AnyCase): Out => {
      const source = t === "routing" && p.kind === "prod" ? "lead-self-router" : p.id;
      return file.outputs[`${t}/${source}/${variant}/${c.id}`]!.output;
    };
    const perSplit = (p: DecisionProvider, split: Split, version?: "v1" | "v2") => {
      const cs = cases.filter((c) => c.split === split && (!version || caseVersion(c) === version));
      const outs = cs.map((c) => get(p, "run1", c));
      const truthOf = (c: AnyCase) => (t === "routing" ? primaryLabel(c) : (c as TriageCase | ScopeSelectCase).ground_truth);
      const correct = cs.map((c, i) => String(outs[i]!.decision) === String(truthOf(c)));
      const metrics = t === "routing"
        ? computeRoutingMetrics(cs.map((c, i) => {
          const l = labelOf(c)!;
          return { id: c.id, truth: primaryLabel(c), predicted: outs[i]!.decision as RoutingLabel, cheap_pass_rate: l.cheap.pass_rate, strong_pass_rate: l.strong.pass_rate, cheap_cost_usd: l.cheap.mean_cost_usd, strong_cost_usd: l.strong.mean_cost_usd, decision_cost_usd: outs[i]!.cost_usd };
        }))
        : t === "triage"
          ? computeTriageMetrics((cs as TriageCase[]).map((c, i) => ({ id: c.id, truth: c.ground_truth, predicted: outs[i]!.decision as TriageLabel, ambiguous: c.ambiguous, acceptable: c.acceptable_labels, fail_open: outs[i]!.fail_open })))
          : computeScopeMetrics((cs as ScopeSelectCase[]).map((c, i) => ({ id: c.id, truth: c.ground_truth, predicted: outs[i]!.decision as string[], acceptable_sets: c.acceptable_sets })));
      const scored = cs.map((c, i) => ({ c, ok: correct[i]! })).filter(({ c }) => truthOf(c) !== null);
      return {
        metrics,
        slices: sliceMetrics(scored.map(({ c, ok }) => ({ slices: c.jaggedness_slices, correct: ok }))),
        /** Per-case correctness, for paired McNemar tests against later methods. */
        correct: Object.fromEntries(scored.map(({ c, ok }) => [c.id, ok])),
        errors: outs.filter((x) => x.error).length,
        decision_cost_usd: outs.reduce((n, x) => n + x.cost_usd, 0),
        latency_ms: { p50: quantile(outs.map((x) => x.latency_ms), 0.5), p95: quantile(outs.map((x) => x.latency_ms), 0.95) },
        ...(usesLlm(p, t) ? { noise_floor: computeNoiseFloor<unknown>(outs.map((x) => x.decision), cs.map((c) => get(p, "run2", c).decision), cs.map(truthOf)) } : {}),
      };
    };
    const versions = (["v1", "v2"] as const).filter((v) => cases.some((c) => caseVersion(c) === v));
    const both = (p: DecisionProvider, v?: "v1" | "v2") => ({ dev: perSplit(p, "dev", v), heldout: perSplit(p, "heldout", v) });
    const results = active.map((p) => ({
      id: p.id, name: p.name, combined: both(p),
      ...(versions.includes("v2") ? { by_version: Object.fromEntries(versions.map((v) => [v, both(p, v)])) } : {}),
    }));

    const correctOf = (id: string, v: "combined" | "v1" | "v2") => {
      const r = results.find((x) => x.id === id)!;
      return (v === "combined" ? r.combined : r.by_version?.[v] ?? r.combined).heldout.correct;
    };
    const paired = Object.fromEntries((["combined", ...versions] as const).map((v) => [v, Object.fromEntries(PAIRS[t].map(([challenger, baseline]) => {
      const [a, b] = [correctOf(baseline, v), correctOf(challenger, v)];
      return [`${challenger}_vs_${baseline}`, { a: baseline, b: challenger, ...pairedComparison(Object.keys(a).map((id) => a[id]!), Object.keys(a).map((id) => b[id]!)) }];
    }))]));

    const sensitivity = () => Object.fromEntries((["dev", "heldout"] as const).map((split) => {
      const cs = cases.filter((c) => c.split === split);
      return [split, Object.fromEntries(Object.entries(THRESHOLD_RULES).map(([name, rule]) => {
        const truth = cs.map((c) => deriveRoutingLabel(labelOf(c)!, rule));
        const n = (l: RoutingLabel | null) => truth.filter((x) => x === l).length;
        const scored = truth.filter((x) => x !== null).length;
        return [name, {
          labels: { cheap: n("cheap"), strong: n("strong"), neither: n(null) },
          providers: Object.fromEntries(active.map((p) => {
            const k = cs.filter((c, i) => truth[i] !== null && get(p, "run1", c).decision === truth[i]).length;
            return [p.id, { n: scored, correct: k, accuracy: wilsonCI(k, scored) }];
          })),
        }];
      }))];
    }));

    file.report[t] = {
      providers: results,
      paired,
      ...(t === "routing"
        ? {
          reliability_rule: RELIABILITY_RULE,
          threshold_sensitivity: sensitivity(),
          family_bias: Object.fromEntries(probed.map((p) => [p.id, computeFamilyBiasReport(Object.fromEntries(ROUTING_FRAMINGS.map((f) => [f, probe.map((c) => get(p, f, c).decision as RoutingLabel)])) as Record<RoutingFraming, RoutingLabel[]>)])),
          family_bias_meta: {
            cases: probe.length, framings: ROUTING_FRAMINGS.length, calls_per_router: probe.length * ROUTING_FRAMINGS.length, models: [CHEAP_MODEL, STRONG_MODEL],
            scope_note: `A probe of ${probe.length} cases with one model per family cannot refute cross-family self-preference.`,
          },
        }
        : {}),
      power: [32, 68, 100, 232].map((n) => computePowerAnalysis(n)),
    };
    save();

    for (const r of results) for (const [group, splits] of [["combined", r.combined], ...Object.entries(r.by_version ?? {})] as const) for (const split of ["dev", "heldout"] as const) {
      const x = splits[split];
      const m = x.metrics;
      const main = "exact_match" in m ? `exact ${showCI(m.exact_match)} microF1 ${m.micro_f1.toFixed(2)}` : `accuracy ${showCI(m.accuracy)}${"missed_escalation_rate" in m ? ` missed escalations ${showCI(m.missed_escalation_rate)}` : ` task failures ${pct(m.task_failure_rate)} regret $${m.regret_usd.toFixed(4)}`}`;
      log(`  ${group.padEnd(8)} ${split.padEnd(7)} ${r.id.padEnd(22)} ${main} | p50 ${x.latency_ms.p50.toFixed(0)}ms $${x.decision_cost_usd.toFixed(4)}${x.noise_floor ? ` | self-agreement ${x.noise_floor.self_agreement_pct.toFixed(0)}%` : ""}${x.errors ? ` | ${x.errors} ERROR(S)` : ""}`);
    }
    for (const [group, pairs] of Object.entries(paired)) for (const [name, c] of Object.entries(pairs))
      log(`  paired held-out ${group.padEnd(8)} ${name.padEnd(36)} n=${c.n} delta ${pct(c.delta)} [${pct(c.low)}, ${pct(c.high)}] p=${c.p_value.toFixed(4)}`);
    if (t === "routing") for (const [split, rules] of Object.entries(sensitivity())) for (const [name, r] of Object.entries(rules))
      log(`  ${split.padEnd(7)} ${name.padEnd(20)} cheap ${r.labels.cheap} strong ${r.labels.strong} neither ${r.labels.neither} | ${Object.entries(r.providers).map(([id, v]) => `${id} ${pct(v.accuracy.rate)}`).join(", ")}`);
  }
  return file;
}

await runMain(import.meta.url, async () => {
  const flags = parseFlags(process.argv.slice(2), ["track", "resume"]);
  if (flags.track !== undefined && !TRACKS.includes(flags.track as TrackName)) throw new Error(`--track must be one of ${TRACKS.join(", ")}`);
  const file = await runBaselines({ track: flags.track as TrackName | undefined, resume: flags.resume === true, log: console.log });
  console.log(`Wrote ${resultsPath()}`);
  const errors = Object.values(file.outputs).filter((x) => x.output.error).length;
  if (errors) throw new Error(`${errors} stored decision(s) are fail-open defaults caused by errors; rerun with --resume before using these numbers`);
});
