import type { ChatRequest, ChatResult } from "../../shared/types.js";
import { callTimeoutMs } from "../config.js";
import { computeCost, readCompletion, redact, requestError, toWireMessages } from "./openrouter.js";
import type { Prices, Provider } from "./types.js";

const DEFAULT_BASE = "https://opencode.ai/zen/go/v1";

function defaultMaxTokens(): number {
  const n = Number(process.env.MMCL_MAX_TOKENS);
  return Number.isInteger(n) && n > 0 ? n : 4096;
}

/**
 * OpenCode Go (OpenAI chat-completions shape). Needs the x-opencode-session header (else HTTP 400
 * MissingSessionID) and a client User-Agent. The subscription bills $0; `usage.opencode.list_cost` is the
 * API-equivalent cost and is what we record (same idea as claude-cli's total_cost_usd).
 */
export function createOpenCodeProvider(getPrices: (model: string) => Prices | undefined): Provider {
  return {
    name: "opencode-go",
    async chat(req: ChatRequest, onToken) {
      const apiKey = process.env.OPENCODE_API_KEY;
      if (!apiKey) throw new Error("OPENCODE_API_KEY is not set (add it to .env)");
      const url = `${(process.env.OPENCODE_GO_BASE_URL ?? DEFAULT_BASE).replace(/\/+$/, "")}/chat/completions`;

      const stream = Boolean(onToken);
      const body: Record<string, unknown> = { model: req.model, messages: toWireMessages(req.messages), stream };
      if (stream) body.stream_options = { include_usage: true };
      if (req.tools) body.tools = req.tools;
      // json_schema is passed through as-is; json_object is the verified-supported form.
      if (req.response_format) body.response_format = req.response_format;
      body.max_tokens = req.max_tokens ?? defaultMaxTokens();
      if (req.temperature != null) body.temperature = req.temperature;

      const start = performance.now();
      const timeoutMs = callTimeoutMs();
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "User-Agent": "model-mixer/0.1",
            "x-opencode-session": req.session_id ?? "model-mixer",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        throw requestError("OpenCode Go", e, timeoutMs);
      }
      if (!res.ok) {
        const t = await res.text().catch(() => "");
        throw new Error(redact(`OpenCode Go ${res.status}: ${t.slice(0, 500)}`));
      }

      const { text, ttft, usage, toolCalls, rawResponse } = await readCompletion(res, stream, start, onToken).catch((e: unknown) => {
        throw (e as Error)?.name === "TimeoutError" || (e as Error)?.name === "AbortError" ? requestError("OpenCode Go", e, timeoutMs) : new Error(redact(`OpenCode Go: ${(e as Error).message}`));
      });
      const latency = Math.round(performance.now() - start);

      const input = usage?.prompt_tokens ?? 0;
      const output = usage?.completion_tokens ?? 0;
      const cachedRaw = usage?.prompt_tokens_details?.cached_tokens;
      const cacheReported = typeof cachedRaw === "number";
      const cached = cacheReported ? cachedRaw : 0;
      const listCost = usage?.opencode?.list_cost;
      const cost = typeof listCost === "number" ? listCost : computeCost(getPrices(req.model), input, cached, output);

      const result: ChatResult = {
        text,
        tool_calls: toolCalls,
        usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, cost_usd: cost, cache_reported: cacheReported },
        latency_ms: latency,
        ttft_ms: ttft,
        raw_request: body,
        raw_response: rawResponse,
      };
      return result;
    },
  };
}
