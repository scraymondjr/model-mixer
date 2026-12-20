import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallEvent, ChatRequest, TraceEvent } from "../shared/types.js";

const root = mkdtempSync(join(tmpdir(), "mmcl-oc-"));
process.env.SESSIONS_DIR = join(root, "sessions");
process.env.REPLAYS_DIR = join(root, "replays");
after(() => rmSync(root, { recursive: true, force: true }));
const { createOpenCodeProvider } = await import("../server/providers/opencode.js");
const { effectiveModel, loadConfig, parseSlotSpecs, providerAvailable } = await import("../server/config.js");
const { optionsFromRequest, rereadPerWritten, runReplay, toCsv } = await import("../server/replay.js");

const realFetch = globalThis.fetch;
type Seen = { url: string; headers: Record<string, string>; body: any };
function stubFetch(respond: (s: Seen) => Response): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    const s = { url: String(url), headers: init.headers as Record<string, string>, body: JSON.parse(init.body) };
    seen.push(s);
    return respond(s);
  }) as typeof fetch;
  return seen;
}
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const completion = (extra: Record<string, unknown> = {}) => ({
  choices: [{ message: { content: "hello", ...extra } }],
  usage: {
    prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 },
    cost: 0, opencode: { list_cost: 0.000123 },
  },
});
const req = (o: Partial<ChatRequest> = {}): ChatRequest => ({ model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }], ...o });
const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void>) => {
  const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try {
    await fn();
  } finally {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(prev)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
};
const KEY = "oc-test-key-1234567890";

test("opencode-go: URL, headers (session + user agent), body, usage/cost mapping", () =>
  withEnv({ OPENCODE_API_KEY: KEY, OPENCODE_GO_BASE_URL: undefined, MMCL_MAX_TOKENS: undefined }, async () => {
    const seen = stubFetch(() => json(completion()));
    const r = await createOpenCodeProvider(() => undefined).chat(req({ session_id: "sess-1", temperature: 0.2, response_format: { type: "json_object" } }));
    const s = seen[0]!;
    assert.equal(s.url, "https://opencode.ai/zen/go/v1/chat/completions");
    assert.equal(s.headers.Authorization, `Bearer ${KEY}`);
    assert.equal(s.headers["x-opencode-session"], "sess-1");
    assert.equal(s.headers["User-Agent"], "model-mixer/0.1");
    assert.deepEqual(s.body, {
      model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }], stream: false,
      response_format: { type: "json_object" }, max_tokens: 4096, temperature: 0.2,
    });
    assert.equal("usage" in s.body || "cache_control" in s.body, false);
    assert.equal(r.text, "hello");
    assert.deepEqual(r.usage, { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50, cost_usd: 0.000123, cache_reported: true });
    assert.ok(!JSON.stringify(r.raw_request).includes(KEY));
  }));

test("opencode-go: fallback session id, custom base URL, price fallback, no cache report", () =>
  withEnv({ OPENCODE_API_KEY: KEY, OPENCODE_GO_BASE_URL: "http://localhost:9/v1/" }, async () => {
    const seen = stubFetch(() => json({ choices: [{ message: { content: "x" } }], usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 } }));
    const r = await createOpenCodeProvider(() => ({ in: 1, cachedIn: null, out: 2 })).chat(req());
    assert.equal(seen[0]!.url, "http://localhost:9/v1/chat/completions");
    assert.equal(seen[0]!.headers["x-opencode-session"], "model-mixer");
    assert.equal(r.usage.cache_reported, false);
    assert.equal(r.usage.cost_usd, 3);
    const none = await createOpenCodeProvider(() => undefined).chat(req());
    assert.equal(none.usage.cost_usd, null);
  }));

test("opencode-go: tool_calls parsed", () =>
  withEnv({ OPENCODE_API_KEY: KEY }, async () => {
    stubFetch(() => json(completion({ content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "ask_model", arguments: '{"a":1}' } }] })));
    const r = await createOpenCodeProvider(() => undefined).chat(req({ tools: [{ type: "function", function: { name: "ask_model", description: "d", parameters: {} } }] }));
    assert.deepEqual(r.tool_calls, [{ id: "c1", type: "function", function: { name: "ask_model", arguments: '{"a":1}' } }]);
  }));

test("opencode-go: streaming collects text and usage", () =>
  withEnv({ OPENCODE_API_KEY: KEY }, async () => {
    const sse = [
      { choices: [{ delta: { content: "he" } }] },
      { choices: [{ delta: { content: "llo" } }], usage: completion().usage },
    ].map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    const seen = stubFetch(() => new Response(sse));
    const toks: string[] = [];
    const r = await createOpenCodeProvider(() => undefined).chat(req(), (t) => toks.push(t));
    assert.equal(seen[0]!.body.stream, true);
    assert.deepEqual(toks, ["he", "llo"]);
    assert.equal(r.text, "hello");
    assert.equal(r.usage.cached_input_tokens, 800);
  }));

test("opencode-go: errors carry status + truncated body and never the key", () =>
  withEnv({ OPENCODE_API_KEY: KEY }, async () => {
    stubFetch(() => new Response(`bad ${KEY} ` + "x".repeat(2000), { status: 400 }));
    await assert.rejects(
      createOpenCodeProvider(() => undefined).chat(req()),
      (e: Error) => /OpenCode Go 400/.test(e.message) && !e.message.includes(KEY) && e.message.length < 600,
    );
    globalThis.fetch = (async () => { throw new Error(`connect failed with ${KEY}`); }) as typeof fetch;
    await assert.rejects(createOpenCodeProvider(() => undefined).chat(req()), (e: Error) => /request failed/.test(e.message) && !e.message.includes(KEY));
    delete process.env.OPENCODE_API_KEY;
    await assert.rejects(createOpenCodeProvider(() => undefined).chat(req()), /OPENCODE_API_KEY is not set/);
  }));

test("config: opencode-go availability and effective model", () =>
  withEnv({ OPENCODE_API_KEY: undefined }, async () => {
    assert.equal(providerAvailable("opencode-go"), false);
    process.env.OPENCODE_API_KEY = KEY;
    assert.equal(providerAvailable("opencode-go"), true);
    const slot = { ...loadConfig().slots.main, provider: "opencode-go" as const };
    assert.equal(slot.opencode_model, "glm-5.3-flash");
    assert.equal(effectiveModel(slot), "glm-5.3-flash");
    assert.equal(effectiveModel({ ...slot, opencode_model: undefined }), "mock-main");
  }));

test("parseSlotSpecs: first ':' splits, model ids keep '/' and ':'; bad input rejected", () => {
  assert.deepEqual(parseSlotSpecs({ main: "opencode-go:glm-5.3-flash", specialist: "openrouter:anthropic/claude:beta", cheap: "claude-cli:haiku" }), {
    main: { provider: "opencode-go", model: "glm-5.3-flash" },
    specialist: { provider: "openrouter", model: "anthropic/claude:beta" },
    cheap: { provider: "claude-cli", model: "haiku" },
  });
  assert.throws(() => parseSlotSpecs({ nope: "mock:x" }), /bad slot/);
  assert.throws(() => parseSlotSpecs({ main: "bogus:x" }), /bad provider/);
  assert.throws(() => parseSlotSpecs({ main: "glm-5.3-flash" }), /bad provider/);
  assert.throws(() => parseSlotSpecs({ main: "opencode-go:" }), /needs a model/);
});

test("loadConfig precedence: mock > slot override > force provider > config", () =>
  withEnv({ MMCL_FORCE_MOCK: undefined, MMCL_FORCE_PROVIDER: "claude-cli", MMCL_SLOT_OVERRIDES: JSON.stringify({ main: { provider: "opencode-go", model: "m/x:1" } }) }, async () => {
    let c = loadConfig();
    assert.equal(c.slots.main.provider, "opencode-go");
    assert.equal(c.slots.main.opencode_model, "m/x:1");
    assert.equal(c.slots.specialist.provider, "claude-cli");
    process.env.MMCL_FORCE_PROVIDER = "mixed"; // no forcing
    c = loadConfig();
    assert.equal(c.slots.specialist.provider, "mock");
    assert.equal(c.slots.main.provider, "opencode-go");
    process.env.MMCL_FORCE_MOCK = "1";
    c = loadConfig();
    assert.deepEqual(Object.values(c.slots).map((s) => s.provider), ["mock", "mock", "mock"]);
  }));

test("optionsFromRequest: slots and provider mixed/opencode-go validated", () => {
  const o = optionsFromRequest({ provider: "mixed", slots: { main: "opencode-go:glm-5.3-flash" } });
  assert.equal(o.provider, "mixed");
  assert.equal(o.mock, false);
  assert.equal(optionsFromRequest({ provider: "opencode-go" }).mock, false);
  assert.equal(optionsFromRequest({}).mock, true);
  assert.throws(() => optionsFromRequest({ slots: { main: "bogus:x" } }), /bad provider/);
  assert.throws(() => optionsFromRequest({ slots: { nope: "mock:x" } as any }), /bad slot/);
  assert.throws(() => optionsFromRequest({ provider: "nope" as any }), /provider must be/);
});

test("rereadPerWritten: input / output, 2 decimals, null without output", () => {
  assert.equal(rereadPerWritten(1000, 300), 3.33);
  assert.equal(rereadPerWritten(5, 0), null);
});

test("Mode 0 replay routes each turn to the picked slot's own provider; summary records providers + re-reads", () =>
  withEnv(
    { OPENCODE_API_KEY: KEY, OPENROUTER_API_KEY: "or-test-key-1234567890", MMCL_FORCE_MOCK: undefined, MMCL_FORCE_PROVIDER: undefined, MMCL_SLOT_OVERRIDES: undefined },
    async () => {
      stubFetch((s) => json(s.url.includes("opencode.ai") ? completion() : { choices: [{ message: { content: "or reply" } }], usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } }));
      const dir = join(root, "mixed");
      const res = await runReplay({
        scenario: "A", modes: ["0"], mock: false, provider: "mixed", cache: "warm", outDir: dir,
        slots: { main: "opencode-go:glm-5.3-flash", specialist: "openrouter:openai/gpt-4.1", cheap: "opencode-go:glm-5.3-flash" },
      });
      assert.equal(process.env.MMCL_SLOT_OVERRIDES, undefined, "env restored");
      const ev = readFileSync(join(dir, "A", "0.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as TraceEvent);
      const calls = ev.filter((e): e is CallEvent => e.event === "call");
      const expected = { main: "opencode-go", specialist: "openrouter", cheap: "opencode-go" } as const;
      assert.ok(calls.length > 0);
      for (const c of calls) assert.equal(c.provider, expected[c.slot as keyof typeof expected], `slot ${c.slot}`);
      const seq = calls.map((c) => c.provider).filter((p, i, a) => p !== a[i - 1]);
      assert.ok(seq.length >= 3 && seq.includes("opencode-go") && seq.includes("openrouter"), `provider switches: ${seq.join(">")}`);
      assert.ok(ev.some((e) => e.event === "mode_switch"));
      const m = res[0]!.modes[0]!;
      assert.deepEqual(m.providers, { main: "opencode-go", specialist: "openrouter", cheap: "opencode-go" });
      assert.equal(m.models.specialist, "openai/gpt-4.1");
      assert.equal(m.reread_per_written, rereadPerWritten(m.input_tokens, m.output_tokens));
      assert.match(toCsv(res[0]!.modes).split("\n")[0]!, /output_tokens,reread_per_written,cached_pct/);
    },
  ));
