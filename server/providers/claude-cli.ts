// Provider that shells out to the Claude Code CLI (`claude -p`) using the user's subscription auth.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { callTimeoutMs, claudeCliBin } from "../config.js";
import type { ChatMessage, ChatRequest, ChatResult, ToolCall } from "../../shared/types.js";
import { redact } from "./openrouter.js";
import type { Provider } from "./types.js";

export interface ClaudeCliInvocation {
  args: string[];
  stdin: string;
}
export interface ClaudeCliRawResult {
  stdout: string;
  stderr: string;
  code: number | null;
}
export type ClaudeCliRunner = (inv: ClaudeCliInvocation) => Promise<ClaudeCliRawResult>;

/**
 * Deterministic, append-only serialization: earlier turns stay byte-identical at the start of the
 * prompt so Anthropic prefix caching keeps hitting. System messages are returned separately.
 */
export function serializeMessages(messages: ChatMessage[]): { systemText: string; prompt: string } {
  const systemText = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const blocks: string[] = [];
  for (const m of messages) {
    if (m.role === "user") blocks.push("[User]\n" + m.content);
    else if (m.role === "assistant") {
      let b = "[Assistant]\n" + (m.content || "");
      if (m.tool_calls?.length) b += "\n[Tool Calls]\n" + JSON.stringify(m.tool_calls);
      blocks.push(b);
    } else if (m.role === "tool") {
      blocks.push("[Tool Result (" + (m.name ?? m.tool_call_id ?? "tool") + ")]\n" + m.content);
    }
  }
  return { systemText, prompt: blocks.join("\n\n") };
}

/** Name of the tool the request forces, "*" when any tool is required, else null. */
function forcedTool(req: ChatRequest): string | null {
  const tc = req.tool_choice;
  if (tc === "required") return req.tools?.length === 1 ? req.tools[0]!.function.name : "*";
  if (tc && typeof tc === "object") return tc.function.name;
  return null;
}

export function toolContractSchema(req: ChatRequest): Record<string, unknown> {
  const forced = forcedTool(req);
  const names = (req.tools ?? []).map((t) => t.function.name);
  return {
    type: "object",
    properties: {
      action: { type: "string", enum: forced ? ["tool_call"] : ["reply", "tool_call"] },
      content: { type: "string" },
      name: { type: "string", ...(names.length ? { enum: forced && forced !== "*" ? [forced] : names } : {}) },
      arguments: { type: "object" },
    },
    required: ["action"],
    additionalProperties: false,
  };
}

function toolInstructions(req: ChatRequest): string {
  const lines = [
    "You can call tools, but you must respond ONLY with a JSON object, in one of two forms:",
    '{"action":"reply","content":"<your answer>"} to answer directly, or',
    '{"action":"tool_call","name":"<toolName>","arguments":{...}} to invoke a tool.',
    "Available tools:",
  ];
  for (const t of req.tools ?? [])
    lines.push(`- ${t.function.name}: ${t.function.description ?? ""}\n  parameters (JSON Schema): ${JSON.stringify(t.function.parameters ?? {})}`);
  const forced = forcedTool(req);
  if (forced) lines.push(`You MUST return action "tool_call"${forced === "*" ? "" : ` for the tool "${forced}"`}; do not reply directly.`);
  return lines.join("\n");
}

export function buildClaudeCliInvocation(req: ChatRequest): ClaudeCliInvocation {
  const { systemText: baseSystem, prompt } = serializeMessages(req.messages);
  const hasTools = Boolean(req.tools?.length);
  const systemText = hasTools ? [baseSystem, toolInstructions(req)].filter(Boolean).join("\n\n") : baseSystem;
  const args = ["-p", "--output-format", "json", "--model", req.model, "--tools", "", "--no-session-persistence"];
  if (systemText) args.push("--system-prompt", systemText);
  if (hasTools) args.push("--json-schema", JSON.stringify(toolContractSchema(req)));
  else if (req.json_schema) args.push("--json-schema", JSON.stringify(req.json_schema));
  return { args, stdin: prompt };
}

/** Provider API keys the CLI child must not see: with one of them set, `claude -p` may bill that key instead of the subscription. */
export const CLAUDE_CLI_DROPPED_ENV = [
  "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENCODE_API_KEY", "TYPESAFE_API_KEY",
] as const;

/**
 * Environment for the CLI child: the parent's env (incl. CLAUDE_CODE_OAUTH_TOKEN) minus provider API keys.
 * CLAUDE_CLI_PASS_API_KEY=1 passes everything through unchanged.
 */
export function claudeCliEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = { ...env };
  if (env.CLAUDE_CLI_PASS_API_KEY === "1") return out;
  for (const k of CLAUDE_CLI_DROPPED_ENV) delete out[k];
  return out;
}

/** Grace period between SIGTERM and SIGKILL when a CLI call runs past the timeout. */
const KILL_GRACE_MS = 2000;

/**
 * Spawns the CLI (no shell); the prompt goes through stdin, never argv. Inherits env (OAuth token) minus API keys.
 * A call that outlives MMCL_CALL_TIMEOUT_MS is rejected and the child is stopped (SIGTERM, then SIGKILL).
 */
export const defaultRunner: ClaudeCliRunner = (inv) =>
  new Promise((resolve, reject) => {
    const child = spawn(claudeCliBin(), inv.args, { stdio: ["pipe", "pipe", "pipe"], env: claudeCliEnv() });
    const timeoutMs = callTimeoutMs();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, KILL_GRACE_MS).unref();
      reject(new Error(`claude CLI timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(redact(`claude CLI failed to start: ${e.message}`)));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (!timedOut) resolve({ stdout, stderr, code });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(inv.stdin);
  });

export interface ParsedClaudeCli {
  result: string;
  structured: unknown;
  usage: { input_tokens: number; cached_input_tokens: number; output_tokens: number };
  cost_usd: number | null;
  latency_ms: number;
  json: Record<string, unknown>;
}

/** Scrub env secrets (all env values that look like tokens) and truncate before surfacing errors. */
function scrub(s: string): string {
  let out = redact(s);
  for (const [k, v] of Object.entries(process.env))
    if (v && v.length >= 12 && /(TOKEN|KEY|SECRET|PASSWORD)/i.test(k)) out = out.split(v).join("[redacted]");
  return out.slice(0, 500);
}

export function parseClaudeCliOutput(raw: ClaudeCliRawResult, wallMs: number): ParsedClaudeCli {
  let json: Record<string, unknown> | null = null;
  try {
    const j = JSON.parse(raw.stdout) as unknown;
    if (j && typeof j === "object" && !Array.isArray(j)) json = j as Record<string, unknown>;
  } catch {
    /* handled below */
  }
  if (raw.code !== 0 && raw.code !== null)
    throw new Error(scrub(`claude CLI exited with code ${raw.code}: ${raw.stderr.trim() || String(json?.result ?? raw.stdout)}`));
  if (!json) throw new Error(scrub(`claude CLI returned non-JSON output: ${raw.stdout.slice(0, 200)} ${raw.stderr.trim()}`));
  if (json.is_error === true) throw new Error(scrub(`claude CLI error: ${String(json.result ?? raw.stderr ?? "unknown")}`));
  const u = (json.usage ?? {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" ? v : 0);
  const cacheRead = n(u.cache_read_input_tokens);
  return {
    result: typeof json.result === "string" ? json.result : "",
    structured: json.structured_output,
    usage: {
      input_tokens: n(u.input_tokens) + cacheRead + n(u.cache_creation_input_tokens),
      cached_input_tokens: cacheRead,
      output_tokens: n(u.output_tokens),
    },
    cost_usd: typeof json.total_cost_usd === "number" ? json.total_cost_usd : null,
    latency_ms: typeof json.duration_api_ms === "number" ? json.duration_api_ms : wallMs,
    json,
  };
}

function translateToolReply(p: ParsedClaudeCli): { content: string; tool_calls: ToolCall[] } {
  let obj: unknown = p.structured;
  if (obj === undefined) {
    try {
      obj = JSON.parse(p.result);
    } catch {
      return { content: p.result, tool_calls: [] }; // plain text: treat as a direct reply
    }
  }
  const o = (obj && typeof obj === "object" ? obj : {}) as Record<string, unknown>;
  if (o.action === "tool_call" && typeof o.name === "string") {
    const args = o.arguments;
    return {
      content: "",
      tool_calls: [
        {
          id: "call_" + randomUUID(),
          type: "function",
          function: { name: o.name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) },
        },
      ],
    };
  }
  return { content: String(o.content ?? ""), tool_calls: [] };
}

export function createClaudeCliProvider(runner: ClaudeCliRunner = defaultRunner): Provider {
  return {
    name: "claude-cli",
    async chat(req, onToken) {
      const inv = buildClaudeCliInvocation(req);
      const start = performance.now();
      const raw = await runner(inv);
      const wall = Math.round(performance.now() - start);
      const p = parseClaudeCliOutput(raw, wall);

      let content: string;
      let tool_calls: ToolCall[] = [];
      if (req.tools?.length) ({ content, tool_calls } = translateToolReply(p));
      else if (req.json_schema) content = p.structured !== undefined ? JSON.stringify(p.structured) : p.result;
      else content = p.result;
      if (content) onToken?.(content);

      const result: ChatResult = {
        text: content,
        tool_calls,
        usage: { ...p.usage, cost_usd: p.cost_usd, cache_reported: true },
        latency_ms: p.latency_ms,
        ttft_ms: null,
        raw_request: { args: inv.args.map((a, i) => (inv.args[i - 1] === "--system-prompt" ? `<system ${a.length} chars>` : a)), stdin_chars: inv.stdin.length },
        raw_response: p.json,
      };
      return result;
    },
  };
}
