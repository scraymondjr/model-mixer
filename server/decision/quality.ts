// Suite quality gate: counts, near-duplicates, label leakage, verifier sanity, and frozen split hashes.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROUTING_CASES } from "./suite-routing.js";
import { SCOPE_CASES } from "./suite-scopes.js";
import { TRIAGE_CASES } from "./suite-triage.js";
import { canonicalJson } from "./suite-util.js";
import { dataFile, writeJson } from "./runner-util.js";
import { TRACKS, caseVersion, toRoutingInput, toScopeSelectInput, toTriageInput, type RoutingCase, type ScopeSelectCase, type Split, type TrackName, type TriageCase } from "./types.js";

export type AnyCase = RoutingCase | TriageCase | ScopeSelectCase;
export const SUITES: { routing: RoutingCase[]; triage: TriageCase[]; scope_select: ScopeSelectCase[] } = { routing: ROUTING_CASES, triage: TRIAGE_CASES, scope_select: SCOPE_CASES };
const EXPECTED: Record<TrackName, { total: number; dev: number; heldout: number }> = {
  routing: { total: 48, dev: 16, heldout: 32 },
  triage: { total: 132, dev: 32, heldout: 100 },
  scope_select: { total: 132, dev: 32, heldout: 100 },
};
/** Allowed shape of a scope case, per suite version. */
const SCOPE_SHAPE = {
  v1: { scopes: [5, 6], episodes: [1, 3] },
  v2: { scopes: [7, 9], episodes: [3, 5] },
} as const;
const within = (n: number, [lo, hi]: readonly [number, number]) => n >= lo && n <= hi;
const DUP_THRESHOLD = 0.75;
/** Files that hold decision logic and so must not contain anything from held-out cases. */
const LOGIC_FILES = ["providers.ts", "rules.ts", "jev-adapter.ts"];

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
/** Everything about a case except its verify function, whose expected values are spelled out in verifier_desc. */
export const caseHash = (c: AnyCase): string => sha256(canonicalJson(Object.fromEntries(Object.entries(c).filter(([, v]) => typeof v !== "function"))));

export type SplitHashes = Record<TrackName, Record<Split, string>>;
export function computeSplitHashes(suites: Record<TrackName, AnyCase[]> = SUITES): SplitHashes {
  const one = (t: TrackName, s: Split) => sha256(suites[t].filter((c) => c.split === s).map((c) => `${c.id}:${caseHash(c)}`).sort().join("\n"));
  return Object.fromEntries(TRACKS.map((t) => [t, { dev: one(t, "dev"), heldout: one(t, "heldout") }])) as SplitHashes;
}

export type VersionHashes = Record<"v1" | "v2", SplitHashes>;
/** The same hashes per suite version, so it stays checkable that the v1 cases never moved. */
export function computeVersionHashes(suites: Record<TrackName, AnyCase[]> = SUITES): VersionHashes {
  const only = (v: "v1" | "v2") => computeSplitHashes(Object.fromEntries(TRACKS.map((t) => [t, suites[t].filter((c) => caseVersion(c) === v)])) as Record<TrackName, AnyCase[]>);
  return { v1: only("v1"), v2: only("v2") };
}

/** Exactly what a provider receives, as an object. */
export function providerInput(track: TrackName, c: AnyCase): object {
  return track === "routing" ? toRoutingInput(c as RoutingCase) : track === "triage" ? toTriageInput(c as TriageCase) : toScopeSelectInput(c as ScopeSelectCase);
}
/** All string leaves of a value, one per line. */
function textOf(v: unknown): string {
  if (typeof v === "string") return v;
  return v && typeof v === "object" ? Object.values(v).map(textOf).join("\n") : "";
}
const words = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
function shingles(text: string, n: number): Set<string> {
  const w = words(text);
  if (w.length < n) return new Set(w.length ? [w.join(" ")] : []);
  return new Set(Array.from({ length: w.length - n + 1 }, (_, i) => w.slice(i, i + n).join(" ")));
}
/** Word 3-gram Jaccard similarity. */
export function trigramJaccard(a: string, b: string): number {
  const x = shingles(a, 3);
  const y = shingles(b, 3);
  const both = [...x].filter((s) => y.has(s)).length;
  return both / (x.size + y.size - both || 1);
}

export function findNearDuplicates(cases: { id: string; text: string }[], threshold = DUP_THRESHOLD) {
  const out: { a: string; b: string; similarity: number }[] = [];
  cases.forEach((x, i) => cases.slice(i + 1).forEach((y) => {
    const similarity = trigramJaccard(x.text, y.text);
    if (similarity > threshold) out.push({ a: x.id, b: y.id, similarity });
  }));
  return out;
}

const ALLOWED_KEYS: Record<TrackName, string[]> = {
  routing: ["prompt", "framing"],
  triage: ["source", "kind", "label", "prev_payload", "payload", "session_context"],
  scope_select: ["question", "scopes"],
};

/** Ways a label could reach a provider through a case's own input. */
export function findLeaks(track: TrackName, c: AnyCase): string[] {
  const out: string[] = [];
  const input = providerInput(track, c);
  const text = textOf(input);
  const extra = Object.keys(input).filter((k) => !ALLOWED_KEYS[track].includes(k));
  if (extra.length) out.push(`${c.id}: input exposes ${extra.join(", ")}`);
  if (/ground_truth|authored_hypothesis|acceptable_(?:labels|sets)/i.test(text)) out.push(`${c.id}: input mentions a label field`);
  const inputShingles = shingles(text, 6);
  if ([...shingles(c.rationale, 6)].some((s) => inputShingles.has(s))) out.push(`${c.id}: input shares a 6-word phrase with the rationale`);
  if (track === "routing" && (c as RoutingCase).verify(text).pass) out.push(`${c.id}: the prompt itself passes the verifier`);
  if (track === "triage" && new RegExp(`\\b(?:label|decision|verdict)\\b["']?\\s*[:=]\\s*["']?${(c as TriageCase).ground_truth}\\b`, "i").test(text)) out.push(`${c.id}: input states the correct label`);
  if (track === "scope_select" && /scope:/i.test((c as ScopeSelectCase).question)) out.push(`${c.id}: question names a scope id`);
  return out;
}

export interface QualityReport {
  ok: boolean;
  problems: string[];
  counts: Record<TrackName, { total: number; dev: number; heldout: number; categories: Record<string, number>; labels: Record<string, number> }>;
  max_similarity: Record<TrackName, number>;
  hashes: SplitHashes;
  version_hashes: VersionHashes;
}

const tally = (xs: string[]) => xs.reduce<Record<string, number>>((o, x) => ({ ...o, [x]: (o[x] ?? 0) + 1 }), {});

export function checkSuiteQuality(): QualityReport {
  const problems: string[] = [];
  const counts = {} as QualityReport["counts"];
  const max_similarity = {} as QualityReport["max_similarity"];
  const logic = LOGIC_FILES.map((f) => ({ f, src: readFileSync(resolve(import.meta.dirname, f), "utf8") }));
  const logicShingles = logic.map(({ f, src }) => ({ f, set: shingles(src, 6) }));

  for (const track of TRACKS) {
    const cases: AnyCase[] = SUITES[track];
    const dev = cases.filter((c) => c.split === "dev").length;
    const labels = track === "routing"
      ? tally((cases as RoutingCase[]).map((c) => `hypothesis:${c.authored_hypothesis}`))
      : track === "triage" ? tally((cases as TriageCase[]).map((c) => c.ground_truth)) : tally((cases as ScopeSelectCase[]).map((c) => `${c.ground_truth.length} scopes`));
    counts[track] = { total: cases.length, dev, heldout: cases.length - dev, categories: tally(cases.map((c) => c.category)), labels };
    for (const k of ["total", "dev", "heldout"] as const) if (counts[track][k] !== EXPECTED[track][k]) problems.push(`${track}: ${k} is ${counts[track][k]}, expected ${EXPECTED[track][k]}`);
    if (new Set(cases.map((c) => c.id)).size !== cases.length) problems.push(`${track}: duplicate case ids`);

    const texts = cases.map((c) => ({ id: c.id, text: textOf(providerInput(track, c)) }));
    for (const d of findNearDuplicates(texts)) problems.push(`${track}: ${d.a} and ${d.b} are near-duplicates (${d.similarity.toFixed(2)})`);
    max_similarity[track] = Math.max(...texts.flatMap((x, i) => texts.slice(i + 1).map((y) => trigramJaccard(x.text, y.text))));

    for (const c of cases) {
      if (c.rationale.trim().length < 20) problems.push(`${c.id}: rationale is missing or too short`);
      problems.push(...findLeaks(track, c));
      if (c.split !== "heldout") continue;
      for (const { f, src } of logic) if (src.includes(c.id)) problems.push(`${f} references held-out case ${c.id}`);
      const own = shingles(textOf(providerInput(track, c)), 6);
      for (const { f, set } of logicShingles) if ([...own].some((s) => set.has(s))) problems.push(`${f} shares a 6-word phrase with held-out case ${c.id}`);
    }
  }
  for (const c of ROUTING_CASES) {
    const good = c.verify(c.sample_pass);
    const bad = c.verify(c.sample_fail);
    if (!good.pass) problems.push(`${c.id}: sample_pass fails (${good.reason})`);
    if (bad.pass) problems.push(`${c.id}: sample_fail passes`);
  }
  for (const c of TRIAGE_CASES) if (c.ambiguous && !c.acceptable_labels?.includes(c.ground_truth)) problems.push(`${c.id}: acceptable_labels must include ground_truth`);
  for (const c of SCOPE_CASES) {
    const known = c.scopes.map((s) => s.id);
    if ([c.ground_truth, ...(c.acceptable_sets ?? [])].some((set) => set.some((id) => !known.includes(id)) || String([...set].sort()) !== String(set))) problems.push(`${c.id}: truth sets must be sorted ids of offered scopes`);
    const shape = SCOPE_SHAPE[caseVersion(c)];
    if (!within(c.scopes.length, shape.scopes) || c.scopes.some((s) => !within(s.episodes.length, shape.episodes))) problems.push(`${c.id}: needs ${shape.scopes.join("-")} scopes with ${shape.episodes.join("-")} episodes each`);
  }
  return { ok: problems.length === 0, problems, counts, max_similarity, hashes: computeSplitHashes(), version_hashes: computeVersionHashes() };
}

// ---- Frozen manifest ----
export interface Manifest {
  version: 1;
  frozen_at: string;
  counts: QualityReport["counts"];
  hashes: SplitHashes;
  version_hashes: VersionHashes;
}
export const manifestPath = () => dataFile("manifest.json");

function changedHeldout(m: Manifest): TrackName[] {
  const now = computeSplitHashes();
  return TRACKS.filter((t) => m.hashes?.[t]?.heldout !== now[t].heldout);
}

/** Writes the manifest. Refuses to replace a different held-out hash unless `refreeze` is set. */
export function saveManifest(report: QualityReport = checkSuiteQuality(), opts: { refreeze?: boolean; path?: string } = {}): Manifest {
  if (!report.ok) throw new Error(`suite has ${report.problems.length} quality problem(s); manifest not written`);
  const path = opts.path ?? manifestPath();
  const old = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Manifest) : null;
  const changed = old ? changedHeldout(old) : [];
  if (changed.length && !opts.refreeze) throw new Error(`held-out cases changed since they were frozen (${changed.join(", ")}); pass --refreeze if that is intended, and discard results from the old split`);
  const m: Manifest = { version: 1, frozen_at: old && !changed.length ? old.frozen_at : new Date().toISOString(), counts: report.counts, hashes: report.hashes, version_hashes: report.version_hashes };
  writeJson(path, m);
  return m;
}

/** Throws unless the held-out split is byte-for-byte the one recorded in the manifest. */
export function verifyFrozenHeldout(path = manifestPath()): Manifest {
  if (!existsSync(path)) throw new Error(`${path} not found; run npm run decision:check first`);
  const m = JSON.parse(readFileSync(path, "utf8")) as Manifest;
  const changed = changedHeldout(m);
  if (changed.length) throw new Error(`held-out hash mismatch for ${changed.join(", ")}: the suite changed after it was frozen`);
  return m;
}
