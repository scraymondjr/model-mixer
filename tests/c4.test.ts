import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  BlackboardStore, CallEvent, Session, StateCompactEvent, StatePatchEvent, TraceEvent, TurnResponse, TurnSummaryEvent,
} from "../shared/types.js";

// Own temp SESSIONS_DIR (data/ is never touched); removed in after().
const dir = mkdtempSync(join(tmpdir(), "mmcl-c4-"));
process.env.SESSIONS_DIR = dir;
const { app } = await import("../server/app.js");
const m2 = await import("../server/mode2.js");
after(() => rmSync(dir, { recursive: true, force: true }));

const req = (path: string, init?: RequestInit) => app.request(path, init);
const post = (path: string, body: unknown) =>
  req(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const newSession = async (body: Record<string, unknown> = { mode: 2 }) => {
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
const patches = (ev: TraceEvent[]) => ev.filter((e): e is StatePatchEvent => e.event === "state_patch");
const getSession = async (id: string) => (await (await req(`/api/sessions/${id}`)).json()) as Session;

const SENTINEL = "SENTINEL_PLATYPUS_4417";
const CONSTRAINT = "The export must never exceed 10 MB per file.";
const SCRIPT = [
  `We are building a CSV export service. ${CONSTRAINT} Unrelated: my cat is named ${SENTINEL}.`,
  "Decision: use streaming writes for the export. I checked: the largest table has 2 million rows.",
  "Actually, switch to batch writes instead of streaming writes.",
  "Which compression format should the batch files use?",
  "Decision: use gzip compression for the batch files.",
];

test("Mode 2: patch-only extractor, constraints survive 5 turns, reversal tombstones + adds, strict isolation", async () => {
  const s = await newSession();
  const res: TurnResponse[] = [];
  for (const t of SCRIPT) res.push(await turn(s.id, t));
  const ev = await events(s.id);

  // Extractor: cheap slot, returns ONLY {ops:[...]} (never the full state); every op has source_turn.
  const ex = calls(ev, "extractor");
  assert.equal(ex.length, SCRIPT.length);
  for (const c of ex) {
    assert.equal(c.slot, "cheap");
    assert.ok(c.request_messages[0]!.content.includes("return ONLY the changes as a JSON patch"));
    const patch = JSON.parse(c.response_text) as { ops: Record<string, unknown>[] };
    assert.deepEqual(Object.keys(patch), ["ops"]);
    for (const op of patch.ops) {
      assert.ok(["add", "update", "tombstone"].includes(op.op as string), JSON.stringify(op));
      assert.equal(typeof op.key, "string");
      assert.equal(op.source_turn, c.turn);
    }
    assert.ok(c.state_after, "extractor call logs state_after");
    assert.equal(typeof c.cached_pct, "number");
  }
  // Each turn: responder + extractor, one state_patch, one turn_summary with calls = 2.
  const sums = ev.filter((e): e is TurnSummaryEvent => e.event === "turn_summary");
  assert.deepEqual(sums.map((x) => x.calls), [2, 2, 2, 2, 2]);
  assert.ok(sums.every((x) => x.mode === 2 && x.delegated === undefined));
  assert.equal(patches(ev).length, 5);

  // State panel data updates every turn (turn response + GET session).
  const st = res.map((r) => r.blackboard!.materialized);
  assert.equal(st[0]!.goal, "We are building a CSV export service.");
  for (let i = 0; i < st.length; i++) {
    const c1 = st[i]!.constraints.find((c) => c.id === "c1");
    assert.equal(c1?.text, CONSTRAINT, `constraint survives at turn ${i + 1}`);
    assert.equal(c1?.source_turn, 1);
    assert.equal(st[i]!.updated_turn, i + 1);
  }
  assert.equal(st[1]!.confirmed_facts[0]?.text, "I checked: the largest table has 2 million rows.");
  assert.deepEqual(st[1]!.decisions.map((d) => d.id), ["d1"]);

  // Reversal at turn 3: d1 tombstoned (kept on disk, hidden from materialized) + new decision added.
  const p3 = patches(ev).find((p) => p.turn === 3)!;
  assert.deepEqual(p3.ops.map((o) => [o.op, o.key, o.id]), [["tombstone", "decisions", "d1"], ["add", "decisions", "d2"]]);
  const final = await getSession(s.id);
  const bb = final.blackboard!;
  assert.deepEqual(bb.materialized.decisions.map((d) => [d.id, d.source_turn]), [["d2", 3], ["d3", 5]]);
  const tomb = bb.tombstones.find((t) => t.key === "decisions" && t.id === "d1")!;
  assert.ok(tomb.reason.includes("reversed"));
  assert.equal(tomb.source_turn, 3);
  assert.ok(JSON.stringify(tomb.previous_value).includes("streaming writes"));
  // Open question from turn 4 is answered (tombstoned) by the turn-5 decision.
  assert.deepEqual(st[3]!.open_questions.map((q) => q.id), ["q1"]);
  assert.deepEqual(bb.materialized.open_questions, []);
  assert.ok(bb.tombstones.some((t) => t.key === "open_questions" && t.id === "q1" && t.source_turn === 5));

  // Responder prompt = system + state messages + current turn. Never the raw transcript.
  for (let n = 1; n <= 5; n++) {
    const r = responder(ev, n);
    assert.equal(r.request_messages[0]!.role, "system");
    assert.equal(r.request_messages[0]!.content, m2.MODE2_SYSTEM);
    assert.ok(r.request_messages.every((m) => m.role !== "assistant"), "no prior assistant turns");
    assert.equal(r.request_messages[r.request_messages.length - 1]!.content, SCRIPT[n - 1]);
    for (let k = 0; k < n - 1; k++)
      assert.ok(!r.request_messages.some((m) => m.content === SCRIPT[k]), `turn ${n} must not contain raw turn ${k + 1}`);
    assert.ok(!JSON.stringify(r.request_messages).includes(res[0]!.reply.text), "no prior assistant reply");
    if (n > 1) assert.ok(JSON.stringify(r.request_messages).includes("never exceed 10 MB"), "constraint reaches the responder via state");
    assert.ok(r.state_snapshot, "responder logs the state it saw");
  }
  // Sentinel: in turn 1 (raw current turn) but not in state, so absent from every later responder prompt.
  assert.ok(JSON.stringify(responder(ev, 1).request_messages).includes(SENTINEL));
  assert.ok(!JSON.stringify(bb).includes(SENTINEL), "sentinel never entered the blackboard");
  for (const n of [2, 3, 4, 5]) assert.ok(!JSON.stringify(responder(ev, n).request_messages).includes(SENTINEL), `turn ${n}`);
  assert.ok(final.transcript[0]!.text.includes(SENTINEL), "full transcript is still kept on disk");
});

test("Mode 2 prompt: frozen base + appended deltas; turn N+1 starts with turn N's exact prefix (warm cache)", async () => {
  const s = await newSession();
  for (const t of SCRIPT.slice(0, 4)) await turn(s.id, t);
  const ev = await events(s.id);
  for (let n = 2; n <= 4; n++) {
    const prev = responder(ev, n - 1).request_messages;
    const cur = responder(ev, n).request_messages;
    // Every earlier message except the old current turn is byte-identical; exactly one delta appended.
    assert.equal(cur.length, prev.length + 1);
    assert.deepEqual(cur.slice(0, prev.length - 1), prev.slice(0, -1));
    const bytes = (ms: typeof cur) => ms.map((m) => `${m.role}\n${m.content}`).join("\n\n");
    assert.ok(bytes(cur).startsWith(bytes(prev.slice(0, -1))));
    assert.ok(cur[1]!.content.startsWith("[Shared state · base snapshot]"));
    assert.equal(cur[1]!.content, prev[1]!.content, "base snapshot frozen between compactions");
    assert.ok(cur[cur.length - 2]!.content.startsWith(`[State delta · turn ${n - 1}]`));
    const r = responder(ev, n);
    assert.ok(r.usage.cached_input_tokens > 0, `turn ${n} responder hits the cached prefix`);
    assert.ok(r.cached_pct > 0.5, `turn ${n} cached_pct ${r.cached_pct}`);
  }
  // Base snapshot = canonical JSON of the frozen (empty) initial state.
  const base = responder(ev, 4).request_messages[1]!.content;
  assert.ok(base.includes(m2.serializeBlackboard(m2.emptyBlackboard(), { forPrompt: true })));
});

test("deterministic serialization: same state -> byte-identical bytes regardless of key/list order; replay = live", () => {
  const store0 = m2.emptyStore();
  const p1 = m2.applyPatchToStore(store0, JSON.stringify({ ops: [
    { op: "update", key: "goal", value: "Ship the exporter", source_turn: 1 },
    { op: "add", key: "constraints", value: "No native deps", source_turn: 1 },
    { op: "add", key: "constraints", value: "Max 10 MB", source_turn: 1 },
    { op: "add", key: "hypotheses", value: { text: "Disk is slow", status: "open", evidence: "" }, source_turn: 1 },
    { op: "add", key: "artifacts", value: { name: "export.ts", content: "let x = 1;\n" }, source_turn: 1 },
  ] }), 1);
  assert.equal(p1.error, undefined);
  const p2 = m2.applyPatchToStore(p1.store, JSON.stringify({ ops: [
    { op: "update", key: "hypotheses", id: "h1", value: { status: "likely", evidence: "iostat 100%" }, source_turn: 2 },
    { op: "add", key: "ruled_out", value: { text: "Bigger buffers", reason: "no change" }, source_turn: 2 },
  ] }), 2);
  const bb = p2.store.materialized;
  const a = m2.serializeBlackboard(bb);
  assert.equal(m2.serializeBlackboard(bb), a);
  assert.equal(m2.serializeBlackboard(JSON.parse(JSON.stringify(bb))), a);
  // Same content, shuffled object keys and list order -> same bytes.
  const shuffled = Object.fromEntries(Object.entries(JSON.parse(JSON.stringify(bb)) as Record<string, unknown>).reverse()) as unknown as typeof bb;
  shuffled.constraints = [...shuffled.constraints].reverse().map((c) => ({ source_turn: c.source_turn, text: c.text, id: c.id }));
  assert.equal(m2.serializeBlackboard(shuffled), a);
  // Schema key order.
  assert.deepEqual(Object.keys(JSON.parse(a)), [...m2.SCHEMA_KEYS]);
  assert.deepEqual(JSON.parse(a).hypotheses[0], { id: "h1", text: "Disk is slow", status: "likely", evidence: "iostat 100%", source_turn: 1 });
  // Ids sort numerically within lists.
  assert.ok(m2.compareIds("c2", "c10") < 0);
  const many = m2.emptyBlackboard();
  many.constraints = ["c10", "c2", "c1"].map((id) => ({ id, text: id, source_turn: 1 }));
  assert.deepEqual(JSON.parse(m2.serializeBlackboard(many)).constraints.map((c: { id: string }) => c.id), ["c1", "c2", "c10"]);
  // Replaying base + normalized deltas reproduces the live materialized state byte-for-byte.
  assert.equal(m2.serializeBlackboard(m2.materialize(p2.store.base_snapshot, p2.store.deltas)), a);
  // Prompt view: artifact content replaced by its size; full content stays in the store.
  const pv = m2.serializeBlackboard(bb, { forPrompt: true });
  assert.ok(!pv.includes("let x = 1;") && pv.includes('"content_chars": 11'));
  assert.ok(a.includes("let x = 1;"));
  // Unchanged state: an empty patch appends nothing and keeps bytes identical.
  const p3 = m2.applyPatchToStore(p2.store, '{"ops":[]}', 3);
  assert.equal(p3.store, p2.store);
  assert.equal(m2.serializeBlackboard(p3.store.materialized), a);
});

test("patch rules: no full-state replies, guarded keys never dropped silently, ids never reused", () => {
  let store = m2.emptyStore();
  const apply = (ops: unknown, t: number) => {
    const r = m2.applyPatchToStore(store, typeof ops === "string" ? ops : JSON.stringify(ops), t);
    store = r.store;
    return r;
  };
  apply({ ops: [{ op: "add", key: "constraints", value: "Run on macOS", source_turn: 1 }] }, 1);
  assert.ok(apply("not json at all", 2).error);
  assert.match(apply(JSON.stringify(m2.emptyBlackboard()), 2).error ?? "", /no ops array/);
  assert.equal(apply("```json\n{\"ops\":[]}\n```", 2).error, undefined, "code fences tolerated");

  const r = apply({ ops: [
    { op: "tombstone", key: "constraints", id: "c1", source_turn: 2 }, // no reason -> rejected
    { op: "update", key: "decisions", id: "d9", source_turn: 2 }, // unknown id, no value
    { op: "add", key: "mood", value: "happy", source_turn: 2 }, // unknown key
    { op: "add", key: "constraints", value: "run on macos", source_turn: 2 }, // duplicate
    { op: "replace", key: "constraints", source_turn: 2 },
  ] }, 2);
  assert.equal(r.applied.length, 0);
  assert.equal(r.rejected.length, 5);
  assert.deepEqual(store.materialized.constraints.map((c) => c.id), ["c1"]);

  // Changing a constraint's text = reversal: tombstone + add (with a reason), never a silent edit.
  const u = apply({ ops: [{ op: "update", key: "constraints", id: "c1", value: "Run on macOS and Linux", reason: "user widened it", source_turn: 3 }] }, 3);
  assert.deepEqual(u.applied.map((o) => [o.op, o.id]), [["tombstone", "c1"], ["add", "c2"]]);
  assert.equal(store.tombstones[0]!.reason, "user widened it");
  // Ids are never reused, even when the list is empty after tombstones.
  apply({ ops: [{ op: "tombstone", key: "constraints", id: "c2", reason: "dropped by user", source_turn: 4 }] }, 4);
  assert.equal(store.materialized.constraints.length, 0);
  apply({ ops: [{ op: "add", key: "constraints", id: "c1", value: "No Docker", source_turn: 99 }] }, 5);
  assert.deepEqual(store.materialized.constraints.map((c) => [c.id, c.source_turn]), [["c3", 5]], "fresh id; source_turn clamped to the turn");
  // Goal replacement keeps the old goal as a tombstone.
  apply({ ops: [{ op: "update", key: "goal", value: "A", source_turn: 6 }] }, 6);
  apply({ ops: [{ op: "update", key: "goal", value: "B", reason: "pivot", source_turn: 7 }] }, 7);
  assert.equal(store.materialized.goal, "B");
  assert.ok(store.tombstones.some((t) => t.key === "goal" && t.previous_value === "A" && t.reason === "pivot"));
  assert.equal(m2.serializeBlackboard(m2.materialize(store.base_snapshot, store.deltas)), m2.serializeBlackboard(store.materialized));
});

test("compaction: deltas past state_compact_delta_tokens fold into a new base snapshot and log state_compact", async () => {
  const prev = process.env.MMCL_DEFAULTS;
  process.env.MMCL_DEFAULTS = JSON.stringify({ state_compact_delta_tokens: 120 });
  try {
    const s = await newSession();
    const texts = [
      "We are building a photo renamer. It must run on macOS with no native dependencies.",
      "Never overwrite files: if the target exists, add _1, _2 and so on.",
      "Format names like 2026-12-19_143000_original.jpg and always keep the original name.",
      "Also add a --dry-run flag that prints what would change.",
      "And a --recursive flag that walks subfolders.",
    ];
    let compactTurn = 0;
    for (const t of texts) {
      const r = await turn(s.id, t);
      if (r.blackboard!.compaction_count > 0) {
        compactTurn = r.turn;
        break;
      }
    }
    assert.ok(compactTurn > 0, "compaction happened");
    const ev = await events(s.id);
    const ce = ev.filter((e): e is StateCompactEvent => e.event === "state_compact");
    assert.equal(ce.length, 1);
    assert.equal(ce[0]!.turn, compactTurn);
    assert.equal(ce[0]!.compaction_count, 1);
    assert.equal(ce[0]!.threshold_tokens, 120);
    assert.ok(ce[0]!.folded_delta_tokens > 120);
    assert.equal(ce[0]!.folded_deltas, compactTurn);
    // state_compact follows that turn's state_patch and precedes its turn_summary.
    const order = ev.filter((e) => "turn" in e && e.turn === compactTurn).map((e) => e.event);
    assert.deepEqual(order.slice(-3), ["state_patch", "state_compact", "turn_summary"]);

    const bb = (await getSession(s.id)).blackboard!;
    assert.deepEqual(bb.deltas, []);
    assert.equal(bb.base_turn, compactTurn);
    assert.deepEqual(bb.base_snapshot, bb.materialized);
    assert.ok(bb.materialized.constraints.some((c) => c.text.includes("macOS")), "nothing lost in the fold");

    // Next prompt: system + NEW base snapshot + current turn (prefix reset, as logged).
    await turn(s.id, "What does the tool do in one line?");
    const after = responder(await events(s.id), compactTurn + 1).request_messages;
    assert.equal(after.length, 3);
    assert.ok(after[1]!.content.startsWith(`[Shared state · base snapshot through turn ${compactTurn} · compaction #1]`));
    assert.ok(after[1]!.content.includes("macOS"));
    const before = responder(await events(s.id), compactTurn).request_messages;
    assert.notEqual(after[1]!.content, before[1]!.content);
  } finally {
    if (prev === undefined) delete process.env.MMCL_DEFAULTS;
    else process.env.MMCL_DEFAULTS = prev;
  }
});

test("persistence: *.state.json keeps base, deltas, tombstones, materialized; JSONL logs every Mode 2 event", async () => {
  const s = await newSession({ mode: 2, scenario: "A" });
  await turn(s.id, "Here's my job runner (worker.ts). Jobs sometimes run twice.", "main", ["worker.ts"]);
  const r2 = await turn(s.id, "Constraint: we can't change the queue library, only worker.ts.", "specialist");
  await turn(s.id, "Actually, scratch that: we can change the queue library if needed.", "cheap");

  const disk = JSON.parse(readFileSync(join(dir, `${s.id}.state.json`), "utf8")) as Session;
  const bb = disk.blackboard as BlackboardStore;
  for (const k of ["base_snapshot", "base_turn", "deltas", "tombstones", "materialized", "compaction_count"]) assert.ok(k in bb, k);
  assert.deepEqual(bb.deltas.map((d) => d.turn), [1, 2, 3]);
  assert.ok(bb.deltas.every((d) => d.ops.every((o) => typeof o.source_turn === "number")));
  assert.equal(bb.tombstones.length, 1);
  assert.equal(bb.tombstones[0]!.key, "constraints");
  assert.ok(!bb.materialized.constraints.some((c) => c.id === bb.tombstones[0]!.id), "tombstoned item hidden");
  assert.ok(bb.materialized.constraints.some((c) => c.text.includes("we can change the queue library")));
  // Artifact keeps full content on disk; referenced by name in turn 2 -> full content in that prompt.
  assert.equal(bb.materialized.artifacts[0]!.content, s.attachments["worker.ts"]);
  const ev = await events(s.id);
  const t2 = responder(ev, 2).request_messages;
  assert.ok(t2.some((m) => m.content.includes(`[artifact: worker.ts (a1) · verbatim from attachment worker.ts]\n${s.attachments["worker.ts"]}`)));
  assert.ok(!t2[1]!.content.includes("queue.releaseStale"), "base snapshot carries artifact size, not content");
  assert.deepEqual(r2.blackboard!.deltas.map((d) => d.turn), [1, 2], "turn response carries the store as of that turn");

  for (const n of [1, 2, 3])
    assert.deepEqual(
      ev.filter((e) => "turn" in e && e.turn === n && e.event !== "mode_switch").map((e) => (e.event === "call" ? `call:${e.role}` : e.event)),
      ["user_turn", "call:responder", "call:extractor", "state_patch", "turn_summary"],
    );
  assert.equal(ev.filter((e) => e.event === "mode_switch").length, 2, "per-turn model switches logged");
  assert.deepEqual(calls(ev, "responder").map((c) => c.slot), ["main", "specialist", "cheap"]);
  // The session API exposes the blackboard for the State panel.
  assert.deepEqual((await getSession(s.id)).blackboard, bb);
  const totals = (await (await req(`/api/sessions/${s.id}/summary`)).json()) as { calls: number; calls_per_visible_turn: number };
  assert.deepEqual([totals.calls, totals.calls_per_visible_turn], [6, 2], "extractor calls count as overhead");
});

test("Mode 2 mock run of Scenario A builds a rich blackboard (facts, ruled_out, constraints, artifacts)", async () => {
  const { SCENARIOS } = await import("../server/scenarios.js");
  const s = await newSession({ mode: 2, scenario: "A" });
  for (const t of SCENARIOS.A.turns) await turn(s.id, t.text, t.slot ?? "main", t.attachments);
  const bb = (await getSession(s.id)).blackboard!.materialized;
  assert.equal(bb.goal, "Jobs sometimes run twice.");
  assert.ok(bb.ruled_out.some((r) => r.text.includes("unique constraint") && r.source_turn === 2));
  assert.ok(bb.confirmed_facts.some((f) => f.text.includes("70–90 seconds") && f.source_turn === 4));
  assert.ok(bb.constraints.some((c) => c.text.includes("can't change the queue library") && c.source_turn === 6));
  assert.deepEqual(bb.artifacts.map((a) => a.name).sort(), ["worker.log", "worker.ts"]);
  // Turn 7's responder prompt still carries the turn-2 rejection (CP-A1) via state, not transcript.
  const t7 = responder(await events(s.id), 7).request_messages;
  assert.ok(JSON.stringify(t7).includes("unique constraint on job_id"));
  assert.ok(!t7.some((m) => m.role === "assistant"));
});
