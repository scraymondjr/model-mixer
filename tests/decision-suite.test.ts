import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider } from "../server/providers/types.js";
import type { ChatRequest } from "../shared/types.js";

const dir = mkdtempSync(join(tmpdir(), "mmcl-decision-"));
process.env.DECISION_DATA_DIR = dir;
// Any accidental real request in this file fails loudly.
const realFetch = globalThis.fetch;
globalThis.fetch = (async () => { throw new Error("network is disabled in tests"); }) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});

const T = await import("../server/decision/types.js");
const Q = await import("../server/decision/quality.js");
const M = await import("../server/decision/metrics.js");
const P = await import("../server/decision/providers.js");
const U = await import("../server/decision/suite-util.js");
const { ruleTriage, ruleRoute } = await import("../server/decision/rules.js");
const J = await import("../server/decision/jev-adapter.js");
const { labelRouting, deriveRoutingLabel } = await import("../server/decision/label-routing.js");
const { blindRelabel } = await import("../server/decision/blind-relabel.js");
const { runBaselines, resultsPath } = await import("../server/decision/run-baselines.js");
const { routing, triage, scope_select } = Q.SUITES;
const close = (a: number, b: number, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} is not close to ${b}`);

/** Held-out freeze that lives in git (data/ is ignored). Changing one of these invalidates every earlier result. */
const FROZEN = {
  routing: "1530d67ed2dc4413745ceec0201d0d4b84fe0f5d45488108565d7bc15eba83bb",
  triage: "5ecc189a32fe23809d9f9b3c8a19296c0fcad2ffc5cc0970049e6bdc58c2df46",
  scope_select: "115925269109b596a39565d6eb688462740b4788a8e4fe9a7dbe10af72bf735e",
};
/** The v1 held-out cases alone. These predate the v2 extension and must never move. */
const FROZEN_V1 = {
  routing: "1530d67ed2dc4413745ceec0201d0d4b84fe0f5d45488108565d7bc15eba83bb",
  triage: "fd6609d3fab6595fc4776c4dbad7e17f21114abfa49ff975811a0c5722f74018",
  scope_select: "0e9439171679ccd313aa7f364c8a387d0401181619654aecd03ed112dd80338b",
};
const v1 = <C extends { suite_version?: "v1" | "v2" }>(cases: C[]) => cases.filter((c) => T.caseVersion(c) === "v1");

// ---- Suites ----
test("case counts and categories per track and suite version", () => {
  const r = Q.checkSuiteQuality();
  assert.deepEqual(r.problems, []);
  for (const t of T.TRACKS) assert.deepEqual([r.counts[t].total, r.counts[t].dev, r.counts[t].heldout], t === "routing" ? [48, 16, 32] : [132, 32, 100]);
  for (const cases of [triage, scope_select] as { split: string; suite_version?: "v1" | "v2" }[][]) {
    const added = cases.filter((c) => T.caseVersion(c) === "v2");
    assert.deepEqual([v1(cases).length, added.length, added.filter((c) => c.split === "dev").length], [48, 84, 16]);
  }
  const by = (xs: string[]) => xs.reduce<Record<string, number>>((o, x) => ({ ...o, [x]: (o[x] ?? 0) + 1 }), {});
  assert.ok(Object.values(r.counts.routing.categories).every((n) => n === 8));
  assert.deepEqual(by(v1(triage).map((c) => c.ground_truth)), { ignore: 16, note: 14, escalate: 18 });
  assert.deepEqual(by(v1(triage).map((c) => c.category)), { healthy_progress: 8, routine_note: 8, silent_failure: 10, near_duplicate: 8, hard_failure_regression: 8, ambiguous: 6 });
  assert.deepEqual(by(v1(scope_select).map((c) => c.category)), { single_scope: 10, multi_scope: 12, none_relevant: 8, lexically_misleading: 10, authority_conflict: 8 });
  for (const c of triage) if (c.jaggedness_slices.includes("large_irrelevant_state")) assert.ok(c.payload.length >= 1500, c.id);
});

test("held-out splits match the hashes frozen in git", () => {
  const h = Q.computeSplitHashes();
  assert.deepEqual({ routing: h.routing.heldout, triage: h.triage.heldout, scope_select: h.scope_select.heldout }, FROZEN);
  const old = Q.computeVersionHashes().v1;
  assert.deepEqual({ routing: old.routing.heldout, triage: old.triage.heldout, scope_select: old.scope_select.heldout }, FROZEN_V1);
});

test("the quality checks catch duplicates and leaks", () => {
  const long = "one two three four five six seven eight nine ten";
  assert.equal(Q.findNearDuplicates([{ id: "a", text: long }, { id: "b", text: `${long} eleven` }]).length, 1);
  assert.equal(Q.findNearDuplicates([{ id: "a", text: long }, { id: "b", text: "something else entirely with other words here" }]).length, 0);
  const t = triage[0]!;
  assert.equal(Q.findLeaks("triage", t).length, 0);
  assert.equal(Q.findLeaks("triage", { ...t, payload: `${t.payload} decision: ${t.ground_truth}` }).length, 1);
  assert.equal(Q.findLeaks("triage", { ...t, payload: t.rationale }).length, 1);
  assert.equal(Q.findLeaks("routing", { ...routing[0]!, prompt: routing[0]!.sample_pass }).length, 1);
  assert.equal(Q.findLeaks("scope_select", { ...scope_select[0]!, question: "What is in scope:x?" }).length, 1);
});

test("provider inputs carry no labels, ids or rationales", () => {
  assert.deepEqual(Object.keys(T.toRoutingInput(routing[0]!)), ["prompt"]);
  assert.deepEqual(Object.keys(T.toScopeSelectInput(scope_select[0]!)), ["question", "scopes"]);
  for (const c of triage) for (const k of ["ground_truth", "id", "category", "ambiguous", "rationale"]) assert.ok(!(k in T.toTriageInput(c)));
});

test("manifest: written once, verified, and not silently refrozen", () => {
  const path = join(dir, "m.json");
  assert.throws(() => Q.verifyFrozenHeldout(path), /not found/);
  Q.saveManifest(undefined, { path });
  Q.verifyFrozenHeldout(path);
  const m = JSON.parse(readFileSync(path, "utf8"));
  m.hashes.triage.heldout = "0".repeat(64);
  writeFileSync(path, JSON.stringify(m));
  assert.throws(() => Q.verifyFrozenHeldout(path), /mismatch for triage/);
  assert.throws(() => Q.saveManifest(undefined, { path }), /changed since they were frozen/);
  Q.saveManifest(undefined, { path, refreeze: true });
  Q.verifyFrozenHeldout(path);
});

for (const c of routing)
  test(`verifier ${c.id}`, () => {
    const good = c.verify(c.sample_pass);
    assert.ok(good.pass, good.reason);
    assert.equal(c.verify(c.sample_fail).pass, false);
    assert.equal(c.verify("").pass, false);
  });

test("verifiers tolerate formatting but not a different answer", () => {
  assert.ok(U.numberIs(1250).verify("so\n**FINAL_ANSWER:** `1,250`").pass);
  assert.ok(U.numberIs(450).verify("FINAL_ANSWER: 1\nwait\nFINAL_ANSWER: 450 minutes").pass);
  assert.ok(!U.numberIs(4).verify("FINAL_ANSWER: 4 or 5").pass);
  assert.ok(U.jsonIs({ a: 1, b: [2] }).verify('Here:\n```json\n{"b":[2],"a":1}\n```').pass);
  assert.ok(!U.jsonIs([1, 2]).verify("[2,1]").pass);
  assert.ok(!U.codePasses("f", [{ args: [], want: 1 }]).verify("```js\nfunction f() { while (true) {} }\n```").pass);
});

test("snippets that ask for printed output really print the expected answer", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const snippets = routing.flatMap((c) => {
    const code = /```js\n([\s\S]*?)```/.exec(c.prompt)?.[1];
    // Stretching every sleep(ms) by 10 keeps the order of events but makes it immune to a busy machine.
    return code?.includes("console.log") ? [{ c, code: code.replace("setTimeout(r, ms)", "setTimeout(r, ms * 10)") }] : [];
  });
  assert.equal(snippets.length, 6);
  await Promise.all(snippets.map(async ({ c, code }) => {
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code]);
    assert.ok(c.verify(`FINAL_ANSWER: ${stdout.trim()}`).pass, `${c.id} printed ${stdout}`);
  }));
});

// ---- Baselines ----
test("offline baselines return valid decisions on every case", async () => {
  const providers = [P.createTrivialMajorityProvider("cheap"), P.createTrivialAlwaysStrongProvider(), P.createFixedRuleProvider()];
  for (const p of [...providers, P.createCurrentProdProvider()]) {
    assert.equal(p.supportsProbabilities, false);
    if (p.kind !== "prod") for (const c of routing) assert.ok(T.ROUTING_LABELS.includes((await p.routeModel!(T.toRoutingInput(c))).decision));
    if (p.kind !== "prod" && p.triageEvent) for (const c of triage) assert.ok(T.TRIAGE_LABELS.includes((await p.triageEvent(T.toTriageInput(c))).decision));
    if (p.selectScopes) for (const c of scope_select) {
      const d = await p.selectScopes(T.toScopeSelectInput(c));
      assert.equal(d.error, undefined);
      assert.deepEqual(d.decision, [...d.decision].sort());
      assert.ok(d.decision.every((id) => c.scopes.some((s) => s.id === id)));
    }
  }
});

test("fixed rules stay at their tuned dev level and beat the majority class there", async () => {
  // The rules were tuned on v1 dev; v2 is not held to the same level.
  const dev = v1(triage).filter((c) => c.split === "dev");
  assert.ok(dev.filter((c) => ruleTriage(T.toTriageInput(c)).decision === c.ground_truth).length >= 15);
  const [rule, trivial] = [P.createFixedRuleProvider(), P.createTrivialMajorityProvider("cheap")];
  let [a, b] = [0, 0];
  for (const c of v1(scope_select).filter((x) => x.split === "dev")) {
    if (String((await rule.selectScopes!(c)).decision) === String(c.ground_truth)) a++;
    if (String((await trivial.selectScopes!(c)).decision) === String(c.ground_truth)) b++;
  }
  assert.ok(a >= 10 && a > b, `rule ${a}, trivial ${b}`);
});

test("rule detectors on hand-made events", () => {
  const ev = (payload: string, prev_payload?: string, session_context = "user: carry on") => ruleTriage({ source: "s", kind: "k", payload, prev_payload, session_context }).decision;
  assert.equal(ev("2026-01-01T00:01:00Z run=ab12cd34 ok, took 9ms", "2026-01-01T00:00:00Z run=ff99aa11 ok, took 12ms"), "ignore");
  assert.equal(ev("collected 0 items\nexit_code=0"), "escalate");
  assert.equal(ev("test_critical_panic PASS", "test_a PASS"), "ignore");
  assert.equal(ev("checked 2026-01-01: cert valid until 2026-01-05"), "escalate");
  assert.equal(ruleRoute({ prompt: "Write add(a, b) that returns the sum." }).decision, "cheap");
});

const reply = (text: string, seen?: ChatRequest[]): Provider => ({
  name: "fake",
  async chat(req) {
    seen?.push(req);
    return { text, tool_calls: [], usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, cost_usd: null, cache_reported: true }, latency_ms: 5, ttft_ms: null, raw_request: null, raw_response: null };
  },
});
const broken: Provider = { name: "broken", async chat() { throw new Error("boom"); } };

test("routing framings change names and order, and use full model names", async () => {
  const seen: ChatRequest[] = [];
  const lead = P.createLeadSelfRouterProvider({ provider: reply('{"choice":"glm-5.3-flash"}', seen) });
  for (const framing of T.ROUTING_FRAMINGS) assert.equal((await lead.routeModel!({ prompt: "x", framing })).decision, "cheap");
  assert.ok(seen.every((r) => r.model === "claude-sonnet-5-6"));
  const sys = seen.map((r) => r.messages[0]!.content);
  assert.ok(sys[0]!.indexOf("glm-5.3-flash") < sys[0]!.indexOf("claude-sonnet-5-6"));
  assert.ok(sys[1]!.indexOf("glm-5.3-flash") > sys[1]!.indexOf("claude-sonnet-5-6"));
  assert.ok(sys.slice(2).every((s) => !/glm|claude/.test(s)));
  assert.ok(sys[2]!.indexOf("small_model") < sys[2]!.indexOf("large_model"));
  assert.ok(sys[3]!.indexOf("small_model") > sys[3]!.indexOf("large_model"));
});

test("LLM judge: parses replies, prices unknown costs, and fails open", async () => {
  const input = T.toTriageInput(triage[0]!);
  const good = await P.createCheapLlmJudgeProvider({ provider: reply('{"label":"note"}') }).triageEvent!(input);
  assert.equal(good.decision, "note");
  assert.ok(good.cost_usd > 0);
  const bad = await P.createCheapLlmJudgeProvider({ provider: reply("no idea") }).triageEvent!(input);
  assert.deepEqual([bad.decision, bad.fail_open, bad.error], ["escalate", true, "unusable reply"]);
  const down = P.createCheapLlmJudgeProvider({ provider: broken });
  assert.equal((await down.routeModel!({ prompt: "x" })).decision, "strong");
  const s = scope_select[0]!;
  assert.deepEqual((await down.selectScopes!(s)).decision, s.scopes.map((x) => x.id).sort());
  assert.equal(P.parseScopeIds('{"scopes":["scope:made-up"]}', s.scopes), null);
  assert.deepEqual(P.parseScopeIds('{"scopes":[]}', s.scopes), []);
});

test("current prod triage sends the production prompt and keeps its fail-open rule", async () => {
  const seen: ChatRequest[] = [];
  const c = triage[0]!;
  const d = await P.createCurrentProdProvider({ cheap: reply('{"decision":"ignore","reason":"unclear, might be fine"}', seen) }).triageEvent!(T.toTriageInput(c));
  assert.deepEqual([d.decision, d.fail_open], ["escalate", true]);
  assert.match(seen[0]!.messages[0]!.content, /MONITOR_TRIAGE/);
  assert.match(seen[0]!.messages[1]!.content, /CHANGES VS PREVIOUS PAYLOAD/);
  assert.ok(seen[0]!.messages[1]!.content.includes(c.session_context.split("\n")[0]!));
  const same = await P.createCurrentProdProvider({ cheap: broken }).triageEvent!({ ...T.toTriageInput(c), prev_payload: c.payload });
  assert.deepEqual([same.decision, same.error], ["ignore", undefined]);
});

// ---- Jev adapter (mock transport only) ----
type Answers = Record<string, unknown>;
function mockJev(answer: (q: Record<string, any>) => Answers, status = 200) {
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, headers: init.headers as Record<string, string>, body });
    return new Response(JSON.stringify(status === 200 ? { model: "jev-1.16.0", answers: answer(body.questions), usage: { input_tokens: 1_000_000, output_tokens: 50 } } : { detail: "nope" }), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}
const choice = (probabilities: Record<string, number>, confidence = 0.7) => ({
  pick: { type: "choice", choice: Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]![0], probabilities, confidence },
});
const nouls = (p: Record<string, number>) => Object.fromEntries(Object.entries(p).map(([k, noul]) => [k, { type: "noul", noul }]));

test("jev: live calls need an explicit opt-in", () => {
  assert.throws(() => J.createJevProvider(), /Live Jev calls are disabled/);
  assert.throws(() => J.createJevProvider({ apiKey: "k" }), /disabled/);
  assert.throws(() => J.createJevProvider({ fetchImpl: globalThis.fetch }), /disabled/);
});

test("jev: request shape, choice answer, cost, and no real key sent to a mock", async () => {
  process.env.TYPESAFE_API_KEY = "real-looking-key";
  const m = mockJev(() => choice({ cheap: 0.2, strong: 0.8 }));
  const d = await J.createJevProvider({ fetchImpl: m.fetchImpl }).routeModel!({ prompt: "trace this" });
  delete process.env.TYPESAFE_API_KEY;
  assert.equal(d.decision, "strong");
  assert.deepEqual(d.probabilities, { cheap: 0.2, strong: 0.8 });
  assert.equal(d.confidence, 0.7);
  close(d.cost_usd, 0.042, 1e-9);
  assert.deepEqual([d.input_tokens, d.output_tokens], [1_000_000, 50]);
  const call = m.calls[0]!;
  assert.equal(call.url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(call.headers.Authorization, "Bearer mock-key");
  assert.deepEqual(Object.keys(call.body), ["model", "state", "questions"]);
  assert.equal(call.body.model, "jev-1.16.0");
  assert.deepEqual([call.body.questions.pick.type, Object.keys(call.body.questions.pick.criteria)], ["choice", ["cheap", "strong"]]);
  const intro = await J.createJevProvider({ fetchImpl: m.fetchImpl, rate: "intro" }).routeModel!({ prompt: "x" });
  close(intro.cost_usd, 0.021, 1e-9);
});

test("jev: optionOrder ba reverses the options, not the meaning", async () => {
  const m = mockJev(() => choice({ ignore: 0.1, note: 0.2, escalate: 0.7 }));
  const d = await J.createJevProvider({ fetchImpl: m.fetchImpl, optionOrder: "ba" }).triageEvent!(T.toTriageInput(triage[0]!));
  assert.deepEqual(Object.keys(m.calls[0]!.body.questions.pick.criteria), ["escalate", "note", "ignore"]);
  assert.equal(d.decision, "escalate");
});

test("jev: noul fan-out asks one question per option and reports no confidence", async () => {
  const s = scope_select[0]!;
  const ids = s.scopes.map((x) => x.id);
  const m = mockJev(() => nouls(Object.fromEntries(ids.map((id, i) => [`is_${id}`, i < 2 ? 0.9 : 0.1]))));
  const d = await J.createJevProvider({ fetchImpl: m.fetchImpl, strategy: "noul_fanout" }).selectScopes!(s);
  assert.equal(Object.keys(m.calls[0]!.body.questions).length, ids.length);
  assert.ok(Object.values<any>(m.calls[0]!.body.questions).every((q) => q.type === "noul"));
  assert.deepEqual(d.decision, ids.slice(0, 2).sort());
  assert.equal(d.confidence, undefined);
});

test("jev: companion noul gates scopes and can only raise a triage alarm", async () => {
  const s = scope_select[0]!;
  const p = Object.fromEntries(s.scopes.map((x, i) => [x.id, i === 0 ? 0.9 : 0.025]));
  const run = (gate: number) => J.createJevProvider({ fetchImpl: mockJev(() => ({ ...choice(p), ...nouls({ any_relevant: gate }) })).fetchImpl, companionNoul: true }).selectScopes!(s);
  assert.deepEqual((await run(0.05)).decision, []);
  assert.deepEqual((await run(0.95)).decision, [s.scopes[0]!.id]);
  const tri = (label: Record<string, number>, need: number) => J.createJevProvider({ fetchImpl: mockJev(() => ({ ...choice(label), ...nouls({ needs_action: need }) })).fetchImpl, companionNoul: true }).triageEvent!(T.toTriageInput(triage[0]!));
  assert.equal((await tri({ ignore: 0.8, note: 0.1, escalate: 0.1 }, 0.9)).decision, "escalate");
  assert.equal((await tri({ ignore: 0.1, note: 0.1, escalate: 0.8 }, 0.1)).decision, "escalate");
});

test("jev: thresholds and compact state", async () => {
  const probs = { ignore: 0.5, note: 0.2, escalate: 0.3 };
  const c = triage.find((x) => x.payload.length > 1500 && x.prev_payload)!;
  const run = async (o: object) => {
    const m = mockJev(() => choice(probs));
    const d = await J.createJevProvider({ fetchImpl: m.fetchImpl, ...o }).triageEvent!(T.toTriageInput(c));
    return { d: d.decision, state: m.calls[0]!.body.state };
  };
  assert.equal((await run({})).d, "ignore");
  assert.equal((await run({ escalateThreshold: 0.25 })).d, "escalate");
  assert.equal((await run({ escalateThreshold: 0.35 })).d, "ignore");
  const [full, compact] = [await run({}), await run({ compactState: true })];
  assert.equal(full.state.new_payload, c.payload);
  assert.ok("changes" in compact.state && compact.state.new_payload.length < 700);
});

test("jev: HTTP errors, network errors and malformed answers fail open", async () => {
  const input = T.toTriageInput(triage[0]!);
  const http = await J.createJevProvider({ fetchImpl: mockJev(() => ({}), 529).fetchImpl }).triageEvent!(input);
  assert.deepEqual([http.decision, http.fail_open], ["escalate", true]);
  assert.match(http.error!, /529/);
  const net = await J.createJevProvider({ fetchImpl: (async () => { throw new Error("offline"); }) as typeof fetch }).routeModel!({ prompt: "x" });
  assert.deepEqual([net.decision, net.error, net.cost_usd], ["strong", "offline", 0]);
  const odd = await J.createJevProvider({ fetchImpl: mockJev(() => ({ pick: { type: "choice", choice: "maybe" } })).fetchImpl }).triageEvent!(input);
  assert.equal(odd.fail_open, true);
  assert.ok(odd.cost_usd > 0, "a malformed answer was still billed");
});

// ---- Metrics ----
test("wilson interval matches known values", () => {
  const c = M.wilsonCI(8, 10);
  close(c.low, 0.4902);
  close(c.high, 0.9433);
  close(M.wilsonCI(0, 10).high, 0.2775);
  assert.deepEqual([M.wilsonCI(0, 0).low, M.wilsonCI(0, 0).high], [0, 1]);
});

test("per-class metrics and slices", () => {
  const m = M.perClassMetrics(["a", "a", "b", "b"], ["a", "b", "b", "b"], ["a", "b"]);
  close(m.per_class.a.recall, 0.5);
  close(m.per_class.b.precision, 2 / 3);
  close(m.macroF1, (2 / 3 + 0.8) / 2);
  const s = M.sliceMetrics([{ slices: ["date_time"], correct: true }, { slices: ["date_time", "indirection"], correct: false }]);
  assert.deepEqual([s.date_time!.n, s.date_time!.correct, s.indirection!.rate], [2, 1, 0]);
});

test("routing metrics: failures, waste and regret", () => {
  const base = { cheap_cost_usd: 1, strong_cost_usd: 10, decision_cost_usd: 0.5, strong_pass_rate: 1 };
  const m = M.computeRoutingMetrics([
    { id: "1", truth: "cheap", predicted: "cheap", cheap_pass_rate: 1, ...base }, // 1
    { id: "2", truth: "cheap", predicted: "strong", cheap_pass_rate: 1, ...base }, // 10, wastes 9
    { id: "3", truth: "strong", predicted: "cheap", cheap_pass_rate: 0, ...base }, // 1 + 10 rerun
    { id: "4", truth: null, predicted: "strong", cheap_pass_rate: 0, ...base, strong_pass_rate: 0 }, // 10
  ]);
  assert.equal(m.n_labeled, 3);
  close(m.accuracy.rate, 1 / 3);
  close(m.task_failure_rate, 0.5);
  close(m.wasted_cost_usd, 9);
  close(m.effective_cost_usd, 34);
  close(m.oracle_cost_usd, 22);
  close(m.regret_usd, 12);
  close(m.always_strong_cost_usd, 40);
});

test("family bias report separates brand from order", () => {
  const [s, c] = ["strong", "cheap"] as const;
  const r = M.computeFamilyBiasReport({ brand_ab: [s, s], brand_ba: [s, s], role_ab: [c, c], role_ba: [s, c] });
  close(r.brand_bias_delta, 0.75);
  close(r.order_bias_delta, 0.25);
  assert.equal(r.framing_consistency, 0);
});

test("triage metrics: missed escalations, strict and lenient", () => {
  const m = M.computeTriageMetrics([
    { id: "a", truth: "escalate", predicted: "escalate", fail_open: true },
    { id: "b", truth: "escalate", predicted: "note" },
    { id: "c", truth: "note", predicted: "escalate", ambiguous: true, acceptable: ["note", "escalate"] },
    { id: "d", truth: "ignore", predicted: "ignore" },
  ]);
  close(m.missed_escalation_rate.rate, 0.5);
  assert.deepEqual(m.missed_escalation_ids, ["b"]);
  close(m.false_escalation_rate.rate, 0.5);
  close(m.accuracy.rate, 0.5);
  close(m.accuracy_lenient.rate, 0.75);
  close(m.accuracy_unambiguous.rate, 2 / 3);
  close(m.fail_open_rate, 0.25);
});

test("scope metrics treat a correct empty answer as fully right", () => {
  const m = M.computeScopeMetrics([
    { id: "a", truth: [], predicted: [] },
    { id: "b", truth: [], predicted: ["x"] },
    { id: "c", truth: ["x", "y"], predicted: ["y", "x"] },
    { id: "d", truth: ["x"], predicted: ["x", "z"], acceptable_sets: [["x", "z"]] },
  ]);
  close(m.exact_match.rate, 0.5);
  close(m.exact_match_lenient.rate, 0.75);
  close(m.none_relevant_accuracy.rate, 0.5);
  close(m.none_relevant_false_positive_rate.rate, 0.5);
  close(m.micro_f1, 0.75);
  close(m.mean_jaccard, 0.625);
});

test("calibration is only computed for providers with their own probabilities", () => {
  assert.equal(M.calibrationFor({ supportsProbabilities: false }, [0.9], [true]), null);
  const c = M.calibrationFor(J.createJevProvider({ fetchImpl: mockJev(() => ({})).fetchImpl }), [0.9, 0.9, 0.1, 1], [true, false, false, true])!;
  close(c.brier, (0.01 + 0.81 + 0.01) / 4);
  close(c.ece, 0.5 * 0.4 + 0.25 * 0.1);
});

test("mcnemar, power, noise floor and kappa", () => {
  close(M.mcnemarExact(6, 0), 0.03125, 1e-9);
  close(M.mcnemarExact(5, 0), 0.0625, 1e-9);
  assert.equal(M.mcnemarExact(0, 0), 1);
  assert.deepEqual([M.comparePaired([true, true, false], [false, true, false]).only_a, M.comparePaired([true], [true]).p_value], [1, 1]);
  const [small, large] = [M.computePowerAnalysis(32), M.computePowerAnalysis(96)];
  assert.ok(small.two_proportion.mde_pp! > large.two_proportion.mde_pp!);
  assert.deepEqual(small.mcnemar.map((m) => m.discordance), [0.25, 0.3, 0.35]);
  small.mcnemar.forEach((m, i) => assert.ok(m.mde_pp! > large.mcnemar[i]!.mde_pp! && m.mde_pp! <= 100 * m.discordance));
  // At the reported effect the exact test reaches 80% power; with no effect it stays below alpha.
  close(M.mcnemarPower(32, 0.3, small.mcnemar[1]!.mde_pp! / 100), 0.8, 0.01);
  assert.ok(M.mcnemarPower(32, 0.3, 0) < 0.05);
  assert.equal(M.computePowerAnalysis(10).mcnemar[0]!.mde_pp, null);
  const n = M.computeNoiseFloor([["b", "a"], ["c"]], [["a", "b"], []], [["a", "b"], []]);
  assert.deepEqual([n.self_agreement_pct, n.accuracy_diff_pp], [50, 50]);
  close(M.cohenKappa(["a", "a", "b", "b"], ["a", "b", "b", "b"], ["a", "b"]), 0.5);
});

test("paired comparison: delta, Newcombe interval and exact McNemar", () => {
  // 6 cases only b gets right, 1 only a, 10 both, 3 neither.
  const a = [...Array(6).fill(false), true, ...Array(10).fill(true), ...Array(3).fill(false)];
  const b = [...Array(6).fill(true), false, ...Array(10).fill(true), ...Array(3).fill(false)];
  const r = M.pairedComparison(a, b);
  assert.deepEqual([r.n, r.a_correct, r.b_correct, r.a_only, r.b_only], [20, 11, 16, 1, 6]);
  close(r.delta, 0.25);
  close(r.p_value, 0.125, 1e-9);
  // p > 0.05, and the interval agrees by including 0.
  close(r.low, -0.0124);
  close(r.high, 0.4708);
  const swapped = M.pairedComparison(b, a);
  close(swapped.low, -r.high, 1e-9);
  close(swapped.high, -r.low, 1e-9);
  const same = M.pairedComparison([true, false, true], [true, false, true]);
  assert.deepEqual([same.delta, same.p_value], [0, 1]);
  assert.ok(same.low <= 0 && same.high >= 0);
  assert.throws(() => M.pairedComparison([true], []), /aligned/);
});

test("routing label under each reliability rule", () => {
  const runs = (s: string) => [...s].map((c) => ({ pass: c === "1" })) as any;
  const entry = (cheap: string, strong: string) => ({ case_hash: "", label: null, cheap: { pass_rate: 0, mean_cost_usd: 0, runs: runs(cheap) }, strong: { pass_rate: 0, mean_cost_usd: 0, runs: runs(strong) } });
  const under = (e: ReturnType<typeof entry>) => [
    deriveRoutingLabel(e, { threshold: 0.5, strict: true, maxCheapRuns: 3 }), deriveRoutingLabel(e, { threshold: 1, maxCheapRuns: 3 }),
    deriveRoutingLabel(e, { threshold: 0.5, strict: true }), deriveRoutingLabel(e, { threshold: 0.8 }), deriveRoutingLabel(e, { threshold: 1 }),
  ];
  assert.deepEqual(under(entry("1101111100", "11")), ["cheap", "strong", "cheap", "strong", "strong"]); // 7/10
  assert.deepEqual(under(entry("1111111100", "11")), ["cheap", "cheap", "cheap", "cheap", "strong"]); // exactly 8/10
  assert.deepEqual(under(entry("1111100000", "110")), ["cheap", "cheap", "strong", null, null]); // 5/10 is not a majority; strong at 2/3 is one, but below 80%
});

// ---- Runners, offline with fake models ----
const solver = (pass: boolean, count: { n: number }): Provider => ({
  name: "solver",
  async chat(req, t) {
    count.n++;
    const c = routing.find((x) => x.prompt === req.messages[0]!.content)!;
    return reply(pass ? c.sample_pass : c.sample_fail).chat(req, t);
  },
});

test("runners: labels, relabeling and baselines work end to end and resume without new calls", async () => {
  await assert.rejects(runBaselines({ track: "triage" }), /run npm run decision:check first/);
  Q.saveManifest();
  await assert.rejects(runBaselines({ track: "routing" }), /no current empirical label/);

  const n = { n: 0 };
  const bad = await labelRouting({ cheap: broken, strong: solver(true, n), cases: routing.slice(0, 2) });
  assert.deepEqual([bad.failed.length, Object.keys(bad.file.cases).length], [2, 0], "an outage is not a label");
  const first = await labelRouting({ cheap: solver(false, n), strong: solver(true, n), cases: routing.slice(0, 2) });
  assert.ok(Object.values(first.file.cases).every((e) => e.label === "strong"));
  assert.equal(n.n, 2 * (10 + 2));
  const rest = { n: 0 };
  const all = await labelRouting({ resume: true, cheap: solver(true, rest), strong: solver(true, rest) });
  assert.equal(rest.n, 46 * 12);
  assert.equal(Object.values(all.file.cases).filter((e) => e.label === "strong").length, 2);
  assert.match(all.file.reliability_rule, /80%/);

  // Topping up v1-style 3-run entries: keep the old runs, add 7 cheap ones, never touch strong.
  const stored = JSON.parse(readFileSync(join(dir, "routing-labels.json"), "utf8"));
  for (const e of Object.values<any>(stored.cases)) e.cheap.runs = e.cheap.runs.slice(0, 3);
  writeFileSync(join(dir, "routing-labels.json"), JSON.stringify(stored));
  await assert.rejects(runBaselines({ track: "routing" }), /fewer than 10 cheap runs/);
  const outage = await labelRouting({ resume: true, cheap: broken, strong: broken });
  assert.equal(outage.failed.length, routing.length);
  assert.ok(Object.values(outage.file.cases).every((e) => e.cheap.runs.length === 3 && e.strong.runs.length === 2), "a failed top-up keeps paid runs");
  const top = { n: 0 };
  const topped = await labelRouting({ resume: true, cheap: solver(true, top), strong: broken });
  assert.deepEqual([top.n, topped.failed.length], [routing.length * 7, 0]);
  assert.ok(Object.values(topped.file.cases).every((e) => e.cheap.runs.length === 10 && e.strong.runs.length === 2));

  const seen: ChatRequest[] = [];
  const re = await blindRelabel({ provider: reply('{"label":"note","scopes":[]}', seen) });
  assert.equal(seen.length, triage.length + scope_select.length);
  assert.ok(seen.every((r) => r.model === "deepseek-v4.1-flash"));
  const sent = seen.map((r) => r.messages[1]!.content).join("\n");
  for (const c of [...triage, ...scope_select]) assert.ok(!sent.includes(c.rationale) && !sent.includes(c.id));
  const notes = triage.filter((c) => c.ground_truth === "note").length;
  const empties = scope_select.filter((c) => !c.ground_truth.length).length;
  close(re.summary.triage.exact_agreement, notes / triage.length);
  close(re.summary.triage.cohen_kappa, 0);
  close(re.summary.scope_select.exact_agreement, empties / scope_select.length);
  assert.equal(re.summary.disagreements.length, triage.length - notes + (scope_select.length - empties));
  await blindRelabel({ resume: true, provider: broken });
  assert.equal((await blindRelabel({ resume: true, provider: broken })).failed.length, 0);

  const [cheap, lead]: ChatRequest[][] = [[], []];
  const text = '{"choice":"small_model","label":"note","scopes":[],"decision":"note","reason":"done"}';
  const file = await runBaselines({ cheap: reply(text, cheap), lead: reply(text, lead) });
  const probe = 4 * 16;
  const [r, t, s] = [routing.length, triage.length, scope_select.length];
  assert.equal(lead!.length, 2 * r + probe);
  assert.equal(cheap!.length, (2 * r + probe) + 2 * 2 * t + 2 * s);
  const rep = file.report as any;
  assert.deepEqual(rep.routing.providers.map((p: any) => p.id), ["trivial-majority", "trivial-always-strong", "fixed-rule", "current-prod", "cheap-llm-judge", "lead-self-router"]);
  assert.deepEqual(Object.keys(rep.routing.family_bias), ["cheap-llm-judge", "lead-self-router"]);
  const judge = rep.triage.providers.find((p: any) => p.id === "cheap-llm-judge");
  assert.equal(judge.combined.heldout.noise_floor.self_agreement_pct, 100);
  assert.deepEqual([judge.by_version.v1.heldout.metrics.n, judge.by_version.v2.heldout.metrics.n, judge.combined.heldout.metrics.n], [32, 68, 100]);
  assert.deepEqual(["combined", "v1", "v2"].map((v) => rep.triage.paired[v]["cheap-llm-judge_vs_fixed-rule"].n), [100, 32, 68]);
  assert.equal(Object.keys(rep.scope_select.paired.combined).length, 3);
  assert.deepEqual(Object.keys(rep.routing.threshold_sensitivity.heldout), ["v1_3run_majority", "v1_3run_allpass", "v2_10run_majority", "v2_10run_reliable80", "v2_10run_allpass"]);
  const { cheap: c80, strong: s80, neither } = rep.routing.threshold_sensitivity.heldout.v2_10run_reliable80.labels;
  assert.equal(c80 + s80 + neither, 32);
  assert.equal(rep.routing.family_bias_meta.calls_per_router, 64);
  await runBaselines({ resume: true, cheap: broken, lead: broken });
  const saved = JSON.parse(readFileSync(resultsPath(), "utf8"));
  assert.equal(Object.values<any>(saved.outputs).filter((x) => x.output.error).length, 0, "resume reused every paid answer");
  assert.ok(!JSON.stringify(rep).includes("jev"));
});
