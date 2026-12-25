// M6 Scoped Contexts: concrete scopes (scope:<id>) + the 100% read-only virtual view scope:*.
//   - Write-local: appends / promotions only ever target one concrete scope. scope:* is never writable.
//   - Out-of-context by default: queries retrieve compact, provenance-tagged excerpts (BM25 x authority weight);
//     full transcripts are never concatenated into a prompt. Verbatim drill-down is a separate read.
//   - Cheap-slot synthesis with a deterministic fallback (mock provider, unavailable provider or a failed call).
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT, loadConfig, providerAvailable } from "./config.js";
import { HttpError, estTokens } from "./common.js";
import { getProvider } from "./providers/index.js";
import { REFERENCE_RATES } from "./replay.js";
import { SCOPE_AUTHORITY_WEIGHT } from "../shared/types.js";
import type {
  PromotedFact, ProvenanceHit, ScopeConflict, ScopeEpisodeResponse, ScopeIndexCard, ScopeMessage, ScopeQueryRequest,
  ScopeQueryResponse, ScopeRecord, ScopeStatus, ScopesIndexResponse, SlotName,
} from "../shared/types.js";

export const VIRTUAL_SCOPE_ID = "scope:*";
export const SCOPE_STATUSES: ScopeStatus[] = ["decided", "active", "exploratory", "archived"];
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const EPISODE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const READ_ONLY_MSG = "scope:* is a read-only virtual view; writes must target a concrete scope:<id>";
const CREATE_MSG = "scope:* is a read-only virtual view and cannot be created";

export const isVirtualScopeId = (raw: unknown): boolean => typeof raw === "string" && (raw.trim() === "*" || raw.trim().toLowerCase() === VIRTUAL_SCOPE_ID);

/** "main" | "scope:main" -> "scope:main". Throws 400 for anything that is not a valid slug (incl. scope:*). */
export function normalizeScopeId(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new HttpError(400, "scope id (string) is required");
  const t = raw.trim();
  const slug = /^scope:/i.test(t) ? t.slice(6) : t;
  if (!SLUG_RE.test(slug)) throw new HttpError(400, `bad scope id "${t.slice(0, 80)}" (expected scope:<slug>, slug matches ${SLUG_RE.source})`);
  return `scope:${slug.toLowerCase()}`;
}

/**
 * Slugs that cannot name a scope. Scopes persist as <slug>.json next to workspace.json (Charter + Registry), so a
 * scope called "workspace" would be overwritten by that file on every save.
 */
export const RESERVED_SCOPE_SLUGS: readonly string[] = ["workspace"];
function notReserved(id: string): string {
  if (RESERVED_SCOPE_SLUGS.includes(id.slice(6))) throw new HttpError(400, `scope id "${id}" is reserved; choose another id`);
  return id;
}

/** Concrete id for a write: scope:* is rejected with 405 (never a write target). */
export function concreteWriteTarget(raw: unknown): string {
  if (isVirtualScopeId(raw)) throw new HttpError(405, READ_ONLY_MSG);
  return normalizeScopeId(raw);
}

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};
const card = (r: ScopeRecord): ScopeIndexCard => ({
  id: r.id, title: r.title, status: r.status, summary: r.summary,
  message_count: r.messages.length, promoted_count: r.promoted_facts.length, updatedAt: r.updatedAt,
});
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

// ---------------------------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------------------------

interface WorkspaceFile {
  charter: PromotedFact[];
  registry: PromotedFact[];
}

export class ScopeStore {
  private scopes = new Map<string, ScopeRecord>();
  private charter: PromotedFact[] = [];
  private registry: PromotedFact[] = [];
  private promoSeq = 0;

  /** `dir`: optional JSON persistence (one file per scope + workspace.json). In-memory when omitted. */
  constructor(private dir?: string) {
    if (dir && existsSync(dir)) this.load(dir);
  }

  private load(dir: string): void {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const j = JSON.parse(readFileSync(resolve(dir, f), "utf8")) as unknown;
        if (f === "workspace.json") {
          const w = j as WorkspaceFile;
          this.charter = w.charter ?? [];
          this.registry = w.registry ?? [];
        } else if (j && typeof j === "object" && typeof (j as ScopeRecord).id === "string") this.scopes.set((j as ScopeRecord).id, j as ScopeRecord);
      } catch {
        /* skip unreadable files */
      }
    }
    this.promoSeq = [...this.charter, ...this.registry, ...[...this.scopes.values()].flatMap((s) => s.promoted_facts)].reduce(
      (n, p) => Math.max(n, Number(/^pf_(\d+)$/.exec(p.id)?.[1] ?? 0)), 0,
    );
  }

  private persist(rec?: ScopeRecord): void {
    if (!this.dir) return;
    mkdirSync(this.dir, { recursive: true });
    if (rec) writeFileSync(resolve(this.dir, `${rec.id.slice(6)}.json`), JSON.stringify(rec, null, 2));
    writeFileSync(resolve(this.dir, "workspace.json"), JSON.stringify({ charter: this.charter, registry: this.registry } satisfies WorkspaceFile, null, 2));
  }

  /** Seed/import a full record verbatim (fixtures, loaders). Not exposed over HTTP. */
  putScope(rec: ScopeRecord): ScopeRecord {
    const r = clone(rec);
    r.id = notReserved(normalizeScopeId(r.id));
    this.scopes.set(r.id, r);
    this.persist(r);
    return r;
  }

  createScope(input: { id: unknown; title?: unknown; status?: unknown; summary?: unknown }): ScopeRecord {
    if (isVirtualScopeId(input.id)) throw new HttpError(400, CREATE_MSG);
    const id = notReserved(normalizeScopeId(input.id));
    if (this.scopes.has(id)) throw new HttpError(409, `${id} already exists`);
    const status = this.parseStatus(input.status, "active");
    if (input.title !== undefined && typeof input.title !== "string") throw new HttpError(400, "title must be a string");
    if (input.summary !== undefined && typeof input.summary !== "string") throw new HttpError(400, "summary must be a string");
    const rec: ScopeRecord = {
      id, title: clip(input.title?.trim() || id.slice(6), 120), status, summary: clip(input.summary ?? "", 200),
      messages: [], promoted_facts: [], updatedAt: new Date().toISOString(),
    };
    this.scopes.set(id, rec);
    this.persist(rec);
    return clone(rec);
  }

  private parseStatus(v: unknown, fallback: ScopeStatus): ScopeStatus {
    if (v === undefined) return fallback;
    if (!SCOPE_STATUSES.includes(v as ScopeStatus)) throw new HttpError(400, `status must be one of ${SCOPE_STATUSES.join(", ")}`);
    return v as ScopeStatus;
  }

  /** Concrete scope or 404. Callers must have rejected scope:* already (use concreteWriteTarget / read guards). */
  private need(raw: unknown): ScopeRecord {
    const id = normalizeScopeId(raw);
    const r = this.scopes.get(id);
    if (!r) throw new HttpError(404, `${id} not found`);
    return r;
  }

  getScope(raw: unknown): ScopeRecord {
    return clone(this.need(raw));
  }
  hasScope(raw: string): boolean {
    return this.scopes.has(normalizeScopeId(raw));
  }
  /** Live records (read-only use inside retrieval; do not mutate). */
  all(): ScopeRecord[] {
    return [...this.scopes.values()];
  }

  updateScope(raw: unknown, patch: { title?: unknown; status?: unknown; summary?: unknown }): ScopeRecord {
    const id = concreteWriteTarget(raw);
    const r = this.need(id);
    if (patch.title !== undefined) {
      if (typeof patch.title !== "string" || !patch.title.trim()) throw new HttpError(400, "title must be a non-empty string");
      r.title = clip(patch.title, 120);
    }
    if (patch.summary !== undefined) {
      if (typeof patch.summary !== "string") throw new HttpError(400, "summary must be a string");
      r.summary = clip(patch.summary, 200);
    }
    if (patch.status !== undefined) r.status = this.parseStatus(patch.status, r.status);
    r.updatedAt = new Date().toISOString();
    this.persist(r);
    return clone(r);
  }

  /** Write-local: append to exactly one concrete scope. */
  appendMessage(raw: unknown, m: { episode_id?: unknown; role?: unknown; content?: unknown; timestamp?: unknown }): ScopeMessage {
    const r = this.need(concreteWriteTarget(raw));
    if (m.role !== "user" && m.role !== "assistant" && m.role !== "system") throw new HttpError(400, "role must be user, assistant or system");
    if (typeof m.content !== "string" || !m.content.trim()) throw new HttpError(400, "content (non-empty string) is required");
    if (m.content.length > 200_000) throw new HttpError(400, "content too large (max 200000 chars)");
    let episode_id: string;
    if (m.episode_id === undefined) {
      const n = new Set(r.messages.map((x) => x.episode_id)).size;
      episode_id = `ep-${n + 1}`;
    } else if (typeof m.episode_id === "string" && EPISODE_RE.test(m.episode_id)) episode_id = m.episode_id;
    else throw new HttpError(400, `bad episode_id (expected ${EPISODE_RE.source})`);
    let timestamp = new Date().toISOString();
    if (m.timestamp !== undefined) {
      if (typeof m.timestamp !== "string" || Number.isNaN(Date.parse(m.timestamp))) throw new HttpError(400, "timestamp must be an ISO-8601 string");
      timestamp = m.timestamp;
    }
    const msg: ScopeMessage = { episode_id, role: m.role, content: m.content, timestamp };
    r.messages.push(msg);
    if (!r.summary) r.summary = clip(m.content, 100);
    r.updatedAt = new Date().toISOString();
    this.persist(r);
    return { ...msg };
  }

  /** Explicit promotion of a fact/decision/artifact from one concrete scope into the Charter / Artifact Registry. */
  promote(raw: unknown, p: { text?: unknown; kind?: unknown; episode_id?: unknown }): PromotedFact {
    const r = this.need(concreteWriteTarget(raw));
    if (typeof p.text !== "string" || !p.text.trim()) throw new HttpError(400, "text (non-empty string) is required");
    const text = p.text.trim();
    if (text.length > 2000) throw new HttpError(400, "text too long (max 2000 chars)");
    const kind = p.kind === undefined ? "fact" : p.kind;
    if (kind !== "decision" && kind !== "fact" && kind !== "artifact") throw new HttpError(400, "kind must be decision, fact or artifact");
    let episode_id: string | undefined;
    if (p.episode_id !== undefined) {
      if (typeof p.episode_id !== "string" || !r.messages.some((x) => x.episode_id === p.episode_id)) throw new HttpError(404, `episode ${String(p.episode_id)} not found in ${r.id}`);
      episode_id = p.episode_id;
    }
    const dup = r.promoted_facts.find((f) => f.text === text && f.kind === kind);
    if (dup) return { ...dup };
    const fact: PromotedFact = {
      id: `pf_${++this.promoSeq}`, text, kind, source_scope_id: r.id, ...(episode_id ? { episode_id } : {}), promoted_at: new Date().toISOString(),
    };
    r.promoted_facts.push(fact);
    (kind === "artifact" ? this.registry : this.charter).push(fact);
    r.updatedAt = new Date().toISOString();
    this.persist(r);
    return { ...fact };
  }

  /** Compact index cards + Charter + Registry (never transcripts). */
  index(): ScopesIndexResponse {
    return {
      scopes: this.all().map(card).sort((a, b) => a.id.localeCompare(b.id)),
      charter: clone(this.charter),
      registry: clone(this.registry),
    };
  }

  /** Verbatim drill-down: every message of one episode in one concrete scope. */
  episode(raw: unknown, episodeId: string): ScopeEpisodeResponse {
    if (isVirtualScopeId(raw)) throw new HttpError(400, "scope:* is a virtual view; drill down into a concrete scope:<id>");
    const r = this.need(raw);
    const messages = r.messages.filter((m) => m.episode_id === episodeId).map((m) => ({ ...m }));
    if (!messages.length) throw new HttpError(404, `episode ${episodeId} not found in ${r.id}`);
    return { scope_id: r.id, episode_id: episodeId, messages };
  }
}

let defaultStore: ScopeStore | null = null;
/** Process-wide store. In-memory unless SCOPES_DIR is set (or SCOPES_PERSIST=1 -> data/scopes/). */
export function getScopeStore(): ScopeStore {
  if (!defaultStore) {
    const dir = process.env.SCOPES_DIR ?? (process.env.SCOPES_PERSIST === "1" ? resolve(ROOT, "data", "scopes") : undefined);
    defaultStore = new ScopeStore(dir);
  }
  return defaultStore;
}
export function resetScopeStore(store: ScopeStore | null = null): void {
  defaultStore = store;
}

// ---------------------------------------------------------------------------------------------
// Deterministic retrieval: BM25 over episodes x scope authority weight
// ---------------------------------------------------------------------------------------------

const STOP = new Set(
  ("a an and are as at be been but by can could did do does for from had has have how i if in into is it its of on or our should so than that the their them then there these they this to " +
    "us was we were what when where which who why will with would you your about after before also just more most not only other over some such very all any each both few many much own same too " +
    "need tell give show list explain describe summarize summarise please").split(" "),
);

/** Lowercased technical tokens: identifiers (exit_code), numbers, $0, sha-256, plus their underscore/dash parts; light plural stemming. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  const stem = (w: string) => (w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
  for (const raw of text.toLowerCase().match(/[$a-z0-9][$a-z0-9_.-]*/g) ?? []) {
    const w = raw.replace(/[.-]+$/, "");
    if (!w) continue;
    const parts = w.split(/[_.-]+/).filter(Boolean);
    const whole = stem(w);
    if (!STOP.has(whole) && (w.length > 1 || /[0-9$]/.test(w))) out.push(whole);
    if (parts.length > 1) for (const p of parts) if (!STOP.has(p) && (p.length > 2 || /\d/.test(p))) out.push(stem(p));
  }
  return out;
}

/** Query terms that should weigh more: identifiers, numbers, $-amounts and proper nouns typed mid-sentence. */
function technicalTerms(question: string): Set<string> {
  const terms = new Set<string>();
  const words = question.split(/\s+/);
  words.forEach((w, i) => {
    const clean = w.replace(/^[^\w$]+|[^\w$]+$/g, "");
    if (!clean) return;
    const tech = /[_$.-]/.test(clean) || /\d/.test(clean) || (i > 0 && /^[A-Z][A-Za-z0-9]{2,}$/.test(clean)) || /^[A-Z]{2,}$/.test(clean);
    if (tech) for (const t of tokenize(clean)) terms.add(t);
  });
  return terms;
}

interface EpisodeDoc {
  scope: ScopeRecord;
  episode_id: string;
  messages: ScopeMessage[];
  tokens: string[];
  tf: Map<string, number>;
}

function episodeDocs(scopes: ScopeRecord[]): EpisodeDoc[] {
  const docs: EpisodeDoc[] = [];
  for (const scope of scopes) {
    const byEp = new Map<string, ScopeMessage[]>();
    for (const m of scope.messages) (byEp.get(m.episode_id) ?? byEp.set(m.episode_id, []).get(m.episode_id)!).push(m);
    for (const [episode_id, messages] of byEp) {
      const tokens = tokenize(messages.map((m) => m.content).join("\n"));
      const tf = new Map<string, number>();
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      docs.push({ scope, episode_id, messages, tokens, tf });
    }
  }
  return docs;
}

const K1 = 1.5;
const B = 0.75;
const TECH_BOOST = 1.5;

interface Scored {
  doc: EpisodeDoc;
  bm25: number;
  score: number;
  matched: string[];
}

/** BM25 (IDF over the whole corpus) with exact-technical-term boost, multiplied by the scope authority weight. */
export function scoreEpisodes(scopes: ScopeRecord[], question: string): Scored[] {
  const docs = episodeDocs(scopes);
  if (!docs.length) return [];
  const q = [...new Set(tokenize(question))];
  const tech = technicalTerms(question);
  const avg = docs.reduce((n, d) => n + d.tokens.length, 0) / docs.length || 1;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const out: Scored[] = [];
  for (const doc of docs) {
    let bm25 = 0;
    const matched: string[] = [];
    for (const t of q) {
      const f = doc.tf.get(t);
      if (!f) continue;
      const n = df.get(t) ?? 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      bm25 += idf * ((f * (K1 + 1)) / (f + K1 * (1 - B + (B * doc.tokens.length) / avg))) * (tech.has(t) ? TECH_BOOST : 1);
      matched.push(t);
    }
    if (bm25 > 0) out.push({ doc, bm25, score: bm25 * SCOPE_AUTHORITY_WEIGHT[doc.scope.status], matched });
  }
  return out.sort((a, b) => b.score - a.score || a.doc.scope.id.localeCompare(b.doc.scope.id) || a.doc.episode_id.localeCompare(b.doc.episode_id));
}

/** Best message of an episode + a ≤`max`-char window of its best sentences (what the caller sees; never the transcript). */
function excerptFor(doc: EpisodeDoc, queryTokens: Set<string>, max = 360): { excerpt: string; timestamp: string } {
  let best: { m: ScopeMessage; n: number } | null = null;
  for (const m of doc.messages) {
    // Assistant messages carry the answers/facts, so they win ties and near-ties against the question that prompted them.
    const n = new Set(tokenize(m.content).filter((t) => queryTokens.has(t))).size + (m.role === "assistant" ? 0.75 : 0);
    if (!best || n > best.n) best = { m, n };
  }
  const m = best!.m;
  const sentences = m.content.replace(/\s+/g, " ").split(/(?<=[.!?])\s+/).filter(Boolean);
  // Window: contiguous sentences (<= max chars) covering the most distinct query tokens; earliest wins ties.
  let text = sentences[0] ?? m.content;
  let bestCover = -1;
  for (let i = 0; i < sentences.length; i++) {
    let w = sentences[i]!;
    for (let j = i + 1; j < sentences.length && w.length + sentences[j]!.length + 1 <= max; j++) w += ` ${sentences[j]}`;
    const cover = new Set(tokenize(w).filter((t) => queryTokens.has(t))).size;
    if (cover > bestCover) {
      bestCover = cover;
      text = w;
    }
  }
  return { excerpt: clip(text, max), timestamp: m.timestamp };
}

export interface RetrieveOptions {
  topK: number;
  /** Max episodes per scope in the result (keeps scope:* diverse). */
  perScopeCap?: number;
}

export function retrieve(scopes: ScopeRecord[], question: string, opts: RetrieveOptions): ProvenanceHit[] {
  const scored = scoreEpisodes(scopes, question);
  const q = new Set(tokenize(question));
  const per = new Map<string, number>();
  const picked: Scored[] = [];
  for (const s of scored) {
    if (picked.length >= opts.topK) break;
    const n = per.get(s.doc.scope.id) ?? 0;
    if (opts.perScopeCap !== undefined && n >= opts.perScopeCap) continue;
    per.set(s.doc.scope.id, n + 1);
    picked.push(s);
  }
  return picked.map((s): ProvenanceHit => {
    const e = excerptFor(s.doc, q);
    return {
      scope_id: s.doc.scope.id, scope_title: s.doc.scope.title, status: s.doc.scope.status, episode_id: s.doc.episode_id,
      timestamp: e.timestamp, excerpt: e.excerpt, relevance: Math.round(s.score * 1000) / 1000,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Authority conflicts
// ---------------------------------------------------------------------------------------------

/** Mid-sentence proper nouns / identifiers in a text (the "recommendation keywords": Hono, Effect, Redis, ...). */
function distinctiveTerms(text: string): Set<string> {
  const out = new Set<string>();
  const words = text.split(/\s+/);
  words.forEach((w, i) => {
    const clean = w.replace(/^[^\w$@]+|[^\w$@]+$/g, "");
    if (clean.length < 3 || i === 0 || /[.!?:]$/.test(words[i - 1]!)) return;
    if (/^[A-Z][A-Za-z0-9]{2,}$/.test(clean) && !STOP.has(clean.toLowerCase())) out.add(clean.toLowerCase());
  });
  return out;
}

/**
 * A `decided` scope and an `exploratory`/`archived` scope both matched on overlapping topic tokens (>= 3 shared query tokens)
 * but each side names recommendations (distinctive terms) the other does not: record a structured conflict.
 */
export function detectConflicts(hits: ProvenanceHit[], question: string): ScopeConflict[] {
  const q = new Set(tokenize(question));
  const byScope = new Map<string, { status: ScopeStatus; text: string; tokens: Set<string> }>();
  for (const h of hits) {
    const cur = byScope.get(h.scope_id) ?? { status: h.status, text: "", tokens: new Set<string>() };
    cur.text += ` ${h.excerpt}`;
    for (const t of tokenize(h.excerpt)) if (q.has(t)) cur.tokens.add(t);
    byScope.set(h.scope_id, cur);
  }
  const out: ScopeConflict[] = [];
  for (const [did, d] of byScope) {
    if (d.status !== "decided") continue;
    for (const [lid, l] of byScope) {
      if (l.status !== "exploratory" && l.status !== "archived") continue;
      const shared = [...d.tokens].filter((t) => l.tokens.has(t));
      if (shared.length < 3) continue;
      const dt = distinctiveTerms(d.text);
      const lt = distinctiveTerms(l.text);
      const dOnly = [...dt].filter((t) => !lt.has(t));
      const lOnly = [...lt].filter((t) => !dt.has(t));
      if (!dOnly.length || !lOnly.length) continue;
      out.push({
        decided_scope_id: did,
        conflicting_scope_id: lid,
        note:
          `${did} (decided) favours ${dOnly.slice(0, 3).join(", ")}; ${lid} (${l.status}) points to ${lOnly.slice(0, 3).join(", ")}. ` +
          (l.status === "exploratory"
            ? "Treat the decided scope as authoritative; the exploratory scope is non-binding brainstorming."
            : "Treat the decided scope as authoritative; the archived scope is a superseded draft and must not be recommended."),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Synthesis (cheap slot) + deterministic fallback
// ---------------------------------------------------------------------------------------------

export const SCOPE_SYNTH_SYSTEM = `You answer questions using ONLY the CANDIDATE EXCERPTS below, each tagged [scope:<id> / <episode_id>] with its authority status (SCOPE_QUERY).
Authority: "decided" is authoritative and settled; "active" is current work; "exploratory" is non-binding brainstorming and must be flagged as such; ignore "archived" drafts unless explicitly asked for historical drafts (if they appear, say they are archived/superseded and not the active architecture).
If CONFLICTS are listed, the decided scope wins; say so explicitly. Cite every fact as [scope:<id> / <episode_id>]. Never invent facts. Be concise (a short paragraph or a few bullets).`;

const STATUS_LABEL: Record<ScopeStatus, string> = {
  decided: "Decided (authoritative)",
  active: "Active",
  exploratory: "Exploratory (non-binding)",
  archived: "Archived (superseded, not the active architecture)",
};
const cite = (h: Pick<ProvenanceHit, "scope_id" | "episode_id">) => `[${h.scope_id} / ${h.episode_id}]`;

export function buildSynthPrompt(question: string, hits: ProvenanceHit[], conflicts: ScopeConflict[]): string {
  const ex = hits.map((h) => `${cite(h)} status=${h.status} ts=${h.timestamp}\n${h.excerpt}`).join("\n\n");
  const cf = conflicts.length ? `CONFLICTS (decided scope is authoritative):\n${conflicts.map((c) => `- ${c.note}`).join("\n")}\n\n` : "";
  return `${cf}CANDIDATE EXCERPTS:\n${ex || "(none)"}\n\nQUESTION: ${question}`;
}

/** Grounded answer built only from the hits, ordered by authority, with conflict flags and exact citations. */
export function fallbackAnswer(question: string, hits: ProvenanceHit[], conflicts: ScopeConflict[], readOnlyView: boolean): string {
  if (!hits.length) return `No matching episodes found for: ${question}`;
  const order = SCOPE_STATUSES;
  const lines: string[] = [];
  for (const st of order) {
    const hs = hits.filter((h) => h.status === st);
    if (!hs.length) continue;
    lines.push(`${STATUS_LABEL[st]}:`);
    for (const h of hs) lines.push(`- ${h.excerpt} ${cite(h)}`);
  }
  if (readOnlyView && conflicts.length) {
    lines.push("Conflicts:");
    for (const c of conflicts) lines.push(`- ${c.note} [${c.decided_scope_id} vs ${c.conflicting_scope_id}]`);
  }
  if (hits.some((h) => h.status === "archived")) lines.push("Note: archived scopes are superseded drafts; do not treat them as the active architecture.");
  return lines.join("\n");
}

function estCost(slot: SlotName, tin: number, tout: number): number {
  const s = loadConfig().slots[slot];
  const ref = REFERENCE_RATES[slot];
  return ((tin * (s.price_in_per_m ?? ref.in)) + (tout * (s.price_out_per_m ?? ref.out))) / 1e6;
}
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Cheap-slot synthesis; deterministic fallback for the mock provider, an unavailable provider, or any failure. */
async function synthesize(question: string, hits: ProvenanceHit[], conflicts: ScopeConflict[], readOnlyView: boolean) {
  const prompt = buildSynthPrompt(question, hits, conflicts);
  const fallback = fallbackAnswer(question, hits, conflicts, readOnlyView);
  const slot = loadConfig().slots.cheap;
  const tin = estTokens(SCOPE_SYNTH_SYSTEM) + estTokens(prompt);
  if (slot.provider === "mock" || !providerAvailable(slot.provider) || !hits.length)
    return { answer: fallback, tokens_in: tin, tokens_out: estTokens(fallback), cost_usd: r6(estCost("cheap", tin, estTokens(fallback))), latency_ms: 0 };
  const t0 = Date.now();
  try {
    const model = slot.provider === "claude-cli" ? (slot.claude_model ?? slot.model) : slot.provider === "opencode-go" ? (slot.opencode_model ?? slot.model) : slot.provider === "openrouter" ? (slot.openrouter_model ?? slot.model) : slot.model;
    const r = await getProvider(slot.provider).chat({
      model, session_id: "scope-query", temperature: 0, max_tokens: 400,
      messages: [{ role: "system", content: SCOPE_SYNTH_SYSTEM }, { role: "user", content: prompt }],
    });
    const text = r.text.trim();
    if (!text) throw new Error("empty synthesis");
    const cost = r.usage.cost_usd ?? estCost("cheap", r.usage.input_tokens, r.usage.output_tokens);
    return { answer: text, tokens_in: r.usage.input_tokens, tokens_out: r.usage.output_tokens, cost_usd: r6(cost), latency_ms: r.latency_ms || Date.now() - t0 };
  } catch {
    return { answer: fallback, tokens_in: tin, tokens_out: estTokens(fallback), cost_usd: r6(estCost("cheap", tin, estTokens(fallback))), latency_ms: Date.now() - t0 };
  }
}

// ---------------------------------------------------------------------------------------------
// Query
// ---------------------------------------------------------------------------------------------

const DEFAULT_TOP_K = 8;
const MAX_TOP_K = 20;
const SCOPE_STAR_PER_SCOPE_CAP = 3;

/** Read-only query against one concrete scope or the scope:* virtual view. Never writes; never sends full transcripts. */
export async function queryScopes(store: ScopeStore, req: ScopeQueryRequest): Promise<ScopeQueryResponse> {
  const t0 = Date.now();
  if (!req || typeof req !== "object") throw new HttpError(400, "invalid JSON body");
  if (typeof req.question !== "string" || !req.question.trim()) throw new HttpError(400, "question (string) is required");
  if (req.target === undefined) throw new HttpError(400, "target (scope:<id> or scope:*) is required");
  if (req.mode !== undefined && req.mode !== "cheap" && req.mode !== "verbatim") throw new HttpError(400, 'mode must be "cheap" or "verbatim"');
  if (req.callerScopeId !== undefined) normalizeScopeId(req.callerScopeId); // validated only: reads never write the caller's scope
  let topK = DEFAULT_TOP_K;
  if (req.topK !== undefined) {
    if (!Number.isInteger(req.topK) || req.topK < 1) throw new HttpError(400, "topK must be a positive integer");
    topK = Math.min(req.topK, MAX_TOP_K);
  }
  const question = req.question.trim();
  const readOnlyView = isVirtualScopeId(req.target);
  const all = store.all();
  const scopes = readOnlyView ? all : [store.getScope(req.target)];
  const target = readOnlyView ? VIRTUAL_SCOPE_ID : scopes[0]!.id;
  const hits = retrieve(scopes, question, readOnlyView ? { topK, perScopeCap: SCOPE_STAR_PER_SCOPE_CAP } : { topK });
  const conflicts = readOnlyView ? detectConflicts(hits, question) : [];
  const metricsBase = { scopes_total: all.length, scopes_matched: new Set(hits.map((h) => h.scope_id)).size };

  if (req.mode === "verbatim") {
    const answer = hits.length ? hits.map((h) => `${cite(h)} (${h.status}, ${h.timestamp})\n${h.excerpt}`).join("\n\n") : `No matching episodes found for: ${question}`;
    return { target, read_only_view: readOnlyView, answer, conflicts, hits, metrics: { ...metricsBase, tokens_in: 0, tokens_out: 0, cost_usd: 0, latency_ms: Date.now() - t0 } };
  }
  const syn = await synthesize(question, hits, conflicts, readOnlyView);
  return {
    target, read_only_view: readOnlyView, answer: syn.answer, conflicts, hits,
    metrics: { ...metricsBase, tokens_in: syn.tokens_in, tokens_out: syn.tokens_out, cost_usd: syn.cost_usd, latency_ms: syn.latency_ms || Date.now() - t0 },
  };
}
