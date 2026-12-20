import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session, SessionListItem, SessionRenameEvent, TraceEvent } from "../shared/types.js";

const dir = mkdtempSync(join(tmpdir(), "mmcl-names-"));
process.env.SESSIONS_DIR = dir;
const { app } = await import("../server/app.js");
after(() => rmSync(dir, { recursive: true, force: true }));

const req = (path: string, init?: RequestInit) => app.request(path, init);
const send = (method: string, path: string, body: unknown) =>
  req(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const create = async (body: Record<string, unknown>) => {
  const r = await send("POST", "/api/sessions", body);
  assert.equal(r.status, 201);
  return (await r.json()) as Session;
};
const get = async (id: string) => (await (await req(`/api/sessions/${id}`)).json()) as Session;
const turn = async (id: string, text: string) => {
  const r = await send("POST", `/api/sessions/${id}/turns`, { text, slot: "main" });
  assert.equal(r.status, 200, await r.clone().text());
};
const renames = async (id: string) =>
  ((await (await req(`/api/sessions/${id}/events`)).json()) as TraceEvent[]).filter(
    (e): e is SessionRenameEvent => e.event === "session_rename",
  );

test("explicit name is trimmed; non-string is 400; unnamed freeform has no name", async () => {
  const s = await create({ mode: 0, name: "  My session  " });
  assert.equal(s.name, "My session");
  assert.equal((await send("POST", "/api/sessions", { mode: 0, name: 5 })).status, 400);
  assert.equal((await create({ mode: 0 })).name, undefined);
  assert.equal((await create({ mode: 0, name: "   " })).name, undefined);
});

test("scenario start defaults the name; explicit name wins", async () => {
  const s = await create({ mode: 0, scenario: "A" });
  assert.match(s.name ?? "", /^Scenario A · .+/);
  assert.equal((await create({ mode: 0, scenario: "A", name: "Mine" })).name, "Mine");
});

test("auto-names from first user message (Mode 0 and Mode 1), truncates, never overwrites", async () => {
  const s0 = await create({ mode: 0 });
  await turn(s0.id, "  Hello \n  there   world ");
  assert.equal((await get(s0.id)).name, "Hello there world");
  await turn(s0.id, "A different second message");
  assert.equal((await get(s0.id)).name, "Hello there world");
  assert.equal((await renames(s0.id)).length, 0); // auto-naming is not traced

  const s1 = await create({ mode: 1 });
  await turn(s1.id, "x".repeat(200));
  const n = (await get(s1.id)).name!;
  assert.equal(n.length, 48);
  assert.ok(n.endsWith("…"));

  const sc = await create({ mode: 0, scenario: "A" });
  const before = sc.name;
  await turn(sc.id, "first message");
  assert.equal((await get(sc.id)).name, before);
});

test("PATCH renames, persists to state file, shows in list; rejects bad input", async () => {
  const s = await create({ mode: 0, name: "Old" });
  const r = await send("PATCH", `/api/sessions/${s.id}`, { name: "  New name " });
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as Session).name, "New name");
  assert.equal((await get(s.id)).name, "New name");
  const list = (await (await req("/api/sessions")).json()) as SessionListItem[];
  assert.equal(list.find((x) => x.id === s.id)?.name, "New name");
  const disk = JSON.parse(readFileSync(join(dir, `${s.id}.state.json`), "utf8")) as Session;
  assert.equal(disk.name, "New name");
  const ev = await renames(s.id);
  assert.deepEqual(ev.map((e) => [e.from, e.to, e.source]), [["Old", "New name", "rename"]]);

  for (const body of [{ name: "" }, { name: "   " }, {}, { name: 3 }])
    assert.equal((await send("PATCH", `/api/sessions/${s.id}`, body)).status, 400);
  assert.equal((await send("PATCH", "/api/sessions/s_nope", { name: "x" })).status, 404);
  assert.equal((await get(s.id)).name, "New name");
});

test("session names never reach model prompts", async () => {
  const s = await create({ mode: 0, name: "ZZ_UNIQUE_NAME_ZZ" });
  await turn(s.id, "hi");
  const raw = await (await req(`/api/sessions/${s.id}/export`)).text();
  const calls = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as TraceEvent).filter((e) => e.event === "call");
  assert.ok(calls.length > 0);
  assert.ok(!JSON.stringify(calls.map((c) => (c as { request_messages: unknown }).request_messages)).includes("ZZ_UNIQUE_NAME_ZZ"));
});
