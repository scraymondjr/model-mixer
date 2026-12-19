import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallEvent, Scenario, Session, SessionTotals, TraceEvent, TurnSummaryEvent } from "../shared/types.js";

// Isolate all session files in a temp dir (data/ is never touched); removed in after().
const dir = mkdtempSync(join(tmpdir(), "mmcl-test-"));
process.env.SESSIONS_DIR = dir;
const { app } = await import("../server/app.js");
const { createOpenRouterProvider } = await import("../server/providers/openrouter.js");

const req = (path: string, init?: RequestInit) => app.request(path, init);
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const newSession = async (scenario?: string) => (await (await post("/api/sessions", { mode: 0, scenario })).json()) as Session;
const turn = async (id: string, text: string, slot: string, attachments?: string[]) => {
  const r = await post(`/api/sessions/${id}/turns`, { text, slot, attachments });
  assert.equal(r.status, 200);
  return r.json();
};
const events = async (id: string) => (await (await req(`/api/sessions/${id}/events`)).json()) as TraceEvent[];
const calls = (ev: TraceEvent[]) => ev.filter((e): e is CallEvent => e.event === "call");

after(() => rmSync(dir, { recursive: true, force: true }));
before(() => assert.equal(process.env.SESSIONS_DIR, dir));

// NOTE: the mock provider keeps an in-process simulated cache per model; this test runs first
// and is the only one to use the specialist slot, so its cold-cache assertion is deterministic.
test("Mode 0 multi-turn: warm on same slot, cold after switching slot", async () => {
  const s = await newSession();
  const t1 = await turn(s.id, "first question", "main");
  const t2 = await turn(s.id, "second question", "main");
  const t3 = await turn(s.id, "third question", "specialist");
  assert.equal(t1.summary.cached_input_tokens, 0);
  assert.ok(t2.summary.cached_input_tokens > 0);
  assert.ok(t2.summary.cached_pct > 0);
  assert.equal(t3.summary.cached_input_tokens, 0);
  assert.equal(t3.summary.cached_pct, 0);
  assert.equal(t3.summary.cache_state, "cold");
  assert.equal(t3.reply.slot, "specialist");

  const ev = await events(s.id);
  const sw = ev.filter((e) => e.event === "mode_switch");
  assert.equal(sw.length, 1);
  assert.equal(sw[0]?.event === "mode_switch" && sw[0].model_to, "mock-specialist");
});

test("request_messages equal the full Mode 0 history incl. attachments; every call/turn logs cached_pct + turn_summary", async () => {
  const s = await newSession("A");
  assert.deepEqual(Object.keys(s.attachments).sort(), ["worker.log", "worker.ts"]);
  await turn(s.id, "Here is the runner", "main", ["worker.ts"]);
  const r2 = await turn(s.id, "any ideas?", "main");
  await turn(s.id, "and now?", "cheap");

  const ev = await events(s.id);
  const cs = calls(ev);
  assert.equal(cs.length, 3);
  const att = `Here is the runner\n\n[attachment: worker.ts]\n${s.attachments["worker.ts"]}`;
  const last = cs[2]!.request_messages;
  assert.equal(last.length, 1 + 2 * 2 + 1); // system + 2 prior (user,assistant) pairs + current
  assert.equal(last[0]!.role, "system");
  assert.equal(last[1]!.content, att);
  assert.equal(last[2]!.content, cs[0]!.response_text);
  assert.equal(last[3]!.content, "any ideas?");
  assert.equal(last[4]!.content, r2.reply.text);
  assert.equal(last[5]!.content, "and now?");
  assert.ok(cs[0]!.request_messages.some((m) => m.content.includes("[attachment: worker.ts]")));

  for (const c of cs) {
    assert.equal(typeof c.cached_pct, "number");
    assert.equal(c.cached_pct, c.usage.input_tokens ? Math.round((c.usage.cached_input_tokens / c.usage.input_tokens) * 1000) / 1000 : 0);
  }
  const sums = ev.filter((e): e is TurnSummaryEvent => e.event === "turn_summary");
  assert.equal(sums.length, 3);
  assert.deepEqual(sums.map((x) => x.visible_slot), ["main", "main", "cheap"]);
  for (const x of sums) {
    assert.equal(x.calls, 1);
    assert.equal(typeof x.cached_pct, "number");
    assert.ok("cost_usd" in x);
    assert.ok(["cold", "warm", "post_ttl"].includes(x.cache_state));
  }

  const totals = (await (await req(`/api/sessions/${s.id}/summary`)).json()) as SessionTotals;
  assert.equal(totals.calls, 3);
  assert.equal(totals.visible_turns, 3);
  assert.equal(totals.calls_per_visible_turn, 1);
  assert.equal(totals.input_tokens, cs.reduce((a, c) => a + c.usage.input_tokens, 0));
  assert.equal(totals.cached_input_tokens, cs.reduce((a, c) => a + c.usage.cached_input_tokens, 0));
  assert.equal(totals.output_tokens, cs.reduce((a, c) => a + c.usage.output_tokens, 0));
  assert.equal(totals.wall_time_ms, cs.reduce((a, c) => a + c.latency_ms, 0));
  assert.ok(totals.cached_pct > 0);
});

test("OpenRouter usage parser: cached tokens, fallback, cost from pricing, no keys in raw_request", async () => {
  const realFetch = globalThis.fetch;
  const prevKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = "sk-or-test-SECRET-1234567890abcdef";
  let sent: { headers: Record<string, string>; body: string } | undefined;
  let reply: unknown;
  globalThis.fetch = (async (_u: unknown, init: RequestInit) => {
    sent = { headers: init.headers as Record<string, string>, body: String(init.body) };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const p = createOpenRouterProvider(() => ({ in: 3, cachedIn: 0.3, out: 15 }));
    const chat = { model: "x/y", messages: [{ role: "user" as const, content: "hi" }] };

    reply = {
      choices: [{ message: { content: "hello" } }],
      usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 800 } },
    };
    const a = await p.chat(chat);
    assert.equal(a.text, "hello");
    assert.equal(a.usage.input_tokens, 1000);
    assert.equal(a.usage.cached_input_tokens, 800);
    assert.equal(a.usage.output_tokens, 100);
    assert.equal(a.usage.cache_reported, true);
    // (200*3 + 800*0.3 + 100*15)/1e6
    assert.ok(Math.abs(a.usage.cost_usd! - (200 * 3 + 800 * 0.3 + 100 * 15) / 1e6) < 1e-12);
    assert.ok(sent!.headers.Authorization?.includes("SECRET")); // key only in the header
    assert.ok(!JSON.stringify(a.raw_request).includes("SECRET"));
    assert.ok(!JSON.stringify(a.raw_request).toLowerCase().includes("authorization"));

    reply = { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 50, completion_tokens: 5 } };
    const b = await p.chat(chat);
    assert.equal(b.usage.cached_input_tokens, 0);
    assert.equal(b.usage.cache_reported, false);

    reply = { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 50, completion_tokens: 5, cost: 0.5 } };
    assert.equal((await p.chat(chat)).usage.cost_usd, 0.5); // provider-reported cost wins

    reply = { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 50, completion_tokens: 5 } };
    const none = createOpenRouterProvider(() => undefined);
    assert.equal((await none.chat(chat)).usage.cost_usd, null);
  } finally {
    globalThis.fetch = realFetch;
    if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevKey;
  }
});

test("export returns the exact JSONL with attachment headers", async () => {
  const s = await newSession();
  await turn(s.id, "hello export", "main");
  const r = await req(`/api/sessions/${s.id}/export`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/x-ndjson");
  assert.equal(r.headers.get("content-disposition"), `attachment; filename="${s.id}.jsonl"`);
  const body = await r.text();
  assert.equal(body, readFileSync(join(dir, `${s.id}.jsonl`), "utf8"));
  const lines = body.trim().split("\n").map((l) => JSON.parse(l) as TraceEvent);
  assert.deepEqual(lines.map((l) => l.event), ["user_turn", "call", "turn_summary"]);
});

test("scenarios A-D with attachments and turns; hints advance and never auto-send", async () => {
  const list = (await (await req("/api/scenarios")).json()) as Scenario[];
  assert.deepEqual(list.map((x) => x.id), ["A", "B", "C", "D"]);
  for (const sc of list) assert.ok(sc.turns.length > 0);
  const byId = Object.fromEntries(list.map((x) => [x.id, x]));
  assert.ok(byId.A!.attachments["worker.ts"]?.includes("queue.releaseStale"));
  assert.ok(byId.D!.attachments["notes-config.md"]?.includes("Never edit generated/"));
  assert.equal(byId.A!.turns.length, 7);
  assert.equal(byId.B!.turns.length, 7);
  assert.equal(byId.C!.turns.length, 10);
  assert.equal(byId.A!.turns[2]!.slot, "specialist");
  assert.equal(byId.D!.turns.filter((t) => t.part === 1 && !t.idle).length, 47);
  assert.equal(byId.D!.turns.filter((t) => t.idle).length, 1);
  assert.deepEqual(byId.D!.turns.slice(0, 10).map((t) => t.text), byId.C!.turns.map((t) => t.text));

  const one = await req("/api/scenarios/B");
  assert.equal(one.status, 200);
  assert.equal((await req("/api/scenarios/Z")).status, 404);

  const s = await newSession("D");
  assert.deepEqual(Object.keys(s.attachments), ["notes-config.md"]);
  const h0 = (await (await req(`/api/sessions/${s.id}/hint`)).json()) as { turn: { n: number; slot: string }; done: number };
  assert.equal(h0.done, 0);
  assert.equal(h0.turn.n, 1);
  assert.equal(h0.turn.slot, "cheap");
  assert.equal((await (await req(`/api/sessions/${s.id}`)).json() as Session).transcript.length, 0); // hint sent nothing

  await turn(s.id, h0.turn.n ? "first scripted turn" : "", "cheap");
  const h1 = (await (await req(`/api/sessions/${s.id}/hint`)).json()) as { turn: { n: number }; done: number };
  assert.deepEqual([h1.done, h1.turn.n], [1, 2]);

  assert.equal((await post("/api/sessions", { mode: 0, scenario: "Z" })).status, 400);
});
