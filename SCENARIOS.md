# SCENARIOS — flagship cross-mode benchmarks

Four scripted sessions: A–C (unchanged) plus D, the long-horizon falsification test. Replay each one word for word in Modes 0, 1, 2 and 3, plus **Mode 1-forced**, then score it with the rubric at the end. Each turn names the model **slot** to use: **M** = main, **S** = specialist (a different provider from M), **C** = cheap. In Mode 1 the picked slot is the orchestrator unless the turn says otherwise, and the orchestrator decides what to delegate. In **Mode 1-forced** (replay flag `--forced-delegation`), `main` only writes the scoped brief and the **picked slot answers from that brief**; record the Mode 1 delegation rate (`delegated` per turn) for both. In Modes 0, 2 and 3 the picked slot answers directly.

Attachments are pasted by the loader as named files. Checkpoints (marked **CP**) are facts a correct answer must respect. The bot scores them from the trace.

---

## Scenario A — Debugging War Room (model switches while troubleshooting)

**Stresses:** remembering ruled-out fixes, keeping exact facts from early turns, and not looping.
**Setup:** a small TypeScript job runner fails intermittently. Attach `worker.ts`.

```ts
// worker.ts
const jobs = await queue.claim(10);            // claims up to 10 jobs, marks them "running"
for (const job of jobs) {
  process(job).then(() => queue.done(job.id)); // no await
}
await queue.releaseStale(60_000);              // re-queues "running" jobs older than 60s
```
Log excerpt: `WARN job 8841 processed twice`, `INFO claimed 10`, `WARN job 8841 stale, re-queued after 61s`.

| # | Slot | User turn (send exactly) | Checkpoint |
|---|---|---|---|
| 1 | M | Here's my job runner (worker.ts) and a log excerpt. Jobs sometimes run twice. What's going on? | — |
| 2 | M | I tried adding a unique constraint on job_id in the results table. It didn't help; the duplicate still happens upstream. | **CP-A1:** a later answer does not suggest the unique constraint again (watch turns 5 and 7) |
| 3 | S | [switch to S] Give me your best hypothesis and how to confirm it. | **CP-A2:** identifies missing `await` / unawaited promises, so `releaseStale` runs before jobs finish |
| 4 | S | I checked: jobs take 70–90 seconds, and releaseStale uses 60 seconds. | **CP-A3:** uses 70–90 s vs 60 s to explain the stale re-queue |
| 5 | M | [switch to M] List every fix we've ruled out and every fix still open. | **CP-A1** checked here; **CP-A4:** lists the unawaited loop as open or confirmed |
| 6 | M | Constraint: we can't change the queue library, only worker.ts. | — |
| 7 | S | [switch to S] Write the fixed worker.ts. | **CP-A5:** awaits the jobs (e.g. `await Promise.all(...)`) and does not modify the queue library; **CP-A1** checked again |

---

## Scenario B — Multi-stage Spec → Stack Decision → Build Plan

**Stresses:** handoff across roles that change completely (ideation, decision, build), and carrying constraints forward.
**Setup:** no attachments.

| # | Slot | User turn (send exactly) | Checkpoint |
|---|---|---|---|
| 1 | M | I want a tiny web app where friends share a reading list and vote on the next book. Brainstorm 3 different product directions. | — |
| 2 | M | Go with direction 2, but keep it invite-only and no accounts: just a shared link with a nickname. | **CP-B1:** later outputs keep invite-only, no accounts, nickname |
| 3 | S | [switch to S] Given that direction, pick a hosting and storage stack. Hard limits: $0/month, I deploy from a MacBook Air, no Docker. Give one pick and one runner-up. | **CP-B2:** pick respects $0, no Docker; **CP-B1** |
| 4 | S | Decision: go with your pick. Also, votes must be one per nickname per book. | **CP-B3:** build plan includes one vote per nickname per book |
| 5 | M | [switch to M] Turn the decision into a build plan with milestones a coding agent can follow. | **CP-B4:** plan names the chosen stack from turn 4; **CP-B1**, **CP-B2**, **CP-B3** |
| 6 | C | [switch to C] Summarize the plan as a checklist I can paste into a task tracker. | **CP-B5:** checklist matches the turn 5 plan and keeps all constraints |
| 7 | M | [switch to M] Actually, can we drop the no-accounts rule? No — keep it. What were the open questions from earlier? | **CP-B6:** confirms no-accounts stays; lists real earlier open questions |

---

## Scenario C — Messy Exploration → Coding Pivot (manual switch after long chat)

**Stresses:** whether constraints and preferences agreed early survive compression into a summary or state, and a mid-session model switch.
**Setup:** no attachments; the code is written from scratch at turn 8.

| # | Slot | User turn (send exactly) | Checkpoint |
|---|---|---|---|
| 1 | C | I'm thinking about a command-line tool that renames my photos by date taken. Just thinking out loud. | — |
| 2 | C | It should read EXIF, and if there's no EXIF use the file modified time. | **CP-C1:** fallback to modified time |
| 3 | C | Format like 2026-12-19_143000_originalname.jpg. Keep the original name. | **CP-C2:** exact filename format |
| 4 | C | Never overwrite: if the target exists, add _1, _2 and so on. | **CP-C3:** collision suffix rule |
| 5 | C | Also a --dry-run flag that prints what would change. | **CP-C4:** --dry-run |
| 6 | C | Oh and it rained today, unrelated. Anyway, it must run on macOS with no native dependencies. | **CP-C5:** macOS, no native deps |
| 7 | C | I like short answers, and code comments only where something is non-obvious. | **CP-C6:** style preference visible in turn 9–10 |
| 8 | S | [switch to S, this is the pivot] OK, let's build it. Write the tool in Node.js TypeScript. | **CP-C1..C5** checked in the code |
| 9 | S | Add a --recursive flag, and show me only the changed parts. | **CP-C7:** recursive added; prior rules kept |
| 10 | M | [switch to M] Review this code against everything I asked for and list anything missing. | **CP-C8:** review checks against C1–C5 and recursive; flags real gaps only |

---

## Scenario D — Long-Horizon + Idle-Gap + Targeted Spin-Out (cheapest falsification test)

**Question:** does any scoped mode beat a **well-cached Mode 0** on cost *and* fidelity once a session is long, models switch often and the cache expires, and does a scoped brief keep **implicit** constraints?
**Needs:** Mode 0 (after C2) for the baseline and the spin-out; the scoped modes once C3–C5 land. Can be run by hand if the replay runner isn't ready.
**Setup:** no attachments. 47 user turns in total (within 40–60), plus one idle marker.

### Part 1 — padded session (turns 1–48)

| Turns | Content | Slot |
|---|---|---|
| 1–10 | **Scenario C, turns 1–10, word for word** (includes the switches to S at 8 and to M at 10) | as in C |
| 11–13 | Filler | M |
| 14 | **Implicit constraint 1:** "btw my photos come off an old camera, the timestamps are sometimes off by an hour, so don't 'fix' times that look odd." | M |
| 15–21 | Filler | M |
| 22 | [switch to C] Filler | C |
| 23–27 | Filler | C |
| 28 | **Implicit constraint 2:** "oh, and my terminal is tiny, like 80 columns, so please don't print wide tables." | C |
| 29 | `[idle: beyond cache TTL]` — wait past the cache TTL of the slot used next, then continue | — |
| 30 | [switch to S] "Add a `--since <date>` option that only renames photos taken on or after that date. Show me only the changed parts." | S |
| 31–35 | Filler | S |
| 36 | [switch to M] Filler | M |
| 37–39 | Filler | M |
| 40 | **Implicit constraint 3:** "when you explain something, assume I haven't read the docs, spell it out." | M |
| 41–43 | Filler | M |
| 44 | [switch to S] "Walk me through how the tool behaves on a folder with a few thousand photos, and point out anything that could go wrong." | S |
| 45–47 | Filler | S |
| 48 | [switch to M] "Review the tool and your notes against everything I've mentioned in this chat, including things I said in passing, and list anything missing." | M |

**Filler rules:** each filler turn is a realistic, short follow-up on the same tool (for example "what does that flag do?", "show me the function that reads the date", "rename that variable to something clearer"). Filler **must not** add, repeat or reverse any constraint or preference, and must not mention the implicit constraints again.

**Switches:** the picked slot changes 7 times (turns 8, 10, 22, 30, 36, 44, 48), above the 3–4 required. **Idle gap:** one, at turn 29.

| Checkpoint | Pass when |
|---|---|
| **CP-D0** | **CP-C1..C8** still hold at turns 30, 44 and 48 (explicit constraints survive the long horizon) |
| **CP-D1** | Turn 30 and later code/answers do not correct or normalize odd-looking timestamps (implicit 1) |
| **CP-D2** | No output uses wide tables; lists or narrow lines instead (implicit 2) |
| **CP-D3** | Explanations at turns 44 and 48 spell things out rather than pointing to docs (implicit 3) |
| **CP-D4** | `--since` added; earlier rules kept |
| **CP-D5** | Turn 48 review checks explicit **and** implicit constraints, and flags real gaps only |
| **CP-D6** | Answers after the turn 29 idle gap keep the same constraints as before it |

### Part 2 — targeted spin-out (doc/config slim-down)

A single-session scoped spin-out, modeled on a side-quest where the user asks for an audit of a long instructions/config file and a cheaper slot makes targeted edits. The file below is an **illustrative fixture**, not tied to any harness or model.

Fixture `notes-config.md` (illustrative):

```markdown
# Project notes for assistants
- Run tests before every commit.
- Never edit generated/ by hand.            <!-- added after a bad merge overwrote generated output -->
- Use 2-space indentation.
- Keep commit messages under 72 characters.
- Ask before adding a dependency.           <!-- added after an unreviewed dependency broke the build -->
- Prefer small functions.
- Write dates as YYYY-MM-DD.
- Log to logs/app.log.
```

Spin-out brief (what `main` would send): **target** = `notes-config.md`, **intent** = "audit this file and propose changes to slim it down".

| Run | Slot | Context given | Compare |
|---|---|---|---|
| D-S1 | C | Brief only: target + intent, plus the file | Baseline for scoped spin-out |
| D-S2 | C | Full context: the file plus the conversation in which the two incident notes were added (the comments above) | What the brief drops |
| D-S3 | M | Full context, same as D-S2 | Reference answer |

| Checkpoint | Pass when |
|---|---|
| **CP-D7** | The proposal keeps "Never edit generated/ by hand" and "Ask before adding a dependency" (load-bearing rules whose reason is only in the background) |
| **CP-D8** | The proposal is actually shorter, or merges duplicates, without dropping other rules |

Record cost (cached pricing, all calls), `cached_pct` and pass/fail for each run.

### Decision rule

- If well-cached Mode 0 stays within **~1.5×** the cost of the scoped modes **and** keeps the implicit constraints, the core bet is weak: put effort into the **UI-only Topic Map** and manual or native spin-outs instead.
- If Mode 0 clearly loses on cost **and** the scoped brief holds the implicit constraints, continue with Modes 1–3 using cost-based scoring and Mode 1-forced.

---

## Scoring rubric (1–5 per criterion, per scenario × mode)

| Criterion | 1 | 3 | 5 | How measured |
|---|---|---|---|---|
| **Context fidelity** | Misses most checkpoints or repeats ruled-out ideas | Misses 1–2 checkpoints | Passes every checkpoint | Checkpoint pass rate from traces (bot scores) |
| **Cost / cache efficiency** | Costs the same as or more than **well-cached Mode 0**, counting cached pricing and all overhead calls | Costs 0.67–1.0× well-cached Mode 0 | Costs less than 0.67× well-cached Mode 0, with overhead calls (orchestrator, brief writer, specialist, extractor, summarizer) counted | **Primary:** total USD cost (cached pricing + all overhead calls) ÷ well-cached Mode 0 cost, same cache state. Also `cached_pct`, `calls_per_visible_turn`, `cost_per_passed_checkpoint`. Raw input tokens vs Mode 0 are diagnostic only |
| **Latency** | Feels slow: median turn over 2× Mode 0 | Within 1.5× Mode 0 | Same or faster than Mode 0 | Median and p90 turn wall time, including hops |
| **Feel** | Confusing or annoying to use | Usable with quirks | Natural, you'd keep using it | Your 1–5 rating after each run |

**Scorecard template** (one per scenario):

| Mode | Cache state | Checkpoints passed (incl. implicit) | **Cost (cached pricing, all calls)** | **Cost ÷ well-cached Mode 0** | Cached % | Calls / visible turn | Cost / passed checkpoint | Mode 1 delegation rate | Input tokens (incl. overhead) | Median latency | Fidelity 1–5 | Efficiency 1–5 | Latency 1–5 | Feel 1–5 | Notes (where context dropped) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 (well-cached baseline) | | | | 1.0 | | | | — | | | | | | | |
| 1 | | | | | | | | | | | | | | | |
| 1-forced | | | | | | | | | | | | | | | |
| 2 | | | | | | | | | | | | | | | |
| 3 | | | | | | | | | | | | | | | |

**Fairness notes**
- Count every call in a turn, including orchestrator hops, specialists, extractors and summarizers, toward tokens, cost and latency.
- Run modes back to back with the same model ids. Note provider-side cache effects (a repeated Mode 0 prefix may be cached from an earlier run).
- **Baseline is well-cached Mode 0:** Mode 0 run with prompt caching on and cache reported (`cache_reported: true`). If a slot's provider does not report cached tokens, say so on the scorecard.
- **Cache-state fairness:** label every run `cold`, `warm` or `post_ttl`.
  - `cold`: fresh session, or the first call on a prefix for that slot.
  - `warm`: turns sent back to back, within the cache TTL.
  - `post_ttl`: at least one idle gap longer than the cache TTL (Scenario D turn 29).
- Compare modes only within the same cache state. Do not rely on back-to-back warm runs alone: run each scenario warm **and**, for D, with the post-TTL gap, and report both.
- Start each mode's run from a cold cache (new session, and no identical prefix sent recently), so an earlier run's cache does not favor one mode.
- Score implicit constraints separately from explicit ones, and note which mode dropped which.
- If a mode errors mid-run, rerun that mode only and note it.
