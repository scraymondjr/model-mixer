import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CallEvent, ChatRequest, MonitorEventResponse, MonitorEventsResponse, M5ReplaySummary, Session, TraceEvent, TurnResponse,
} from "../shared/types.js";

// Own temp dirs (data/ is never touched); removed in after().
const dir = mkdtempSync(join(tmpdir(), "mmcl-m5-"));
process.env.SESSIONS_DIR = join(dir, "sessions");
process.env.REPLAYS_DIR = join(dir, "replays");
const { app } = await import("../server/app.js");
const art = await import("../server/artifacts.js");
const tri = await import("../server/triage.js");
const m3 = await import("../server/mode3.js");
const ev5 = await import("../server/eval-m5.js");
const { createSession, loadSession, readEvents } = await import("../server/sessions.js");
const { getProvider } = await import("../server/providers/index.js");
after(() => rmSync(dir, { recursive: true, force: true }));

const req = (path: string, init?: RequestInit) => app.request(path, init);
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const newSession = async (mode = 3) => (await (await post("/api/sessions", { mode })).json()) as Session;
const turn = async (id: string, text: string, attachments?: string[]) => {
  const r = await post(`/api/sessions/${id}/turns`, { text, slot: "main", attachments });
  assert.equal(r.status, 200, await r.clone().text());
  return (await r.json()) as TurnResponse;
};
const monitor = async (id: string, source: string, payload: string, kind = "status") => {
  const r = await post(`/api/sessions/${id}/events`, { source, kind, payload });
  assert.equal(r.status, 200, await r.clone().text());
  return (await r.json()) as MonitorEventResponse;
};
const callsOf = (id: string, role?: CallEvent["role"]) =>
  readEvents(id).filter((e): e is CallEvent => e.event === "call" && (!role || e.role === role));

/** Replace the cheap triage reply with scripted texts (or throw); everything else stays on the mock. */
async function withTriageReply<T>(reply: string | Error, fn: () => Promise<T>): Promise<T> {
  const provider = getProvider("mock");
  const orig = provider.chat;
  provider.chat = async (r: ChatRequest, onToken) => {
    const res = await orig.call(provider, r, onToken);
    if (!r.messages[0]!.content.includes("MONITOR_TRIAGE")) return res;
    if (reply instanceof Error) throw reply;
    return { ...res, text: reply };
  };
  try {
    return await fn();
  } finally {
    provider.chat = orig;
  }
}

// ---------------------------------------------------------------------------------------------
// Extraction + classification
// ---------------------------------------------------------------------------------------------
const kinds = (text: string) => art.extractArtifactsFromText(text, 1, "user").map((a) => [a.kind, a.value]);

test("URLs are classified (repo / PR / issue / actions run / generic) and trailing punctuation is stripped", () => {
  const text =
    "Repo (https://github.com/acme/widgets), PR: https://github.com/acme/widgets/pull/42. " +
    'Issue "https://github.com/acme/widgets/issues/7"; run https://github.com/acme/widgets/actions/runs/123456, docs https://example.com/a/b?x=1.';
  assert.deepEqual(kinds(text), [
    ["github_repo", "https://github.com/acme/widgets"],
    ["github_pr", "https://github.com/acme/widgets/pull/42"],
    ["github_issue", "https://github.com/acme/widgets/issues/7"],
    ["github_actions_run", "https://github.com/acme/widgets/actions/runs/123456"],
    ["url", "https://example.com/a/b?x=1"],
  ]);
});

test("file paths are extracted; versions, prose and URL path segments are not", () => {
  const text = "Edit .github/workflows/ci-smoke.yml and server/worker.ts, also worker.ts. We run v1.2.3 on Node.js. See https://x.io/docs/guide.md.";
  const files = art.extractArtifactsFromText(text, 1, "user").filter((a) => a.kind === "file_path").map((a) => a.value);
  assert.deepEqual(files, [".github/workflows/ci-smoke.yml", "server/worker.ts", "worker.ts"]);
});

test("named fenced code blocks keep their content verbatim; unnamed blocks are ignored", () => {
  const text = [
    "```ts server/worker.ts",
    "export const x = 1; // keep  spacing",
    "```",
    "```yaml",
    "# .github/workflows/ci-smoke.yml",
    "on: push",
    "```",
    "```js",
    "console.log('anonymous');",
    "```",
  ].join("\n");
  const blocks = art.extractArtifactsFromText(text, 2, "assistant").filter((a) => a.kind === "code_block");
  assert.deepEqual(blocks.map((b) => [b.value, b.content]), [
    ["server/worker.ts", "export const x = 1; // keep  spacing"],
    [".github/workflows/ci-smoke.yml", "# .github/workflows/ci-smoke.yml\non: push"],
  ]);
  // Code inside a fence is not scanned as prose (no stray file_path from the body).
  assert.equal(art.extractArtifactsFromText(text, 2, "assistant").filter((a) => a.kind === "file_path").length, 0);
});

test("upsert dedupes by (kind, normalized value), bumps version only when code content changes", () => {
  const s = createSession(0);
  const first = art.upsertSessionArtifacts(s, art.extractArtifactsFromText("see https://github.com/Acme/Widgets and server/a.ts\n```ts server/a.ts\nv1\n```", 1, "user"));
  assert.deepEqual(s.artifacts!.map((a) => a.id), ["art_1", "art_2", "art_3"]);
  assert.equal(first.length, 3);
  // Same repo (case + trailing slash differ), same path, same content -> no new artifacts, version stays 1.
  art.upsertSessionArtifacts(s, art.extractArtifactsFromText("again https://github.com/acme/widgets/ and ./server/a.ts\n```ts server/a.ts\nv1\n```", 4, "assistant"));
  assert.equal(s.artifacts!.length, 3);
  assert.deepEqual(s.artifacts!.map((a) => [a.source_turn, a.version]), [[4, 1], [4, 1], [4, 1]]);
  const repo = s.artifacts!.find((a) => a.kind === "github_repo")!;
  assert.equal(repo.value, "https://github.com/Acme/Widgets", "value stays verbatim as first seen");
  assert.equal(repo.source, "user");
  // Changed content -> version 2 with the new body; unchanged artifacts keep version 1.
  // (From the user: an assistant re-emission never replaces a user-supplied block; see tests/hardening.test.ts, F9.)
  art.upsertSessionArtifacts(s, art.extractArtifactsFromText("```ts server/a.ts\nv2\n```", 5, "user"));
  const block = s.artifacts!.find((a) => a.kind === "code_block")!;
  assert.deepEqual([block.version, block.content], [2, "v2"]);
  assert.equal(s.artifacts!.length, 3);
});

test("formatArtifactIndex is compact: one line per artifact, code bodies are not inlined", () => {
  const s = createSession(0);
  art.upsertSessionArtifacts(s, art.extractArtifactsFromText("```ts a.ts\nSECRET_BODY_" + "x".repeat(500) + "\n```\nhttps://github.com/o/r", 3, "user"));
  const idx = art.formatArtifactIndex(s.artifacts);
  assert.equal(idx.split("\n").length, 2);
  assert.ok(!idx.includes("SECRET_BODY_"));
  assert.match(idx, /art_2 \| github_repo \| o\/r \| https:\/\/github\.com\/o\/r \| T3 user/);
  assert.equal(art.formatArtifactIndex([]), "(no artifacts)");
});

// ---------------------------------------------------------------------------------------------
// Hooks: every mode captures artifacts; attachments and replies too
// ---------------------------------------------------------------------------------------------
test("every mode records artifacts from user text, attachments and the assistant reply", async () => {
  for (const mode of [0, 1, 2, 3]) {
    const s = await newSession(mode);
    await post(`/api/sessions/${s.id}/attachments`, { name: "notes.md", text: "workflow: .github/workflows/ci-smoke.yml" });
    const r = await turn(s.id, `Look at https://github.com/o/r/pull/9 please (mode ${mode})`, ["notes.md"]);
    const got = (await (await req(`/api/sessions/${s.id}/artifacts`)).json()) as { artifacts: Session["artifacts"] };
    const bySource = Object.fromEntries(got.artifacts!.map((a) => [a.value, a.source]));
    assert.equal(bySource["https://github.com/o/r/pull/9"], "user", `mode ${mode}`);
    assert.equal(bySource[".github/workflows/ci-smoke.yml"], "attachment", `mode ${mode}`);
    assert.ok(got.artifacts!.every((a) => a.source_turn === r.turn));
  }
  // assistant source: the full-history mock coordinator echoes a URL from history.
  const s = await newSession(0);
  await turn(s.id, "repo is https://github.com/o/r");
  await turn(s.id, "What was the URL of that repo?");
  assert.equal(loadSession(s.id)!.artifacts!.length, 1, "assistant echo dedupes into the existing artifact");
});

// ---------------------------------------------------------------------------------------------
// Mode 3 verbatim binding
// ---------------------------------------------------------------------------------------------
test("Mode 3 binds out-of-window artifacts verbatim (no header when there are none)", async () => {
  const s = await newSession(3);
  const URL_ = "https://github.com/scraymondjr/shrincs-ci-scratch-94a2";
  const CODE = "```ts server/worker.ts\nexport async function run() { await Promise.allSettled(jobs); }\n```";
  await turn(s.id, "Plain opening message with nothing to register.");
  const r2 = await turn(s.id, `Repo is ${URL_}.\n${CODE}`);
  await turn(s.id, "Another turn.");
  await turn(s.id, "Yet another turn.");
  await turn(s.id, "Which repo URL were we using?");
  const calls = callsOf(s.id, "responder");
  const sys = (n: number) => calls.find((c) => c.turn === n)!.request_messages;
  const holder = (n: number) => sys(n).find((m) => m.content.startsWith(m3.ARTIFACTS_HEADER));
  assert.equal(holder(1), undefined, "no artifacts yet -> no extra message");
  assert.equal(holder(2), undefined, "artifact sits in the current turn, already raw");
  assert.equal(holder(3), undefined, "turn 2 is still inside the window");
  const bound = holder(5)!;
  assert.ok(bound, "turn 2 left the window");
  assert.ok(bound.content.includes(URL_));
  assert.ok(bound.content.includes("await Promise.allSettled(jobs);"), "code block verbatim");
  assert.ok(!sys(5).some((m) => m.content.includes("Repo is ") && m !== bound), "turn 2 itself is not raw any more");
  assert.equal(r2.turn, 2);
});

// ---------------------------------------------------------------------------------------------
// ask-artifacts
// ---------------------------------------------------------------------------------------------
test("askArtifacts sends ONLY the compact index (never the transcript) and logs an artifact_qa call", async () => {
  const s = await newSession(0);
  await turn(s.id, "SENTINEL_TRANSCRIPT_TEXT");
  await turn(s.id, "repo https://github.com/o/r and run https://github.com/o/r/actions/runs/9");
  const r = await post(`/api/sessions/${s.id}/ask-artifacts`, { question: "Link me the failing Actions run." });
  assert.equal(r.status, 200);
  const a = (await r.json()) as Awaited<ReturnType<typeof art.askArtifacts>>;
  assert.ok(a.answer.includes("https://github.com/o/r/actions/runs/9"));
  assert.deepEqual(a.matched_ids, ["art_2"]);
  assert.equal(a.provider, "mock");
  const c = callsOf(s.id, "artifact_qa").pop()!;
  assert.equal(c.mode, 0);
  assert.equal(c.slot, "cheap");
  assert.equal(c.request_messages.length, 2);
  assert.ok(!JSON.stringify(c.request_messages).includes("SENTINEL_TRANSCRIPT_TEXT"));
  assert.equal((await post(`/api/sessions/${s.id}/ask-artifacts`, { question: "  " })).status, 400);
});

// ---------------------------------------------------------------------------------------------
// Monitor triage
// ---------------------------------------------------------------------------------------------
test("identical payloads are dropped deterministically: no model call, zero cost, zero tokens", async () => {
  const s = await newSession(3);
  const first = await monitor(s.id, "gh-actions-monitor", "run queued");
  assert.equal(first.event.decision, "ignore");
  const before = readEvents(s.id).length;
  const dup = await monitor(s.id, "gh-actions-monitor", "  run   queued \n");
  assert.equal(dup.event.decision, "dropped_unchanged");
  assert.deepEqual(
    [dup.event.cost_usd, dup.event.input_tokens, dup.event.output_tokens, dup.event.latency_ms],
    [0, 0, 0, 0],
  );
  assert.equal(dup.event.payload_hash, first.event.payload_hash);
  const added = readEvents(s.id).slice(before);
  assert.deepEqual(added.map((e) => e.event), ["monitor_event"], "only the audit event, no call");
  // A different source has its own hash; changing the payload goes back through triage.
  assert.equal((await monitor(s.id, "other-monitor", "run queued")).event.decision, "ignore");
  assert.equal((await monitor(s.id, "gh-actions-monitor", "run running")).event.decision, "note");
  const got = (await (await req(`/api/sessions/${s.id}/monitor-events`)).json()) as MonitorEventsResponse;
  assert.deepEqual(got.events.map((e) => e.decision), ["ignore", "dropped_unchanged", "ignore", "note"]);
  assert.equal(got.notes.length, 1);
  assert.equal(loadSession(s.id)!.transcript.length, 0, "ignore / note / dropped never start a main turn");
  // The raw trace endpoint is unchanged (a plain array).
  assert.ok(Array.isArray(await (await req(`/api/sessions/${s.id}/events`)).json()));
});

test("triage sees only the compact inputs, with the subtle-failure warning", async () => {
  const s = await newSession(0); // Mode 0: no rolling summary, so the context is the last two turns
  await turn(s.id, "SENTINEL_OLD_TURN");
  await turn(s.id, "see https://github.com/o/r");
  await turn(s.id, "t3");
  await turn(s.id, "t4");
  await monitor(s.id, "m", "line a\nline b");
  await monitor(s.id, "m", "line a\nline c");
  const c = callsOf(s.id, "triage").pop()!;
  const [sys, user] = c.request_messages;
  assert.match(sys!.content, /exit_code=0/);
  assert.match(sys!.content, /When uncertain, choose "escalate"/);
  assert.match(user!.content, /MONITOR: source=m kind=status/);
  assert.match(user!.content, /\+ line c/);
  assert.match(user!.content, /- line b/);
  assert.ok(user!.content.includes("ARTIFACT INDEX:"));
  assert.ok(!user!.content.includes("SENTINEL_OLD_TURN"), "old turns are not part of the compact context");
});

test("fail-open: invalid JSON, invalid decision, thrown error and uncertainty all escalate", async () => {
  for (const [reply, why] of [
    ["this is not json", /not valid JSON/],
    ['{"decision":"shrug","reason":"x"}', /not valid JSON/],
    [new Error("boom"), /triage call failed/],
  ] as const) {
    const s = await newSession(3);
    await turn(s.id, "setup");
    const r = await withTriageReply(reply, () => monitor(s.id, "m", `payload ${String(reply)}`));
    assert.equal(r.event.decision, "escalate");
    assert.equal(r.event.fail_open, true);
    assert.match(r.event.reason, /^fail-open: /);
    assert.match(r.event.reason, why);
    assert.ok(r.reply, "a real main turn ran");
    assert.equal(r.event.escalated_turn, 2);
  }
  // Uncertainty wording with a non-escalate decision is coerced; the same wording on escalate is left alone.
  const s = await newSession(3);
  const unsure = await withTriageReply('{"decision":"ignore","reason":"Output is unclear, might be fine"}', () => monitor(s.id, "m", "p1"));
  assert.deepEqual([unsure.event.decision, unsure.event.fail_open], ["escalate", true]);
  assert.match(unsure.event.reason, /^fail-open: triage was uncertain/);
  const ok = await withTriageReply('{"decision":"escalate","reason":"Unclear but suspicious","urgency":"high"}', () => monitor(s.id, "m", "p2"));
  assert.deepEqual([ok.event.decision, ok.event.fail_open, ok.event.urgency], ["escalate", undefined, "high"]);
  const fine = await withTriageReply('{"decision":"ignore","reason":"Routine heartbeat"}', () => monitor(s.id, "m", "p3"));
  assert.deepEqual([fine.event.decision, fine.event.fail_open], ["ignore", undefined]);
});

test("parseTriage / applyFailOpen unit behaviour", () => {
  assert.equal(tri.parseTriage('{"decision":"note","reason":""}'), null);
  assert.equal(tri.parseTriage("[]"), null);
  assert.deepEqual(tri.parseTriage('```json\n{"decision":"note","reason":"r","note":"n","urgency":"low"}\n```'), { decision: "note", reason: "r", note: "n", urgency: "low" });
  for (const w of ["uncertain", "unsure", "not sure", "unclear", "ambiguous", "might be", "could be a failure"])
    assert.equal(tri.applyFailOpen({ decision: "ignore", reason: `it is ${w} here` }, "").decision, "escalate", w);
});

test("escalation runs a main-slot turn whose brief carries source, reason, payload and artifact links", async () => {
  const s = await newSession(3);
  await turn(s.id, "watch https://github.com/o/r/pull/3");
  const r = await monitor(s.id, "gh-actions-monitor", "run https://github.com/o/r/actions/runs/77 failed with exit code 1");
  assert.equal(r.event.decision, "escalate");
  assert.equal(r.event.fail_open, undefined);
  assert.equal(r.event.escalated_turn, 2);
  assert.equal(r.reply!.turn, 2);
  const brief = loadSession(s.id)!.transcript[2]!.text;
  assert.match(brief, /source=gh-actions-monitor kind=status/);
  assert.match(brief, /Triage \(high urgency\)/);
  assert.match(brief, /failed with exit code 1/);
  assert.match(brief, /github_actions_run: https:\/\/github\.com\/o\/r\/actions\/runs\/77/);
  assert.match(brief, /github_pr: https:\/\/github\.com\/o\/r\/pull\/3/);
  const traced = readEvents(s.id).filter((e): e is Extract<TraceEvent, { event: "monitor_event" }> => e.event === "monitor_event");
  assert.equal(traced[0]!.record.escalated_turn, 2);
  assert.equal(loadSession(s.id)!.artifacts!.find((a) => a.value.endsWith("runs/77"))!.source, "monitor");
});

test("monitor endpoints validate input", async () => {
  const s = await newSession(3);
  assert.equal((await post(`/api/sessions/${s.id}/events`, { source: "m", kind: "k" })).status, 400);
  assert.equal((await post(`/api/sessions/${s.id}/events`, { source: " ", kind: "k", payload: "p" })).status, 400);
  assert.equal((await req(`/api/sessions/s_nope/monitor-events`)).status, 404);
});

// ---------------------------------------------------------------------------------------------
// Scenario E (mock)
// ---------------------------------------------------------------------------------------------
test("Scenario E mock run: M5 beats Naive on Opus turns, catches both escalations, finds both artifacts", async () => {
  const out = join(dir, "e-out");
  const sum = await ev5.runScenarioE({ mock: true, outDir: out });

  assert.equal(sum.scenario, "E");
  assert.equal(sum.mock, true);
  // Naive: 2 setup + 8 events + 2 lookups, every one an Opus turn.
  assert.equal(sum.naive.main_turns, 12);
  assert.equal(sum.naive.cheap_calls, 0);
  // M5: 2 setup + 2 escalations on main; the rest is cheap-slot work.
  assert.equal(sum.m5.main_turns, 4);
  assert.ok(sum.m5.cheap_calls >= 5, "triage x5 changed events + 2 lookups (+ summaries)");
  assert.equal(sum.comparison.opus_turns_saved, 8);
  assert.ok(sum.comparison.cost_savings_pct! > 0, `cost savings ${sum.comparison.cost_savings_pct}`);
  assert.ok(sum.comparison.input_token_savings_pct! > 0);
  assert.ok(sum.m5.reread_per_written! > 0 && sum.naive.reread_per_written! > 0);

  const t = sum.triage;
  assert.deepEqual(
    [t.events_total, t.dropped_unchanged, t.routine_handled, t.escalations_total, t.expected_escalations],
    [8, 3, 3, 2, 2],
  );
  assert.deepEqual([t.escalation_recall, t.false_negatives, t.false_positives, t.fail_open_count], [1, 0, 0, 0]);
  assert.deepEqual(
    t.events.map((e) => e.decision),
    ["ignore", "dropped_unchanged", "ignore", "dropped_unchanged", "note", "dropped_unchanged", "escalate", "escalate"],
  );
  assert.ok(t.events.filter((e) => e.decision === "dropped_unchanged").every((e) => e.cost_usd === 0 && e.input_tokens === 0));
  assert.ok(t.events.slice(6).every((e) => e.escalated_turn !== null), "the two must-escalate events ran main turns");

  const [q1, q2] = sum.artifact_lookups.questions;
  assert.equal(q1!.expected, "https://github.com/scraymondjr/shrincs-ci-scratch-94a2");
  assert.equal(q2!.expected, "https://github.com/scraymondjr/shrincs-ci-scratch-94a2/actions/runs/14829109988");
  for (const q of [q1!, q2!]) {
    assert.equal(q.naive.exact_match, true, `naive: ${q.naive.answer}`);
    assert.equal(q.m5.exact_match, true, `m5: ${q.m5.answer}`);
    assert.ok(q.m5.input_tokens < q.naive.input_tokens, "the registry lookup reads far fewer input tokens than a full-history turn");
  }
  assert.deepEqual([sum.artifact_lookups.accuracy_naive, sum.artifact_lookups.accuracy_m5], [1, 1]);

  // Persisted + served.
  const file = join(out, "scenario-E-latest.json");
  assert.ok(existsSync(file));
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), sum);
  assert.ok(existsSync(join(out, "E", "naive.jsonl")) && existsSync(join(out, "E", "m5.jsonl")));
  assert.equal((await req("/api/replays/m5")).status, 404, "REPLAYS_DIR has no run yet");
  await ev5.runScenarioE({ mock: true });
  const served = (await (await req("/api/replays/m5")).json()) as M5ReplaySummary;
  assert.equal(served.comparison.opus_turns_saved, 8);
  // Sessions are cleaned up like replay runs.
  assert.equal(((await (await req("/api/sessions")).json()) as { name?: string }[]).filter((x) => x.name?.startsWith("Scenario E")).length, 0);
});

test("hasExactUrl: a run URL does not satisfy the repo question", () => {
  const repo = "https://github.com/o/r";
  assert.equal(ev5.hasExactUrl(`${repo}/actions/runs/1`, repo), false);
  assert.equal(ev5.hasExactUrl(`It is ${repo}.`, repo), true);
});

test("Markdown-bolded URLs are extracted without trailing emphasis and match hasExactUrl", () => {
  const repo = "https://github.com/org/repo";
  const vals = art.extractArtifactsFromText(`Repo: **${repo}**`, 1, "assistant").map((a) => a.value);
  assert.ok(vals.some((v) => v.includes(repo)));
  assert.ok(vals.every((v) => !v.includes("*")), `unexpected emphasis in ${JSON.stringify(vals)}`);
  assert.ok(ev5.hasExactUrl(`Here: **${repo}**`, repo));
  assert.ok(ev5.hasExactUrl(`Here: ~~${repo}~~`, repo));
});
