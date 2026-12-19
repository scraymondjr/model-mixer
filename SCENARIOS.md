# SCENARIOS — flagship cross-mode benchmarks

Three scripted sessions. Replay each one word for word in Modes 0, 1, 2 and 3, then score it with the rubric at the end. Each turn names the model **slot** to use: **M** = main, **S** = specialist (a different provider from M), **C** = cheap. In Mode 1 the picked slot is the orchestrator unless the turn says otherwise, and the orchestrator decides what to delegate. In Modes 0, 2 and 3 the picked slot answers directly.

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

## Scoring rubric (1–5 per criterion, per scenario × mode)

| Criterion | 1 | 3 | 5 | How measured |
|---|---|---|---|---|
| **Context fidelity** | Misses most checkpoints or repeats ruled-out ideas | Misses 1–2 checkpoints | Passes every checkpoint | Checkpoint pass rate from traces (bot scores) |
| **Token / cache efficiency** | Same or more input tokens than Mode 0, no cache benefit | 20–50% fewer input tokens than Mode 0 | Over 50% fewer input tokens, with overhead calls (specialist, extractor, summarizer) counted | Total input + overhead tokens vs Mode 0; cached % |
| **Latency** | Feels slow: median turn over 2× Mode 0 | Within 1.5× Mode 0 | Same or faster than Mode 0 | Median and p90 turn wall time, including hops |
| **Feel** | Confusing or annoying to use | Usable with quirks | Natural, you'd keep using it | Your 1–5 rating after each run |

**Scorecard template** (one per scenario):

| Mode | Checkpoints passed | Input tokens (incl. overhead) | Cached % | Cost | Median latency | Fidelity 1–5 | Efficiency 1–5 | Latency 1–5 | Feel 1–5 | Notes (where context dropped) |
|---|---|---|---|---|---|---|---|---|---|---|
| 0 | | | | | | | | | | |
| 1 | | | | | | | | | | |
| 2 | | | | | | | | | | |
| 3 | | | | | | | | | | |

**Fairness notes**
- Count every call in a turn, including orchestrator hops, specialists, extractors and summarizers, toward tokens, cost and latency.
- Run modes back to back with the same model ids. Note provider-side cache effects (a repeated Mode 0 prefix may be cached from an earlier run).
- If a mode errors mid-run, rerun that mode only and note it.
