// Regression tests for the review hardening pass (finding ids F1..F30 from the code review). Offline only: the mock
// provider, a stubbed fetch, and a temp "claude" shell script. Each test fails on the code before its fix.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChatRequest, ChatResult, MonitorEventRecord, Session, TraceEvent } from "../shared/types.js";

const dir = mkdtempSync(join(tmpdir(), "mmcl-hard-"));
process.env.SESSIONS_DIR = join(dir, "sessions");
process.env.REPLAYS_DIR = join(dir, "replays");
process.env.MMCL_FORCE_MOCK = "1";
delete process.env.SCOPES_DIR;
delete process.env.SCOPES_PERSIST;
const { app, resolveStaticFile } = await import("../server/app.js");
const art = await import("../server/artifacts.js");
const m2 = await import("../server/mode2.js");
const scopes = await import("../server/scopes.js");
const cfg = await import("../server/config.js");
const cli = await import("../server/providers/claude-cli.js");
const mock = await import("../server/providers/mock.js");
const { isReplayRunning } = await import("../server/replay.js");
const { HttpError } = await import("../server/common.js");
const { createOpenRouterProvider } = await import("../server/providers/openrouter.js");
const { createOpenCodeProvider } = await import("../server/providers/opencode.js");
const { createSession, saveSession, loadSession, listSessions, readEvents } = await import("../server/sessions.js");
const { getProvider } = await import("../server/providers/index.js");
after(() => rmSync(dir, { recursive: true, force: true }));

const JSON_HEADERS = { "Content-Type": "application/json" };
const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
const newSession = async (mode = 0) => (await (await post("/api/sessions", { mode })).json()) as Session;
const turn = (id: string, text: string) => post(`/api/sessions/${id}/turns`, { text, slot: "main" });
const okTurn = async (id: string, text: string) => {
  const r = await turn(id, text);
  assert.equal(r.status, 200, await r.clone().text());
};
const errorText = async (r: Response) => ((await r.json()) as { error?: string }).error ?? "";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

type Chat = (r: ChatRequest, onToken?: (t: string) => void) => Promise<ChatResult>;
/** Wrap the shared mock provider's chat for the duration of fn. */
async function withChat<T>(wrap: (r: ChatRequest, orig: Chat) => Promise<ChatResult>, fn: () => Promise<T>): Promise<T> {
  const provider = getProvider("mock");
  const orig = provider.chat;
  provider.chat = (r, onToken) => wrap(r, (rr, t) => orig.call(provider, rr, t ?? onToken));
  try {
    return await fn();
  } finally {
    provider.chat = orig;
  }
}
const sys = (r: ChatRequest) => (r.messages[0]?.role === "system" ? r.messages[0].content : "");
const isTriage = (r: ChatRequest) => sys(r).includes("MONITOR_TRIAGE");
const isSummarizer = (r: ChatRequest) => sys(r).includes("Update the running summary");
const isExtractor = (r: ChatRequest) => sys(r).includes("return ONLY the changes as a JSON patch");

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}
const realFetch = globalThis.fetch;
async function withFetch<T>(stub: (url: unknown, init: RequestInit) => Promise<Response>, fn: () => Promise<T>): Promise<T> {
  globalThis.fetch = stub as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
}
const jsonRes = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
const chatReq = (o: Partial<ChatRequest> = {}): ChatRequest => ({ model: "some/model", messages: [{ role: "user", content: "hi" }], ...o });

// ---------------------------------------------------------------------------------------------
// F3: failed escalation turn must not poison the stage-1 hash
// ---------------------------------------------------------------------------------------------
test("F3: when the escalation turn fails, a retry of the same payload is re-evaluated, not dropped_unchanged", async () => {
  const s = await newSession(3);
  await okTurn(s.id, "watch the deploy");
  const event = { source: "ci", kind: "status", payload: "deploy failed: exit 1 in step build" };
  const escalate = '{"decision":"escalate","reason":"Deploy failed","urgency":"high"}';

  // Triage escalates, then the coordinator turn itself fails (provider down).
  const failed = await withChat(
    async (r, orig) => {
      if (isTriage(r)) return { ...(await orig(r)), text: escalate };
      throw new Error("provider down");
    },
    async () => post(`/api/sessions/${s.id}/events`, event),
  );
  assert.notEqual(failed.status, 200, "the failed escalation is reported as an error");

  // The monitor retries the identical payload once the provider is back.
  const retry = await withChat(async (r, orig) => (isTriage(r) ? { ...(await orig(r)), text: escalate } : orig(r)), async () => post(`/api/sessions/${s.id}/events`, event));
  assert.equal(retry.status, 200, await retry.clone().text());
  const rec = ((await retry.json()) as { event: MonitorEventRecord }).event;
  assert.equal(rec.decision, "escalate", "the retry reaches the gate again");
  assert.equal(typeof rec.escalated_turn, "number", "and this time the coordinator turn ran");

  // A third identical payload is now a true duplicate.
  const dup = await post(`/api/sessions/${s.id}/events`, event);
  assert.equal(((await dup.json()) as { event: MonitorEventRecord }).event.decision, "dropped_unchanged");
});

// ---------------------------------------------------------------------------------------------
// F4: an empty summarizer reply is a failed refresh
// ---------------------------------------------------------------------------------------------
test("F4: an empty / whitespace summarizer reply never replaces the summary or advances covers_through_turn", async () => {
  const blank = (text: string) => async (r: ChatRequest, orig: Chat) => (isSummarizer(r) ? { ...(await orig(r)), text } : orig(r));

  // No summary yet: empty replies must not create an empty one.
  const fresh = await newSession(3);
  await withChat(blank(""), async () => {
    for (let i = 1; i <= 4; i++) await okTurn(fresh.id, `fact ${i}: the service listens on port ${8000 + i}`);
  });
  assert.equal(loadSession(fresh.id)!.summary, undefined, "no summary is stored from empty replies");
  const errs = readEvents(fresh.id).filter((e) => e.event === "error");
  assert.ok(errs.some((e) => /empty summary/.test((e as { message: string }).message)), "an error event is logged");

  // Existing summary: a whitespace reply keeps it byte-identical; the next good reply catches up.
  const s = await newSession(3);
  for (let i = 1; i <= 4; i++) await okTurn(s.id, `decision ${i}: use queue number ${i}`);
  const before = loadSession(s.id)!.summary!;
  assert.ok(before.text.trim().length > 0 && before.covers_through_turn >= 1);
  await withChat(blank("  \n\t "), () => okTurn(s.id, "decision 5: use queue number 5"));
  assert.deepEqual(loadSession(s.id)!.summary, before, "summary and covers_through_turn are unchanged");
  await okTurn(s.id, "decision 6: use queue number 6");
  const later = loadSession(s.id)!.summary!;
  assert.ok(later.covers_through_turn > before.covers_through_turn, "the next turn retries and catches up");
  assert.ok(later.text.trim().length > 0);
});

// ---------------------------------------------------------------------------------------------
// F7: an empty retry never beats a first pass that applied ops
// ---------------------------------------------------------------------------------------------
test("F7: Mode 2 keeps the first pass's applied ops when the retry applies nothing", async () => {
  const s = createSession(2);
  const first = JSON.stringify({ ops: [
    { op: "add", key: "constraints", value: "ZETA_LIMIT: archive stays under 10 MB", source_turn: 1 },
    { op: "add", key: "constraints", source_turn: 1 }, // hard error (no value) -> triggers the retry
  ] });
  let calls = 0;
  await withChat(
    async (r, orig) => {
      const res = await orig(r);
      if (!isExtractor(r)) return res;
      calls++;
      return { ...res, text: calls === 1 ? first : '{"ops":[]}' };
    },
    () => m2.runMode2Turn(s, { text: "Constraint: the archive must stay under 10 MB.", slot: "main", attachments: [] }),
  );
  assert.equal(calls, 2, "one retry happened");
  assert.ok(
    s.blackboard!.materialized.constraints.some((c) => c.text.includes("ZETA_LIMIT")),
    `first-pass op survives; got ${JSON.stringify(s.blackboard!.materialized.constraints.map((c) => c.text))}`,
  );
});

// ---------------------------------------------------------------------------------------------
// F6: HTTP 200 that is really a failure
// ---------------------------------------------------------------------------------------------
test("F6: 200 bodies with an error, no choices, or an SSE error chunk are failures (both fetch providers)", async () => {
  const sse = (lines: unknown[]) =>
    new Response(lines.map((l) => `data: ${typeof l === "string" ? l : JSON.stringify(l)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  const providers = [
    { p: createOpenRouterProvider(() => undefined), env: { OPENROUTER_API_KEY: "or-test-key-1234567890" } },
    { p: createOpenCodeProvider(() => undefined), env: { OPENCODE_API_KEY: "oc-test-key-1234567890" } },
  ];
  for (const { p, env } of providers) {
    await withEnv(env, async () => {
      await withFetch(async () => jsonRes({ error: { message: "upstream rate limited", code: 429 } }), () =>
        assert.rejects(p.chat(chatReq()), /error body.*upstream rate limited/s, `${p.name}: error body`));
      await withFetch(async () => jsonRes({ choices: [{ error: { message: "model overloaded" }, message: { content: "" } }] }), () =>
        assert.rejects(p.chat(chatReq()), /model overloaded/, `${p.name}: per-choice error`));
      await withFetch(async () => jsonRes({ id: "x", choices: [] }), () => assert.rejects(p.chat(chatReq()), /no choices/, `${p.name}: empty choices`));
      await withFetch(async () => jsonRes({ id: "x" }), () => assert.rejects(p.chat(chatReq()), /no choices/, `${p.name}: missing choices`));
      const tokens: string[] = [];
      await withFetch(
        async () => sse([{ choices: [{ delta: { content: "partial " } }] }, { error: { message: "stream overloaded", code: 502 } }, "[DONE]"]),
        () => assert.rejects(p.chat(chatReq(), (t) => tokens.push(t)), /mid-stream.*stream overloaded/s, `${p.name}: SSE error chunk`),
      );
      // A normal completion still works.
      const ok = await withFetch(async () => jsonRes({ choices: [{ message: { content: "fine" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }), () => p.chat(chatReq()));
      assert.equal(ok.text, "fine");
    });
  }
});

// ---------------------------------------------------------------------------------------------
// F5: timeouts
// ---------------------------------------------------------------------------------------------
test("F5: callTimeoutMs reads MMCL_CALL_TIMEOUT_MS and falls back to the default on bad values", () => {
  assert.equal(cfg.callTimeoutMs({}), cfg.DEFAULT_CALL_TIMEOUT_MS);
  assert.equal(cfg.DEFAULT_CALL_TIMEOUT_MS, 300_000);
  assert.equal(cfg.callTimeoutMs({ MMCL_CALL_TIMEOUT_MS: "1500" }), 1500);
  for (const bad of ["0", "-5", "abc", "", "Infinity"]) assert.equal(cfg.callTimeoutMs({ MMCL_CALL_TIMEOUT_MS: bad }), cfg.DEFAULT_CALL_TIMEOUT_MS, bad);
});

test("F5: fetch providers abort a hung request after MMCL_CALL_TIMEOUT_MS", async () => {
  // A server that never answers: settles only when the caller's abort signal fires.
  const hang = (_url: unknown, init: RequestInit) =>
    new Promise<Response>((_res, rej) => {
      const signal = init.signal;
      if (!signal) return rej(new Error("no abort signal was passed to fetch"));
      signal.addEventListener("abort", () => rej(signal.reason), { once: true });
    });
  await withEnv({ MMCL_CALL_TIMEOUT_MS: "40", OPENROUTER_API_KEY: "or-test-key-1234567890", OPENCODE_API_KEY: "oc-test-key-1234567890" }, async () => {
    await withFetch(hang, async () => {
      await assert.rejects(createOpenRouterProvider(() => undefined).chat(chatReq()), /OpenRouter request timed out after 40 ms/);
      await assert.rejects(createOpenCodeProvider(() => undefined).chat(chatReq()), /OpenCode Go request timed out after 40 ms/);
    });
  });
});

test("F5: the claude CLI child is stopped when it outlives the timeout", { skip: process.platform === "win32" }, async () => {
  const bin = join(dir, "fake-claude.sh");
  writeFileSync(bin, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(bin, 0o755);
  await withEnv({ CLAUDE_CLI_BIN: bin, MMCL_CALL_TIMEOUT_MS: "150" }, async () => {
    const t0 = Date.now();
    await assert.rejects(cli.defaultRunner({ args: [], stdin: "hello" }), /claude CLI timed out after 150 ms/);
    assert.ok(Date.now() - t0 < 5000, "rejects at the timeout, not when the child would have finished");
  });
});

// ---------------------------------------------------------------------------------------------
// F15: persistence
// ---------------------------------------------------------------------------------------------
test("F15: saveSession replaces the state file atomically (tmp + rename) and leaves no tmp file", () => {
  const s = createSession(0);
  saveSession(s);
  const path = join(process.env.SESSIONS_DIR!, `${s.id}.state.json`);
  const ino1 = statSync(path).ino;
  s.name = "renamed";
  saveSession(s);
  assert.notEqual(statSync(path).ino, ino1, "the file is replaced by a rename, never rewritten in place");
  assert.equal(loadSession(s.id)!.name, "renamed");
  assert.deepEqual(readdirSync(process.env.SESSIONS_DIR!).filter((f) => f.endsWith(".tmp")), []);
});

test("F15: listSessions and readEvents skip corrupt / truncated entries instead of throwing", async () => {
  const s = await newSession(0);
  await okTurn(s.id, "hello");
  const sdir = process.env.SESSIONS_DIR!;
  writeFileSync(join(sdir, "truncated0001.state.json"), '{"id":"truncated0001","created":"2026-01-01T00:00:00Z","transcr');
  writeFileSync(join(sdir, "wrongshape001.state.json"), '{"hello":"world"}');
  writeFileSync(join(sdir, "nullfile00001.state.json"), "null");
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (...a: unknown[]) => void warnings.push(a.join(" "));
  try {
    const list = listSessions();
    assert.ok(list.some((x) => x.id === s.id), "healthy sessions are still listed");
    assert.ok(!list.some((x) => x.id === "truncated0001" || x.id === undefined));
    const r = await app.request("/api/sessions");
    assert.equal(r.status, 200, "GET /api/sessions survives a corrupt file");
    assert.ok(warnings.some((w) => w.includes("truncated0001")), "the skipped file is named in a warning");

    const n = readEvents(s.id).length;
    assert.ok(n > 0);
    appendFileSync(join(sdir, `${s.id}.jsonl`), '{"ts":"2026-01-01T00:00:00Z","session":"x","event":"ca'); // crash mid-append
    const events: TraceEvent[] = readEvents(s.id);
    assert.equal(events.length, n, "the half-written line is skipped, earlier events survive");
    assert.equal((await app.request(`/api/sessions/${s.id}/events`)).status, 200);
    assert.equal((await app.request(`/api/sessions/${s.id}/summary`)).status, 200);
    assert.ok(warnings.some((w) => /unparseable line/.test(w)));
  } finally {
    console.warn = warn;
    for (const f of ["truncated0001", "wrongshape001", "nullfile00001"]) rmSync(join(sdir, `${f}.state.json`), { force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// F2: replays and live sessions do not overlap
// ---------------------------------------------------------------------------------------------
test("F2: while a replay runs, mutating session routes and a second replay answer 409", async () => {
  const s = await newSession(0);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const replayBody = { scenario: "A", modes: ["0"], forced_delegation: false };
  await withChat(
    // Hold every provider call until released (bounded, so a missing 409 shows up as a failed assertion, not a hang).
    async (r, orig) => (await Promise.race([gate, sleep(1500)]), orig(r)),
    async () => {
      const running = Promise.resolve(post("/api/replays/run", replayBody));
      try {
        await waitFor(isReplayRunning, "the replay to start");
        const blocked: [string, Response][] = [
          ["turn", await turn(s.id, "hello during replay")],
          ["mode", await post(`/api/sessions/${s.id}/mode`, { mode: 1 })],
          ["attachment", await post(`/api/sessions/${s.id}/attachments`, { name: "a.txt", text: "x" })],
          ["monitor event", await post(`/api/sessions/${s.id}/events`, { source: "ci", kind: "status", payload: "p" })],
          ["ask-artifacts", await post(`/api/sessions/${s.id}/ask-artifacts`, { question: "which files?" })],
          ["rename", await app.request(`/api/sessions/${s.id}`, { method: "PATCH", headers: JSON_HEADERS, body: JSON.stringify({ name: "n" }) })],
          ["second replay", await post("/api/replays/run", replayBody)],
        ];
        for (const [what, r] of blocked) {
          assert.equal(r.status, 409, `${what}: ${await r.clone().text()}`);
          assert.match(await errorText(r), /replay in progress/, what);
        }
        // Reads stay available.
        assert.equal((await app.request(`/api/sessions/${s.id}`)).status, 200);
        assert.equal((await app.request("/api/replays")).status, 200);
        const live = loadSession(s.id)!;
        assert.deepEqual([live.transcript.length, live.mode, Object.keys(live.attachments), live.name], [0, 0, [], undefined], "nothing was written to the live session");
      } finally {
        release(); // always let the replay finish, so a failed assertion cannot leave the process "replaying"
        await running.catch(() => {});
      }
      const done = await running;
      assert.equal(done.status, 200, await done.clone().text());
    },
  );
  assert.equal(isReplayRunning(), false);
  await okTurn(s.id, "hello after replay");
});

test("F2: a replay is refused while a live session request is in flight", async () => {
  const s = await newSession(0);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered = false;
  await withChat(
    async (r, orig) => ((entered = true), await Promise.race([gate, sleep(1500)]), orig(r)),
    async () => {
      const live = Promise.resolve(turn(s.id, "slow live turn"));
      try {
        await waitFor(() => entered, "the live turn to reach the provider");
        const r = await post("/api/replays/run", { scenario: "A", modes: ["0"], forced_delegation: false });
        assert.equal(r.status, 409, await r.clone().text());
        assert.match(await errorText(r), /live session request is in progress/);
        assert.equal(isReplayRunning(), false);
      } finally {
        release();
        await live.catch(() => {});
      }
      assert.equal((await live).status, 200);
    },
  );
});

// ---------------------------------------------------------------------------------------------
// F1: local-only API guard
// ---------------------------------------------------------------------------------------------
test("F1: /api rejects non-local Origin and Host, and non-JSON bodies; local requests pass", async () => {
  const get = (headers: Record<string, string>) => app.request(new Request("http://localhost/api/health", { headers: new Headers(headers) }));
  for (const origin of ["https://evil.example", "http://localhost.evil.example", "http://evil.example:5173", "null", "file://"])
    assert.equal((await get({ Origin: origin })).status, 403, `Origin ${origin}`);
  for (const origin of ["http://localhost:5173", "http://127.0.0.1:8787", "http://[::1]:5173", "http://localhost"])
    assert.equal((await get({ Origin: origin })).status, 200, `Origin ${origin}`);
  for (const host of ["evil.example", "evil.example:8787", "localhost.evil.example", "192.168.1.10:8787"])
    assert.equal((await get({ Host: host })).status, 403, `Host ${host}`);
  for (const host of ["localhost:5173", "localhost", "127.0.0.1:8787", "[::1]:8787"]) assert.equal((await get({ Host: host })).status, 200, `Host ${host}`);
  assert.equal((await get({})).status, 200, "no Host / Origin (in-process, curl) keeps working");
  assert.match(await errorText(await get({ Origin: "https://evil.example" })), /cross-origin/);

  // A cross-site "simple" POST (form / text/plain, no preflight) never reaches a handler.
  const before = listSessions().length;
  for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", undefined]) {
    const r = await app.request("/api/sessions", { method: "POST", headers: ct ? { "Content-Type": ct } : {}, body: new TextEncoder().encode('{"mode":0}') });
    assert.equal(r.status, 415, `Content-Type ${String(ct)}`);
  }
  assert.equal(listSessions().length, before, "no session was created by the rejected requests");
  const s = await newSession(0);
  const patch = await app.request(`/api/sessions/${s.id}`, { method: "PATCH", headers: { "Content-Type": "text/plain" }, body: '{"name":"x"}' });
  assert.equal(patch.status, 415);
  // JSON (with a charset, as browsers send it) from a local page works.
  const ok = await app.request("/api/sessions", {
    method: "POST", headers: { "Content-Type": "application/json; charset=utf-8", Origin: "http://localhost:5173", Host: "localhost:5173" }, body: '{"mode":0}',
  });
  assert.equal(ok.status, 201, await ok.clone().text());
  // Unknown API paths are guarded too.
  assert.equal((await app.request(new Request("http://localhost/api/nope", { headers: { Origin: "https://evil.example" } }))).status, 403);
});

// ---------------------------------------------------------------------------------------------
// F12 / F11: claude CLI binary and child environment
// ---------------------------------------------------------------------------------------------
test("F12: claude binary = CLAUDE_CLI_BIN, else the legacy path if present, else the first claude on PATH", () => {
  const { resolveClaudeCliBin, LEGACY_CLAUDE_CLI_BIN } = cfg;
  const sepr = process.platform === "win32" ? ";" : ":";
  const PATH = ["/opt/none/bin", "/opt/homebrew/bin", "/usr/local/bin"].join(sepr);
  const onPath = (p: string) => p === join("/opt/homebrew/bin", "claude") || p === join("/usr/local/bin", "claude");
  assert.equal(resolveClaudeCliBin({ CLAUDE_CLI_BIN: "/custom/claude", PATH }, () => true), "/custom/claude", "explicit setting wins");
  assert.equal(resolveClaudeCliBin({ PATH }, (p) => p === LEGACY_CLAUDE_CLI_BIN || onPath(p)), LEGACY_CLAUDE_CLI_BIN, "legacy path wins when it exists");
  assert.equal(resolveClaudeCliBin({ PATH }, onPath), join("/opt/homebrew/bin", "claude"), "first PATH hit on a machine without /home/box");
  assert.equal(typeof resolveClaudeCliBin({ PATH: "" }, () => false), "string", "nothing found still yields a path (reported as unavailable)");
  assert.equal(resolveClaudeCliBin({ CLAUDE_CLI_BIN: "  ", PATH }, onPath), join("/opt/homebrew/bin", "claude"), "blank setting is ignored");
});

test("F11: the claude CLI child does not inherit provider API keys unless CLAUDE_CLI_PASS_API_KEY=1", () => {
  const env = {
    PATH: "/usr/bin", HOME: "/home/u", CLAUDE_CODE_OAUTH_TOKEN: "oauth", ANTHROPIC_API_KEY: "a", OPENROUTER_API_KEY: "b", OPENAI_API_KEY: "c",
    GEMINI_API_KEY: "d", OPENCODE_API_KEY: "e", TYPESAFE_API_KEY: "f",
  };
  assert.deepEqual(cli.claudeCliEnv(env), { PATH: "/usr/bin", HOME: "/home/u", CLAUDE_CODE_OAUTH_TOKEN: "oauth" });
  assert.deepEqual(cli.claudeCliEnv({ ...env, CLAUDE_CLI_PASS_API_KEY: "1" }), { ...env, CLAUDE_CLI_PASS_API_KEY: "1" });
  assert.equal(cli.claudeCliEnv({ ...env, CLAUDE_CLI_PASS_API_KEY: "0" }).ANTHROPIC_API_KEY, undefined, "only the literal 1 opts in");
  assert.equal(env.ANTHROPIC_API_KEY, "a", "the input env is not mutated");
});

test("F11: the spawned child really runs without the keys", { skip: process.platform === "win32" }, async () => {
  const bin = join(dir, "env-claude.sh");
  writeFileSync(bin, '#!/bin/sh\ncat >/dev/null\nprintf \'{"a":"%s","o":"%s","t":"%s"}\' "$ANTHROPIC_API_KEY" "$OPENROUTER_API_KEY" "$CLAUDE_CODE_OAUTH_TOKEN"\n');
  chmodSync(bin, 0o755);
  const env = { CLAUDE_CLI_BIN: bin, ANTHROPIC_API_KEY: "fake-anthropic", OPENROUTER_API_KEY: "fake-openrouter", CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth", MMCL_CALL_TIMEOUT_MS: undefined };
  await withEnv({ ...env, CLAUDE_CLI_PASS_API_KEY: undefined }, async () => {
    assert.deepEqual(JSON.parse((await cli.defaultRunner({ args: [], stdin: "x" })).stdout), { a: "", o: "", t: "fake-oauth" });
  });
  await withEnv({ ...env, CLAUDE_CLI_PASS_API_KEY: "1" }, async () => {
    assert.deepEqual(JSON.parse((await cli.defaultRunner({ args: [], stdin: "x" })).stdout), { a: "fake-anthropic", o: "fake-openrouter", t: "fake-oauth" });
  });
});

// ---------------------------------------------------------------------------------------------
// F9 / F10: artifact registry
// ---------------------------------------------------------------------------------------------
const fence = (path: string, body: string) => "```ts " + path + "\n" + body + "\n```";

test("F9: an assistant re-emission never overwrites a user- or attachment-sourced code block", () => {
  for (const origin of ["user", "attachment"] as const) {
    const s = createSession(0);
    art.upsertSessionArtifacts(s, art.extractArtifactsFromText(fence("server/a.ts", "export const REAL = 1;"), 1, origin));
    const touched = art.upsertSessionArtifacts(s, art.extractArtifactsFromText(fence("server/a.ts", "// ...rest unchanged"), 2, "assistant"));
    const block = s.artifacts!.find((a) => a.kind === "code_block")!;
    assert.deepEqual([block.content, block.version, block.source, block.source_turn], ["export const REAL = 1;", 1, origin, 1], origin);
    assert.ok(!touched.includes(block), "the untouched block is not reported as changed");
    // The owner of the content can still update it.
    art.upsertSessionArtifacts(s, art.extractArtifactsFromText(fence("server/a.ts", "export const REAL = 2;"), 3, "user"));
    assert.deepEqual([block.content, block.version, block.source], ["export const REAL = 2;", 2, "user"]);
  }
});

test("F9: source always names who supplied the stored content", () => {
  const s = createSession(0);
  art.upsertSessionArtifacts(s, art.extractArtifactsFromText(fence("lib/b.ts", "draft 1"), 1, "assistant"));
  art.upsertSessionArtifacts(s, art.extractArtifactsFromText(fence("lib/b.ts", "draft 2"), 2, "assistant"));
  const block = s.artifacts!.find((a) => a.kind === "code_block")!;
  assert.deepEqual([block.content, block.version, block.source], ["draft 2", 2, "assistant"], "assistant blocks still version normally");
  // The user pastes their own version: it wins and the provenance follows the content.
  art.upsertSessionArtifacts(s, art.extractArtifactsFromText(fence("lib/b.ts", "user final"), 3, "user"));
  assert.deepEqual([block.content, block.version, block.source], ["user final", 3, "user"]);
  art.upsertSessionArtifacts(s, art.extractArtifactsFromText(fence("lib/b.ts", "assistant rewrite"), 4, "assistant"));
  assert.deepEqual([block.content, block.version, block.source], ["user final", 3, "user"]);
});

test("F10: renderVerbatimArtifacts says how many older artifacts it left out", () => {
  const s = createSession(0);
  const text = Array.from({ length: 25 }, (_, i) => `see src/file${i + 1}.ts`).join("\n");
  art.upsertSessionArtifacts(s, art.extractArtifactsFromText(text, 1, "user"));
  assert.equal(s.artifacts!.length, 25);
  const lines = art.renderVerbatimArtifacts(s.artifacts!).split("\n");
  assert.match(lines[0]!, /^\(\+5 older artifacts omitted/);
  assert.equal(lines.length, 21, "marker + the 20 newest");
  assert.ok(lines[1]!.includes("src/file6.ts") && lines[20]!.includes("src/file25.ts"));
  assert.match(art.renderVerbatimArtifacts(s.artifacts!, 3).split("\n")[0]!, /^\(\+22 older artifacts omitted/);
  // Nothing omitted -> no marker (prompt bytes unchanged for small sessions).
  assert.ok(!art.renderVerbatimArtifacts(s.artifacts!.slice(0, 20)).includes("omitted"));
  assert.ok(!art.renderVerbatimArtifacts(s.artifacts!, 25).includes("omitted"));
});

// ---------------------------------------------------------------------------------------------
// F23: malformed request bodies are 400s
// ---------------------------------------------------------------------------------------------
test("F23: wrong-typed turn fields, prototype-named attachments and oversized names are 400, never 500", async () => {
  const s = await newSession(0);
  const bad: [string, unknown][] = [
    ["numeric text", { text: 123 }],
    ["object text", { text: { a: 1 } }],
    ["array text", { text: ["hi"] }],
    ["string attachments", { text: "hi", attachments: "notes.txt" }],
    ["non-string attachment", { text: "hi", attachments: [1] }],
    ["prototype attachment name", { text: "hi", attachments: ["toString"] }],
    ["constructor attachment name", { text: "hi", attachments: ["constructor"] }],
    ["__proto__ attachment name", { text: "hi", attachments: ["__proto__"] }],
    ["unknown slot", { text: "hi", slot: "nope" }],
    ["numeric slot", { text: "hi", slot: 7 }],
    ["array body", ["hi"]],
  ];
  for (const [what, body] of bad) {
    const r = await post(`/api/sessions/${s.id}/turns`, body);
    assert.equal(r.status, 400, `${what}: ${await r.clone().text()}`);
  }
  assert.equal(loadSession(s.id)!.transcript.length, 0, "no rejected request reached a model");

  // Real attachments still work, including one whose name shadows an Object.prototype member.
  assert.equal((await post(`/api/sessions/${s.id}/attachments`, { name: "valueOf", text: "REAL_ATTACHMENT_BODY" })).status, 201);
  const ok = await post(`/api/sessions/${s.id}/turns`, { text: "read it", slot: "main", attachments: ["valueOf"] });
  assert.equal(ok.status, 200, await ok.clone().text());

  // Name length limit on create (rename already had one).
  assert.equal((await post("/api/sessions", { mode: 0, name: "n".repeat(5000) })).status, 400);
  assert.equal((await post("/api/sessions", { mode: 0, name: "a sensible name" })).status, 201);
  assert.equal((await post("/api/sessions", { mode: 0, scenario: 5 })).status, 400);
});

// ---------------------------------------------------------------------------------------------
// F21: scope id "workspace" collides with the workspace file
// ---------------------------------------------------------------------------------------------
test("F21: the scope slug 'workspace' is reserved, so a scope can never share a file with workspace.json", async () => {
  const sdir = join(dir, "scopes-f21");
  const store = new scopes.ScopeStore(sdir);
  const is400 = (e: unknown) => e instanceof HttpError && e.status === 400 && /reserved/.test(e.message);
  for (const id of ["workspace", "scope:workspace", "Workspace"]) assert.throws(() => store.createScope({ id, title: "W" }), is400, id);
  assert.throws(() => store.putScope({ id: "scope:workspace", title: "W", status: "active", summary: "", messages: [], promoted_facts: [], updatedAt: "2026-12-19T10:00:00Z" }), is400);
  // Near misses are fine and persist next to workspace.json without touching it.
  store.createScope({ id: "workspace-notes", title: "Notes" });
  assert.ok(existsSync(join(sdir, "workspace-notes.json")));
  const reloaded = new scopes.ScopeStore(sdir);
  assert.deepEqual(reloaded.index().scopes.map((c) => c.id), ["scope:workspace-notes"]);

  scopes.resetScopeStore(new scopes.ScopeStore());
  try {
    const r = await post("/api/scopes", { id: "workspace", title: "W" });
    assert.equal(r.status, 400, await r.clone().text());
    assert.match(await errorText(r), /reserved/);
  } finally {
    scopes.resetScopeStore(null);
  }
});

// ---------------------------------------------------------------------------------------------
// F26: static files
// ---------------------------------------------------------------------------------------------
test("F26: static file resolution never returns a directory or a path outside dist", () => {
  const root = join(dir, "static");
  const dist = join(root, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  mkdirSync(join(root, "dist-old"), { recursive: true });
  writeFileSync(join(dist, "index.html"), "<html>");
  writeFileSync(join(dist, "assets", "app.js"), "1");
  writeFileSync(join(root, "dist-old", "secret.txt"), "old");
  writeFileSync(join(root, "outside.txt"), "outside");
  const index = resolve(dist, "index.html");
  assert.equal(resolveStaticFile(dist, "/"), index);
  assert.equal(resolveStaticFile(dist, "/assets/app.js"), resolve(dist, "assets", "app.js"));
  assert.equal(resolveStaticFile(dist, "/assets"), index, "a directory falls back to index.html (was a 500)");
  assert.equal(resolveStaticFile(dist, "/assets/"), index);
  assert.equal(resolveStaticFile(dist, "/some/spa/route"), index);
  assert.equal(resolveStaticFile(dist, "/../outside.txt"), index, "parent directory");
  assert.equal(resolveStaticFile(dist, "/../dist-old/secret.txt"), index, "sibling that shares the 'dist' prefix");
});

// ---------------------------------------------------------------------------------------------
// F20: bounded mock cache
// ---------------------------------------------------------------------------------------------
test("F20: the mock prefix cache keeps bounded history of hashed signatures and still hits on recent prefixes", async () => {
  const provider = getProvider("mock");
  const model = "f20-bounded-model";
  const wasFast = mock.isMockFastMode();
  const mode = mock.getMockCacheMode();
  mock.setMockFastMode(true);
  mock.setMockCacheMode("warm");
  mock.resetMockCache();
  try {
    const big = "x".repeat(20_000);
    const total = mock.MOCK_CACHE_MAX_REQUESTS + 50;
    for (let i = 0; i < total; i++) await provider.chat({ model, messages: [{ role: "system", content: `S ${i} ${big}` }, { role: "user", content: `q${i}` }] });
    const stats = mock.mockCacheStats();
    assert.equal(stats.requests[model], mock.MOCK_CACHE_MAX_REQUESTS, "history is capped per model");
    assert.ok(stats.max_key_chars <= 64, `keys are fixed-size hashes, not message text (got ${stats.max_key_chars})`);

    // Recent request: same cache-hit semantics as before (the shared prefix is served from cache).
    const last = total - 1;
    const hit = await provider.chat({ model, messages: [{ role: "system", content: `S ${last} ${big}` }, { role: "user", content: `q${last}` }, { role: "assistant", content: "a" }, { role: "user", content: "next" }] });
    assert.ok(hit.usage.cached_input_tokens >= 5000, "recent prefix still hits");
    assert.ok(hit.usage.cached_input_tokens < hit.usage.input_tokens);
    // Evicted request (older than the cap): behaves like an expired cache entry.
    const miss = await provider.chat({ model, messages: [{ role: "system", content: `S 0 ${big}` }, { role: "user", content: "q0" }, { role: "user", content: "next" }] });
    assert.equal(miss.usage.cached_input_tokens, 0);
    // Different content of equal length never collides.
    const other = await provider.chat({ model, messages: [{ role: "system", content: `S ${last} ${"y".repeat(20_000)}` }, { role: "user", content: "next" }] });
    assert.equal(other.usage.cached_input_tokens, 0);
  } finally {
    mock.resetMockCache();
    mock.setMockFastMode(wasFast);
    mock.setMockCacheMode(mode);
  }
});

// ---------------------------------------------------------------------------------------------
// F30: lint covers the whole effect-hook family
// ---------------------------------------------------------------------------------------------
test("F30: scripts/lint.mjs rejects useLayoutEffect and useInsertionEffect as well as useEffect", () => {
  const lint = resolve(import.meta.dirname, "..", "scripts", "lint.mjs");
  const run = (name: string, source: string) => {
    const cwd = mkdtempSync(join(dir, "lint-"));
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", name), source);
    const r = spawnSync(process.execPath, [lint], { cwd, encoding: "utf8" });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const cases: [string, string, RegExp][] = [
    ["a.tsx", 'import { useLayoutEffect } from "react";\nexport const A = () => { useLayoutEffect(() => {}); return null; };\n', /useLayoutEffect/],
    ["b.tsx", 'import { useInsertionEffect as u } from "react";\nexport const B = () => { u(() => {}); return null; };\n', /useInsertionEffect/],
    ["c.tsx", 'import * as React from "react";\nexport const C = () => { React.useLayoutEffect(() => {}); return null; };\n', /\.useLayoutEffect/],
    ["d.ts", 'import * as React from "react";\nexport const d = () => React["useInsertionEffect"](() => {});\n', /useInsertionEffect/],
    ["e.tsx", 'import { useEffect } from "react";\nexport const E = () => { useEffect(() => {}); return null; };\n', /useEffect/],
  ];
  for (const [name, source, re] of cases) {
    const r = run(name, source);
    assert.equal(r.code, 1, `${name} must fail lint: ${r.out}`);
    assert.match(r.out, re, name);
  }
  const clean = run("ok.tsx", 'import { useState } from "react";\nexport const Ok = () => { const [n] = useState(0); return n; };\n');
  assert.equal(clean.code, 0, clean.out);
});
