// npm run decision:check [-- --refreeze]: quality gate + frozen manifest. No model calls.
import { computePowerAnalysis } from "./metrics.js";
import { checkSuiteQuality, manifestPath, saveManifest } from "./quality.js";
import { parseFlags, runMain } from "./runner-util.js";
import { TRACKS } from "./types.js";

await runMain(import.meta.url, () => {
  const flags = parseFlags(process.argv.slice(2), ["refreeze"]);
  const r = checkSuiteQuality();
  for (const t of TRACKS) {
    const c = r.counts[t];
    console.log(`${t}: ${c.total} cases (${c.dev} dev, ${c.heldout} held-out), closest pair ${r.max_similarity[t].toFixed(2)}`);
    console.log(`  categories ${JSON.stringify(c.categories)}`);
    console.log(`  labels     ${JSON.stringify(c.labels)}`);
    console.log(`  held-out   ${r.hashes[t].heldout}`);
  }
  for (const n of [32, 68, 100, 232]) {
    const p = computePowerAnalysis(n);
    console.log(`minimum detectable gain at n=${n}: two-proportion ${p.two_proportion.mde_pp ?? "none"} pp; McNemar ${p.mcnemar.map((m) => `${m.mde_pp ?? "none"} pp (discordance ${m.discordance})`).join(", ")}`);
  }
  if (!r.ok) throw new Error(`FAILED, ${r.problems.length} problem(s):\n- ${r.problems.join("\n- ")}`);
  const m = saveManifest(r, { refreeze: flags.refreeze === true });
  console.log(`OK. Manifest ${manifestPath()} (held-out frozen ${m.frozen_at})`);
});
