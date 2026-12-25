// M5 monitor triage gate: deterministic diff pre-filter -> cheap fail-open triage -> action + audit log.
//   Stage 1  identical payload (sha256 of the normalized text) as the last one from this source -> dropped, no LLM call.
//   Stage 2  changed -> cheap slot sees ONLY: monitor source/kind/label, a compact previous-vs-new diff, a compact
//            session context. Any failure or uncertainty is coerced to "escalate" (fail-open).
//   Stage 3  ignore / note are persisted only; escalate runs a real turn on the main slot with a compact brief.
import { createHash } from "node:crypto";
import { effectiveModel, loadConfig } from "./config.js";
import { HttpError, callModel, newStats } from "./common.js";
import { formatArtifactIndex, recordArtifacts } from "./artifacts.js";
import { logEvent, saveSession } from "./sessions.js";
import { runTurn } from "./turns.js";
import type { MonitorEventRecord, MonitorEventRequest, MonitorEventResponse, Session, SessionArtifact, TriageDecision } from "../shared/types.js";

export const TRIAGE_SYSTEM = `You are the cheap triage gate in front of an expensive coordinator model (MONITOR_TRIAGE). A background monitor just emitted a CHANGED payload. Decide:
- "ignore": routine progress or healthy status; nothing for the coordinator to act on.
- "note": mildly useful routine information worth a one-line note, but it does not need the coordinator now.
- "escalate": the coordinator must look now.
Be suspicious of SUBTLE failures: exit_code=0 or status=ok while 0 tests were collected, rows or jobs silently skipped (processed=0, skipped>0), rate-limit or retry fallbacks, partial failures, regressions versus the previous payload, missing expected output, anything the user said to watch for. A success flag does not make a payload healthy.
When uncertain, choose "escalate". Never answer with uncertainty wording unless the decision is "escalate".
Reply with JSON only: {"decision":"ignore"|"note"|"escalate","reason":"<one sentence>","note":"<only for note>","urgency":"low"|"medium"|"high"}.`;

export const TRIAGE_JSON_SCHEMA = {
  type: "object",
  properties: {
    decision: { type: "string", enum: ["ignore", "note", "escalate"] },
    reason: { type: "string" },
    note: { type: "string" },
    urgency: { type: "string", enum: ["low", "medium", "high"] },
  },
  required: ["decision", "reason"],
  additionalProperties: false,
} as const;

/** Reason wording that signals the model was not sure; with a non-escalate decision that is a fail-open case. */
export const UNCERTAIN_RE = /\b(uncertain|unsure|not sure|unclear|ambiguous|might be|could be a failure)\b/i;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
export const normalizePayload = (p: string) => p.trim().replace(/\s+/g, " ");
export const hashPayload = (p: string) => createHash("sha256").update(normalizePayload(p)).digest("hex");
const visibleTurns = (s: Session) => s.transcript.filter((t) => t.role === "user").length;

/** Compact previous-vs-new view: added / removed lines (trimmed), so the cheap model reads the delta, not two blobs. */
export function compactDiff(prev: string | undefined, next: string): string {
  if (prev === undefined) return "(first event from this source)";
  const lines = (t: string) => t.split("\n").map((l) => l.trim()).filter(Boolean);
  const a = new Set(lines(prev));
  const b = new Set(lines(next));
  const added = [...b].filter((l) => !a.has(l)).map((l) => `+ ${clip(l, 240)}`);
  const removed = [...a].filter((l) => !b.has(l)).map((l) => `- ${clip(l, 240)}`);
  return clip([...added, ...removed].slice(0, 12).join("\n") || "(only whitespace/ordering changed)", 1200);
}

/** Last 1-2 visible turns (or the rolling summary) plus the compact artifact index. Never the full transcript. */
function sessionContext(s: Session): string {
  let ctx: string;
  if (s.summary?.text.trim()) ctx = `Summary: ${clip(s.summary.text.trim(), 700)}`;
  else {
    const recent = s.transcript.slice(-4);
    ctx = recent.length ? recent.map((t) => `${t.role}: ${clip(t.text.replace(/\s+/g, " "), 300)}`).join("\n") : "(no turns yet)";
  }
  return `${ctx}\n\nARTIFACT INDEX:\n${formatArtifactIndex(s.artifacts, 12)}`;
}

export function buildTriageMessages(s: Session, e: MonitorEventRequest, prevPayload: string | undefined, payload: string) {
  return [
    { role: "system" as const, content: TRIAGE_SYSTEM },
    {
      role: "user" as const,
      content:
        `MONITOR: source=${e.source} kind=${e.kind}${e.label ? ` label=${e.label}` : ""}\n` +
        `CHANGES VS PREVIOUS PAYLOAD:\n${compactDiff(prevPayload, payload)}\n\n` +
        `NEW PAYLOAD:\n${clip(payload, 1500)}\n\n` +
        `SESSION CONTEXT:\n${sessionContext(s)}`,
    },
  ];
}

interface Parsed {
  decision: Exclude<TriageDecision, "dropped_unchanged">;
  reason: string;
  note?: string;
  urgency?: "low" | "medium" | "high";
}

/** Parse + validate the triage reply; null when it is not a valid decision object. */
export function parseTriage(text: string): Parsed | null {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let o: unknown;
  try {
    o = JSON.parse(t);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const r = o as Record<string, unknown>;
  if (r.decision !== "ignore" && r.decision !== "note" && r.decision !== "escalate") return null;
  if (typeof r.reason !== "string" || !r.reason.trim()) return null;
  return {
    decision: r.decision,
    reason: r.reason.trim(),
    ...(typeof r.note === "string" && r.note.trim() ? { note: r.note.trim() } : {}),
    ...(r.urgency === "low" || r.urgency === "medium" || r.urgency === "high" ? { urgency: r.urgency } : {}),
  };
}

/** Fail-open guardrail: anything other than a clean, confident, valid answer becomes an escalation. */
export function applyFailOpen(parsed: Parsed | null, why: string): { decision: Parsed["decision"]; reason: string; note?: string; urgency?: Parsed["urgency"]; fail_open: boolean } {
  if (!parsed) return { decision: "escalate", reason: `fail-open: ${why}`, fail_open: true };
  if (parsed.decision !== "escalate" && UNCERTAIN_RE.test(`${parsed.reason} ${parsed.note ?? ""}`))
    return { ...parsed, decision: "escalate", reason: `fail-open: triage was uncertain ("${clip(parsed.reason, 160)}")`, fail_open: true };
  return { ...parsed, fail_open: false };
}

/** The escalation turn text: what happened, why triage escalated, the payload and the relevant links. */
export function buildEscalationBrief(s: Session, rec: MonitorEventRecord, touched: SessionArtifact[]): string {
  const links = [...touched, ...[...(s.artifacts ?? [])].reverse().filter((a) => a.kind.startsWith("github_") && !touched.includes(a))]
    .filter((a) => a.kind !== "code_block")
    .slice(0, 6);
  return [
    `[monitor escalation] source=${rec.source} kind=${rec.kind}${rec.label ? ` label=${rec.label}` : ""}`,
    `Triage (${rec.urgency ?? "unrated"} urgency${rec.fail_open ? ", fail-open" : ""}): ${rec.reason}`,
    `Payload:\n${clip(rec.payload.trim(), 1200)}`,
    ...(links.length ? [`Relevant artifacts:\n${links.map((a) => `- ${a.kind}: ${a.value}`).join("\n")}`] : []),
    "Assess this and tell me what to do next.",
  ].join("\n");
}

/** Run one monitor event through the gate. Persists the audit record; may run a main-slot turn (escalate). */
export async function ingestMonitorEvent(s: Session, input: MonitorEventRequest): Promise<MonitorEventResponse> {
  for (const k of ["source", "kind", "payload"] as const)
    if (typeof input[k] !== "string" || !input[k].trim()) throw new HttpError(400, `${k} (non-empty string) is required`);
  if (input.label !== undefined && typeof input.label !== "string") throw new HttpError(400, "label must be a string");
  const { source, kind, payload } = input;
  const list = (s.monitor_events ??= []);
  const hashes = (s.monitor_hashes ??= {});
  const turn = visibleTurns(s);
  const payload_hash = hashPayload(payload);
  const base = {
    id: `mon_${list.length + 1}`,
    ts: new Date().toISOString(),
    source,
    kind,
    ...(input.label ? { label: input.label } : {}),
    payload,
    payload_hash,
  };
  // An event whose escalation turn failed (escalated_turn === null) never reached the coordinator, so it is not a
  // valid "previous payload" to diff a retry against.
  const prevPayload = [...list].reverse().find((r) => r.source === source && r.escalated_turn !== null)?.payload;

  const finish = (rec: MonitorEventRecord): void => {
    saveSession(s);
    logEvent({ session: s.id, event: "monitor_event", turn, record: rec });
  };

  // Stage 1: deterministic pre-filter, no model call.
  if (hashes[source] === payload_hash) {
    const rec: MonitorEventRecord = {
      ...base, decision: "dropped_unchanged", reason: "payload identical to the previous event from this source",
      input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, cost_usd: 0, latency_ms: 0,
    };
    list.push(rec);
    finish(rec);
    return { event: rec };
  }
  const prevHash = hashes[source];
  hashes[source] = payload_hash;
  const touched = recordArtifacts(s, payload, turn, "monitor");

  // Stage 2: cheap triage, fail-open.
  let parsed: Parsed | null = null;
  let why = "";
  let usage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, cost_usd: null as number | null };
  let latency = 0;
  const slot = loadConfig().slots.cheap;
  try {
    const r = await callModel(s, turn, newStats(), {
      role: "triage",
      slot: "cheap",
      messages: buildTriageMessages(s, input, prevPayload, payload),
      response_format: { type: "json_schema", json_schema: { name: "monitor_triage", strict: false, schema: TRIAGE_JSON_SCHEMA } },
      json_schema: TRIAGE_JSON_SCHEMA,
      temperature: 0,
      max_tokens: 300,
    });
    usage = r.usage;
    latency = r.latency_ms;
    parsed = parseTriage(r.text);
    if (!parsed) why = "triage reply was not valid JSON with a valid decision";
  } catch (e) {
    why = `triage call failed (${clip((e as Error).message, 120)})`;
  }
  const d = applyFailOpen(parsed, why);

  const rec: MonitorEventRecord = {
    ...base,
    decision: d.decision,
    ...(d.fail_open ? { fail_open: true } : {}),
    reason: d.reason,
    ...(d.note ? { note: d.note } : {}),
    ...(d.urgency ? { urgency: d.urgency } : {}),
    model: effectiveModel(slot),
    provider: slot.provider,
    input_tokens: usage.input_tokens,
    cached_input_tokens: usage.cached_input_tokens,
    output_tokens: usage.output_tokens,
    cost_usd: usage.cost_usd,
    latency_ms: latency,
  };
  list.push(rec);

  // Stage 3: action + audit.
  if (d.decision === "note") (s.monitor_notes ??= []).push({ ts: rec.ts, source, note: d.note ?? d.reason });
  if (d.decision !== "escalate") {
    finish(rec);
    return { event: rec };
  }
  saveSession(s);
  try {
    const reply = await runTurn(s, { text: buildEscalationBrief(s, rec, touched), slot: "main" });
    rec.escalated_turn = reply.turn;
    finish(rec);
    return { event: rec, reply };
  } catch (e) {
    rec.escalated_turn = null;
    // Fail-open: the coordinator never saw this payload, so a monitor retry of the same payload must be
    // re-evaluated instead of being dropped as unchanged. Put the source's previous stage-1 hash back.
    if (prevHash === undefined) delete hashes[source];
    else hashes[source] = prevHash;
    finish(rec);
    throw e;
  }
}
