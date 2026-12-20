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
