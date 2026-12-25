import { createHash } from "node:crypto";
import type { ChatRequest, ChatResult, ChatMessage, ToolCall } from "../../shared/types.js";
import type { Provider } from "./types.js";
import { mockExtract, mockSummarize } from "./mock-state.js";
import { ARTIFACT_QA_MARK, TRIAGE_MARK, mockArtifactAnswer, mockHistoryLookup, mockTriage } from "./mock-m5.js";

/** Markers from the SPEC prompts (Mode 2 extractor, Mode 3 summarizer). */
const EXTRACTOR_MARK = "return ONLY the changes as a JSON patch";
const SUMMARIZER_MARK = "Update the running summary";

const est = (s: string) => Math.ceil(s.length / 4);
const msgTokens = (m: ChatMessage) => est(m.content) + 4 + (m.tool_calls?.length ? est(JSON.stringify(m.tool_calls)) : 0);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Cache key covers everything that makes a message byte-different, incl. tool calls / tool_call_id.
const key = (m: ChatMessage) =>
  `${m.role}\u0000${m.content}\u0000${m.tool_call_id ?? ""}\u0000${m.tool_calls ? JSON.stringify(m.tool_calls) : ""}`;
// The cache keeps a fixed-size hash per message, never the message text, so memory does not grow with transcript size.
const sig = (s: string) => createHash("sha1").update(s).digest("base64");
/** Requests remembered per model for the simulated prefix cache; older ones are forgotten (like an expired cache entry). */
export const MOCK_CACHE_MAX_REQUESTS = 200;
const oneLine = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

const NEED_CONTEXT_RE = /^\s*need_context\s*:/i;
const DELEGATE_WORDS = /\b(code|log|logs|critique|review|extract|hypothes[ie]s|debug)\b/i;
const CONSTRAINT_WORDS = /\b(must|never|always|only|don't|do not|prefer|keep|at most|no more than|avoid)\b/i;

/** Split a user message built by withAttachments() into its text and attachment names. */
function parseUserMessage(content: string): { text: string; files: string[] } {
  const i = content.indexOf("\n\n[attachment: ");
  const text = i >= 0 ? content.slice(0, i) : content;
  const files = [...content.matchAll(/\n\n\[attachment: ([^\]\n]+)\]\n/g)].map((m) => m[1]!);
  return { text, files };
}

/**
 * Deterministic Mode 1 orchestrator behaviour (requests that carry the ask_model tool).
 * Briefs are built ONLY from the current user message and current attachment names, never from
 * earlier turns, so isolation tests on the specialist prompt are meaningful.
 * Returns null when the mock should answer directly (normal canned reply).
 */
function mockOrchestrate(req: ChatRequest): { text: string; tool_calls: ToolCall[] } | null {
  const msgs = req.messages;
  let u = msgs.length - 1;
  while (u >= 0 && msgs[u]!.role !== "user") u--;
  if (u < 0) return null;
  const { text, files } = parseUserMessage(msgs[u]!.content);
  const after = msgs.slice(u + 1);
  const forced = msgs[0]?.role === "system" && msgs[0].content.includes("[forced_delegation]");
  const turnNo = msgs.filter((m) => m.role === "user").length;
  const callSeq = msgs.filter((m) => m.role === "assistant" && m.tool_calls?.length).length; // unique ids per convo
  const mkCall = (i: number, args: object): ToolCall => ({
    id: `call_mock_${callSeq + 1}_${i + 1}`,
    type: "function",
    function: { name: "ask_model", arguments: JSON.stringify(args) },
  });
  const slot = /\b(extract|table|summari[sz]e)\b/i.test(text) ? "cheap" : "specialist";
  const sentences = text.split(/(?<=[.!?])\s+/).filter((x) => CONSTRAINT_WORDS.test(x));
  const verbatim = sentences.length ? sentences.map((x) => `T${turnNo}: ${x.trim()}`) : [`T${turnNo}: ${oneLine(text, 80)}`];
  const baseArgs = (i: number, n: number) => ({
    slot,
    task: `T${turnNo}: ${oneLine(text, 60)}`,
    brief:
      `Handle the user's current request (turn ${turnNo}): "${text}".` +
      (files.length ? ` Attached files: ${files.join(", ")}.` : "") +
      (n > 1 ? ` Part ${i + 1} of ${n}.` : ""),
    files,
    verbatim_constraints: verbatim,
    output_format: "short bullet points",
  });

  if (after.length === 0) {
    // First hop of the turn: decide whether to delegate.
    const n = /MOCK_DELEGATE_THRICE/.test(text) ? 3 : /MOCK_DELEGATE_TWICE/.test(text) ? 2 : 1;
    const want =
      forced || /MOCK_DELEGATE|MOCK_NEED_CONTEXT/.test(text) || files.length > 0 || DELEGATE_WORDS.test(text);
    if (!want) return null;
    return { text: "", tool_calls: Array.from({ length: n }, (_, i) => mkCall(i, baseArgs(i, n))) };
  }

  const last = after[after.length - 1]!;
  if (last.role === "tool" && NEED_CONTEXT_RE.test(last.content)) {
    // Loop-back: answer the specialist's question with a scoped excerpt (never the transcript).
    const missing = oneLine(last.content.replace(NEED_CONTEXT_RE, ""), 120);
    return {
      text: "",
      tool_calls: [
        mkCall(0, {
          ...baseArgs(0, 1),
          context_excerpt: `Re "${missing}": (mock orchestrator) no earlier decision beyond the brief applies; follow the verbatim constraints.`,
        }),
      ],
    };
  }

  // Synthesis hop: answer from the tool results.
  const results = after.filter((m) => m.role === "tool").map((m) => m.content);
  const used = results.filter((r) => !NEED_CONTEXT_RE.test(r) && !/^(delegation cap reached|not executed|error:)/.test(r));
  const refusedCap = results.some((r) => r.startsWith("delegation cap reached"));
  return {
    text:
      `[mock orchestrator ${req.model}] I delegated ${results.length} ask_model call(s)` +
      (refusedCap ? " (some were refused by the delegation cap)" : "") +
      `. ${used.length ? `Delegated answer: "${oneLine(used[used.length - 1]!, 100)}"` : "No usable delegated answer; answering myself."}`,
    tool_calls: [],
  };
}

/** Mock specialist need_context trigger (only for delegated briefs, i.e. the specialist system prompt). */
function mockNeedContext(req: ChatRequest): string | null {
  const sys = req.messages[0];
  if (req.tools?.length || sys?.role !== "system" || !sys.content.includes("need_context:")) return null;
  const user = req.messages[req.messages.length - 1]?.content ?? "";
  if (/MOCK_NEED_CONTEXT_ALWAYS/.test(user) || (/MOCK_NEED_CONTEXT/.test(user) && !user.includes("\n\nContext excerpt:\n")))
    return "need_context: which earlier decision this task depends on (mock specialist)";
  return null;
}

// ---- Replay controls (module-level so the replay runner can steer the shared mock provider) ----
/** model -> previously seen message-key sequences (in-memory; resets on restart or resetMockCache()). */
const seen = new Map<string, string[][]>();
let cacheMode: "cold" | "warm" | "post_ttl" = "warm";
let fastMode = false;

/** "cold": never report cached tokens. "warm" / "post_ttl": normal prefix cache (post_ttl expires it via resetMockCache()). */
export function setMockCacheMode(m: "cold" | "warm" | "post_ttl"): void {
  cacheMode = m;
}
export const getMockCacheMode = () => cacheMode;
/** Forget every cached prefix (a cache TTL expiring, or a fresh start). */
export function resetMockCache(): void {
  seen.clear();
}
/** Size of the simulated cache (for tests and diagnostics): remembered requests per model, and the largest stored key. */
export function mockCacheStats(): { requests: Record<string, number>; max_key_chars: number } {
  const requests: Record<string, number> = {};
  let max = 0;
  for (const [model, history] of seen) {
    requests[model] = history.length;
    for (const keys of history) for (const k of keys) max = Math.max(max, k.length);
  }
  return { requests, max_key_chars: max };
}
/** Fast mode: no real sleeping; latency_ms / ttft_ms are still simulated from the same formula. */
export function setMockFastMode(on: boolean): void {
  fastMode = on;
}
export const isMockFastMode = () => fastMode;

/** Offline provider: deterministic replies, simulated prefix caching per model. */
export function createMockProvider(): Provider {
  return {
    name: "mock",
    async chat(req: ChatRequest, onToken) {
      const start = performance.now();
      const toolsKey = req.tools?.length ? JSON.stringify(req.tools) : "";
      const keys = req.messages.map((m, i) => sig(i === 0 ? `${toolsKey}\u0001${key(m)}` : key(m)));
      const history = seen.get(req.model) ?? [];

      // Longest matching message prefix against any earlier request to this model.
      let best = 0;
      for (const prev of history) {
        let n = 0;
        while (n < prev.length && n < keys.length - 1 && prev[n] === keys[n]) n++;
        best = Math.max(best, n);
      }
      if (cacheMode === "cold") best = 0; // cold: every call is a first call on its prefix
      else {
        history.push(keys);
        if (history.length > MOCK_CACHE_MAX_REQUESTS) history.splice(0, history.length - MOCK_CACHE_MAX_REQUESTS);
        seen.set(req.model, history);
      }

      const perMsg = req.messages.map(msgTokens);
      if (toolsKey && perMsg.length) perMsg[0]! += est(toolsKey); // tool definitions sit in the prefix
      const inputTokens = perMsg.reduce((s, n) => s + n, 0);
      const cachedTokens = perMsg.slice(0, best).reduce((s, n) => s + n, 0);

      let text: string;
      let toolCalls: ToolCall[] = [];
      const orch = req.tools?.some((t) => t.function.name === "ask_model") ? mockOrchestrate(req) : null;
      const needCtx = mockNeedContext(req);
      const lookup = req.tools?.length ? null : mockHistoryLookup(req.messages);
      const sys = req.messages[0]?.role === "system" ? req.messages[0].content : "";
      const lastContent = req.messages[req.messages.length - 1]?.content ?? "";
      if (!req.tools?.length && sys.includes(EXTRACTOR_MARK)) {
        text = mockExtract(lastContent);
      } else if (!req.tools?.length && sys.includes(SUMMARIZER_MARK)) {
        text = mockSummarize(sys, lastContent);
      } else if (!req.tools?.length && sys.includes(ARTIFACT_QA_MARK)) {
        text = mockArtifactAnswer(lastContent);
      } else if (!req.tools?.length && sys.includes(TRIAGE_MARK)) {
        text = mockTriage(lastContent);
      } else if (orch) {
        text = orch.text;
        toolCalls = orch.tool_calls;
      } else if (needCtx) {
        text = needCtx;
      } else if (lookup) {
        text = lookup;
      } else {
        const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
        const snippet = (lastUser?.content ?? "").replace(/\s+/g, " ").slice(0, 80);
        text =
          `[mock reply from ${req.model}] I received ${req.messages.length} message(s) ` +
          `(~${inputTokens} input tokens, ${cachedTokens} served from simulated cache). ` +
          `You said: "${snippet}${(lastUser?.content.length ?? 0) > 80 ? "…" : ""}"`;
      }
      const outputTokens = est(text) + (toolCalls.length ? est(JSON.stringify(toolCalls)) : 0);

      // Simulated timing: cached prefixes are faster; output streams ~ 4ms/token.
      const ttft = 40 + Math.round(((inputTokens - cachedTokens) / 100) * 3);
      const words = text ? text.split(/(\s+)/) : [];
      let ttftMs: number;
      let latency: number;
      if (fastMode) {
        for (const w of words) onToken?.(w);
        ttftMs = ttft;
        latency = ttft + 2 * words.length;
      } else {
        await sleep(ttft);
        const firstTokenAt = performance.now();
        for (const w of words) {
          onToken?.(w);
          await sleep(2);
        }
        ttftMs = Math.round(firstTokenAt - start);
        latency = Math.round(performance.now() - start);
      }

      const result: ChatResult = {
        text,
        tool_calls: toolCalls,
        usage: {
          input_tokens: inputTokens,
          cached_input_tokens: cachedTokens,
          output_tokens: outputTokens,
          cost_usd: 0,
          cache_reported: true,
        },
        latency_ms: latency,
        ttft_ms: ttftMs,
        raw_request: { model: req.model, messages: req.messages, ...(req.tools ? { tools: req.tools } : {}) },
        raw_response: { mock: true, text, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
      };
      return result;
    },
  };
}
