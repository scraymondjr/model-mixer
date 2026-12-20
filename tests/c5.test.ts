import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallEvent, Session, SummaryUpdateEvent, TraceEvent, TurnResponse, TurnSummaryEvent } from "../shared/types.js";

// Own temp SESSIONS_DIR (data/ is never touched); removed in after().
const dir = mkdtempSync(join(tmpdir(), "mmcl-c5-"));
process.env.SESSIONS_DIR = dir;
const { app } = await import("../server/app.js");
const m3 = await import("../server/mode3.js");
const { estTokens } = await import("../server/common.js");
after(() => rmSync(dir, { recursive: true, force: true }));

const req = (path: string, init?: RequestInit) => app.request(path, init);
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const newSession = async (body: Record<string, unknown> = { mode: 3 }) => {
  const r = await post("/api/sessions", body);
  assert.equal(r.status, 201);
  return (await r.json()) as Session;
};
const turn = async (id: string, text: string, slot = "main", attachments?: string[]) => {
  const r = await post(`/api/sessions/${id}/turns`, { text, slot, attachments });
  assert.equal(r.status, 200, await r.clone().text());
  return (await r.json()) as TurnResponse;
};
const events = async (id: string) => (await (await req(`/api/sessions/${id}/events`)).json()) as TraceEvent[];
const calls = (ev: TraceEvent[], role?: CallEvent["role"], t?: number) =>
  ev.filter((e): e is CallEvent => e.event === "call" && (!role || e.role === role) && (t === undefined || e.turn === t));
const responder = (ev: TraceEvent[], t: number) => calls(ev, "responder", t)[0]!;
const getSession = async (id: string) => (await (await req(`/api/sessions/${id}`)).json()) as Session;

const SENTINEL = "SENTINEL_KAKAPO_9031";
const T1 = `I want a CLI that renames photos by date taken. It must run on macOS with no native dependencies. Unrelated: my parrot is called ${SENTINEL}.`;
const T2 = "Decision: write it in TypeScript because the team knows it.";
const T3 = "Add a --dry-run flag that prints planned renames.";
const T4 = "What's next?";

test("Mode 3 prompt = system + summary + last 2 turns + current; turn 1 never reaches turn 4 raw", async () => {
  const s = await newSession();
  const r1 = await turn(s.id, T1);
  const r2 = await turn(s.id, T2, "specialist");
  const r3 = await turn(s.id, T3, "cheap");
  const r4 = await turn(s.id, T4);
  const ev = await events(s.id);
  const roles = (n: number) => responder(ev, n).request_messages.map((m) => m.role);

  // Turns 1-3: no turn has left the window yet before the responder runs -> no summary message.
  assert.deepEqual(roles(1), ["system", "user"]);
  assert.deepEqual(roles(2), ["system", "user", "assistant", "user"]);
  assert.deepEqual(roles(3), ["system", "user", "assistant", "user", "assistant", "user"]);
  // Turn 4: system + [Summary] + turns 2-3 (user+assistant) + turn 4.
  const p4 = responder(ev, 4).request_messages;
  assert.deepEqual(p4.map((m) => m.role), ["system", "user", "user", "assistant", "user", "assistant", "user"]);
  assert.equal(p4[0]!.content, m3.MODE3_SYSTEM);
  assert.ok(p4[1]!.content.startsWith(`${m3.SUMMARY_HEADER}\n`));
  assert.deepEqual(p4.slice(2).map((m) => m.content), [T2, r2.reply.text, T3, r3.reply.text, T4]);
  assert.deepEqual(responder(ev, 4).window, [2, 3]);
  assert.equal(responder(ev, 4).summary_covers_through_turn, 1);

  // Strict isolation: turn 1 (user text, sentinel, assistant reply) is not in turn 4's prompt as raw text.
  const json4 = JSON.stringify(p4);
  assert.ok(JSON.stringify(responder(ev, 3).request_messages).includes(SENTINEL), "sanity: turn 3 still had turn 1 raw");
  assert.ok(!json4.includes(SENTINEL), "sentinel from aged-out turn 1 must not appear");
  assert.ok(!json4.includes("Unrelated: my parrot"));
  assert.ok(!p4.some((m) => m.content === T1));
  assert.ok(!json4.includes(r1.reply.text));
  // ...but its constraint reaches the model through the summary.
  assert.ok(p4[1]!.content.includes("must run on macOS with no native dependencies"));

  // Summarizer: runs after turn 3 (turn 1 aged out) and after turn 4 (turn 2 aged out).
  const sm = calls(ev, "summarizer");
  assert.deepEqual(sm.map((c) => [c.turn, c.summary_covers_through_turn]), [[3, 1], [4, 2]]);
  for (const c of sm) {
    assert.equal(c.slot, "cheap");
    assert.equal(c.mode, 3);
    assert.equal(c.request_messages[0]!.content, m3.SUMMARIZER_PROMPT);
    assert.ok(c.usage.input_tokens > 0 && c.usage.output_tokens > 0);
    assert.equal(typeof c.usage.cached_input_tokens, "number");
    assert.equal(c.cached_pct, Math.round((c.usage.cached_input_tokens / c.usage.input_tokens) * 1000) / 1000);
    assert.equal(typeof c.latency_ms, "number");
    assert.ok("cost_usd" in c.usage);
  }
  // Summarizer input = previous summary + ONLY the turns leaving the window.
  const in3 = sm[0]!.request_messages[1]!.content;
  assert.ok(in3.startsWith("PREVIOUS SUMMARY:\n(none)\n\nNEW TURNS"));
  assert.ok(in3.includes(`--- T1 USER ---\n${T1}`) && in3.includes("--- T1 ASSISTANT ---"));
  assert.ok(!in3.includes("--- T2") && !in3.includes("--- T3"));
  const in4 = sm[1]!.request_messages[1]!.content;
  assert.ok(in4.includes(`PREVIOUS SUMMARY:\n${sm[0]!.summary_text}`));
  assert.ok(in4.includes("--- T2 USER ---") && !in4.includes("--- T1 USER") && !in4.includes("--- T3"));

  // turn_summary counts the summarizer as overhead.
  const sums = ev.filter((e): e is TurnSummaryEvent => e.event === "turn_summary");
  assert.deepEqual(sums.map((x) => x.calls), [1, 1, 2, 2]);
  const su = ev.filter((e): e is SummaryUpdateEvent => e.event === "summary_update");
  assert.deepEqual(su.map((e) => [e.turn, e.from_turn, e.covers_through_turn]), [[3, 1, 1], [4, 2, 2]]);

  // Turn responses and GET /api/sessions/:id expose the summary for the Summary panel.
  assert.equal(r1.rolling_summary, undefined);
  assert.equal(r3.rolling_summary?.covers_through_turn, 1);
  assert.equal(r4.rolling_summary?.covers_through_turn, 2);
  assert.equal(r4.rolling_summary?.updated_at_turn, 4);
  const got = await getSession(s.id);
  assert.deepEqual(got.summary, r4.rolling_summary);
  assert.equal(got.summary!.text, sm[1]!.summary_text);
  assert.ok(got.summary!.text.includes("DECISIONS"));
  assert.ok(got.summary!.text.includes("write it in TypeScript"));
  // Persisted to *.state.json; full transcript still kept on disk.
  const disk = JSON.parse(readFileSync(join(dir, `${s.id}.state.json`), "utf8")) as Session;
  assert.deepEqual(disk.summary, got.summary);
  assert.equal(disk.transcript.length, 8);
});

test("summary stays <= 500 tokens over a long run; constraints/decisions from aged-out turns survive", async () => {
  const s = await newSession();
  const texts = [
    "I want a data exporter for our warehouse tables.",
    "Decision: use Parquet as the output format because analysts already read it.",
    // Each turn adds a constraint AND a (droppable) fact: the summary must hit its budget.
    ...Array.from({ length: 8 }, (_, i) =>
      `Constraint ${i + 1}: the exporter must keep field_${i + 1} padded to exactly ${(i + 1) * 7} characters and must never reorder column ${i + 1} in any output file. ` +
      `I checked: table_${i + 1} has ${(i + 1) * 1000} rows and a full scan takes ${i + 2} seconds on the staging box we measured last week.`),
    "What's left?",
  ];
  for (const [i, t] of texts.entries()) await turn(s.id, t, i % 2 ? "main" : "specialist");
  const ev = await events(s.id);
  const sm = calls(ev, "summarizer");
  assert.equal(sm.length, texts.length - 2);
  for (const c of sm) assert.ok(estTokens(c.summary_text!) <= 500, `summary at turn ${c.turn}: ${estTokens(c.summary_text!)} tokens`);
  const sum = (await getSession(s.id)).summary!;
  assert.equal(sum.covers_through_turn, texts.length - 2);
  assert.ok(sum.approx_tokens <= 500 && sum.approx_tokens > 300, `approx_tokens ${sum.approx_tokens}`);
  assert.equal(sum.approx_tokens, estTokens(sum.text));
  // The budget was binding: the oldest facts were dropped...
  assert.ok(!sum.text.includes("table_1 has 1000 rows"), "oldest fact dropped under the budget");
  // ...while every constraint and the decision from aged-out turns survive.
  assert.ok(sum.text.includes("(T2) Decision: use Parquet"), sum.text);
  for (let i = 1; i <= 7; i++) assert.ok(sum.text.includes(`(T${i + 2}) Constraint ${i}:`), `constraint ${i}\n${sum.text}`);
  // Responder prompts never exceed system + summary + 2 pairs + current.
  for (let n = 1; n <= texts.length; n++) assert.ok(responder(ev, n).request_messages.length <= 7);
});

test("summary cap is enforced by the harness even if the summarizer overruns", () => {
  const long = Array.from({ length: 300 }, (_, i) => `- (T${i}) constraint number ${i} with some words`).join("\n");
  const r = m3.enforceSummaryCap(long, 500);
  assert.equal(r.trimmed, true);
  assert.ok(estTokens(r.text) <= 500);
  assert.ok(r.text.startsWith("- (T0) constraint number 0"));
  const small = m3.enforceSummaryCap("GOAL: x", 500);
  assert.deepEqual(small, { text: "GOAL: x", trimmed: false });
  assert.ok(estTokens(m3.enforceSummaryCap(long, 100).text) <= 100);
  assert.ok(m3.summarizerPrompt(300).includes("at most 300 tokens"));
  assert.equal(m3.summarizerPrompt(500), m3.SUMMARIZER_PROMPT);
});

test("switching into Mode 3 mid-session: summary catches up before the responder, window stays 2 turns", async () => {
  const s = await newSession({ mode: 0 });
  const texts = ["I want a tiny reading-list app.", "It must stay invite-only with no accounts.", "Decision: go with SQLite.", "Votes must be one per nickname per book."];
  for (const t of texts) await turn(s.id, t);
  assert.equal((await post(`/api/sessions/${s.id}/mode`, { mode: 3 })).status, 200);
  const r5 = await turn(s.id, "What should we build first?");
  const ev = await events(s.id);
  assert.deepEqual(calls(ev, undefined, 5).map((c) => c.role), ["summarizer", "responder", "summarizer"]);
  const p5 = responder(ev, 5);
  assert.deepEqual(p5.window, [3, 4]);
  assert.equal(p5.summary_covers_through_turn, 2);
  assert.ok(p5.request_messages[1]!.content.includes("invite-only with no accounts"));
  assert.ok(!p5.request_messages.some((m) => m.content === texts[0] || m.content === texts[1]));
  assert.equal(r5.rolling_summary?.covers_through_turn, 3);
  assert.equal(r5.summary.calls, 3);
});

test("window_turns is configurable (window_turns = 1)", async () => {
  const prev = process.env.MMCL_DEFAULTS;
  process.env.MMCL_DEFAULTS = JSON.stringify({ window_turns: 1 });
  try {
    const s = await newSession();
    await turn(s.id, "I want a timer app. It must work offline.");
    await turn(s.id, "Use a dark theme.");
    await turn(s.id, "What next?");
    const ev = await events(s.id);
    const p3 = responder(ev, 3).request_messages;
    assert.deepEqual(p3.map((m) => m.role), ["system", "user", "user", "assistant", "user"]);
    assert.equal(p3[2]!.content, "Use a dark theme.");
    assert.ok(p3[1]!.content.includes("must work offline"));
    assert.equal((await getSession(s.id)).summary?.covers_through_turn, 2);
  } finally {
    if (prev === undefined) delete process.env.MMCL_DEFAULTS;
    else process.env.MMCL_DEFAULTS = prev;
  }
});
