import type { ChatRequest, ChatResult, ChatMessage } from "../../shared/types.js";
import type { Provider } from "./types.js";

const est = (s: string) => Math.ceil(s.length / 4);
const msgTokens = (m: ChatMessage) => est(m.content) + 4;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const key = (m: ChatMessage) => `${m.role}\u0000${m.content}`;

/** Offline provider: deterministic replies, simulated prefix caching per model. */
export function createMockProvider(): Provider {
  // model -> previously seen message-key sequences (in-memory; resets on restart)
  const seen = new Map<string, string[][]>();

  return {
    name: "mock",
    async chat(req: ChatRequest, onToken) {
      const start = performance.now();
      const keys = req.messages.map(key);
      const history = seen.get(req.model) ?? [];

      // Longest matching message prefix against any earlier request to this model.
      let best = 0;
      for (const prev of history) {
        let n = 0;
        while (n < prev.length && n < keys.length - 1 && prev[n] === keys[n]) n++;
        best = Math.max(best, n);
      }
      history.push(keys);
      seen.set(req.model, history);

      const inputTokens = req.messages.reduce((s, m) => s + msgTokens(m), 0);
      const cachedTokens = req.messages.slice(0, best).reduce((s, m) => s + msgTokens(m), 0);

      const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
      const snippet = (lastUser?.content ?? "").replace(/\s+/g, " ").slice(0, 80);
      const text =
        `[mock reply from ${req.model}] I received ${req.messages.length} message(s) ` +
        `(~${inputTokens} input tokens, ${cachedTokens} served from simulated cache). ` +
        `You said: "${snippet}${(lastUser?.content.length ?? 0) > 80 ? "…" : ""}"`;
      const outputTokens = est(text);

      // Simulated timing: cached prefixes are faster; output streams ~ 4ms/token.
      const ttft = 40 + Math.round(((inputTokens - cachedTokens) / 100) * 3);
      await sleep(ttft);
      const firstTokenAt = performance.now();
      const words = text.split(/(\s+)/);
      for (const w of words) {
        onToken?.(w);
        await sleep(2);
      }
      const latency = Math.round(performance.now() - start);

      const result: ChatResult = {
        text,
        tool_calls: [],
        usage: {
          input_tokens: inputTokens,
          cached_input_tokens: cachedTokens,
          output_tokens: outputTokens,
          cost_usd: 0,
          cache_reported: true,
        },
        latency_ms: latency,
        ttft_ms: Math.round(firstTokenAt - start),
        raw_request: { model: req.model, messages: req.messages },
        raw_response: { mock: true, text },
      };
      return result;
    },
  };
}
