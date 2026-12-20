import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallEvent, Session, SessionListItem, TraceEvent, TurnResponse, TurnSummaryEvent } from "../shared/types.js";

// Own temp SESSIONS_DIR (data/ is never touched); removed in after().
const dir = mkdtempSync(join(tmpdir(), "mmcl-c3-"));
process.env.SESSIONS_DIR = dir;
const { app } = await import("../server/app.js");
const { buildSpecialistMessages, SPECIALIST_SYSTEM } = await import("../server/mode1.js");
const { toWireMessages } = await import("../server/providers/openrouter.js");
after(() => rmSync(dir, { recursive: true, force: true }));

const req = (path: string, init?: RequestInit) => app.request(path, init);
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const newSession = async (body: Record<string, unknown>) => {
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
const callsOf = (ev: TraceEvent[], t?: number) =>
  ev.filter((e): e is CallEvent => e.event === "call" && (t === undefined || e.turn === t));
const summaries = (ev: TraceEvent[]) => ev.filter((e): e is TurnSummaryEvent => e.event === "turn_summary");

const SENT_TEXT = "SENTINEL_QUOKKA_7f3a";
const SENT_FILE = "SENTINEL_WOMBAT_91bc";

test("isolation: specialist prompt = system + one user msg with brief, constraints, named files only", async () => {
  // Start in Mode 0 so the earlier turn (and the unreferenced attachment) are in main's history,
  // then switch to Mode 1: also checks the transcript is mirrored into the orchestrator conversation.
  const s = await newSession({ mode: 0, scenario: "A" });
  assert.equal((await post(`/api/sessions/${s.id}/attachments`, { name: "secret.md", text: `private ${SENT_FILE}` })).status, 201);
  await turn(s.id, `Remember the codename ${SENT_TEXT} for later.`, "main", ["secret.md"]);
  const sw = await post(`/api/sessions/${s.id}/mode`, { mode: 1 });
  assert.equal(sw.status, 200);
  const t2 = await turn(s.id, "Thanks, noted the plan earlier.");
  assert.equal(t2.summary.delegated, false);
  const constraint = "You must keep the fix under 20 lines.";
  const t3 = await turn(s.id, `Please review the code in worker.ts. ${constraint}`, "main", ["worker.ts"]);
  assert.equal(t3.summary.delegated, true);
  assert.equal(t3.summary.forced_delegation, false);
  assert.equal(t3.reply.slot, "main");

  const ev = await events(s.id);
  const c3 = callsOf(ev, 3);
  const orch = c3.filter((c) => c.role === "orchestrator");
  const spec = c3.filter((c) => c.role === "specialist");
  assert.equal(spec.length, 1);
  assert.equal(orch.length, 2); // brief hop + synthesis hop
  // main (the orchestrator) did have the full history, so the absence below is meaningful
  const orchJson = JSON.stringify(orch[0]!.request_messages);
  assert.ok(orchJson.includes(SENT_TEXT) && orchJson.includes(SENT_FILE));
  assert.equal(orch[0]!.tool_calls[0]?.function.name, "ask_model");

  const sp = spec[0]!;
  const json = JSON.stringify(sp.request_messages);
  assert.equal(json.split(SENT_TEXT).length - 1, 0);
  assert.equal(json.split(SENT_FILE).length - 1, 0);
  assert.ok(!json.includes("Remember the codename"));
  assert.ok(!json.includes("Thanks, noted the plan earlier."));
  assert.ok(!json.includes(String(t2.reply.text.slice(0, 40))));
  assert.ok(sp.request_messages.length <= 2);
  assert.deepEqual(sp.request_messages.map((m) => m.role), ["system", "user"]);
  assert.equal(sp.request_messages[0]!.content, SPECIALIST_SYSTEM);
  const user = sp.request_messages[1]!.content;
  assert.ok(user.includes(`T3: ${constraint}`), "verbatim_constraints quoted with turn number");
  assert.deepEqual(sp.ask_model_args?.verbatim_constraints, [`T3: ${constraint}`]);
  assert.ok(user.includes(`[attachment: worker.ts]\n${s.attachments["worker.ts"]}`));
  assert.ok(!user.includes("[attachment: worker.log]") && !user.includes("[attachment: secret.md]"));
  assert.equal(sp.slot, "specialist");
  assert.equal(sp.need_context, false);
  assert.equal(sp.delegation_index, 1);
  assert.equal(sp.tool_call_id, orch[0]!.tool_calls[0]!.id);

  // The synthesis hop carries the tool result; the orchestrator conversation persists it.
  const synth = orch[1]!.request_messages;
  const toolMsg = synth.find((m) => m.role === "tool");
  assert.equal(toolMsg?.tool_call_id, sp.tool_call_id);
  assert.equal(toolMsg?.content, sp.response_text);
  const saved = (await (await req(`/api/sessions/${s.id}`)).json()) as Session;
  assert.deepEqual(saved.transcript.map((t) => t.role), ["user", "assistant", "user", "assistant", "user", "assistant"]);
  assert.ok(saved.orchestrator_messages!.some((m) => m.role === "tool"));
  assert.ok(saved.orchestrator_messages!.some((m) => m.role === "assistant" && m.tool_calls?.length));

  const sums = summaries(ev).filter((x) => x.mode === 1);
  assert.equal(sums.length, 2);
  for (const x of sums) assert.equal(typeof x.delegated, "boolean");
  assert.equal(summaries(ev).find((x) => x.mode === 0)?.delegated, undefined); // Mode 0 unchanged
});

test("buildSpecialistMessages skips unknown files and reports them; ask_model fields map 1:1", () => {
  const { messages, skipped } = buildSpecialistMessages(
    { "a.txt": "AAA", "b.txt": "BBB" },
    {
      slot: "cheap",
      task: "extract table",
      brief: "Pull the rows.",
      files: ["a.txt", "missing.txt"],
      context_excerpt: "T2: we chose CSV",
      verbatim_constraints: ["T1: no emojis"],
      output_format: "CSV",
    },
  );
  assert.deepEqual(skipped, ["missing.txt"]);
  assert.equal(messages.length, 2);
  const u = messages[1]!.content;
  for (const part of ["Task: extract table", "Pull the rows.", "- T1: no emojis", "Context excerpt:\nT2: we chose CSV", "Output format: CSV", "[attachment: a.txt]\nAAA"])
    assert.ok(u.includes(part), part);
  assert.ok(!u.includes("BBB") && !u.includes("missing.txt"));
});

test("Mode 1-forced: scripted slot answers from the brief only; 2 calls per turn; delegated true", async () => {
  const s = await newSession({ mode: 1, forced_delegation: true });
  assert.equal(s.forced_delegation, true);
  const first = "hello there, my favourite colour is teal";
  const picks = ["specialist", "cheap", "main"] as const;
  const texts = [first, "what next?", "and finally?"];
  const res: TurnResponse[] = [];
  for (let i = 0; i < 3; i++) res.push(await turn(s.id, texts[i]!, picks[i]));
  const ev = await events(s.id);
  for (let i = 0; i < 3; i++) {
    const r = res[i]!;
    const n = i + 1;
    assert.equal(r.summary.delegated, true);
    assert.equal(r.summary.forced_delegation, true);
    assert.equal(r.summary.calls, 2); // brief writer + scripted slot, no rewrite
    assert.equal(r.summary.visible_slot, picks[i]);
    assert.equal(r.reply.slot, picks[i]);
    const cs = callsOf(ev, n);
    assert.deepEqual(cs.map((c) => c.role), ["orchestrator", "specialist"]);
    const sp = cs[1]!;
    assert.equal(sp.slot, picks[i]);
    assert.equal(r.reply.text, sp.response_text); // visible answer comes verbatim from the scripted slot
    assert.equal(r.reply.model, sp.model);
    assert.deepEqual(sp.request_messages.map((m) => m.role), ["system", "user"]);
    if (picks[i] !== "specialist") assert.equal(sp.slot_overridden_from, "specialist");
    if (n > 1) assert.ok(!JSON.stringify(sp.request_messages).includes("favourite colour"), "no transcript");
    assert.ok(cs[0]!.request_messages[0]!.content.includes("[forced_delegation]"));
  }
  // main as brief-answerer: role specialist, slot main, no transcript
  assert.equal(callsOf(ev, 3)[1]!.model, "mock-main");
});

test("max_delegations_per_turn cap: 3 requested -> 2 executed, 1 refused", async () => {
  const s = await newSession({ mode: 1 });
  const r = await turn(s.id, "MOCK_DELEGATE_THRICE please split this up");
  const ev = await events(s.id);
  const cs = callsOf(ev, 1);
  const spec = cs.filter((c) => c.role === "specialist");
  assert.equal(spec.length, 2);
  assert.deepEqual(spec.map((c) => c.delegation_index), [1, 2]);
  assert.equal(r.summary.delegations, 2);
  assert.equal(r.summary.delegations_refused, 1);
  assert.equal(r.summary.delegated, true);
  const orch = cs.filter((c) => c.role === "orchestrator");
  assert.equal(orch[0]!.tool_calls.length, 3);
  const toolMsgs = orch[1]!.request_messages.filter((m) => m.role === "tool");
  assert.equal(toolMsgs.length, 3); // every tool call gets a result
  assert.ok(toolMsgs[2]!.content.startsWith("delegation cap reached"));
  assert.equal(r.reply.text, orch[orch.length - 1]!.response_text);
});

test("need_context loop-back: orchestrator re-delegates with a context excerpt; counted and logged", async () => {
  const s = await newSession({ mode: 1 });
  const r = await turn(s.id, "MOCK_NEED_CONTEXT critique the plan");
  const cs = callsOf(await events(s.id), 1);
  const spec = cs.filter((c) => c.role === "specialist");
  assert.equal(spec.length, 2);
  assert.equal(spec[0]!.need_context, true);
  assert.ok(spec[0]!.response_text.startsWith("need_context:"));
  assert.equal(spec[1]!.need_context, false);
  assert.ok(spec[1]!.ask_model_args?.context_excerpt);
  assert.ok(spec[1]!.request_messages[1]!.content.includes("Context excerpt:"));
  assert.equal(spec[1]!.request_messages.length, 2);
  assert.deepEqual(cs.map((c) => c.role), ["orchestrator", "specialist", "orchestrator", "specialist", "orchestrator"]);
  assert.equal(r.summary.delegations, 2);
  assert.equal(r.summary.delegated, true);

  // Forced + specialist never satisfied: cap exhausted -> orchestrator answers, delegated false.
  const f = await newSession({ mode: 1, forced_delegation: true });
  const rf = await turn(f.id, "MOCK_NEED_CONTEXT_ALWAYS do it", "cheap");
  const fc = callsOf(await events(f.id), 1);
  assert.equal(fc.filter((c) => c.role === "specialist" && c.need_context).length, 2);
  assert.equal(rf.summary.delegated, false);
  assert.equal(rf.summary.forced_delegation, true);
  assert.equal(rf.summary.delegations_refused, 1);
  assert.equal(rf.reply.slot, "main");
  assert.equal(rf.reply.text, fc[fc.length - 1]!.response_text);
});

test("Mode 1 keeps main's prefix warm across turns; specialist prompts stay small", async () => {
  const s = await newSession({ mode: 1, scenario: "A" });
  await turn(s.id, "Please review the code.", "main", ["worker.ts"]);
  await turn(s.id, "MOCK_DELEGATE now critique the retry logic");
  await turn(s.id, "ok thanks");
  const ev = await events(s.id);
  for (const n of [2, 3]) {
    const cs = callsOf(ev, n);
    const firstOrch = cs.find((c) => c.role === "orchestrator")!;
    assert.ok(firstOrch.usage.cached_input_tokens > 0, `turn ${n} orchestrator should hit the warm prefix`);
    assert.ok(firstOrch.cached_pct > 0.5);
  }
  const c2 = callsOf(ev, 2);
  const spec = c2.find((c) => c.role === "specialist")!;
  const orch = c2.find((c) => c.role === "orchestrator")!;
  assert.ok(spec.usage.input_tokens < orch.usage.input_tokens);
  assert.ok(summaries(ev).slice(1).every((x) => x.cache_state === "warm"));
});

test("plain Mode 1 answers trivial messages without delegating", async () => {
  const s = await newSession({ mode: 1 });
  const r = await turn(s.id, "hi, how are you?", "cheap"); // per-turn pick does not change the orchestrator
  assert.equal(r.summary.delegated, false);
  assert.equal(r.summary.forced_delegation, false);
  assert.equal(r.summary.calls, 1);
  assert.equal(r.summary.delegations, 0);
  assert.equal(r.reply.slot, "main");
  const cs = callsOf(await events(s.id));
  assert.deepEqual(cs.map((c) => c.role), ["orchestrator"]);
  assert.equal(cs[0]!.tool_calls.length, 0);
});

test("session API exposes mode + forced_delegation; invalid modes rejected", async () => {
  const a = await newSession({ mode: 1, forced_delegation: true, scenario: "B" });
  const b = await newSession({ mode: 1 });
  const c = await newSession({ mode: 0 });
  assert.deepEqual([a.mode, a.forced_delegation, b.forced_delegation, c.forced_delegation], [1, true, false, false]);
  const got = (await (await req(`/api/sessions/${a.id}`)).json()) as Session;
  assert.deepEqual([got.mode, got.forced_delegation], [1, true]);
  const list = (await (await req("/api/sessions")).json()) as SessionListItem[];
  const item = list.find((x) => x.id === a.id)!;
  assert.deepEqual([item.mode, item.forced_delegation, item.scenario], [1, true, "B"]);
  assert.equal(list.find((x) => x.id === c.id)!.forced_delegation, false);

  for (const bad of [{ mode: 4 }, { mode: "2" }, { mode: "1" }, { mode: 2, forced_delegation: true }, { mode: 0, forced_delegation: true }, { mode: 1, forced_delegation: "yes" }])
    assert.equal((await post("/api/sessions", bad)).status, 400, JSON.stringify(bad));

  const sw = await post(`/api/sessions/${c.id}/mode`, { mode: 1, forced_delegation: true });
  assert.equal(sw.status, 200);
  assert.deepEqual(((await sw.json()) as Session).forced_delegation, true);
  assert.equal((await post(`/api/sessions/${c.id}/mode`, { mode: 4 })).status, 400);
  assert.equal((await post(`/api/sessions/${c.id}/mode`, {})).status, 400);
  const ms = (await events(c.id)).find((e) => e.event === "mode_switch");
  assert.ok(ms && ms.event === "mode_switch" && ms.from === 0 && ms.to === 1 && ms.forced_to === true);
});

test("OpenRouter wire format: assistant tool_calls and tool results are OpenAI-compatible", () => {
  const wire = toWireMessages([
    { role: "system", content: "sys" },
    { role: "user", content: "u" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "ask_model", arguments: "{\"slot\":\"cheap\"}" } }] },
    { role: "tool", tool_call_id: "c1", content: "result" },
    { role: "assistant", content: "final" },
  ]);
  assert.deepEqual(wire, [
    { role: "system", content: "sys" },
    { role: "user", content: "u" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "ask_model", arguments: "{\"slot\":\"cheap\"}" } }] },
    { role: "tool", tool_call_id: "c1", content: "result" },
    { role: "assistant", content: "final" },
  ]);
});
