import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallEvent, ChatRequest, StatePatchEvent } from "../shared/types.js";

const dir = mkdtempSync(join(tmpdir(), "mmcl-m2x-"));
process.env.SESSIONS_DIR = dir;
const m2 = await import("../server/mode2.js");
const { createSession, readEvents } = await import("../server/sessions.js");
const { getProvider } = await import("../server/providers/index.js");
after(() => rmSync(dir, { recursive: true, force: true }));

const isExtractor = (req: ChatRequest) => req.messages[0]!.content.includes("return ONLY the changes as a JSON patch");

/** Replace the extractor's reply with scripted texts (one per call); responder calls stay on the mock. */
async function withScriptedExtractor<T>(replies: string[], fn: (requests: ChatRequest[]) => Promise<T>): Promise<T> {
  const provider = getProvider("mock");
  const orig = provider.chat;
  const requests: ChatRequest[] = [];
  provider.chat = async (req, onToken) => {
    const r = await orig.call(provider, req, onToken);
    if (!isExtractor(req)) return r;
    requests.push(structuredClone(req));
    return { ...r, text: replies[requests.length - 1] ?? '{"ops":[]}' };
  };
  try {
    return await fn(requests);
  } finally {
    provider.chat = orig;
  }
}
const run = (s: ReturnType<typeof createSession>, text: string, attachments: string[] = []) =>
  m2.runMode2Turn(s, { text, slot: "main", attachments });

test("update targeting a missing id with a value is coerced to add (nothing dropped)", () => {
  const r = m2.applyPatchToStore(
    m2.emptyStore(),
    JSON.stringify({ ops: [
      { op: "update", key: "constraints", id: "c7", value: "Never exceed 10 MB", source_turn: 1 },
      { op: "update", key: "confirmed_facts", id: "f3", value: { text: "Largest table has 2M rows" }, source_turn: 1 },
      { op: "update", key: "decisions", id: "d9", source_turn: 1 }, // no value: cannot coerce
    ] }),
    1,
  );
  assert.deepEqual(r.store.materialized.constraints.map((c) => [c.id, c.text]), [["c1", "Never exceed 10 MB"]]);
  assert.deepEqual(r.store.materialized.confirmed_facts.map((c) => c.text), ["Largest table has 2M rows"]);
  assert.equal(r.coerced.length, 2);
  assert.deepEqual(r.applied.map((o) => o.op), ["add", "add"]);
  assert.equal(r.hardErrors.length, 1, "valueless update on a missing id is a hard error");
});

test("artifact add without name/path is a hard error; path and top-level name are accepted", () => {
  const bad = m2.applyPatchToStore(m2.emptyStore(), JSON.stringify({ ops: [{ op: "add", key: "artifacts", value: { content: "x" }, source_turn: 1 }] }), 1);
  assert.equal(bad.hardErrors.length, 1);
  const good = m2.applyPatchToStore(
    m2.emptyStore(),
    JSON.stringify({ ops: [
      { op: "add", key: "artifacts", value: { path: "src/a.ts", content: "A" }, source_turn: 1 },
      { op: "add", key: "artifacts", name: "b.ts", value: "B", source_turn: 1 },
    ] }),
    1,
  );
  assert.deepEqual(good.store.materialized.artifacts.map((a) => [a.name, a.content]), [["src/a.ts", "A"], ["b.ts", "B"]]);
});

test("hard validation error triggers exactly one retry carrying the exact errors", async () => {
  const s = createSession(2);
  const bad = JSON.stringify({ ops: [{ op: "add", key: "constraints", source_turn: 1 }] }); // missing value
  const fixed = JSON.stringify({ ops: [{ op: "add", key: "constraints", value: "Keep files under 10 MB", source_turn: 1 }] });
  await withScriptedExtractor([bad, fixed], async (requests) => {
    await run(s, "Constraint: keep files under 10 MB.");
    assert.equal(requests.length, 2);
    assert.ok(requests[0]!.json_schema, "extractor passes the explicit JSON schema");
    assert.deepEqual(requests[0]!.json_schema, m2.EXTRACTOR_JSON_SCHEMA);
    const retry = requests[1]!.messages;
    assert.equal(retry[retry.length - 2]!.role, "assistant");
    assert.equal(retry[retry.length - 2]!.content, bad);
    const fb = retry[retry.length - 1]!;
    assert.equal(fb.role, "user");
    assert.ok(fb.content.includes("add needs a non-empty text value"), fb.content);
  });
  assert.deepEqual(s.blackboard!.materialized.constraints.map((c) => c.text), ["Keep files under 10 MB"]);
  const ev = readEvents(s.id);
  assert.equal(ev.filter((e): e is CallEvent => e.event === "call" && e.role === "extractor").length, 2, "retry is logged as an extractor call");
  const patch = ev.find((e): e is StatePatchEvent => e.event === "state_patch")!;
  assert.equal(patch.retried, true);
});

test("unparseable extractor output is retried once, and only once", async () => {
  const s = createSession(2);
  await withScriptedExtractor(["garbage", "still garbage", "never used"], async (requests) => {
    await run(s, "hello");
    assert.equal(requests.length, 2);
  });
  assert.ok(readEvents(s.id).find((e): e is StatePatchEvent => e.event === "state_patch")!.error);
});

test("verbatim artifact binding: later responder prompts carry the real file, never chat prose", async () => {
  const WORKER = "export class Worker {\n  run(job: Job) { return queue.releaseStale(job); }\n}\n";
  const s = createSession(2, undefined, { "worker.ts": WORKER });
  const T1 = "TURN1_USER_PROSE_ZEBRA: here is my job runner, jobs run twice.";
  // The extractor forgets the artifact entirely on turn 1.
  await withScriptedExtractor(['{"ops":[]}', '{"ops":[]}', '{"ops":[]}'], async () => {
    await run(s, T1, ["worker.ts"]);
    assert.equal(s.blackboard!.materialized.artifacts.length, 1, "artifact record auto-ensured");
    assert.equal(s.blackboard!.materialized.artifacts[0]!.name, "worker.ts");
    assert.equal(s.blackboard!.deltas.length, 1);
    await run(s, "Which API does the worker expose?");
    await run(s, "And what about retries?");
  });
  const resp = readEvents(s.id).filter((e): e is CallEvent => e.event === "call" && e.role === "responder");
  assert.equal(resp.length, 3);
  const reply1 = s.transcript[1]!.text;
  for (const c of resp.slice(1)) {
    const all = c.request_messages.map((m) => m.content).join("\n");
    assert.ok(all.includes(`verbatim from attachment worker.ts]\n${WORKER}`), "real contents bound");
    assert.ok(!all.includes("TURN1_USER_PROSE_ZEBRA"), "no raw earlier user turn");
    assert.ok(!all.includes(reply1), "no raw earlier assistant reply");
    assert.ok(!c.request_messages.some((m) => m.content.includes("[artifact: worker.ts") && m.content.trim().endsWith("]")), "never an empty placeholder");
  }
});

test("matchAttachment: exact, case-insensitive and basename", () => {
  const att = { "worker.ts": "A", "Lib/Util.ts": "B" };
  assert.equal(m2.matchAttachment(att, "worker.ts"), "worker.ts");
  assert.equal(m2.matchAttachment(att, "WORKER.TS"), "worker.ts");
  assert.equal(m2.matchAttachment(att, "src/util.ts"), "Lib/Util.ts");
  assert.equal(m2.matchAttachment(att, "other.ts"), undefined);
});

// ---- Empty-update / empty-overwrite fixes + substantive-turn repair ----
const FINDING = "Root cause: the job runner releases stale locks twice because the heartbeat timer is never cleared.";
const bbOf = (s: ReturnType<typeof createSession>) => s.blackboard!.materialized;

test("update with empty / whitespace string fields never blanks existing items", () => {
  const seeded = m2.applyPatchToStore(
    m2.emptyStore(),
    JSON.stringify({ ops: [
      { op: "add", key: "confirmed_facts", value: "Largest table has 2M rows", source_turn: 1 },
      { op: "add", key: "artifacts", value: { name: "a.ts", content: "KEEP" }, source_turn: 1 },
      { op: "add", key: "decisions", value: { text: "Use SQLite", rationale: "zero ops" }, source_turn: 1 },
    ] }),
    1,
  ).store;
  const r = m2.applyPatchToStore(
    seeded,
    JSON.stringify({ ops: [
      { op: "update", key: "confirmed_facts", id: "f1", value: { text: "" }, source_turn: 2 },
      { op: "update", key: "artifacts", id: "a1", value: { content: "" }, source_turn: 2 },
      { op: "update", key: "decisions", id: "d1", value: { text: "   ", rationale: "" }, source_turn: 2 },
    ] }),
    2,
  );
  assert.equal(r.applied.length, 0);
  assert.equal(r.hardErrors.length, 3);
  assert.ok(r.rejected.every((x) => x.error === "update cannot overwrite existing fields with empty values"));
  const bb = r.store.materialized;
  assert.equal(bb.confirmed_facts[0]!.text, "Largest table has 2M rows");
  assert.equal(bb.artifacts[0]!.content, "KEEP");
  assert.equal(bb.decisions[0]!.text, "Use SQLite");
  assert.equal(bb.decisions[0]!.rationale, "zero ops");
  // A mixed update applies the non-empty field and skips the empty one.
  const mixed = m2.applyPatchToStore(seeded, JSON.stringify({ ops: [{ op: "update", key: "decisions", id: "d1", value: { text: "Use SQLite", rationale: "" }, source_turn: 2 }] }), 2);
  assert.equal(mixed.store.materialized.decisions[0]!.rationale, "zero ops");
});

test("re-adding an artifact with empty content preserves the stored content", () => {
  const seeded = m2.applyPatchToStore(m2.emptyStore(), JSON.stringify({ ops: [{ op: "add", key: "artifacts", value: { name: "a.ts", content: "KEEP" }, source_turn: 1 }] }), 1).store;
  const r = m2.applyPatchToStore(seeded, JSON.stringify({ ops: [{ op: "add", key: "artifacts", value: { name: "a.ts", content: "" }, source_turn: 2 }] }), 2);
  assert.equal(r.store.materialized.artifacts[0]!.content, "KEEP");
  const real = m2.applyPatchToStore(seeded, JSON.stringify({ ops: [{ op: "add", key: "artifacts", value: { name: "a.ts", content: "NEW" }, source_turn: 2 }] }), 2);
  assert.equal(real.store.materialized.artifacts[0]!.content, "NEW");
});

test("turnHasSubstantiveNewContent: findings/decisions/constraints yes; chatter, questions and known items no", () => {
  const bb = m2.emptyBlackboard();
  assert.equal(m2.turnHasSubstantiveNewContent(bb, FINDING, "ok"), true);
  assert.equal(m2.turnHasSubstantiveNewContent(bb, "We decided to use Hono for the local testbench server.", "ok"), true);
  assert.equal(m2.turnHasSubstantiveNewContent(bb, "Constraint: never ship attachments larger than 10 MB.", "ok"), true);
  assert.equal(m2.turnHasSubstantiveNewContent(bb, "hello", "hi there"), false);
  assert.equal(m2.turnHasSubstantiveNewContent(bb, "thanks, that makes sense!", "You are welcome."), false);
  assert.equal(m2.turnHasSubstantiveNewContent(bb, "Why is the job runner releasing stale locks twice?", "Looking."), false);
  const known = m2.applyPatchToStore(m2.emptyStore(), JSON.stringify({ ops: [{ op: "add", key: "confirmed_facts", value: FINDING, source_turn: 1 }] }), 1).store.materialized;
  assert.equal(m2.turnHasSubstantiveNewContent(known, FINDING, "ok"), false, "already represented");
  const ops = m2.deterministicFallbackOps(bb, 3, `${FINDING}\n\nSecond line.`, "ok");
  assert.deepEqual(ops.map((o) => [o.op, o.key, o.source_turn]), [["add", "confirmed_facts", 3]]);
  assert.ok(String(ops[0]!.value).length <= 200);
});

test("extractor returning {} (no ops key) is retried, then the finding is captured deterministically", async () => {
  const s = createSession(2);
  await withScriptedExtractor(["{}", "{}"], async (requests) => {
    await run(s, FINDING);
    assert.equal(requests.length, 2, "exactly one repair retry");
  });
  assert.deepEqual(bbOf(s).confirmed_facts.map((f) => f.text), [FINDING]);
  const patch = readEvents(s.id).find((e): e is StatePatchEvent => e.event === "state_patch")!;
  assert.equal(patch.retried, true);
  assert.equal(patch.fallback, true);
});

test('{"ops": []} on a substantive turn triggers a repair retry that says why; repeated empty falls back', async () => {
  const s = createSession(2);
  await withScriptedExtractor(['{"ops":[]}', '{"ops":[]}'], async (requests) => {
    await run(s, FINDING);
    assert.equal(requests.length, 2);
    const fb = requests[1]!.messages.at(-1)!.content;
    assert.match(fb, /empty/);
    assert.match(fb, /substantive new findings/);
    assert.match(fb, /heartbeat timer/);
  });
  assert.equal(bbOf(s).confirmed_facts.length, 1);
  assert.ok(bbOf(s).confirmed_facts[0]!.text.includes("heartbeat timer"));
});

test('{"ops": []} then a valid retry uses the extractor output (no fallback)', async () => {
  const s = createSession(2);
  const good = JSON.stringify({ ops: [{ op: "add", key: "confirmed_facts", value: "Heartbeat timer is never cleared", source_turn: 1 }] });
  await withScriptedExtractor(['{"ops":[]}', good], async (requests) => {
    await run(s, FINDING);
    assert.equal(requests.length, 2);
  });
  assert.deepEqual(bbOf(s).confirmed_facts.map((f) => f.text), ["Heartbeat timer is never cleared"]);
  assert.equal(readEvents(s.id).find((e): e is StatePatchEvent => e.event === "state_patch")!.fallback, undefined);
});

test("malformed extractor JSON on a substantive turn never drops the finding", async () => {
  const s = createSession(2);
  await withScriptedExtractor(["not json {{{", "```json\n{ops: broken"], async (requests) => {
    await run(s, "We decided to keep the heartbeat interval at 5 seconds for every worker.");
    assert.equal(requests.length, 2);
  });
  assert.equal(bbOf(s).decisions.length, 1);
  assert.match(bbOf(s).decisions[0]!.text, /heartbeat interval/);
});

test("trivial turns with an empty extractor reply are not retried and never pollute the blackboard", async () => {
  const s = createSession(2);
  await withScriptedExtractor(['{"ops":[]}', '{"ops":[]}'], async (requests) => {
    await run(s, "thanks, that makes sense!");
    assert.equal(requests.length, 1);
  });
  assert.equal(bbOf(s).confirmed_facts.length + bbOf(s).decisions.length + bbOf(s).constraints.length, 0);
});

test("extractor update with empty string fields never clears existing blackboard items (end to end)", async () => {
  const s = createSession(2);
  const seed = JSON.stringify({ ops: [{ op: "add", key: "confirmed_facts", value: "Largest table has 2M rows", source_turn: 1 }] });
  const blank = JSON.stringify({ ops: [{ op: "update", key: "confirmed_facts", id: "f1", value: { text: "" }, source_turn: 2 }] });
  await withScriptedExtractor([seed, blank, blank], async () => {
    await run(s, "I checked: the largest table has 2M rows, confirmed.");
    await run(s, "ok");
  });
  assert.deepEqual(bbOf(s).confirmed_facts.map((f) => f.text), ["Largest table has 2M rows"]);
});
