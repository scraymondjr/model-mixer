// Mode 2 (blackboard / patch-only shared state). Headless; see SPEC section 6.
//
// Prompt layout (append-only, cache-friendly):
//   [system]  responder system prompt                          (constant)
//   [user]    base snapshot: canonical JSON, frozen             (changes only at compaction)
//   [user]    delta T_a, [user] delta T_b, ...                  (one message per turn, appended in order)
//   [user]    current user turn + its attachments + referenced artifacts
// The raw chat transcript is never sent to the responder.
import { effectiveModel, loadConfig, providerAvailable } from "./config.js";
import {
  BASE_SYSTEM, HttpError, callModel, estTokens, logModelSwitch, newStats, nextTurnNumber, turnSummary, withAttachments,
} from "./common.js";
import { logEvent, saveSession } from "./sessions.js";
import type {
  BbArtifact, BbDecision, BbHypothesis, BbRuledOut, BbTextItem, Blackboard, BlackboardKey, BlackboardListKey,
  BlackboardStore, ChatMessage, PatchOp, Session, SlotName, StateDelta, TombstoneRecord, TurnResponse,
} from "../shared/types.js";

export const RESPONDER_PROMPT =
  "You are one of several models collaborating through a shared state object. Treat the state as the source of truth for the goal, constraints, facts, ruled-out ideas, decisions and preferences. Do not re-propose anything in ruled_out unless new evidence overturns it; if so, say why. Answer the current user turn.";
export const MODE2_SYSTEM = `${BASE_SYSTEM}\n\n${RESPONDER_PROMPT}`;

export const EXTRACTOR_PROMPT = `You maintain a shared state object for a multi-model chat. Given the CURRENT STATE, the latest USER TURN and the ASSISTANT REPLY, return ONLY the changes as a JSON patch: { "ops": [ { "op": "add" | "update" | "tombstone", "key", "id"?, "value"?, "reason"?, "source_turn" } ] }. Do not return the full state.
Rules: add new facts to confirmed_facts with source_turn; move disproven ideas to ruled_out with a reason; record explicit user decisions and constraints; keep preferences the user stated about style or format; update artifacts when code or documents change (keep the latest full content); remove open_questions that were answered. Never drop a constraint or decision unless the user reversed it; record a reversal as a tombstone with a reason plus the new item. If nothing changed, return { "ops": [] }. Do not invent facts.`;

/** Appended to the extractor system prompt: the concrete key/value shapes this harness accepts. */
export const EXTRACTOR_SCHEMA_NOTE = `Keys: goal (string; use "update"), constraints, confirmed_facts, ruled_out, hypotheses, decisions, open_questions, artifacts, preferences. Values for "add": a string (the item text) or an object: ruled_out {text, reason}; hypotheses {text, status: "open"|"likely"|"unlikely", evidence}; decisions {text, rationale}; artifacts {name, kind: "code"|"doc"|"table"|"note", content}. "update" and "tombstone" name an existing item by "id"; the harness assigns ids for "add". Reply with the JSON object only.`;

/** Strict JSON schema for the extractor reply (enforced by claude-cli via --json-schema). */
export const EXTRACTOR_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    ops: {
      type: "array",
      items: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["add", "update", "tombstone"] },
          key: {
            type: "string",
            enum: ["goal", "constraints", "confirmed_facts", "ruled_out", "hypotheses", "decisions", "open_questions", "artifacts", "preferences"],
          },
          id: { type: "string" },
          value: { oneOf: [{ type: "string" }, { type: "object" }] },
          name: { type: "string" },
          path: { type: "string" },
          summary: { type: "string" },
          source_turn: { type: "integer" },
          reason: { type: "string" },
        },
        required: ["op", "key", "source_turn"],
      },
    },
  },
  required: ["ops"],
  additionalProperties: false,
};

export const LIST_KEYS: BlackboardListKey[] = [
  "constraints", "confirmed_facts", "ruled_out", "hypotheses", "decisions", "open_questions", "artifacts", "preferences",
];
/** Schema key order (SPEC section 6); canonical serialization follows it exactly. */
export const SCHEMA_KEYS = ["version", "goal", ...LIST_KEYS, "updated_turn"] as const;
const ID_PREFIX: Record<BlackboardListKey, string> = {
  constraints: "c", confirmed_facts: "f", ruled_out: "r", hypotheses: "h",
  decisions: "d", open_questions: "q", artifacts: "a", preferences: "p",
};
/** Canonical field order per list item. */
const FIELDS: Record<BlackboardListKey, string[]> = {
  constraints: ["id", "text", "source_turn"],
  confirmed_facts: ["id", "text", "source_turn"],
  ruled_out: ["id", "text", "reason", "source_turn"],
  hypotheses: ["id", "text", "status", "evidence", "source_turn"],
  decisions: ["id", "text", "rationale", "source_turn"],
  open_questions: ["id", "text", "source_turn"],
  artifacts: ["id", "name", "kind", "content", "source_turn", "updated_turn"],
  preferences: ["id", "text", "source_turn"],
};
/** Keys whose items must never disappear without an explicit reason. */
const GUARDED: BlackboardKey[] = ["goal", "constraints", "decisions", "preferences"];
const MAX_OPS = 50;

type AnyItem = BbTextItem | BbRuledOut | BbHypothesis | BbDecision | BbArtifact;
const isListKey = (k: unknown): k is BlackboardListKey => LIST_KEYS.includes(k as BlackboardListKey);
const isKey = (k: unknown): k is BlackboardKey => k === "goal" || isListKey(k);

export function emptyBlackboard(): Blackboard {
  return {
    version: 1, goal: "", constraints: [], confirmed_facts: [], ruled_out: [], hypotheses: [],
    decisions: [], open_questions: [], artifacts: [], preferences: [], updated_turn: 0,
  };
}
export function emptyStore(): BlackboardStore {
  return { base_snapshot: emptyBlackboard(), base_turn: 0, deltas: [], tombstones: [], materialized: emptyBlackboard(), compaction_count: 0 };
}
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

// ---------------------------------------------------------------------------------------------
// Deterministic canonical serialization
// ---------------------------------------------------------------------------------------------

/** "c2" < "c10": prefix, then numeric suffix, then plain string order. */
export function compareIds(a: string, b: string): number {
  const ma = /^(\D*)(\d+)$/.exec(a);
  const mb = /^(\D*)(\d+)$/.exec(b);
  if (ma && mb && ma[1] === mb[1]) return Number(ma[2]) - Number(mb[2]);
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Canonical object form of one item: fields in schema order. In the prompt view artifact content is
 * replaced by its size (content is sent only for artifacts referenced in the current turn).
 */
function canonicalItem(key: BlackboardListKey, item: Record<string, unknown>, forPrompt: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of FIELDS[key]) {
    if (forPrompt && key === "artifacts" && f === "content") out.content_chars = String(item.content ?? "").length;
    else out[f] = item[f] ?? (f === "source_turn" || f === "updated_turn" ? 0 : "");
  }
  return out;
}

function canonicalObject(bb: Blackboard, forPrompt: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of SCHEMA_KEYS) {
    if (k === "version") out.version = 1;
    else if (k === "goal") out.goal = bb.goal ?? "";
    else if (k === "updated_turn") out.updated_turn = bb.updated_turn ?? 0;
    else {
      const items = [...((bb[k] ?? []) as unknown as Record<string, unknown>[])].sort((a, b) => compareIds(String(a.id), String(b.id)));
      out[k] = items.map((it) => canonicalItem(k, it, forPrompt));
    }
  }
  return out;
}

/** Same state -> same bytes: schema key order, ids sorted within lists, fixed 2-space formatting. */
export function serializeBlackboard(bb: Blackboard, opts: { forPrompt?: boolean } = {}): string {
  return JSON.stringify(canonicalObject(bb, Boolean(opts.forPrompt)), null, 2);
}

/** Canonical one-line JSON for a normalized op (fixed key order). */
export function serializeOp(op: PatchOp, opts: { forPrompt?: boolean } = {}): string {
  const out: Record<string, unknown> = { op: op.op, key: op.key };
  if (op.id !== undefined) out.id = op.id;
  if (op.value !== undefined) {
    if (isListKey(op.key) && op.value && typeof op.value === "object") {
      const v = op.value as Record<string, unknown>;
      const ordered: Record<string, unknown> = {};
      for (const f of FIELDS[op.key]) {
        if (f === "id" || f === "source_turn" || !(f in v)) continue;
        if (opts.forPrompt && op.key === "artifacts" && f === "content") ordered.content_chars = String(v.content ?? "").length;
        else ordered[f] = v[f];
      }
      out.value = ordered;
    } else out.value = op.value;
  }
  if (op.reason !== undefined) out.reason = op.reason;
  out.source_turn = op.source_turn;
  return JSON.stringify(out);
}

export function renderDelta(d: StateDelta): string {
  return `[State delta · turn ${d.turn}]\n${d.ops.map((o) => serializeOp(o, { forPrompt: true })).join("\n")}`;
}
export function renderBase(store: BlackboardStore): string {
  const head =
    store.compaction_count > 0
      ? `[Shared state · base snapshot through turn ${store.base_turn} · compaction #${store.compaction_count}]`
      : "[Shared state · base snapshot]";
  return `${head}\n${serializeBlackboard(store.base_snapshot, { forPrompt: true })}\n\nLater changes follow as [State delta] messages (JSON patch ops, applied in order).`;
}
export const deltaTokens = (deltas: StateDelta[]) => deltas.reduce((n, d) => n + estTokens(renderDelta(d)), 0);

// ---------------------------------------------------------------------------------------------
// Patch application
// ---------------------------------------------------------------------------------------------

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const lastNum = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? 0);

function artifactKind(name: string, given: unknown): BbArtifact["kind"] {
  if (given === "code" || given === "doc" || given === "table" || given === "note") return given;
  if (/\.(ts|tsx|js|jsx|mjs|py|go|rs|java|rb|sh|c|cpp|h|swift|kt)$/i.test(name)) return "code";
  if (/\.(csv|tsv)$/i.test(name)) return "table";
  if (/\.(md|txt|rst|adoc)$/i.test(name)) return "doc";
  return "note";
}

/** Item fields (without id/source_turn) for an add, or an error. */
function newItemFields(key: BlackboardListKey, value: unknown, reason: string | undefined): Record<string, unknown> | string {
  const v: Record<string, unknown> = typeof value === "string" ? { text: value } : value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  if (key === "artifacts") {
    const name = str(v.name) || str(v.path);
    if (!name) return "artifact add needs value.name (or path)";
    return { name, kind: artifactKind(name, v.kind), content: typeof v.content === "string" ? v.content : "" };
  }
  const text = str(v.text) || str(v.value) || str(v.description);
  if (!text) return "add needs a non-empty text value";
  if (key === "ruled_out") return { text, reason: str(v.reason) || str(reason) };
  if (key === "decisions") return { text, rationale: str(v.rationale) || str(reason) };
  if (key === "hypotheses") {
    const status = v.status === "likely" || v.status === "unlikely" ? v.status : "open";
    return { text, status, evidence: str(v.evidence) };
  }
  return { text };
}

/** Allowed field changes for an update (merged into the existing item). */
function updateFields(key: BlackboardListKey, value: unknown): Record<string, unknown> | string {
  const v: Record<string, unknown> = typeof value === "string" ? (key === "artifacts" ? { content: value } : { text: value }) : value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const f of FIELDS[key]) {
    if (f === "id" || f === "source_turn" || f === "updated_turn" || !(f in v)) continue;
    if (f === "status") {
      if (v.status === "open" || v.status === "likely" || v.status === "unlikely") out.status = v.status;
      continue;
    }
    if (f === "kind") {
      out.kind = artifactKind(String(v.name ?? ""), v.kind);
      continue;
    }
    if (typeof v[f] === "string") out[f] = f === "content" ? v[f] : (v[f] as string).trim();
  }
  if (!Object.keys(out).length) return "update has no recognised fields";
  return out;
}

export interface ApplyResult {
  state: Blackboard;
  /** Normalized ops that were applied (what gets appended to the delta log). */
  applied: PatchOp[];
  rejected: { op: unknown; error: string }[];
  /** Rejected ops whose error is fixable by re-asking the extractor (vs. harmless no-ops). */
  hardErrors: string[];
  /** Updates on a missing id that were turned into adds. */
  coerced: string[];
  tombstones: TombstoneRecord[];
}

const SOFT_ERROR = /unchanged|duplicate|changes nothing|already empty/;

/**
 * Apply ops to a copy of `state`. Live mode (`usedIds` given) normalizes extractor output: assigns
 * fresh ids to adds (never reusing tombstoned ids), clamps source_turn, rejects invalid ops, turns a
 * text change on a guarded key into tombstone + add. Replay mode (no `usedIds`) re-applies already
 * normalized ops verbatim, so materialize(base, deltas) reproduces the live result exactly.
 */
export function applyOps(state: Blackboard, rawOps: unknown[], turn: number, usedIds?: Set<string>): ApplyResult {
  const bb = clone(state);
  const live = usedIds !== undefined;
  const applied: PatchOp[] = [];
  const rejected: ApplyResult["rejected"] = [];
  const coerced: string[] = [];
  const tombstones: TombstoneRecord[] = [];
  const list = (k: BlackboardListKey) => bb[k] as unknown as AnyItem[];
  const nextId = (k: BlackboardListKey) => {
    let max = 0;
    for (const it of list(k)) max = Math.max(max, lastNum(it.id));
    for (const id of usedIds ?? []) if (id.startsWith(`${k}:`)) max = Math.max(max, lastNum(id));
    const id = `${ID_PREFIX[k]}${max + 1}`;
    usedIds?.add(`${k}:${id}`);
    return id;
  };

  const doTombstone = (key: BlackboardKey, id: string, reason: string, st: number) => {
    if (key === "goal") {
      tombstones.push({ key, id: "goal", previous_value: bb.goal, reason, source_turn: st });
      bb.goal = "";
    } else {
      const items = list(key);
      const i = items.findIndex((x) => x.id === id);
      const [prev] = items.splice(i, 1);
      usedIds?.add(`${key}:${id}`); // never reuse a tombstoned id, even within this patch
      tombstones.push({ key, id, previous_value: prev, reason, source_turn: st });
    }
    applied.push({ op: "tombstone", key, id, reason, source_turn: st });
  };
  const doAdd = (key: BlackboardListKey, fields: Record<string, unknown>, st: number, givenId?: string) => {
    const id = live ? nextId(key) : givenId ?? nextId(key);
    const item = { id, ...fields, source_turn: st, ...(key === "artifacts" ? { updated_turn: st } : {}) } as AnyItem;
    list(key).push(item);
    applied.push({ op: "add", key, id, value: fields, source_turn: st });
  };

  for (const raw of rawOps.slice(0, live ? MAX_OPS : undefined)) {
    const reject = (error: string) => rejected.push({ op: raw, error });
    if (!raw || typeof raw !== "object") {
      reject("op is not an object");
      continue;
    }
    const o = { ...(raw as Record<string, unknown>) };
    // Top-level name/path (schema convenience) feed artifact values.
    if (o.key === "artifacts" && (typeof o.name === "string" || typeof o.path === "string")) {
      const nm = (typeof o.name === "string" ? o.name : o.path) as string;
      if (typeof o.value === "string") o.value = { name: nm, content: o.value };
      else if (o.value && typeof o.value === "object" && !str((o.value as Record<string, unknown>).name) && !str((o.value as Record<string, unknown>).path))
        o.value = { name: nm, ...(o.value as Record<string, unknown>) };
      else if (o.value === undefined && typeof o.summary === "string") o.value = { name: nm, content: o.summary };
    }
    const kind = o.op;
    const key = o.key;
    if (kind !== "add" && kind !== "update" && kind !== "tombstone") {
      reject(`unknown op ${JSON.stringify(kind)}`);
      continue;
    }
    if (!isKey(key)) {
      reject(`unknown key ${JSON.stringify(key)}`);
      continue;
    }
    const stRaw = Number(o.source_turn);
    const st = live ? (Number.isInteger(stRaw) && stRaw >= 1 && stRaw <= turn ? stRaw : turn) : stRaw;
    const reason = typeof o.reason === "string" ? o.reason.trim() : undefined;
    const id = typeof o.id === "string" ? o.id : undefined;

    if (key === "goal") {
      if (kind === "tombstone") {
        if (!bb.goal) reject("goal is already empty");
        else if (!reason) reject("tombstone on goal needs a reason");
        else doTombstone("goal", "goal", reason, st);
        continue;
      }
      const g = str(o.value);
      if (!g) {
        reject("goal value must be a non-empty string");
        continue;
      }
      if (g === bb.goal) {
        if (live) reject("goal unchanged");
        continue;
      }
      // Never silently drop a goal: the previous one is kept as a tombstone.
      if (bb.goal && live) doTombstone("goal", "goal", reason || "goal replaced", st);
      bb.goal = g;
      applied.push({ op: "update", key, value: g, ...(reason ? { reason } : {}), source_turn: st });
      continue;
    }

    const items = list(key);
    if (kind === "add") {
      const fields = newItemFields(key, o.value, reason);
      if (typeof fields === "string") {
        reject(fields);
        continue;
      }
      if (live && key === "artifacts") {
        const same = (items as BbArtifact[]).find((a) => a.name === fields.name);
        if (same) {
          // Re-adding an artifact by name updates its content in place.
          if (same.content === fields.content) reject(`artifact ${same.name} unchanged`);
          else {
            Object.assign(same, { content: fields.content, kind: fields.kind, updated_turn: st });
            applied.push({ op: "update", key, id: same.id, value: { kind: fields.kind, content: fields.content }, source_turn: st });
          }
          continue;
        }
      }
      if (live && key !== "artifacts") {
        const norm = String(fields.text).toLowerCase();
        if ((items as BbTextItem[]).some((x) => x.text.toLowerCase() === norm)) {
          reject("duplicate of an existing item");
          continue;
        }
      }
      doAdd(key, fields, st, id);
      continue;
    }

    const target = items.find((x) => x.id === id);
    if (kind === "update" && live && !target) {
      // Updating an id that does not exist must not silently drop the item: coerce to an add.
      const fields = newItemFields(key, o.value, reason);
      if (typeof fields !== "string") {
        const dup = key !== "artifacts" && (items as BbTextItem[]).some((x) => x.text.toLowerCase() === String(fields.text).toLowerCase());
        if (!dup) {
          coerced.push(`${key}: update of missing id ${JSON.stringify(id)} coerced to add`);
          doAdd(key, fields, st);
          continue;
        }
      }
    }
    if (!id || !target) {
      reject(`no active ${key} item with id ${JSON.stringify(id)}`);
      continue;
    }
    if (kind === "tombstone") {
      if (!reason && live && GUARDED.includes(key)) {
        reject(`tombstone on ${key} needs a reason (never drop a ${key} silently)`);
        continue;
      }
      doTombstone(key, id, reason || "no reason given", st);
      continue;
    }
    // update
    const fields = updateFields(key, o.value);
    if (typeof fields === "string") {
      reject(fields);
      continue;
    }
    const t = target as unknown as Record<string, unknown>;
    if (live && GUARDED.includes(key) && typeof fields.text === "string" && fields.text !== t.text) {
      // Changing what a constraint/decision/preference says is a reversal: tombstone + add.
      const merged = { ...t, ...fields };
      delete merged.id;
      delete merged.source_turn;
      doTombstone(key, id, reason || `replaced at turn ${st}`, st);
      doAdd(key, merged, st);
      continue;
    }
    const changed = Object.keys(fields).filter((f) => t[f] !== fields[f]);
    if (!changed.length) {
      if (live) reject("update changes nothing");
      continue;
    }
    Object.assign(t, fields);
    if (key === "artifacts") t.updated_turn = st;
    applied.push({ op: "update", key, id, value: fields, ...(reason ? { reason } : {}), source_turn: st });
  }
  if (applied.length) bb.updated_turn = turn;
  const hardErrors = rejected.filter((r) => !SOFT_ERROR.test(r.error)).map((r) => `${JSON.stringify(r.op)}: ${r.error}`);
  return { state: bb, applied, rejected, hardErrors, coerced, tombstones };
}

/** base + deltas, replayed in order. */
export function materialize(base: Blackboard, deltas: StateDelta[]): Blackboard {
  let bb = clone(base);
  for (const d of deltas) bb = applyOps(bb, d.ops, d.turn).state;
  return bb;
}

/** Extract the {ops:[...]} object from an extractor reply (tolerates code fences / surrounding text). */
export function parsePatch(text: string): { ops: unknown[] } | string {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const candidates = [t];
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a >= 0 && b > a) candidates.push(t.slice(a, b + 1));
  for (const c of candidates) {
    try {
      const j = JSON.parse(c) as unknown;
      if (Array.isArray(j)) return { ops: j };
      if (j && typeof j === "object" && Array.isArray((j as { ops?: unknown }).ops)) return { ops: (j as { ops: unknown[] }).ops };
      if (j && typeof j === "object") return "patch object has no ops array (full state is not accepted)";
    } catch {
      /* try next */
    }
  }
  return "extractor reply is not valid JSON";
}

export interface PatchOutcome {
  store: BlackboardStore;
  applied: PatchOp[];
  rejected: ApplyResult["rejected"];
  /** Hard validation errors (unparseable reply or fixable rejected ops): worth one retry. */
  hardErrors: string[];
  coerced: string[];
  error?: string;
}

/** Apply an extractor reply to the store: append a normalized delta, keep tombstones. Pure. */
export function applyPatchToStore(store: BlackboardStore, replyText: string, turn: number): PatchOutcome {
  const parsed = parsePatch(replyText);
  if (typeof parsed === "string") return { store, applied: [], rejected: [], hardErrors: [parsed], coerced: [], error: parsed };
  const used = new Set(store.tombstones.filter((t) => t.key !== "goal").map((t) => `${t.key}:${t.id}`));
  const r = applyOps(store.materialized, parsed.ops, turn, used);
  const extra = { rejected: r.rejected, hardErrors: r.hardErrors, coerced: r.coerced };
  if (!r.applied.length) return { store, applied: [], ...extra };
  const next: BlackboardStore = {
    ...store,
    deltas: [...store.deltas, { turn, ops: r.applied }],
    tombstones: [...store.tombstones, ...r.tombstones],
    materialized: r.state,
  };
  return { store: next, applied: r.applied, ...extra };
}

/** Fold all deltas into a new frozen base snapshot. */
export function compact(store: BlackboardStore, turn: number): BlackboardStore {
  return {
    ...store,
    base_snapshot: clone(store.materialized),
    base_turn: turn,
    deltas: [],
    compaction_count: store.compaction_count + 1,
  };
}

// ---------------------------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------------------------

/** Artifacts whose full content goes into the current turn: named in the turn or in the last decision. */
export function referencedArtifacts(bb: Blackboard, text: string): BbArtifact[] {
  const lastDecision = [...bb.decisions].sort((a, b) => a.source_turn - b.source_turn || compareIds(a.id, b.id)).pop();
  const hay = `${text}\n${lastDecision?.text ?? ""}\n${lastDecision?.rationale ?? ""}`;
  return [...bb.artifacts].sort((a, b) => compareIds(a.id, b.id)).filter((a) => hay.includes(a.name));
}

/** Attachment key matching an artifact name/path: exact, case-insensitive, or same basename. */
export function matchAttachment(attachments: Record<string, string>, name: string): string | undefined {
  const keys = Object.keys(attachments);
  const base = (x: string) => x.split(/[\\/]/).pop()!.toLowerCase();
  return (
    keys.find((k) => k === name) ??
    keys.find((k) => k.toLowerCase() === name.toLowerCase()) ??
    keys.find((k) => base(k) === base(name))
  );
}

/** Artifacts bound verbatim to session attachments (excluding ones attached on the current turn). */
export function boundArtifacts(s: Session, bb: Blackboard, currentAttachments: string[] = []): { art: BbArtifact; key: string }[] {
  const out: { art: BbArtifact; key: string }[] = [];
  for (const art of [...bb.artifacts].sort((a, b) => compareIds(a.id, b.id))) {
    const key = matchAttachment(s.attachments, art.name);
    if (key !== undefined && !currentAttachments.includes(key)) out.push({ art, key });
  }
  return out;
}

export function renderBoundArtifacts(s: Session, bb: Blackboard, currentAttachments: string[] = []): string | null {
  const bound = boundArtifacts(s, bb, currentAttachments);
  if (!bound.length) return null;
  const blocks = bound.map(({ art, key }) => `[artifact: ${art.name} (${art.id}) · verbatim from attachment ${key}]\n${s.attachments[key]}`);
  return `[Shared state · artifacts (verbatim file contents)]\n${blocks.join("\n\n")}`;
}

export function currentTurnContent(s: Session, bb: Blackboard, text: string, attachments: string[]): string {
  const boundIds = new Set(boundArtifacts(s, bb, attachments).map((b) => b.art.id));
  const arts = referencedArtifacts(bb, text).filter((a) => !attachments.includes(a.name) && !boundIds.has(a.id));
  const blocks = arts.map((a) => `\n\n[artifact: ${a.name} (${a.id}, updated turn ${a.updated_turn})]\n${a.content}`);
  return withAttachments(s, text, attachments) + blocks.join("");
}

/** The ONLY prompt the Mode 2 responder sees. No transcript. */
export function buildMode2Messages(s: Session, store: BlackboardStore, text: string, attachments: string[]): ChatMessage[] {
  const bound = renderBoundArtifacts(s, store.materialized, attachments);
  return [
    { role: "system", content: MODE2_SYSTEM },
    { role: "user", content: renderBase(store) },
    ...store.deltas.map((d): ChatMessage => ({ role: "user", content: renderDelta(d) })),
    ...(bound ? [{ role: "user", content: bound } as ChatMessage] : []),
    { role: "user", content: currentTurnContent(s, store.materialized, text, attachments) },
  ];
}

export function buildExtractorMessages(bb: Blackboard, turn: number, userContent: string, reply: string): ChatMessage[] {
  return [
    { role: "system", content: `${EXTRACTOR_PROMPT}\n\n${EXTRACTOR_SCHEMA_NOTE}` },
    {
      role: "user",
      content:
        `CURRENT STATE (as of turn ${turn - 1}):\n${serializeBlackboard(bb, { forPrompt: true })}\n\n` +
        `USER TURN (turn ${turn}):\n${userContent}\n\n` +
        `ASSISTANT REPLY (turn ${turn}):\n${reply}`,
    },
  ];
}

// ---------------------------------------------------------------------------------------------
// Turn
// ---------------------------------------------------------------------------------------------

export async function runMode2Turn(
  s: Session,
  req: { text: string; slot: SlotName; attachments: string[] },
  onToken?: (t: string) => void,
): Promise<TurnResponse> {
  const cfg = loadConfig();
  if (cfg.defaults.blackboard_update !== "extractor")
    throw new HttpError(400, `blackboard_update "${cfg.defaults.blackboard_update}" is not implemented; use "extractor"`);
  if (!providerAvailable(cfg.slots.cheap.provider))
    throw new HttpError(409, `provider "${cfg.slots.cheap.provider}" (cheap, the extractor) is not configured`);
  const threshold = cfg.defaults.state_compact_delta_tokens;
  const turn = nextTurnNumber(s);
  const model = effectiveModel(cfg.slots[req.slot]);
  logModelSwitch(s, turn, model);
  logEvent({ session: s.id, event: "user_turn", turn, text: req.text, attachments: req.attachments });

  let store = s.blackboard ?? emptyStore();
  const stats = newStats();
  const messages = buildMode2Messages(s, store, req.text, req.attachments);
  const result = await callModel(s, turn, stats, {
    role: "responder",
    slot: req.slot,
    messages,
    onToken,
    extras: () => ({ state_snapshot: store.materialized }),
  });

  // Patch-only state update by the cheap extractor. A failed/garbled extraction never fails the turn.
  // Hard validation errors (unparseable reply, fixable rejected ops) trigger ONE retry with the exact errors.
  let outcome: PatchOutcome | undefined;
  let retried = false;
  let lastExtractorText = "";
  const exMessages = buildExtractorMessages(store.materialized, turn, withAttachments(s, req.text, req.attachments), result.text);
  const extract = async (messages: ChatMessage[]): Promise<PatchOutcome> => {
    let o: PatchOutcome | undefined;
    try {
      await callModel(s, turn, stats, {
        role: "extractor",
        slot: "cheap",
        messages,
        response_format: { type: "json_object" },
        json_schema: EXTRACTOR_JSON_SCHEMA,
        temperature: 0,
        extras: (r) => {
          lastExtractorText = r.text;
          o = applyPatchToStore(store, r.text, turn);
          return { state_after: o.store.materialized };
        },
      });
    } catch (e) {
      o = { store, applied: [], rejected: [], hardErrors: [], coerced: [], error: `extractor call failed: ${(e as Error).message}` };
    }
    return o!;
  };
  outcome = await extract(exMessages);
  if (outcome.hardErrors.length && !outcome.error?.startsWith("extractor call failed")) {
    retried = true;
    const prev = outcome;
    const retry = await extract([
      ...exMessages,
      { role: "assistant", content: lastExtractorText },
      {
        role: "user",
        content: `Your JSON patch had validation errors:\n${prev.hardErrors.map((e) => `- ${e}`).join("\n")}\nReturn a corrected JSON patch (the complete { "ops": [...] } object) fixing these errors. JSON only.`,
      },
    ]);
    // Keep whichever attempt left fewer hard errors (ties favour the retry).
    if (retry.hardErrors.length <= prev.hardErrors.length && !retry.error?.startsWith("extractor call failed")) outcome = retry;
    else outcome = prev;
  }
  // Auto-ensure an artifact record for every file attached this turn so later turns bind it verbatim.
  for (const name of req.attachments) {
    const bb = outcome.store.materialized;
    if (bb.artifacts.some((a) => matchAttachment({ [name]: "" }, a.name) !== undefined)) continue;
    const ens: PatchOutcome = applyPatchToStore(
      outcome.store,
      JSON.stringify({ ops: [{ op: "add", key: "artifacts", value: { name, content: s.attachments[name] ?? "" }, source_turn: turn }] }),
      turn,
    );
    if (!ens.applied.length) continue;
    const merged: StateDelta[] =
      outcome.applied.length > 0 && ens.store.deltas.length >= 2
        ? [...ens.store.deltas.slice(0, -2), { turn, ops: [...outcome.applied, ...ens.applied] }]
        : ens.store.deltas;
    outcome = { ...outcome, store: { ...ens.store, deltas: merged }, applied: [...outcome.applied, ...ens.applied] };
  }
  store = outcome!.store;
  const dTokens = deltaTokens(store.deltas);
  logEvent({
    session: s.id,
    event: "state_patch",
    turn,
    mode: 2,
    ops: outcome!.applied,
    ...(outcome!.rejected.length ? { rejected: outcome!.rejected } : {}),
    ...(outcome!.error ? { error: outcome!.error } : {}),
    ...(outcome!.coerced.length ? { coerced: outcome!.coerced } : {}),
    ...(retried ? { retried: true } : {}),
    delta_tokens: dTokens,
    deltas: store.deltas.length,
  });
  if (dTokens > threshold) {
    const folded = store.deltas.length;
    store = compact(store, turn);
    logEvent({
      session: s.id,
      event: "state_compact",
      turn,
      mode: 2,
      compaction_count: store.compaction_count,
      folded_deltas: folded,
      folded_delta_tokens: dTokens,
      threshold_tokens: threshold,
      base_tokens: estTokens(renderBase(store)),
    });
  }

  s.transcript.push({ index: s.transcript.length + 1, role: "user", text: req.text, attachments: req.attachments.length ? req.attachments : undefined });
  const reply = { index: s.transcript.length + 1, role: "assistant" as const, model, slot: req.slot, text: result.text };
  s.transcript.push(reply);
  s.blackboard = store;
  saveSession(s);

  const summary = turnSummary(s, turn, req.slot, stats, result.usage.cached_input_tokens);
  logEvent(summary);
  return { turn, reply, summary: { ts: new Date().toISOString(), ...summary }, blackboard: store };
}
