import type { ChatMessage, ChatRequest, ChatResult, ToolCall } from "../../shared/types.js";
import { callTimeoutMs } from "../config.js";
import type { Prices, Provider } from "./types.js";

const URL = "https://openrouter.ai/api/v1/chat/completions";

function defaultMaxTokens(): number {
  const n = Number(process.env.MMCL_MAX_TOKENS);
  return Number.isInteger(n) && n > 0 ? n : 4096;
}

export function computeCost(
  prices: Prices | undefined,
  input: number,
  cached: number,
  output: number,
): number | null {
  if (!prices || prices.in == null || prices.out == null) return null;
  const cachedPrice = prices.cachedIn ?? prices.in;
  return ((input - cached) * prices.in + cached * cachedPrice + output * prices.out) / 1e6;
}

/** Remove anything that looks like a credential before it can be logged. */
export function redact(s: string): string {
  let out = s;
  for (const k of [
    process.env.OPENROUTER_API_KEY,
    process.env.ANTHROPIC_API_KEY,
    process.env.OPENAI_API_KEY,
    process.env.GEMINI_API_KEY,
    process.env.OPENCODE_API_KEY,
  ]) {
    if (k && k.length >= 8) out = out.split(k).join("[redacted]");
  }
  return out.replace(/sk-[A-Za-z0-9_-]{16,}/g, "[redacted]");
}

/** Readable text of an OpenAI-style `error` value (string, or { message, code }). */
function errorText(err: unknown): string {
  if (typeof err === "string") return err;
  const e = (err ?? {}) as { message?: unknown; code?: unknown };
  const msg = typeof e.message === "string" && e.message ? e.message : JSON.stringify(err);
  return `${e.code !== undefined ? `[${String(e.code)}] ` : ""}${msg}`.slice(0, 500);
}

/** A fetch / body-read failure as a provider error; timeouts (AbortSignal.timeout) get a clear message. */
export function requestError(label: string, e: unknown, timeoutMs: number): Error {
  const err = e as Error;
  if (err?.name === "TimeoutError" || err?.name === "AbortError") return new Error(`${label} request timed out after ${timeoutMs} ms`);
  return new Error(redact(`${label} request failed: ${err?.message ?? String(e)}`));
}

/**
 * OpenAI-compatible message serialization: assistant messages carry `tool_calls` (content null when
 * empty), tool results carry `tool_call_id`; no undefined/empty extras on other messages.
 */
export function toWireMessages(messages: ChatMessage[]): Record<string, unknown>[] {
  return messages.map((m) => {
    if (m.role === "assistant" && m.tool_calls?.length) {
      return {
        role: "assistant",
        content: m.content ? m.content : null,
        tool_calls: m.tool_calls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.function.name, arguments: tc.function.arguments || "{}" },
        })),
      };
    }
    if (m.role === "tool") return { role: "tool", tool_call_id: m.tool_call_id ?? "", content: m.content };
    return { role: m.role, content: m.content };
  });
}

/** Parse an OpenAI-style chat completion (SSE stream or JSON): text, ttft, usage, accumulated tool calls. */
export async function readCompletion(
  res: Response,
  stream: boolean,
  start: number,
  onToken?: (t: string) => void,
): Promise<{ text: string; ttft: number | null; usage: any; toolCalls: ToolCall[]; rawResponse: unknown }> {
    let text = "";
    let ttft: number | null = null;
    let usage: any = null;
    const toolAcc = new Map<number, ToolCall>();
    let rawResponse: unknown;

    if (stream && res.body) {
      const chunks: unknown[] = [];
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          let j: any;
          try {
            j = JSON.parse(data);
          } catch {
            continue;
          }
          chunks.push(j);
          // A mid-stream failure arrives as an error chunk on a 200 response: it is a failed call, not a short reply.
          const streamErr = j?.error ?? j?.choices?.[0]?.error;
          if (streamErr) {
            await reader.cancel().catch(() => {});
            throw new Error(`provider returned an error mid-stream: ${errorText(streamErr)}`);
          }
          if (j.usage) usage = j.usage;
          const delta = j.choices?.[0]?.delta;
          if (delta?.content) {
            if (ttft === null) ttft = Math.round(performance.now() - start);
            text += delta.content;
            onToken?.(delta.content);
          }
          for (const tc of delta?.tool_calls ?? []) {
            const cur = toolAcc.get(tc.index ?? 0) ?? {
              id: "",
              type: "function" as const,
              function: { name: "", arguments: "" },
            };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.function.name += tc.function.name;
            if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
            toolAcc.set(tc.index ?? 0, cur);
          }
        }
      }
      rawResponse = { chunks };
    } else {
      const j: any = await res.json();
      rawResponse = j;
      // HTTP 200 does not mean success: an error body or a reply without choices must never look like an empty answer.
      const bodyErr = j?.error ?? j?.choices?.[0]?.error;
      if (bodyErr) throw new Error(`provider returned an error body: ${errorText(bodyErr)}`);
      if (!Array.isArray(j?.choices) || j.choices.length === 0) throw new Error("provider returned no choices (empty completion)");
      text = j.choices?.[0]?.message?.content ?? "";
      usage = j.usage;
      for (const [i, tc] of (j.choices?.[0]?.message?.tool_calls ?? []).entries())
        toolAcc.set(i, {
          id: String(tc.id ?? `call_${i}`),
          type: "function",
          function: { name: String(tc.function?.name ?? ""), arguments: String(tc.function?.arguments ?? "") },
        });
    }
  const toolCalls = [...toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([i, v]) => (v.id ? v : { ...v, id: `call_${i}` }));
  return { text, ttft, usage, toolCalls, rawResponse };
}

export function createOpenRouterProvider(getPrices: (model: string) => Prices | undefined): Provider {
  return {
    name: "openrouter",
    async chat(req: ChatRequest, onToken) {
      const apiKey = process.env.OPENROUTER_API_KEY;
      if (!apiKey) throw new Error("OPENROUTER_API_KEY is not set (add it to .env)");

      const stream = Boolean(onToken);
      // Logged body: contains no keys or auth headers (those live only in the header below).
      const body: Record<string, unknown> = {
        model: req.model,
        messages: toWireMessages(req.messages),
        usage: { include: true },
        stream,
      };
      if (stream) body.stream_options = { include_usage: true };
      if (req.tools) body.tools = req.tools;
      if (req.response_format) body.response_format = req.response_format;
      // Without a cap OpenRouter reserves the model's full max completion against the key limit (402s).
      body.max_tokens = req.max_tokens ?? defaultMaxTokens();
      if (req.temperature != null) body.temperature = req.temperature;
      // Anthropic models only cache when asked; other providers cache implicitly.
      if (req.model.startsWith("anthropic/") || req.model.startsWith("~anthropic/"))
        body.cache_control = { type: "ephemeral" };

      const start = performance.now();
      const timeoutMs = callTimeoutMs();
      let res: Response;
      try {
        res = await fetch(URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        throw requestError("OpenRouter", e, timeoutMs);
      }
      if (!res.ok) {
        const t = await res.text().catch(() => "");
        throw new Error(redact(`OpenRouter ${res.status}: ${t.slice(0, 500)}`));
      }

      const { text, ttft, usage, toolCalls, rawResponse } = await readCompletion(res, stream, start, onToken).catch((e: unknown) => {
        throw (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError" ? requestError("OpenRouter", e, timeoutMs) : new Error(redact(`OpenRouter: ${(e as Error).message}`));
      });
      const latency = Math.round(performance.now() - start);

      const input = usage?.prompt_tokens ?? 0;
      const output = usage?.completion_tokens ?? 0;
      const cachedRaw = usage?.prompt_tokens_details?.cached_tokens;
      const cacheReported = typeof cachedRaw === "number";
      const cached = cacheReported ? cachedRaw : 0;
      const cost =
        typeof usage?.cost === "number"
          ? usage.cost
          : computeCost(getPrices(req.model), input, cached, output);

      const result: ChatResult = {
        text,
        tool_calls: toolCalls,
        usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          output_tokens: output,
          cost_usd: cost,
          cache_reported: cacheReported,
        },
        latency_ms: latency,
        ttft_ms: ttft,
        raw_request: body,
        raw_response: rawResponse,
      };
      return result;
    },
  };
}
