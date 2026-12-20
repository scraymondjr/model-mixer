import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChatMessage, ChatRequest, ToolDef } from "../shared/types.js";
import {
  createClaudeCliProvider, parseClaudeCliOutput, serializeMessages, type ClaudeCliInvocation, type ClaudeCliRunner,
} from "../server/providers/claude-cli.js";
import { effectiveModel, loadConfig, providerAvailable } from "../server/config.js";

const ok = (o: Record<string, unknown>) => ({ stdout: JSON.stringify({ is_error: false, ...o }), stderr: "", code: 0 });
function stub(o: Record<string, unknown>) {
  const seen: ClaudeCliInvocation[] = [];
  const runner: ClaudeCliRunner = async (inv) => (seen.push(inv), ok(o));
  return { seen, provider: createClaudeCliProvider(runner) };
}
const argAfter = (inv: ClaudeCliInvocation, flag: string) => inv.args[inv.args.indexOf(flag) + 1];

test("parseClaudeCliOutput: token math, cost, latency, fallback wall time", () => {
  const p = parseClaudeCliOutput(
    ok({ result: "hi", usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 7 }, total_cost_usd: 0.012, duration_api_ms: 321 }),
    999,
  );
  assert.deepEqual(p.usage, { input_tokens: 115, cached_input_tokens: 100, output_tokens: 7 });
  assert.equal(p.cost_usd, 0.012);
  assert.equal(p.latency_ms, 321);
  const q = parseClaudeCliOutput(ok({ result: "x" }), 55);
  assert.equal(q.cost_usd, null);
  assert.equal(q.latency_ms, 55);
  assert.deepEqual(q.usage, { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 });
});

test("parseClaudeCliOutput: errors on is_error / nonzero exit and never leaks env secrets", () => {
  assert.throws(() => parseClaudeCliOutput(ok({ is_error: true, result: "boom" }), 1), /boom/);
  const prev = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "oauth-secret-token-1234567890";
  try {
    assert.throws(
      () => parseClaudeCliOutput({ stdout: "", stderr: "auth failed oauth-secret-token-1234567890", code: 1 }, 1),
      (e: Error) => /exited with code 1/.test(e.message) && !e.message.includes("oauth-secret-token"),
    );
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = prev;
  }
  assert.throws(() => parseClaudeCliOutput({ stdout: "not json", stderr: "", code: 0 }, 1), /non-JSON/);
});

test("serializeMessages: deterministic and append-only across turns", () => {
  const sys: ChatMessage = { role: "system", content: "S1" };
  const t1: ChatMessage[] = [sys, { role: "system", content: "S2" }, { role: "user", content: "q1" }];
  const t2: ChatMessage[] = [
    ...t1,
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "ask_model", arguments: "{}" } }] },
    { role: "tool", content: "result", tool_call_id: "c1" },
    { role: "user", content: "q2" },
  ];
  const a = serializeMessages(t1);
  const b = serializeMessages(t2);
  assert.equal(a.systemText, "S1\n\nS2");
  assert.equal(a.prompt, "[User]\nq1");
  assert.ok(b.prompt.startsWith(a.prompt), "earlier turns are a byte-identical prefix");
  assert.equal(
    b.prompt,
    '[User]\nq1\n\n[Assistant]\n\n[Tool Calls]\n[{"id":"c1","type":"function","function":{"name":"ask_model","arguments":"{}"}}]\n\n[Tool Result (c1)]\nresult\n\n[User]\nq2',
  );
  assert.equal(serializeMessages(t2).prompt, b.prompt);
});

const TOOL: ToolDef = { type: "function", function: { name: "ask_model", description: "Delegate", parameters: { type: "object" } } };
const base: ChatRequest = { model: "sonnet", messages: [{ role: "system", content: "sys" }, { role: "user", content: "hello" }], tools: [TOOL] };

test("tools: spawn args, stdin prompt, reply action -> content", async () => {
  const { seen, provider } = stub({ structured_output: { action: "reply", content: "direct answer" }, result: "" });
  const r = await provider.chat(base);
  const inv = seen[0]!;
  assert.deepEqual(inv.args.slice(0, 8), ["-p", "--output-format", "json", "--model", "sonnet", "--tools", "", "--no-session-persistence"]);
  assert.equal(inv.stdin, "[User]\nhello");
  assert.ok(argAfter(inv, "--system-prompt")!.includes("ask_model") && argAfter(inv, "--system-prompt")!.startsWith("sys"));
  const schema = JSON.parse(argAfter(inv, "--json-schema")!);
  assert.deepEqual(schema.properties.action.enum, ["reply", "tool_call"]);
  assert.equal(r.text, "direct answer");
  assert.deepEqual(r.tool_calls, []);
});

test("tools: tool_call action -> tool_calls with JSON arguments (from result text too)", async () => {
  const args = { slot: "cheap", task: "t", brief: "b" };
  for (const o of [{ structured_output: { action: "tool_call", name: "ask_model", arguments: args } }, { result: JSON.stringify({ action: "tool_call", name: "ask_model", arguments: args }) }]) {
    const r = await stub(o).provider.chat(base);
    assert.equal(r.text, "");
    assert.equal(r.tool_calls.length, 1);
    assert.match(r.tool_calls[0]!.id, /^call_/);
    assert.equal(r.tool_calls[0]!.type, "function");
    assert.equal(r.tool_calls[0]!.function.name, "ask_model");
    assert.deepEqual(JSON.parse(r.tool_calls[0]!.function.arguments), args);
  }
});

test("tools: forced tool_choice constrains schema to tool_call and says MUST", async () => {
  for (const tool_choice of ["required", { type: "function", function: { name: "ask_model" } }] as const) {
    const { seen, provider } = stub({ structured_output: { action: "tool_call", name: "ask_model", arguments: {} } });
    await provider.chat({ ...base, tool_choice });
    const schema = JSON.parse(argAfter(seen[0]!, "--json-schema")!);
    assert.deepEqual(schema.properties.action.enum, ["tool_call"]);
    assert.match(argAfter(seen[0]!, "--system-prompt")!, /MUST return action "tool_call"/);
  }
});

test("json_schema mode: passes --json-schema and returns structured_output as JSON", async () => {
  const schema = { type: "object", properties: { ops: { type: "array" } }, required: ["ops"] };
  const { seen, provider } = stub({ structured_output: { ops: [] }, result: "" });
  const tokens: string[] = [];
  const r = await provider.chat({ model: "haiku", messages: [{ role: "user", content: "x" }], json_schema: schema }, (t) => tokens.push(t));
  assert.deepEqual(JSON.parse(argAfter(seen[0]!, "--json-schema")!), schema);
  assert.ok(!seen[0]!.args.includes("--system-prompt"));
  assert.equal(r.text, '{"ops":[]}');
  assert.deepEqual(tokens, ['{"ops":[]}']);
  // Plain mode: no schema flag, result text.
  const p = stub({ result: "plain" });
  const r2 = await p.provider.chat({ model: "haiku", messages: [{ role: "user", content: "x" }] });
  assert.ok(!p.seen[0]!.args.includes("--json-schema"));
  assert.equal(r2.text, "plain");
});

test("config: claude-cli model aliases, forced provider, default stays mock", () => {
  const cfg = loadConfig();
  assert.ok(Object.values(cfg.slots).every((s) => s.provider === "mock"), "default provider is mock");
  process.env.MMCL_FORCE_PROVIDER = "claude-cli";
  try {
    const c = loadConfig();
    assert.deepEqual(["main", "specialist", "cheap"].map((n) => effectiveModel(c.slots[n as "main"])), ["sonnet", "opus", "haiku"]);
    process.env.MMCL_FORCE_MOCK = "1";
    assert.equal(loadConfig().slots.main.provider, "mock", "MMCL_FORCE_MOCK wins");
  } finally {
    delete process.env.MMCL_FORCE_PROVIDER;
    delete process.env.MMCL_FORCE_MOCK;
  }
  process.env.CLAUDE_CLI_BIN = "/nonexistent/claude";
  assert.equal(providerAvailable("claude-cli"), false);
  delete process.env.CLAUDE_CLI_BIN;
});
