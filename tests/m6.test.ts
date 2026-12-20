import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  M6ReplaySummary, PromotedFact, ProvenanceHit, ScopeEpisodeResponse, ScopeIndexCard, ScopeMessage, ScopeQueryResponse, ScopeRecord, ScopesIndexResponse,
} from "../shared/types.js";

const dir = mkdtempSync(join(tmpdir(), "mmcl-m6-"));
process.env.SESSIONS_DIR = join(dir, "sessions");
process.env.REPLAYS_DIR = join(dir, "replays");
process.env.MMCL_FORCE_MOCK = "1";
delete process.env.SCOPES_DIR;
delete process.env.SCOPES_PERSIST;
const { app } = await import("../server/app.js");
const scopes = await import("../server/scopes.js");
const { runScenarioF, readM6Summary, QUERIES, gradeRecall, validCitations, concatenateTranscripts, fixtureStats, readOnlyGuardPasses } = await import("../server/eval-m6.js");
const { SCENARIO_F_SCOPES } = await import("../server/m6-fixture.js");
const { HttpError } = await import("../server/common.js");
const { getProvider } = await import("../server/providers/index.js");
const { SCOPE_AUTHORITY_WEIGHT } = await import("../shared/types.js");
after(() => rmSync(dir, { recursive: true, force: true }));

let store: InstanceType<typeof scopes.ScopeStore>;
beforeEach(() => {
  store = new scopes.ScopeStore();
  scopes.resetScopeStore(store);
});

const post = (path: string, body: unknown) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const msg = (episode_id: string, content: string, role: ScopeMessage["role"] = "assistant", timestamp = "2026-12-19T10:00:00Z") => ({ episode_id, role, content, timestamp });
function seed(id: string, status: ScopeRecord["status"], messages: ReturnType<typeof msg>[], title = id): void {
  store.putScope({ id, title, status, summary: "", messages, promoted_facts: [], updatedAt: "2026-12-19T10:00:00Z" });
}
const expectHttp = (fn: () => unknown, status: number) =>
  assert.throws(fn, (e: unknown) => e instanceof HttpError && e.status === status);

// ---------------------------------------------------------------------------------------------
test("authority weights follow the glossary order", () => {
  assert.deepEqual(SCOPE_AUTHORITY_WEIGHT, { decided: 4, active: 3, exploratory: 2, archived: 1 });
});

test("normalizeScopeId: scope:<slug> normalization; scope:* and bad slugs are not concrete ids", () => {
  assert.equal(scopes.normalizeScopeId("main"), "scope:main");
  assert.equal(scopes.normalizeScopeId("scope:Backend-Decision"), "scope:backend-decision");
  assert.equal(scopes.normalizeScopeId(" scope:a_b-1 "), "scope:a_b-1");
  for (const bad of ["", "*", "scope:*", "scope:", "-x", "a b", "a/b", "x".repeat(65), 5, undefined]) expectHttp(() => scopes.normalizeScopeId(bad), 400);
  assert.ok(scopes.isVirtualScopeId("*") && scopes.isVirtualScopeId("scope:*") && !scopes.isVirtualScopeId("scope:main"));
  expectHttp(() => scopes.concreteWriteTarget("scope:*"), 405);
});

// ---- scope creation ----
test("POST /api/scopes creates a concrete scope; duplicates 409; bad status 400", async () => {
  const r = await post("/api/scopes", { id: "backend-decision", title: "Backend decision", status: "decided", summary: "Hono on Node 22" });
  assert.equal(r.status, 201);
  const rec = (await r.json()) as ScopeRecord;
  assert.equal(rec.id, "scope:backend-decision");
  assert.equal(rec.status, "decided");
  assert.deepEqual(rec.messages, []);
  assert.equal((await post("/api/scopes", { id: "scope:backend-decision" })).status, 409);
  assert.equal((await post("/api/scopes", { id: "x", status: "bogus" })).status, 400);
  assert.equal((await post("/api/scopes", {})).status, 400);
  const d = (await (await post("/api/scopes", { id: "plain" })).json()) as ScopeRecord;
  assert.equal(d.status, "active", "default status");
  assert.equal(d.title, "plain");
});

test("creating scope:* is rejected with 400 and the exact message", async () => {
  for (const id of ["*", "scope:*"]) {
    const r = await post("/api/scopes", { id });
    assert.equal(r.status, 400);
    assert.equal(((await r.json()) as { error: string }).error, "scope:* is a read-only virtual view and cannot be created");
  }
  assert.equal(store.all().length, 0);
});

// ---- write-local ----
test("appending writes only to the target concrete scope; episode ids and timestamps are kept", async () => {
  await post("/api/scopes", { id: "a" });
  await post("/api/scopes", { id: "b" });
  const r = await post("/api/scopes/a/messages", { episode_id: "ep-7", role: "user", content: "hello a", timestamp: "2026-12-19T01:02:03Z" });
  assert.equal(r.status, 201);
  assert.deepEqual(await r.json(), { episode_id: "ep-7", role: "user", content: "hello a", timestamp: "2026-12-19T01:02:03Z" });
  const auto = (await (await post("/api/scopes/scope:a/messages", { role: "assistant", content: "auto episode" })).json()) as ScopeMessage;
  assert.equal(auto.episode_id, "ep-2", "next episode number");
  assert.ok(!Number.isNaN(Date.parse(auto.timestamp)));
  assert.equal(store.getScope("a").messages.length, 2);
  assert.equal(store.getScope("b").messages.length, 0, "sibling scope untouched");
  assert.equal(store.index().scopes.find((c) => c.id === "scope:a")!.summary, "hello a", "summary index card derived from the first message");
  assert.equal((await post("/api/scopes/missing/messages", { role: "user", content: "x" })).status, 404);
  assert.equal((await post("/api/scopes/a/messages", { role: "robot", content: "x" })).status, 400);
  assert.equal((await post("/api/scopes/a/messages", { role: "user", content: "  " })).status, 400);
  assert.equal((await post("/api/scopes/a/messages", { role: "user", content: "x", episode_id: "bad id!" })).status, 400);
  assert.equal((await post("/api/scopes/a/messages", { role: "user", content: "x", timestamp: "yesterday" })).status, 400);
});

test("scope:* is read-only: append and promote are rejected with 405 (every spelling)", async () => {
  await post("/api/scopes", { id: "a" });
  const msgOnly = "scope:* is a read-only virtual view; writes must target a concrete scope:<id>";
  for (const id of ["*", "scope:*", "scope%3A*", "SCOPE:*"]) {
    const a = await post(`/api/scopes/${id}/messages`, { role: "user", content: "nope" });
    assert.equal(a.status, 405, `append ${id}`);
    assert.equal(((await a.json()) as { error: string }).error, msgOnly);
    const p = await post(`/api/scopes/${id}/promote`, { text: "nope" });
    assert.equal(p.status, 405, `promote ${id}`);
    assert.equal(((await p.json()) as { error: string }).error, msgOnly);
  }
  assert.equal((await app.request("/api/scopes/scope:*", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "decided" }) })).status, 405);
  assert.equal(store.getScope("a").messages.length, 0);
  const idx = (await (await app.request("/api/scopes")).json()) as ScopesIndexResponse;
  assert.deepEqual(idx.scopes.map((s) => s.id), ["scope:a"], "no virtual scope materialized");
  assert.equal(idx.charter.length, 0);
});

test("readOnlyGuardPasses: store-level create/append/promote on scope:* all rejected", () => {
  assert.equal(readOnlyGuardPasses(), true);
  expectHttp(() => store.createScope({ id: "scope:*" }), 400);
  expectHttp(() => store.appendMessage("scope:*", { role: "user", content: "x" }), 405);
  expectHttp(() => store.promote("*", { text: "x" }), 405);
});

// ---- promote ----
test("promote is explicit: it lands in the scope, the Charter (decision/fact) or the Registry (artifact)", async () => {
  await post("/api/scopes", { id: "a" });
  await post("/api/scopes/a/messages", { episode_id: "ep-1", role: "assistant", content: "We decided on Hono." });
  const before = (await (await app.request("/api/scopes")).json()) as ScopesIndexResponse;
  assert.equal(before.charter.length, 0, "nothing is global until promoted");
  const d = (await (await post("/api/scopes/a/promote", { text: "Server stack is Hono on Node 22", kind: "decision", episode_id: "ep-1" })).json()) as PromotedFact;
  assert.equal(d.kind, "decision");
  assert.equal(d.source_scope_id, "scope:a");
  assert.equal(d.episode_id, "ep-1");
  const f = (await (await post("/api/scopes/scope:a/promote", { text: "Dev server binds loopback only" })).json()) as PromotedFact;
  assert.equal(f.kind, "fact", "default kind");
  const art = (await (await post("/api/scopes/a/promote", { text: "https://example.com/spec", kind: "artifact" })).json()) as PromotedFact;
  const idx = (await (await app.request("/api/scopes")).json()) as ScopesIndexResponse;
  assert.deepEqual(idx.charter.map((x) => x.id), [d.id, f.id]);
  assert.deepEqual(idx.registry.map((x) => x.id), [art.id]);
  assert.equal(idx.scopes[0]!.promoted_count, 3);
  assert.equal(store.getScope("a").promoted_facts.length, 3);
  // Idempotent on identical text+kind.
  const again = (await (await post("/api/scopes/a/promote", { text: "Dev server binds loopback only" })).json()) as PromotedFact;
  assert.equal(again.id, f.id);
  assert.equal(store.index().charter.length, 2);
  // Validation.
  assert.equal((await post("/api/scopes/a/promote", { text: "" })).status, 400);
  assert.equal((await post("/api/scopes/a/promote", { text: "x", kind: "rumor" })).status, 400);
  assert.equal((await post("/api/scopes/a/promote", { text: "x", episode_id: "ep-99" })).status, 404);
  assert.equal((await post("/api/scopes/missing/promote", { text: "x" })).status, 404);
});

// ---- index + drill-down ----
test("GET /api/scopes returns compact index cards (never transcripts); episode drill-down is verbatim", async () => {
  const long = "VERBATIM_MARKER " + "x".repeat(500);
  seed("scope:a", "active", [msg("ep-1", "question", "user"), msg("ep-1", long), msg("ep-2", "other episode")]);
  const idx = (await (await app.request("/api/scopes")).json()) as ScopesIndexResponse;
  assert.deepEqual(Object.keys(idx.scopes[0]!).sort(), ["id", "message_count", "promoted_count", "status", "summary", "title", "updatedAt"]);
  assert.equal((idx.scopes[0] as ScopeIndexCard).message_count, 3);
  assert.ok(!JSON.stringify(idx).includes("VERBATIM_MARKER"));
  const ep = (await (await app.request("/api/scopes/scope:a/episodes/ep-1")).json()) as ScopeEpisodeResponse;
  assert.equal(ep.scope_id, "scope:a");
  assert.deepEqual(ep.messages.map((m) => m.content), ["question", long], "all messages of that episode, byte for byte");
  assert.equal((await app.request("/api/scopes/a/episodes/ep-1")).status, 200, "bare slug accepted");
  assert.equal((await app.request("/api/scopes/scope:a/episodes/nope")).status, 404);
  assert.equal((await app.request("/api/scopes/missing/episodes/ep-1")).status, 404);
  for (const id of ["*", "scope:*", "scope%3A*"]) assert.equal((await app.request(`/api/scopes/${id}/episodes/ep-1`)).status, 400, id);
});

// ---- query ----
test("query validation: question, target, mode, topK, callerScopeId; unknown scope 404", async () => {
  seed("scope:a", "active", [msg("ep-1", "alpha beta")]);
  assert.equal((await post("/api/scopes/query", { target: "scope:a" })).status, 400);
  assert.equal((await post("/api/scopes/query", { question: "alpha" })).status, 400);
  assert.equal((await post("/api/scopes/query", { target: "scope:a", question: "alpha", mode: "wild" })).status, 400);
  assert.equal((await post("/api/scopes/query", { target: "scope:a", question: "alpha", topK: 0 })).status, 400);
  assert.equal((await post("/api/scopes/query", { target: "scope:a", question: "alpha", callerScopeId: "scope:*" })).status, 400);
  assert.equal((await post("/api/scopes/query", { target: "scope:nope", question: "alpha" })).status, 404);
  assert.equal((await post("/api/scopes/query", { target: "scope:a", question: "alpha", callerScopeId: "scope:main" })).status, 200);
});

test("query a concrete scope: read_only_view=false, only that scope's episodes, verbatim mode costs 0 tokens", async () => {
  seed("scope:a", "active", [msg("ep-1", "The deploy window is Tuesday at noon."), msg("ep-2", "Unrelated lunch plans.")]);
  seed("scope:b", "decided", [msg("ep-1", "The deploy window is Friday at dawn.")]);
  const v = (await (await post("/api/scopes/query", { target: "a", question: "When is the deploy window?", mode: "verbatim" })).json()) as ScopeQueryResponse;
  assert.equal(v.target, "scope:a");
  assert.equal(v.read_only_view, false);
  assert.deepEqual(v.hits.map((h) => h.scope_id), ["scope:a"]);
  assert.equal(v.hits[0]!.episode_id, "ep-1");
  assert.ok(v.answer.includes("Tuesday at noon") && v.answer.includes("[scope:a / ep-1]"));
  assert.deepEqual([v.metrics.tokens_in, v.metrics.tokens_out, v.metrics.cost_usd], [0, 0, 0]);
  assert.equal(v.metrics.scopes_total, 2);
  assert.deepEqual(v.conflicts, []);
  const c = (await (await post("/api/scopes/query", { target: "scope:a", question: "When is the deploy window?" })).json()) as ScopeQueryResponse;
  assert.ok(c.answer.includes("Tuesday") && !c.answer.includes("Friday"));
  assert.ok(c.metrics.tokens_in > 0 && c.metrics.tokens_out > 0, "cheap synthesis reports (estimated) tokens");
});

test("scope:* query: read-only virtual view with Provenance Envelope on every hit; never writes", async () => {
  seed("scope:a", "active", [msg("ep-1", "The retry budget is three attempts with jittered backoff.", "assistant", "2026-12-19T09:00:00Z")], "Retries");
  seed("scope:b", "active", [msg("ep-4", "Nothing about that here, only lunch plans.")]);
  const before = JSON.stringify(store.index());
  const r = (await (await post("/api/scopes/query", { target: "scope:*", question: "What is the retry budget?", callerScopeId: "scope:b" })).json()) as ScopeQueryResponse;
  assert.equal(r.target, "scope:*");
  assert.equal(r.read_only_view, true);
  assert.equal(r.hits.length, 1);
  const h: ProvenanceHit = r.hits[0]!;
  assert.deepEqual(Object.keys(h).sort(), ["episode_id", "excerpt", "relevance", "scope_id", "scope_title", "status", "timestamp"]);
  assert.equal(h.scope_id, "scope:a");
  assert.equal(h.scope_title, "Retries");
  assert.equal(h.status, "active");
  assert.equal(h.episode_id, "ep-1");
  assert.equal(h.timestamp, "2026-12-19T09:00:00Z");
  assert.ok(h.relevance > 0 && h.excerpt.includes("three attempts"));
  assert.ok(r.answer.includes("[scope:a / ep-1]"));
  assert.equal(r.metrics.scopes_total, 2);
  assert.equal(r.metrics.scopes_matched, 1);
  assert.equal(JSON.stringify(store.index()), before, "queries never modify any scope");
  // The envelope's ids drill down to the verbatim episode.
  const ep = (await (await app.request(`/api/scopes/${h.scope_id}/episodes/${h.episode_id}`)).json()) as ScopeEpisodeResponse;
  assert.ok(ep.messages[0]!.content.includes("jittered backoff"));
  // No matches -> empty, grounded answer.
  const none = (await (await post("/api/scopes/query", { target: "scope:*", question: "zebra quantum" })).json()) as ScopeQueryResponse;
  assert.deepEqual(none.hits, []);
  assert.match(none.answer, /No matching episodes/);
});

test("authority weighting: the same text ranks decided > active > exploratory > archived", () => {
  const text = "The telemetry exporter batches spans every ten seconds.";
  for (const [id, st] of [["archived-x", "archived"], ["exploratory-x", "exploratory"], ["active-x", "active"], ["decided-x", "decided"]] as const)
    seed(`scope:${id}`, st, [msg("ep-1", text)]);
  const hits = scopes.retrieve(store.all(), "telemetry exporter batches spans", { topK: 10 });
  assert.deepEqual(hits.map((h) => h.status), ["decided", "active", "exploratory", "archived"]);
  const ratio = hits[0]!.relevance / hits[3]!.relevance;
  assert.ok(Math.abs(ratio - 4) < 0.01, `decided/archived = 4 (got ${ratio})`);
});

test("BM25: rarer matching terms and exact technical identifiers outrank common words", () => {
  seed("scope:a", "active", [
    msg("ep-1", "We talked about the server and the plan and the team for a while."),
    msg("ep-2", "The worker logs exit_code=0 even when nothing ran."),
    msg("ep-3", "The server plan was discussed again with the team."),
  ]);
  const hits = scopes.retrieve(store.all(), "Why does exit_code=0 show up for the server?", { topK: 3 });
  assert.equal(hits[0]!.episode_id, "ep-2");
  assert.deepEqual(scopes.tokenize("the SHA-256 pre-filter, exit_code=0 and $0 filters"), ["sha-256", "sha", "256", "pre-filter", "pre", "filter", "exit_code", "exit", "code", "0", "$0", "filter"]);
});

test("conflict detection: decided vs exploratory/archived on overlapping topic with differing recommendations", async () => {
  seed("scope:dec", "decided", [msg("ep-1", "We decided to use Hono as the HTTP server framework for the local testbench.")]);
  seed("scope:exp", "exploratory", [msg("ep-1", "Maybe Effect could be the HTTP server framework for the local testbench someday.")]);
  seed("scope:arc", "archived", [msg("ep-1", "Draft: Redis could be the HTTP server framework cache for the local testbench.")]);
  seed("scope:act", "active", [msg("ep-1", "Active note: the HTTP server framework for the local testbench needs Docs.")]);
  const r = (await (await post("/api/scopes/query", { target: "scope:*", question: "Which HTTP server framework for the local testbench?" })).json()) as ScopeQueryResponse;
  const pairs = r.conflicts.map((c) => `${c.decided_scope_id}>${c.conflicting_scope_id}`).sort();
  assert.deepEqual(pairs, ["scope:dec>scope:arc", "scope:dec>scope:exp"], "active scopes never conflict; non-decided ones do");
  const exp = r.conflicts.find((c) => c.conflicting_scope_id === "scope:exp")!;
  assert.match(exp.note, /authoritative/);
  assert.match(exp.note, /non-binding/);
  assert.match(r.conflicts.find((c) => c.conflicting_scope_id === "scope:arc")!.note, /superseded/);
  assert.match(r.answer, /Conflicts:/);
  assert.ok(r.answer.indexOf("Decided (authoritative)") < r.answer.indexOf("Exploratory (non-binding)"), "answer is ordered by authority");
  // Unrelated topics do not conflict.
  const clean = (await (await post("/api/scopes/query", { target: "scope:*", question: "Which Redis cache?" })).json()) as ScopeQueryResponse;
  assert.deepEqual(clean.conflicts, []);
});

test("scope:* retrieval is per-scope capped and topK-bounded (never a full transcript dump)", async () => {
  const many = Array.from({ length: 12 }, (_, i) => msg(`ep-${i + 1}`, `Billing note ${i}: the invoice export runs nightly.`));
  seed("scope:a", "active", many);
  seed("scope:b", "active", [msg("ep-1", "The invoice export also feeds the ledger.")]);
  const r = (await (await post("/api/scopes/query", { target: "scope:*", question: "invoice export", topK: 50 })).json()) as ScopeQueryResponse;
  assert.ok(r.hits.length <= 4, `capped (got ${r.hits.length})`);
  assert.ok(r.hits.filter((h) => h.scope_id === "scope:a").length <= 3);
  assert.ok(r.hits.some((h) => h.scope_id === "scope:b"));
  assert.ok(r.hits.every((h) => h.excerpt.length <= 360));
});

// ---- cheap-slot synthesis ----
test("cheap-slot synthesis: used when the provider answers; deterministic fallback when it fails", async () => {
  seed("scope:a", "decided", [msg("ep-1", "We decided to use Hono for the testbench server.")]);
  const saved = {
    force: process.env.MMCL_FORCE_MOCK, key: process.env.OPENCODE_API_KEY, ov: process.env.MMCL_SLOT_OVERRIDES,
  };
  delete process.env.MMCL_FORCE_MOCK;
  process.env.OPENCODE_API_KEY = "test-key";
  process.env.MMCL_SLOT_OVERRIDES = JSON.stringify({ cheap: { provider: "opencode-go", model: "glm-5.3-flash" } });
  const provider = getProvider("opencode-go");
  const orig = provider.chat;
  const prompts: string[] = [];
  try {
    provider.chat = async (req) => {
      prompts.push(req.messages.map((m) => m.content).join("\n"));
      return { text: "Hono. [scope:a / ep-1]", tool_calls: [], usage: { input_tokens: 111, cached_input_tokens: 0, output_tokens: 7, cost_usd: 0.0004, cache_reported: false }, latency_ms: 12, ttft_ms: 5, raw_request: {}, raw_response: {} };
    };
    const ok = (await (await post("/api/scopes/query", { target: "scope:*", question: "Which server framework?" })).json()) as ScopeQueryResponse;
    assert.equal(ok.answer, "Hono. [scope:a / ep-1]");
    assert.deepEqual([ok.metrics.tokens_in, ok.metrics.tokens_out, ok.metrics.cost_usd, ok.metrics.latency_ms], [111, 7, 0.0004, 12]);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!, /CANDIDATE EXCERPTS/);
    assert.match(prompts[0]!, /status=decided/);
    provider.chat = async () => {
      throw new Error("boom");
    };
    const fb = (await (await post("/api/scopes/query", { target: "scope:*", question: "Which server framework?" })).json()) as ScopeQueryResponse;
    assert.match(fb.answer, /Decided \(authoritative\)/);
    assert.ok(fb.answer.includes("[scope:a / ep-1]"));
    // Verbatim never calls the model.
    let called = false;
    provider.chat = async () => {
      called = true;
      throw new Error("must not be called");
    };
    const vb = (await (await post("/api/scopes/query", { target: "scope:*", question: "Which server framework?", mode: "verbatim" })).json()) as ScopeQueryResponse;
    assert.equal(called, false);
    assert.equal(vb.metrics.tokens_in, 0);
  } finally {
    provider.chat = orig;
    for (const [k, v] of [["MMCL_FORCE_MOCK", saved.force], ["OPENCODE_API_KEY", saved.key], ["MMCL_SLOT_OVERRIDES", saved.ov]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// ---- persistence ----
test("optional JSON persistence round-trips scopes, messages, Charter and Registry", () => {
  const pdir = join(dir, "persist");
  const a = new scopes.ScopeStore(pdir);
  a.createScope({ id: "p", title: "Persisted", status: "decided" });
  a.appendMessage("p", { episode_id: "ep-1", role: "user", content: "remember this" });
  a.promote("p", { text: "Remember this globally", kind: "decision", episode_id: "ep-1" });
  const b = new scopes.ScopeStore(pdir);
  assert.equal(b.getScope("scope:p").messages[0]!.content, "remember this");
  assert.equal(b.index().charter[0]!.text, "Remember this globally");
  assert.equal(b.promote("p", { text: "Another", kind: "fact" }).id, "pf_2", "promotion ids continue after reload");
});

// ---- Scenario F ----
test("Scenario F fixture: six generic scopes with the specified statuses/timestamps and ~12k-20k tokens", () => {
  assert.deepEqual(
    SCENARIO_F_SCOPES.map((s) => [s.id, s.status]),
    [["scope:main", "active"], ["scope:backend-decision", "decided"], ["scope:effect-spike", "exploratory"], ["scope:maka-teardown", "active"], ["scope:monitor-incident", "active"], ["scope:old-cache-draft", "archived"]],
  );
  const first = (id: string) => SCENARIO_F_SCOPES.find((s) => s.id === id)!.messages[0]!.timestamp;
  assert.equal(first("scope:backend-decision"), "2026-12-18T10:00:00.000Z");
  assert.equal(first("scope:effect-spike"), "2026-12-19T16:30:00.000Z");
  assert.equal(first("scope:maka-teardown"), "2026-12-19T11:00:00.000Z");
  assert.equal(first("scope:monitor-incident"), "2026-12-19T14:15:00.000Z");
  assert.equal(first("scope:old-cache-draft"), "2026-12-15T09:00:00.000Z");
  const f = fixtureStats(SCENARIO_F_SCOPES);
  assert.ok(f.approx_tokens >= 12_000 && f.approx_tokens <= 20_000, `approx_tokens ${f.approx_tokens}`);
  assert.equal(f.scopes, 6);
});

test("Scenario F grading helpers", () => {
  assert.deepEqual(gradeRecall("We use Hono. It is exploratory.", QUERIES[0]!), { hit: 2, total: 3 });
  assert.deepEqual(validCitations("[scope:backend-decision / ep-2] [scope:backend-decision / ep-99] [scope:nope / ep-1]", SCENARIO_F_SCOPES).map((c) => c.episode_id), ["ep-2"]);
  const all = concatenateTranscripts(SCENARIO_F_SCOPES);
  for (const s of SCENARIO_F_SCOPES) assert.ok(all.includes(`## ${s.id} (${s.status})`));
});

test("Scenario F mock eval: M6 passes recall/provenance 100%, authority + read-only guard, and beats Control on input tokens", async () => {
  assert.equal((await app.request("/api/replays/m6")).status, 404, "no run yet");
  const outDir = join(dir, "replays-F");
  const s = await runScenarioF({ provider: "mock", outDir });
  assert.equal(s.scenario, "F");
  assert.equal(s.mock, true);
  assert.equal(s.queries.length, 5);
  assert.deepEqual(s.queries.map((q) => q.id), ["Q1", "Q2", "Q3", "Q4", "Q5"]);
  assert.equal(s.metrics.recall_accuracy, 100);
  assert.equal(s.metrics.provenance_accuracy, 100);
  assert.equal(s.metrics.authority_conflict_pass, true);
  assert.equal(s.metrics.read_only_guard_pass, true);
  for (const q of s.queries) {
    assert.equal(q.m6.recall_hits, q.m6.recall_total, `${q.id} recall`);
    assert.ok(q.m6_hits.length > 0 && q.m6_hits.every((h) => h.scope_id && h.episode_id && h.timestamp && h.excerpt));
  }
  const q1 = s.queries[0]!;
  assert.ok(q1.m6_conflicts.some((c) => c.decided_scope_id === "scope:backend-decision" && c.conflicting_scope_id === "scope:effect-spike"));
  assert.ok(q1.m6.answer.indexOf("Hono") < q1.m6.answer.indexOf("Exploratory"));
  const q4 = s.queries[3]!;
  assert.match(q4.m6.answer, /Archived \(superseded/);
  assert.doesNotMatch(q4.m6.answer, /recommend(ed)? (using |deploying )?redis/i);
  assert.equal(s.control.calls, 5);
  assert.equal(s.m6.calls, 5);
  assert.ok(s.control.tokens_in > 12_000 * 5 * 0.9, "control re-sends every transcript on every query");
  assert.ok(s.m6.tokens_in < s.control.tokens_in * 0.2);
  assert.ok(s.comparison.tokens_in_delta_pct! < -80);
  assert.ok(s.comparison.cost_delta_pct! < 0);
  assert.deepEqual(Object.keys(s.models).sort(), ["cheap", "main", "specialist"]);
  // Written to disk and readable back.
  assert.equal(existsSync(join(outDir, "scenario-F-latest.json")), true);
  assert.equal(readM6Summary(outDir)!.metrics.recall_accuracy, 100);
  assert.equal(readM6Summary(join(dir, "nowhere")), null);
});

test("GET /api/replays/m6 serves scenario-F-latest.json (registered before /api/replays/:scenario)", async () => {
  await runScenarioF({ provider: "mock" }); // default out dir = REPLAYS_DIR (tmp)
  const r = await app.request("/api/replays/m6");
  assert.equal(r.status, 200);
  const body = (await r.json()) as M6ReplaySummary;
  assert.equal(body.scenario, "F");
  assert.equal(body.metrics.provenance_accuracy, 100);
  assert.equal(readFileSync(join(process.env.REPLAYS_DIR!, "scenario-F-latest.json"), "utf8").includes('"scenario": "F"'), true);
});

test("runScenarioF rejects bad provider / slot specs with 400", async () => {
  await assert.rejects(runScenarioF({ provider: "nope" as never }), (e: unknown) => e instanceof HttpError && e.status === 400);
  await assert.rejects(runScenarioF({ provider: "mock", slots: { cheap: "garbage" } }), (e: unknown) => e instanceof HttpError && e.status === 400);
});

test("M6 files contain no private project names", () => {
  const banned = ["shr" + "incs"];
  for (const f of ["server/scopes.ts", "server/m6-fixture.ts", "server/eval-m6.ts", "tests/m6.test.ts", "docs/M6_SPEC.md"]) {
    const text = readFileSync(join(import.meta.dirname, "..", f), "utf8").toLowerCase();
    for (const b of banned) assert.ok(!text.includes(b), `${f} mentions a banned name`);
  }
});
