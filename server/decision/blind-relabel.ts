// npm run decision:relabel [-- --resume]: a second opinion on Track 2 and 3 labels. LIVE model calls.
// The relabeler gets toTriageInput / toScopeSelectInput plus the public rubric: no label, rationale, category or case id.
import { getProvider } from "../providers/index.js";
import type { Provider } from "../providers/types.js";
import { cohenKappa, computeScopeMetrics, triageLenientOk } from "./metrics.js";
import { judgeScopes, judgeTriage, promptFingerprint } from "./providers.js";
import { caseHash, sha256 } from "./quality.js";
import { dataFile, parseFlags, pct, pool, readJson, runMain, writeJson } from "./runner-util.js";
import { SCOPE_CASES } from "./suite-scopes.js";
import { TRIAGE_CASES } from "./suite-triage.js";
import { TRIAGE_LABELS, toScopeSelectInput, toTriageInput, type TriageLabel } from "./types.js";

export const RELABEL_MODEL = "deepseek-v4.1-flash";
interface Entry<T> { key: string; label: T; cost_usd: number; latency_ms: number }
interface RelabelFile { model: string; updated_at: string; triage: Record<string, Entry<TriageLabel>>; scope_select: Record<string, Entry<string[]>>; summary?: unknown }
export const relabelPath = () => dataFile("blind-relabel.json");

export async function blindRelabel(o: { resume?: boolean; provider?: Provider; log?: (s: string) => void } = {}) {
  const log = o.log ?? (() => {});
  const p = o.provider ?? getProvider("opencode-go");
  const old = o.resume ? readJson<RelabelFile>(relabelPath()) : null;
  const file: RelabelFile = { model: RELABEL_MODEL, updated_at: "", triage: {}, scope_select: {} };
  const prompts = promptFingerprint();
  const failed: string[] = [];
  const jobs: (() => Promise<void>)[] = [];
  const save = () => {
    file.updated_at = new Date().toISOString();
    writeJson(relabelPath(), file);
  };
  function add<T>(id: string, hash: string, store: Record<string, Entry<T>>, prev: Entry<T> | undefined, run: () => ReturnType<typeof judgeTriage> | ReturnType<typeof judgeScopes>) {
    const key = sha256(hash + prompts);
    if (prev?.key === key) {
      store[id] = prev;
      return;
    }
    jobs.push(async () => {
      const r = await run();
      // Fail-open defaults are not opinions; leave the case out and retry it with --resume.
      if (r.error) {
        failed.push(id);
        log(`${id}: no label, ${r.error}`);
        return;
      }
      store[id] = { key, label: r.decision as T, cost_usd: r.cost_usd, latency_ms: r.latency_ms };
      save();
    });
  }
  for (const c of TRIAGE_CASES) add<TriageLabel>(c.id, caseHash(c), file.triage, old?.triage[c.id], () => judgeTriage(p, RELABEL_MODEL, toTriageInput(c)));
  for (const c of SCOPE_CASES) add<string[]>(c.id, caseHash(c), file.scope_select, old?.scope_select[c.id], () => judgeScopes(p, RELABEL_MODEL, toScopeSelectInput(c)));
  log(`${TRIAGE_CASES.length + SCOPE_CASES.length - jobs.length} already relabeled, ${jobs.length} to run`);
  await pool(jobs, (j) => j());

  const t = TRIAGE_CASES.filter((c) => file.triage[c.id]).map((c) => ({ id: c.id, truth: c.ground_truth, predicted: file.triage[c.id]!.label, ambiguous: c.ambiguous, acceptable: c.acceptable_labels }));
  const s = SCOPE_CASES.filter((c) => file.scope_select[c.id]).map((c) => ({ id: c.id, truth: c.ground_truth, predicted: file.scope_select[c.id]!.label, acceptable_sets: c.acceptable_sets }));
  const sm = computeScopeMetrics(s);
  const share = (k: number, n: number) => (n ? k / n : NaN);
  const summary = {
    triage: { n: t.length, exact_agreement: share(t.filter((x) => x.truth === x.predicted).length, t.length), lenient_agreement: share(t.filter(triageLenientOk).length, t.length), cohen_kappa: cohenKappa(t.map((x) => x.truth), t.map((x) => x.predicted), TRIAGE_LABELS) },
    scope_select: { n: s.length, exact_agreement: sm.exact_match.rate, lenient_agreement: sm.exact_match_lenient.rate, micro_f1: sm.micro_f1, mean_jaccard: sm.mean_jaccard },
    disagreements: [
      ...t.filter((x) => x.truth !== x.predicted).map((x) => ({ id: x.id, authored: x.truth as string, relabeled: x.predicted as string, within_ambiguity: triageLenientOk(x) })),
      ...s.filter((x) => String(x.truth) !== String(x.predicted)).map((x) => ({ id: x.id, authored: x.truth.join(",") || "(none)", relabeled: x.predicted.join(",") || "(none)", within_ambiguity: (x.acceptable_sets ?? []).some((a) => String(a) === String(x.predicted)) })),
    ],
  };
  file.summary = summary;
  save();
  return { file, summary, failed };
}

await runMain(import.meta.url, async () => {
  const flags = parseFlags(process.argv.slice(2), ["resume"]);
  const { summary: s, failed } = await blindRelabel({ resume: flags.resume === true, log: console.log });
  console.log(`Track 2 (n=${s.triage.n}): exact ${pct(s.triage.exact_agreement)}, within accepted labels ${pct(s.triage.lenient_agreement)}, kappa ${s.triage.cohen_kappa.toFixed(2)}`);
  console.log(`Track 3 (n=${s.scope_select.n}): exact ${pct(s.scope_select.exact_agreement)}, micro-F1 ${s.scope_select.micro_f1.toFixed(2)}, mean Jaccard ${s.scope_select.mean_jaccard.toFixed(2)}`);
  const why = new Map([...TRIAGE_CASES, ...SCOPE_CASES].map((c) => [c.id, c.rationale]));
  console.log(`${s.disagreements.length} disagreement(s):`);
  for (const d of s.disagreements) console.log(`- ${d.id}: authored ${d.authored}, relabeled ${d.relabeled}${d.within_ambiguity ? " (accepted alternative)" : ""}\n    ${why.get(d.id)}`);
  console.log(`Wrote ${relabelPath()}`);
  if (failed.length) throw new Error(`${failed.length} case(s) got no label because of errors; rerun with --resume`);
});
