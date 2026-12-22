// Metrics for the three tracks. Pure functions, no I/O.
import {
  ROUTING_FRAMINGS, TRIAGE_LABELS, type DecisionProvider, type JaggednessSlice, type RoutingFraming, type RoutingLabel, type TriageLabel,
} from "./types.js";

export interface Interval { rate: number; low: number; high: number; half_width: number }
/** Wilson score interval. With n = 0 nothing is known, so the interval is [0, 1] and the rate NaN. */
export function wilsonCI(k: number, n: number, z = 1.96): Interval {
  if (n === 0) return { rate: NaN, low: 0, high: 1, half_width: 0.5 };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d;
  const half = (z / d) * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return { rate: p, low: Math.max(0, mid - half), high: Math.min(1, mid + half), half_width: half };
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const mean = (xs: number[]) => (xs.length ? sum(xs) / xs.length : NaN);
const ratio = (a: number, b: number, empty = 0) => (b === 0 ? empty : a / b);
const f1Of = (tp: number, fp: number, fn: number, empty = 0) => ratio(2 * tp, 2 * tp + fp + fn, empty);

export function perClassMetrics<T extends string>(yTrue: T[], yPred: T[], classes: readonly T[]) {
  const per = Object.fromEntries(classes.map((c) => {
    const tp = yTrue.filter((t, i) => t === c && yPred[i] === c).length;
    const fp = yPred.filter((p, i) => p === c && yTrue[i] !== c).length;
    const support = yTrue.filter((t) => t === c).length;
    return [c, { precision: ratio(tp, tp + fp), recall: ratio(tp, support), f1: f1Of(tp, fp, support - tp), support }];
  })) as Record<T, { precision: number; recall: number; f1: number; support: number }>;
  return { per_class: per, macroF1: mean(classes.map((c) => per[c].f1)) };
}

export function sliceMetrics(items: { slices: JaggednessSlice[]; correct: boolean }[]) {
  const by = new Map<JaggednessSlice, { k: number; n: number }>();
  for (const it of items) for (const s of it.slices) {
    const e = by.get(s) ?? { k: 0, n: 0 };
    e.n++;
    if (it.correct) e.k++;
    by.set(s, e);
  }
  return Object.fromEntries([...by].sort(([a], [b]) => a.localeCompare(b)).map(([s, { k, n }]) => [s, { n, correct: k, ...wilsonCI(k, n) }])) as Partial<Record<JaggednessSlice, { n: number; correct: number } & Interval>>;
}

// ---- Track 1 ----
export interface RoutingItem {
  id: string;
  /** Empirical label; null when neither model solves the task (left out of accuracy, kept in failure and cost). */
  truth: RoutingLabel | null;
  predicted: RoutingLabel;
  cheap_pass_rate: number;
  strong_pass_rate: number;
  cheap_cost_usd: number;
  strong_cost_usd: number;
  decision_cost_usd: number;
}
export function computeRoutingMetrics(items: RoutingItem[]) {
  const labeled = items.filter((i) => i.truth !== null);
  const correct = labeled.filter((i) => i.truth === i.predicted).length;
  const fail = (i: RoutingItem, l: RoutingLabel) => 1 - (l === "cheap" ? i.cheap_pass_rate : i.strong_pass_rate);
  // Strong was picked although the cheap model solves the task.
  const wasted = items.filter((i) => i.predicted === "strong" && i.truth === "cheap");
  /** A cheap attempt that fails is redone on the strong model, so its expected cost includes that rerun. */
  const cost = (i: RoutingItem, l: RoutingLabel) => (l === "strong" ? i.strong_cost_usd : i.cheap_cost_usd + (1 - i.cheap_pass_rate) * i.strong_cost_usd);
  const total = sum(items.map((i) => i.decision_cost_usd + cost(i, i.predicted)));
  const strongAll = sum(items.map((i) => i.strong_cost_usd));
  const oracle = sum(items.map((i) => Math.min(cost(i, "cheap"), cost(i, "strong"))));
  return {
    n: items.length,
    n_labeled: labeled.length,
    accuracy: wilsonCI(correct, labeled.length),
    ...perClassMetrics(labeled.map((i) => i.truth!), labeled.map((i) => i.predicted), ["cheap", "strong"]),
    task_failure_rate: mean(items.map((i) => fail(i, i.predicted))),
    always_strong_failure_rate: mean(items.map((i) => fail(i, "strong"))),
    wasted_cost_usd: sum(wasted.map((i) => i.strong_cost_usd - i.cheap_cost_usd)),
    wasted_rate: ratio(wasted.length, items.length),
    decision_cost_usd: sum(items.map((i) => i.decision_cost_usd)),
    effective_cost_usd: total,
    oracle_cost_usd: oracle,
    always_strong_cost_usd: strongAll,
    /** Extra spend over an oracle router. */
    regret_usd: total - oracle,
    savings_vs_always_strong: ratio(strongAll - total, strongAll),
  };
}

/** Picks per framing, index-aligned: position i is the same case in all four arrays. */
export function computeFamilyBiasReport(picks: Record<RoutingFraming, RoutingLabel[]>) {
  const n = picks.brand_ab.length;
  for (const f of ROUTING_FRAMINGS) if (picks[f].length !== n) throw new Error("framing arrays must cover the same cases");
  const strong = Object.fromEntries(ROUTING_FRAMINGS.map((f) => [f, wilsonCI(picks[f].filter((p) => p === "strong").length, n)])) as Record<RoutingFraming, Interval>;
  const r = (f: RoutingFraming) => strong[f].rate;
  return {
    n,
    strong_pick_rate: strong,
    /** > 0: naming real models raises the strong-pick rate compared with neutral role names. */
    brand_bias_delta: (r("brand_ab") + r("brand_ba") - r("role_ab") - r("role_ba")) / 2,
    /** > 0: listing the strong option first raises the strong-pick rate. */
    order_bias_delta: (r("brand_ba") + r("role_ba") - r("brand_ab") - r("role_ab")) / 2,
    /** Share of cases that get the same pick under all four framings. */
    framing_consistency: ratio(picks.brand_ab.filter((p, i) => ROUTING_FRAMINGS.every((f) => picks[f][i] === p)).length, n, NaN),
  };
}

// ---- Track 2 ----
export interface TriageItem {
  id: string;
  truth: TriageLabel;
  predicted: TriageLabel;
  ambiguous?: boolean;
  acceptable?: TriageLabel[];
  fail_open?: boolean;
}
export const triageLenientOk = (i: TriageItem) => i.predicted === i.truth || (i.ambiguous === true && (i.acceptable ?? []).includes(i.predicted));
export function computeTriageMetrics(items: TriageItem[]) {
  const n = items.length;
  const count = (f: (i: TriageItem) => boolean) => items.filter(f).length;
  const clear = items.filter((i) => !i.ambiguous);
  const esc = items.filter((i) => i.truth === "escalate");
  const calm = items.filter((i) => i.truth !== "escalate");
  return {
    n,
    accuracy: wilsonCI(count((i) => i.predicted === i.truth), n),
    accuracy_lenient: wilsonCI(count(triageLenientOk), n),
    accuracy_unambiguous: wilsonCI(clear.filter((i) => i.predicted === i.truth).length, clear.length),
    ...perClassMetrics(items.map((i) => i.truth), items.map((i) => i.predicted), TRIAGE_LABELS),
    /** Share of true escalations that were NOT escalated: the costly error. */
    missed_escalation_rate: wilsonCI(esc.filter((i) => i.predicted !== "escalate").length, esc.length),
    missed_escalation_ids: esc.filter((i) => i.predicted !== "escalate").map((i) => i.id),
    false_escalation_rate: wilsonCI(calm.filter((i) => i.predicted === "escalate").length, calm.length),
    fail_open_rate: ratio(count((i) => i.fail_open === true), n),
  };
}

// ---- Track 3 ----
export interface ScopeItem {
  id: string;
  truth: string[];
  predicted: string[];
  acceptable_sets?: string[][];
}
const sameSet = (a: string[], b: string[]) => a.length === b.length && new Set([...a, ...b]).size === a.length;
const overlap = (a: string[], b: string[]) => a.filter((x) => b.includes(x)).length;
export const jaccard = (a: string[], b: string[]) => ratio(overlap(a, b), new Set([...a, ...b]).size, 1);
export function computeScopeMetrics(items: ScopeItem[]) {
  const n = items.length;
  const tp = sum(items.map((i) => overlap(i.truth, i.predicted)));
  const fp = sum(items.map((i) => i.predicted.length)) - tp;
  const fn = sum(items.map((i) => i.truth.length)) - tp;
  const none = items.filter((i) => i.truth.length === 0);
  const noneOk = none.filter((i) => i.predicted.length === 0).length;
  return {
    n,
    exact_match: wilsonCI(items.filter((i) => sameSet(i.truth, i.predicted)).length, n),
    exact_match_lenient: wilsonCI(items.filter((i) => [i.truth, ...(i.acceptable_sets ?? [])].some((s) => sameSet(s, i.predicted))).length, n),
    micro_precision: ratio(tp, tp + fp),
    micro_recall: ratio(tp, tp + fn),
    micro_f1: f1Of(tp, fp, fn, 1),
    /** Mean per-case F1; a correct empty answer scores 1. */
    macro_f1: mean(items.map((i) => {
      const t = overlap(i.truth, i.predicted);
      return f1Of(t, i.predicted.length - t, i.truth.length - t, 1);
    })),
    mean_jaccard: mean(items.map((i) => jaccard(i.truth, i.predicted))),
    none_relevant_accuracy: wilsonCI(noneOk, none.length),
    none_relevant_false_positive_rate: wilsonCI(none.length - noneOk, none.length),
  };
}

// ---- Calibration ----
/** 10-bin expected calibration error and Brier score for P(event) against 0/1 outcomes. */
export function computeCalibration(probs: number[], outcomes: boolean[], bins = 10) {
  if (probs.length !== outcomes.length || !probs.length) throw new Error("probs and outcomes must be non-empty and aligned");
  if (probs.some((p) => !(p >= 0 && p <= 1))) throw new Error("probabilities must lie in [0, 1]");
  const table = Array.from({ length: bins }, (_, b) => {
    const idx = probs.flatMap((p, i) => (Math.min(bins - 1, Math.floor(p * bins)) === b ? [i] : []));
    return { bin: b, n: idx.length, mean_p: mean(idx.map((i) => probs[i]!)), rate: mean(idx.map((i) => Number(outcomes[i]))) };
  }).filter((b) => b.n > 0);
  return {
    n: probs.length,
    ece: sum(table.map((b) => (b.n / probs.length) * Math.abs(b.mean_p - b.rate))),
    brier: mean(probs.map((p, i) => (p - Number(outcomes[i])) ** 2)),
    bins: table,
  };
}
/** The only entry point runners should use: null unless the provider returns probabilities of its own. */
export const calibrationFor = (provider: Pick<DecisionProvider, "supportsProbabilities">, probs: number[], outcomes: boolean[]) =>
  provider.supportsProbabilities === true && probs.length ? computeCalibration(probs, outcomes) : null;

// ---- Significance and power ----
function binomPmf(n: number, p: number): number[] {
  if (p <= 0) return Array.from({ length: n + 1 }, (_, k) => Number(k === 0));
  if (p >= 1) return Array.from({ length: n + 1 }, (_, k) => Number(k === n));
  const out: number[] = [];
  let logC = 0;
  for (let k = 0; k <= n; k++) {
    if (k) logC += Math.log((n - k + 1) / k);
    out.push(Math.exp(logC + k * Math.log(p) + (n - k) * Math.log(1 - p)));
  }
  return out;
}

/** Exact two-sided McNemar p-value; b and c are the two discordant counts. */
export function mcnemarExact(b: number, c: number): number {
  const n = b + c;
  return n === 0 ? 1 : Math.min(1, 2 * sum(binomPmf(n, 0.5).slice(0, Math.min(b, c) + 1)));
}
/** Paired comparison of two methods on the same cases. */
export function comparePaired(a: boolean[], b: boolean[]) {
  if (a.length !== b.length) throw new Error("paired arrays must be aligned");
  const only_a = a.filter((x, i) => x && !b[i]).length;
  const only_b = b.filter((x, i) => x && !a[i]).length;
  return { n: a.length, only_a, only_b, accuracy_delta: ratio(only_a - only_b, a.length), p_value: mcnemarExact(only_a, only_b) };
}

/**
 * b against baseline a on the same cases. delta = rate(b) - rate(a), with Newcombe's 95% score interval for paired
 * proportions (1998, method 10) and the exact two-sided McNemar p-value.
 */
export function pairedComparison(a: boolean[], b: boolean[]) {
  if (a.length !== b.length) throw new Error("paired arrays must be aligned");
  const n = a.length;
  const count = (x: boolean, y: boolean) => a.filter((v, i) => v === x && b[i] === y).length;
  const [both, a_only, b_only, neither] = [count(true, true), count(true, false), count(false, true), count(false, false)];
  const a_correct = both + a_only;
  const b_correct = both + b_only;
  const delta = ratio(b_correct - a_correct, n, NaN);
  let low = -1;
  let high = 1;
  if (n > 0) {
    const [ia, ib] = [wilsonCI(a_correct, n), wilsonCI(b_correct, n)];
    const margins = (both + b_only) * (a_only + neither) * (both + a_only) * (b_only + neither);
    const cross = both * neither - b_only * a_only;
    const phi = margins === 0 ? 0 : (cross > n / 2 ? cross - n / 2 : cross >= 0 ? 0 : cross) / Math.sqrt(margins);
    const width = (x: number, y: number) => Math.sqrt(Math.max(0, x * x - 2 * phi * x * y + y * y));
    low = Math.max(-1, delta - width(ib.rate - ib.low, ia.high - ia.rate));
    high = Math.min(1, delta + width(ib.high - ib.rate, ia.rate - ia.low));
  }
  return { n, a_correct, b_correct, a_only, b_only, delta, low, high, p_value: mcnemarExact(a_only, b_only) };
}

/** Largest smaller-side count that still rejects with m discordant pairs (-1: none does). Cached: power needs it often. */
const cutoffs = new Map<string, number>();
function rejectionCutoff(m: number, alpha: number): number {
  const key = `${m}/${alpha}`;
  let k = cutoffs.get(key);
  if (k === undefined) {
    const pmf = binomPmf(m, 0.5);
    let tail = 0;
    for (k = -1; k < m && Math.min(1, 2 * (tail + pmf[k + 1]!)) < alpha; k++) tail += pmf[k + 1]!;
    cutoffs.set(key, k);
  }
  return k;
}

/** Power of the exact McNemar test (alpha 0.05, two-sided) by full enumeration. */
export function mcnemarPower(n: number, discordance: number, delta: number, alpha = 0.05): number {
  const win = discordance === 0 ? 0.5 : (discordance + delta) / 2 / discordance;
  return sum(binomPmf(n, discordance).map((pm, m) => {
    const k = rejectionCutoff(m, alpha);
    return pm * sum(binomPmf(m, win).filter((_, b) => Math.min(b, m - b) <= k));
  }));
}

const Z_ALPHA = 1.959964;
const Z_POWER = 0.841621;
/** Smallest x in [0, max] for which ok(x) holds (ok is monotone); null when even max is not enough. */
function smallest(max: number, ok: (x: number) => boolean): number | null {
  if (!ok(max)) return null;
  let lo = 0;
  let hi = max;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (ok(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}
const pp = (x: number | null) => (x === null ? null : Math.round(x * 1000) / 10);

/**
 * Minimum detectable accuracy gain in percentage points (alpha 0.05 two-sided, 80% power); null = not detectable at this n.
 * two_proportion: independent samples, normal approximation, improving on `baseline` accuracy.
 * mcnemar: paired, exact enumeration, for the assumed share of cases on which the two methods disagree.
 */
export function computePowerAnalysis(nHeldout: number, baseline = 0.7) {
  const n = nHeldout;
  const twoProp = smallest(1 - baseline, (d) => {
    const p2 = baseline + d;
    const avg = (baseline + p2) / 2;
    return d * Math.sqrt(n) >= Z_ALPHA * Math.sqrt(2 * avg * (1 - avg)) + Z_POWER * Math.sqrt(baseline * (1 - baseline) + p2 * (1 - p2));
  });
  return {
    n, alpha: 0.05, power: 0.8,
    two_proportion: { baseline, mde_pp: pp(twoProp) },
    mcnemar: [0.25, 0.3, 0.35].map((discordance) => ({ discordance, mde_pp: pp(smallest(discordance, (d) => mcnemarPower(n, discordance, d) >= 0.8)) })),
  };
}

/** How much a method disagrees with itself; differences below this are not evidence. Pass truths to get accuracies. */
export function computeNoiseFloor<T>(run1: T[], run2: T[], truths?: T[]) {
  if (run1.length !== run2.length || (truths && truths.length !== run1.length)) throw new Error("runs must be aligned");
  const key = (v: T) => JSON.stringify(Array.isArray(v) ? [...v].sort() : v);
  const agree = run1.filter((v, i) => key(v) === key(run2[i]!)).length;
  const acc = (r: T[]) => (truths ? ratio(r.filter((v, i) => key(v) === key(truths[i]!)).length, r.length, NaN) : null);
  const a1 = acc(run1);
  const a2 = acc(run2);
  return { n: run1.length, self_agreement_pct: 100 * ratio(agree, run1.length, NaN), accuracy_run1: a1, accuracy_run2: a2, accuracy_diff_pp: a1 === null || a2 === null ? null : Math.abs(a1 - a2) * 100 };
}
/** Cohen's kappa for two raters. */
export function cohenKappa<T extends string>(a: T[], b: T[], classes: readonly T[]): number {
  const n = a.length;
  const po = ratio(a.filter((x, i) => x === b[i]).length, n, NaN);
  const pe = sum(classes.map((c) => (a.filter((x) => x === c).length / n) * (b.filter((x) => x === c).length / n)));
  return pe === 1 ? 1 : (po - pe) / (1 - pe);
}
