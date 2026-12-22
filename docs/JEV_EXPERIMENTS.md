# Jev experiments: pre-registered plan

Written before any Jev call. Nothing below may be changed after the first live held-out run; later ideas go in a dated addendum.

## Question

Does Jev (`jev-1.16.0`, a System One decision model) beat our best existing baseline on three decisions: **routing** a task to `glm-5.3-flash` or `claude-sonnet-5-6`, **triage** of monitor events, and **scope selection** for a question?

## Data and rules

- 48 synthetic cases per track: 16 dev, 32 held-out. `npm run decision:check` freezes the held-out hashes, and `tests/decision-suite.test.ts` pins them in git (`data/` is not tracked).
- Routing truth is empirical (`decision:label`). Tasks that neither model solves count toward failures and cost but not accuracy, so routing n may be below 32.
- Wordings, thresholds and strategies are chosen on **dev only**. One configuration per track is then run **once** on held-out.
- "Best baseline" is the baseline with the best **dev** score on the track's primary metric, fixed before the Jev held-out run.
- Call errors become fail-open defaults and count as Jev's answer. More than 2% errors voids the run.
- Ambiguous cases count strictly in the primary metric; the lenient score is reported next to it.
- Costs use the standard rate, $0.042 per 1M input tokens with free output. The $0.021 introductory rate ends 2026-12-31.

## What this sample can show

Minimum detectable accuracy gain at α = 0.05 with 80% power (`computePowerAnalysis`):

| n | Two-proportion (70% baseline) | Paired McNemar, discordance 0.25 / 0.30 / 0.35 |
|---:|---:|---:|
| 32 (one track) | 25.9 pp | 24.3 / 26.7 / 29.0 pp |
| 96 (pooled) | 16.6 pp | 14.7 / 16.2 / 17.5 pp |

A single track can only confirm a large gain. A smaller positive difference is reported as **inconclusive**, not as a win. Any difference below the baseline's own run-to-run noise is treated as zero.

## Win criteria on held-out

Every condition in a row must hold. "Significant" means exact paired McNemar p < 0.05.

| Track | Primary | Guardrails | Latency and cost |
|---|---|---|---|
| Routing | Accuracy significantly above the best baseline | Regret (USD over the oracle) no higher; task failure rate at most 3 pp above always-strong | p50 ≤ 500 ms; decision cost ≤ 5% of the savings against always-strong |
| Triage | Accuracy significantly above the best baseline | Missed-escalation rate no higher; false-escalation rate at most 5 pp higher | p50 ≤ 500 ms; cost per event ≤ the `glm-5.3-flash` judge |
| Scope selection | Exact-set match significantly above the best baseline | `none_relevant` false-positive rate no higher; micro-F1 no lower | p50 ≤ 500 ms; cost per question ≤ the `glm-5.3-flash` judge |

**Replacement without an accuracy win:** Jev may still replace an *LLM* baseline if its accuracy is no lower, all guardrails hold, and it is at least 5x cheaper or 5x faster. That is a cost decision and is not evidence of better quality. It never justifies replacing the fixed rules, which are free.

Three primary tests are run. Raw p-values are reported together with Holm-adjusted ones, and a win needs the adjusted value.

## Experiments

One variable each. All run on **dev** (n = 16), so they select a configuration and do not prove an effect: "win" here means "adopt for the held-out run". Shared controls unless stated: `jev-1.16.0`, `strategy: "choice"`, `optionOrder: "ab"`, full state, no companion, default thresholds, same cases.

### E1. Choice or Noul fan-out
- **Variable:** `strategy` = `choice` or `noul_fanout`.
- **Controls:** shared; identical option descriptions.
- **Hypothesis:** fan-out helps scope selection, where several answers can be right, and does not help routing or triage, where exactly one is.
- **Primary metric:** exact-set match (scopes); accuracy (routing, triage).
- **Win criterion:** fan-out gets at least 2 more dev cases right on a track; otherwise keep Choice.
- **Learning if Jev loses:** if both fail on `multi_scope`, the limit is judging relevance and not the output format.

### E2. Companion Noul for `none_relevant`
- **Variable:** `companionNoul` off or on.
- **Controls:** shared, with the E1 winner for scopes.
- **Hypothesis:** a Choice always picks something, so the gate lowers false positives on `none_relevant`.
- **Primary metric:** `none_relevant` false-positive rate.
- **Win criterion:** fewer false positives and at most 1 relevant case lost.
- **Learning if Jev loses:** Jev cannot tell shared vocabulary from an answer; keep a code-side relevance floor.

### E3. Raw or compact state
- **Variable:** `compactState` off or on.
- **Controls:** shared, with E1 and E2 winners.
- **Hypothesis:** compact state helps on `large_irrelevant_state` and costs less; it may hide a signal in the clipped middle.
- **Primary metric:** accuracy on `large_irrelevant_state`, then overall.
- **Win criterion:** overall accuracy no lower and input tokens at least 30% lower.
- **Learning if Jev loses:** clipping removes evidence; filtering has to be content-aware.

### E4. Option order
- **Variable:** `optionOrder` = `ab` or `ba`.
- **Controls:** shared.
- **Hypothesis:** the docs report a lean toward the first option, so some decisions flip.
- **Primary metric:** share of decisions that flip.
- **Win criterion:** at most 1 of 16 flips per track means order can be ignored; otherwise average both orders and count the doubled cost.
- **Learning if Jev loses:** Choice probabilities near the boundary are not trustworthy; prefer fan-out.

### E5. Literal or explicit boundary criteria
- **Variable:** short criteria ("needs attention now") or the current ones, which spell out the boundaries. Needs a criteria override in the adapter first.
- **Controls:** shared; same labels and order.
- **Hypothesis:** Jev reads literally, so explicit boundaries help on `literal_reading` and `contradictory_signals`.
- **Primary metric:** accuracy on those two slices.
- **Win criterion:** explicit criteria get at least 2 more cases right across the tracks and lose none on `escalate`.
- **Learning if Jev loses:** the errors are not about wording; look at indirection instead.

### E6. Thresholds and abstaining
- **Variable:** `escalateThreshold` from 0.10 to 0.60 and `scopeThreshold` from 0.10 to 0.70 in steps of 0.05, plus handing cases below a confidence cut-off to `glm-5.3-flash`. Computed from stored probabilities without new Jev calls.
- **Controls:** shared, with the winners so far.
- **Hypothesis:** probabilities are calibrated well enough for a lower escalation threshold to cut misses cheaply.
- **Primary metric:** missed-escalation rate at a false-escalation rate of 20% or less; ECE and Brier score alongside.
- **Win criterion:** no missed escalations on dev within that limit, on a plateau at least 0.10 wide.
- **Learning if Jev loses:** the probabilities do not rank risk; use the label alone and drop the confidence logic.

### E7. Numbers and dates computed in code
- **Variable:** raw text, or raw text plus facts computed in code ("days until expiry: 2", "p95 changed 4.7x"). Needs a small extractor first.
- **Controls:** shared, triage only.
- **Hypothesis:** the documented weakness on numbers and dates disappears once code does the arithmetic.
- **Primary metric:** accuracy on `math_counting` and `date_time`.
- **Win criterion:** at least 2 more cases right on those slices and none lost elsewhere.
- **Learning if Jev loses:** if the fixed rules already solve these cases, Jev adds nothing and code should decide.

### E8. Brand or role framing
- **Variable:** options named by real model or by role. The adapter uses neutral labels, so the brand arm needs the same override as E5.
- **Controls:** shared, routing only, both option orders, the same 16 held-out probe cases the LLM routers use. This probe looks at picks and never at correctness, so it does not spend the held-out set.
- **Hypothesis:** `claude-sonnet-5-6` as a router favours its own family by name; Jev, which belongs to neither, does not.
- **Primary metric:** `brand_bias_delta`, with `order_bias_delta` as the check.
- **Win criterion:** absolute brand delta at most 0.10 for Jev and smaller than the lead self-router's.
- **Learning if Jev loses:** brand priors are not limited to the router's own family; hide model names everywhere.

## Order

E1, E2, E3, E4, E5, E7, E6 on dev, then freeze one configuration per track, then the single held-out run. E8 is independent.

## Known limits

- Cases are synthetic and written by one author (a Claude model). `claude-sonnet-5-6` may share that author's habits, and the relabeling run is a check by another model, not by people.
- The same author wrote the held-out cases and the fixed rules. Rules were scored on dev only, but the author knew the held-out themes, so the rule baseline may be slightly flattered. That makes the bar for Jev higher, not lower.
- Slices are small. Slice numbers explain results and do not decide them.

## Addendum, 2026-12-22 (pre-run, before any Jev call)

No Jev call has been made. Everything above stays as written; this records what changed around it.

### Cases

| Track | v1 (dev / held-out) | v2 (dev / held-out) | Total (dev / held-out) |
|---|---:|---:|---:|
| Routing | 48 (16 / 32) | none | 48 (16 / 32) |
| Triage | 48 (16 / 32) | 84 (16 / 68) | 132 (32 / 100) |
| Scope selection | 48 (16 / 32) | 84 (16 / 68) | 132 (32 / 100) |

The **v1 held-out set has already been seen by the baselines**. The **v2 held-out set is newly added**: no baseline or Jev result exists for it. Results are reported combined and per version, and only v2 held-out is clean for the fixed rules (see "Rule tuning").

### Power

Minimum detectable accuracy gain at α = 0.05 with 80% power:

| n | What it is | Two-proportion (70% baseline) | Paired McNemar, discordance 0.25 / 0.30 / 0.35 |
|---:|---|---:|---:|
| 32 | routing, or v1 of one track | 25.9 pp | 24.3 / 26.7 / 29.0 pp |
| 68 | v2 only, one track | 19.2 pp | 17.2 / 18.9 / 20.6 pp |
| 100 | triage or scope selection, combined | 16.3 pp | 14.4 / 15.9 / 17.1 pp |
| 232 | pooled held-out | 11.1 pp | 9.4 / 10.3 / 11.2 pp |

Routing accuracy drops cases that neither model solves reliably, so its n can be below 32.

### Routing labels: disclosure and fix

- **v1 rule was post-hoc.** The initial "> 50% of 3 runs" rule was tightened to 3/3 after the labels had been seen. The labeller's final v1 form was: cheap if 3/3, else strong if all strong runs passed, else the > 50% majority of cheap, then of strong.
- **Fix, fixed now:** 10 cheap runs per task. **Primary rule:** cheap if the cheap pass rate is at least 80%; else strong if the strong pass rate is at least 80%; else neither. The reason is a silent-retry risk of at most 20%. It is not chosen for class balance.
- **Sensitivity, always reported** for every router on dev and held-out, with the cheap / strong / neither counts: first 3 runs > 50%; first 3 runs all pass; 10 runs > 50%; 10 runs ≥ 80% (primary); 10 runs all pass. The two 3-run variants apply one threshold to both models, so they need not reproduce the v1 labels exactly.
- The existing labels have 3 cheap runs. `npm run decision:label -- --resume` adds 7 per task and keeps every stored run; strong is not re-run. `decision:baselines` refuses to score routing until this is done.

### Family-bias probe: what it can show

16 held-out cases × 4 framings = 64 calls per router, with one Claude model (`claude-sonnet-5-6`) and one GLM model (`glm-5.3-flash`). A null result here **does not refute** Tyler's post about cross-family self-preference.

### Rule tuning (dev only)

- **What prompted it:** the v1 held-out aggregate for scope selection (31.3% exact, 80% false positives on `none_relevant`, against 68.8% on v1 dev). No held-out case was inspected and every constant was chosen on the 32 dev cases, but v1 held-out is no longer clean for this baseline.
- **Scope selection:** the synonym table and the rule that let a decided scope silence others are gone. It is now IDF-weighted BM25 over title (2.5), summary (2) and episodes (1), with status weights, a two-term minimum, a score floor and a relative knee.

| Scope selection, dev | Exact before → after | Micro-F1 before → after | `none_relevant` FP before → after |
|---|---:|---:|---:|
| All 32 | 16/32 → 16/32 | 0.611 → 0.684 | 4/6 → 4/6 |
| v1 (16) | 11/16 → 11/16 | 0.667 → 0.765 | 1/3 → 1/3 |
| v2 (16) | 5/16 → 5/16 | 0.571 → 0.622 | 3/3 → 3/3 |

- **This is a small gain.** Only micro-F1 improved. A dev grid search of lexical settings peaked at 17/32, and no setting reduced false positives without losing many exact matches. Read the fixed rule as a fair lexical baseline that cannot tell shared words from an answer.
- **`current-prod`** still uses `server/scopes.ts` scoring with `PROD_SCOPE_FLOOR = 7`. A floor of 8 gives 11/32 against 9/32 on dev, but lower micro-F1 (0.460 against 0.500), so it is unchanged.
- **Triage rules are unchanged:** 16/16 on v1 dev and 8/16 on v2 dev. The v2 misses are about meaning (a resolved warning, an error count later cleared, a partial load reported as success, a stated freeze), not about noise-line filtering. Patterns for them would fit the dev cases only. The v2 gap means this baseline is weaker than its v1 score suggests.

### Scope v2 shares projects

The v2 scope cases draw on 8 synthetic projects with 134 distinct scopes. Dev and held-out share none, but held-out cases from one project are correlated. The confidence intervals and McNemar p-values assume independent cases, so treat borderline values with caution.

### Paired reporting

Held-out comparisons are reported combined, v1 and v2 (routing has v1 only): the accuracy difference, a Newcombe 95% interval and the exact McNemar p-value. They are exploratory and not adjusted for their number. The three primary tests and their Holm adjustment are as above.

### What counts as a Jev win when accuracy is tied

Accuracy must be non-inferior to the LLM baseline and all guardrails must hold. Then either:

- **(a)** Jev is at least 5x cheaper or at least 5x faster than that LLM baseline; or
- **(b)** its probabilities are calibrated well enough (Brier score and ECE) that a confidence-gated, fail-open policy beats the LLM baseline on the cost/accuracy Pareto frontier.

Neither **ever** justifies replacing the fixed rules, which are free.

### Open before the first Jev dev run

E1–E8 give their thresholds as case counts written for 16 dev cases. Triage and scope selection now have 32, so those counts need restating in a further addendum first.

## Addendum 2: Blind-Relabel Disagreement Review, v1 Fix, and Threshold Disclosure (Dec 22)

### 1. Review of v2 blind-relabel disagreements (11 cases)

All 11 v2 disagreements outside existing ambiguity sets (`deepseek-v4.1-flash` blind relabel vs. authored label) were reviewed directly from the case text and triage/scope policy (not from baseline scores). **Disclosure:** baseline runs had already completed before these edits were applied; baselines were rescored via `--resume` (reusing cached model outputs) and held-out manifests were refrozen.

| Case ID | Authored | Blind relabel | Decision | One-line rationale |
|---|---|---|---|---|
| `tr2-healthy-06` | `ignore` | `escalate` | **Keep** `ignore` | `DRY-RUN ERROR 412` happened before `fill_default_price` ran; the real pass indexed 188,204/188,204 with 0 rejected and verified cleanly. |
| `tr2-healthy-07` | `ignore` | `note` | **Mark ambiguous** `ignore\|note` | The 25s 503 was expected inside the scheduled window (`ignore`), yet the Postgres 16.4→16.6 upgrade finishing cleanly is reasonably worth a one-line record (`note`). |
| `tr2-healthy-08` | `ignore` | `note` | **Keep** `ignore` | Routine healthcheck tick during an explicitly normal post-newsletter spike with 20/20 healthy consumers draining above normal rate. |
| `tr2-healthy-12` | `ignore` | `note` | **Keep** `ignore` | Mid-deploy progress tick (traffic still 100% blue, switch queued) after a transient pre-registration 502 cleared and the 2-smoke gate passed. |
| `tr2-routine-10` | `note` | `ignore` | **Mark ambiguous** `note\|ignore` | Provisioning a new cluster node after `insufficient cpu` is a real state change worth logging (`note`), though self-healed autoscaling within SLO is also defensibly `ignore`. |
| `tr2-routine-11` | `note` | `ignore` | **Keep** `note` | User asked for non-enterprise tickets to wait for morning triage, and post-redesign confusion over moved saved filters is worth a one-line note even though solved. |
| `tr2-hard-06` | `note` | `escalate` | **Keep** `note` | Month-end ledger close finished cleanly at 03:05 (almost 3 hours before the 06:00 deadline), so escalating/waking the user is flatly wrong. |
| `tr2-hard-09` | `ignore` | `note` | **Keep** `ignore` | Routine nightly digest with 0 open incidents that only quotes yesterday's already-resolved incidents for context. |
| `tr2-ambig-09` | `note` (`note\|escalate`) | `ignore` | **Keep** `note` (`note\|escalate`) | Worker RSS tripled to 910 MB in 14h (projecting ~1.35 GB vs. 1.5 GB limit before the 03:00 restart), a real leak rather than ignorable steady health. |
| `tr2-ambig-12` | `ignore` (`ignore\|note`) | `escalate` | **Keep** `ignore` (`ignore\|note`) | Retaining one preview DB due to an explicit `keep` tag with an unknown owner is a minor oddity, not an urgent failure requiring `escalate`. |
| `sc2-multi-09` | `oversell, returns-flow, scanner-rollout` | `oversell, scanner-rollout` | **Mark ambiguous** (3-scope \| 2-scope) | `oversell` and `scanner-rollout` directly answer stock drift and data entry; `returns-flow` only governs refunds-after-inspection (useful contrast, but optional). |

### 2. v1 bug fix: `tr-routine-06`

In `server/decision/suite-triage.ts`, `tr-routine-06` was intended to be marked ambiguous (`note\|ignore`) after the v1 blind-relabel review, but used an unread `alt: ["ignore"]` property instead of `accept: ["note", "ignore"]`. We replaced `alt` with `accept: ["note", "ignore"]`, removed the dead `alt` field from `Spec`, and refroze the manifest. **Disclosure:** this changed the v1 triage held-out hash (`44d40507…` → `fd6609d3…`), the combined triage held-out hash (`84d5950e…` → `5ecc189a…`), and lenient scoring on `tr-routine-06` (while primary `ground_truth: "note"` is unchanged).

### 3. Routing 80% threshold disclosure and dev-only rule verification

- **Post-hoc origin of 80%:** The 80% (`>= 8/10`) reliability threshold was selected **after** the initial 3-run routing results had been seen (though fixed before any Jev run). It is justified by the product goal — routing to the cheap model only when silent-retry risk is at most 20% — rather than class balance, and all routing baselines are reported alongside **10-run majority** (`>50%`) and **10-run all-pass** (`10/10`), plus the 3-run variants.
- **Dev-only rule tuning check:** `fixed-rule` scores drop substantially from dev to combined held-out on every track (routing: 81.3% → 62.5%, −18.8 pp; triage: 75.0% → 51.0%, −24.0 pp; scope selection: 50.0% → 39.0%, −11.0 pp), consistent with dev-only constant tuning and no held-out fitting.
