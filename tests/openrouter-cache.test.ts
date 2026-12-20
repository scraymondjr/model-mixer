import { test } from "node:test";
import assert from "node:assert/strict";
import { createOpenRouterProvider } from "../server/providers/openrouter.js";

async function call(model: string) {
  const prevKey = process.env.OPENROUTER_API_KEY;
  const prevFetch = globalThis.fetch;
  process.env.OPENROUTER_API_KEY = "dummy-test-key-not-real";
  let sent: any = null;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body));
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "ok" } }],
        usage: {
          prompt_tokens: 5304,
          completion_tokens: 3,
          prompt_tokens_details: { cached_tokens: 5301 },
          cost: 0.0016593,
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    const provider = createOpenRouterProvider(() => undefined);
    const result = await provider.chat({ model, messages: [{ role: "user", content: "hi" }] });
    return { sent, result };
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = prevKey;
  }
}

test("anthropic models send top-level cache_control and it is logged in raw_request", async () => {
  for (const m of ["anthropic/claude-sonnet-4.5", "~anthropic/claude-sonnet-latest"]) {
    const { sent, result } = await call(m);
    assert.deepEqual(sent.cache_control, { type: "ephemeral" });
    assert.deepEqual((result.raw_request as any).cache_control, { type: "ephemeral" });
  }
});

test("non-anthropic models do not get cache_control", async () => {
  const { sent, result } = await call("openai/gpt-4.1");
  assert.equal("cache_control" in sent, false);
  assert.equal("cache_control" in (result.raw_request as object), false);
});

test("cached tokens and cost are parsed from usage", async () => {
  const { result } = await call("anthropic/claude-sonnet-4.5");
  assert.equal(result.usage.cached_input_tokens, 5301);
  assert.equal(result.usage.cost_usd, 0.0016593);
});
