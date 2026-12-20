import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IdleGapEvent, ReplayScenarioSummary, ReplaysResponse, TraceEvent, TurnSummaryEvent } from "../shared/types.js";

// Own temp dirs: neither data/sessions nor data/replays is touched.
const root = mkdtempSync(join(tmpdir(), "mmcl-c6-"));
process.env.SESSIONS_DIR = join(root, "sessions");
process.env.REPLAYS_DIR = join(root, "api-replays");
const { app } = await import("../server/app.js");
const { runReplay, readReplaySummaries, resolveModes } = await import("../server/replay.js");
after(() => rmSync(root, { recursive: true, force: true }));

const out = (n: string) => join(root, n);
const trace = (dir: string, sc: string, mode: string) =>
  readFileSync(join(dir, sc, `${mode}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as TraceEvent);
const turnSummaries = (ev: TraceEvent[]) => ev.filter((e): e is TurnSummaryEvent => e.event === "turn_summary");

test("resolveModes: forced delegation runs 1 and 1-forced side by side, or only 1-forced when alone", () => {
  assert.deepEqual(resolveModes(["0", "1", "2", "3"], true), ["0", "1", "1-forced", "2", "3"]);
  assert.deepEqual(resolveModes(["1"], true), ["1-forced"]);
  assert.deepEqual(resolveModes(["0", "1"], false), ["0", "1"]);
  assert.throws(() => resolveModes(["9"], false));
});

test("replay A (mock) writes traces, summary.csv/json and scores.json for modes 0, 1, 1-forced, 2, 3", async () => {
  const dir = out("a");
  const res = await runReplay({ scenario: "A", modes: ["0", "1", "2", "3"], forcedDelegation: true, mock: true, outDir: dir });
  assert.equal(res.length, 1);
  for (const m of ["0", "1", "1-forced", "2", "3"]) assert.ok(existsSync(join(dir, "A", `${m}.jsonl`)), `${m}.jsonl`);
  for (const f of ["summary.csv", "summary.json", "scores.json"]) assert.ok(existsSync(join(dir, "A", f)), f);

  const summary = JSON.parse(readFileSync(join(dir, "A", "summary.json"), "utf8")) as ReplayScenarioSummary;
  assert.deepEqual(summary.modes.map((m) => m.mode), ["0", "1", "1-forced", "2", "3"]);
  const csv = readFileSync(join(dir, "A", "summary.csv"), "utf8").trim().split("\n");
  assert.equal(csv.length, 6);
  assert.ok(csv[0]!.startsWith("scenario,mode,cache_state"));

  const by = Object.fromEntries(summary.modes.map((m) => [m.mode, m]));
  for (const m of summary.modes) {
    assert.equal(m.visible_turns, 7);
    assert.equal(m.checkpoints_total, 5);
    assert.equal(m.total_cost_usd, 0, "mock actual cost is 0");
    assert.ok(m.est_cost_usd > 0, "mock still has a reference estimate");
    assert.ok(m.median_latency_ms > 0);
    assert.ok(m.input_tokens > 0);
  }
  // Mode 0 baseline
  assert.equal(by["0"]!.cost_vs_mode0_pct, 100);
  assert.equal(by["0"]!.input_tokens_vs_mode0_pct, 100);
  assert.equal(by["0"]!.delegation_rate, null);
  assert.equal(by["2"]!.delegation_rate, null);
  // est ratios follow est costs
  assert.equal(by["2"]!.est_cost_vs_mode0_pct, Math.round((by["2"]!.est_cost_usd / by["0"]!.est_cost_usd) * 1000) / 10);
  // Mode 1 delegation rate: A attaches files on turn 1 and says "hypothesis"/"fix"... the rate is a real fraction
  assert.ok(by["1"]!.delegation_rate !== null && by["1"]!.delegation_rate >= 0 && by["1"]!.delegation_rate <= 1);
  assert.equal(by["1-forced"]!.delegation_rate, 1);

  const scores = JSON.parse(readFileSync(join(dir, "A", "scores.json"), "utf8")) as { modes: Record<string, { checkpoints: unknown[] }> };
  assert.deepEqual(Object.keys(scores.modes).sort(), ["0", "1", "1-forced", "2", "3"]);
  assert.equal(scores.modes["0"]!.checkpoints.length, 5);
});

test("overhead calls count: calls_per_visible_turn matches trace; 1-forced >= 2, modes 2 and 3 > 1", async () => {
  const dir = out("a");
  const summary = readReplaySummaries(dir).find((s) => s.scenario === "A")!;
  const by = Object.fromEntries(summary.modes.map((m) => [m.mode, m]));
  assert.equal(by["0"]!.calls_per_visible_turn, 1);
  assert.ok(by["1-forced"]!.calls_per_visible_turn >= 2, String(by["1-forced"]!.calls_per_visible_turn));
  assert.ok(by["2"]!.calls_per_visible_turn > 1);
  assert.ok(by["3"]!.calls_per_visible_turn > 1);
  for (const m of summary.modes) {
    const ev = trace(dir, "A", m.mode);
    const calls = ev.filter((e) => e.event === "call");
    assert.equal(m.total_calls, calls.length);
    assert.equal(m.calls_per_visible_turn, Math.round((calls.length / 7) * 1000) / 1000);
    assert.equal(m.input_tokens, calls.reduce((n, e) => n + (e.event === "call" ? e.usage.input_tokens : 0), 0));
  }
  const roles = (mode: string) => new Set(trace(dir, "A", mode).flatMap((e) => (e.event === "call" ? [e.role] : [])));
  assert.ok(roles("1-forced").has("orchestrator") && roles("1-forced").has("specialist"));
  assert.ok(roles("2").has("extractor"));
  assert.ok(roles("3").has("summarizer"));
  // overhead is part of cost: Mode 2's estimate exceeds what its responder calls alone cost
  assert.ok(by["2"]!.total_calls > by["2"]!.visible_turns);
});

test("--cache cold reports no cached tokens; warm caches; both label turn_summary accurately", async () => {
  const cold = (await runReplay({ scenario: "A", modes: ["0"], cache: "cold", mock: true, outDir: out("cold") }))[0]!.modes[0]!;
  const warm = (await runReplay({ scenario: "A", modes: ["0"], cache: "warm", mock: true, outDir: out("warm") }))[0]!.modes[0]!;
  assert.equal(cold.cache_state, "cold");
  assert.equal(cold.cached_input_tokens, 0);
  assert.equal(cold.cached_pct, 0);
  assert.ok(turnSummaries(trace(out("cold"), "A", "0")).every((t) => t.cache_state === "cold" && t.cached_input_tokens === 0));
  assert.equal(warm.cache_state, "warm");
  assert.ok(warm.cached_pct > 0.3, `warm cached_pct ${warm.cached_pct}`);
  const ws = turnSummaries(trace(out("warm"), "A", "0"));
  assert.equal(ws[0]!.cache_state, "cold", "first call on a prefix is cold");
  // A model's first call (turn 3 switches to the specialist slot) is cold; otherwise the label follows cached tokens.
  assert.ok(ws.every((t) => t.cache_state === (t.cached_input_tokens > 0 ? "warm" : "cold")));
  assert.ok(ws.some((t) => t.cache_state === "warm"));
  assert.ok(warm.est_cost_usd < cold.est_cost_usd, "cached pricing makes warm cheaper");
});

test("Scenario D post_ttl: the turn-29 idle gap clears the cache and marks later turns post_ttl", async () => {
  const dir = out("d");
  const res = await runReplay({ scenario: "D", modes: ["0", "2"], cache: "post_ttl", mock: true, outDir: dir });
  const d = res[0]!;
  assert.equal(d.cache_state, "post_ttl");
  const ev = trace(dir, "D", "0");
  const gaps = ev.filter((e): e is IdleGapEvent => e.event === "idle_gap");
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0]!.marker, 29);
  assert.equal(gaps[0]!.simulated, true);
  assert.equal(gaps[0]!.slot, "specialist");
  assert.equal(gaps[0]!.cache_ttl_s, 300);
  const idx = ev.indexOf(gaps[0]!);
  const before = turnSummaries(ev.slice(0, idx));
  const after_ = turnSummaries(ev.slice(idx));
  assert.equal(before.length, 28);
  assert.equal(gaps[0]!.turn, 28);
  assert.ok(before.every((t) => t.cache_state !== "post_ttl"));
  assert.ok(before.at(-1)!.cached_input_tokens > 0, "cache was warm right before the gap");
  assert.ok(after_.length > 0 && after_.every((t) => t.cache_state === "post_ttl"));
  assert.equal(after_[0]!.cached_input_tokens, 0, "first turn after the gap pays full price");
  assert.ok(after_[1]!.cached_input_tokens > 0, "the prefix re-warms afterwards");
  // same scenario with warm cache has no gap and caches across turn 29
  await runReplay({ scenario: "D", modes: ["0"], cache: "warm", mock: true, outDir: out("dw") });
  const w = trace(out("dw"), "D", "0");
  assert.equal(w.filter((e) => e.event === "idle_gap").length, 0);
  assert.ok(turnSummaries(w)[28]!.cached_input_tokens > 0);
  const warmD = readReplaySummaries(out("dw"))[0]!.modes[0]!;
  const ttlD = d.modes.find((m) => m.mode === "0")!;
  assert.ok(ttlD.cached_pct < warmD.cached_pct);
  assert.equal(ttlD.visible_turns, 48);
});

test("re-running a subset merges comparable modes and recomputes vs-Mode-0", async () => {
  const dir = out("merge");
  await runReplay({ scenario: "B", modes: ["0", "2"], mock: true, outDir: dir });
  const res = await runReplay({ scenario: "B", modes: ["3"], mock: true, outDir: dir });
  assert.deepEqual(res[0]!.modes.map((m) => m.mode), ["0", "2", "3"]);
  assert.ok(res[0]!.modes.every((m) => m.cost_vs_mode0_pct !== null));
});

test("scoreboard API: GET /api/replays, GET /api/replays/:scenario, POST /api/replays/run", async () => {
  let r = await app.request("/api/replays");
  assert.equal(r.status, 200);
  assert.deepEqual(((await r.json()) as ReplaysResponse).scenarios, []);
  assert.equal((await app.request("/api/replays/A")).status, 404);

  // defaults: scenario A, modes 0,1,2,3 + forced, warm, mock
  r = await app.request("/api/replays/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(r.status, 200, await r.clone().text());
  const body = (await r.json()) as ReplaysResponse;
  assert.deepEqual(body.scenarios.map((s) => s.scenario), ["A"]);
  assert.deepEqual(body.scenarios[0]!.modes.map((m) => m.mode), ["0", "1", "1-forced", "2", "3"]);
  assert.equal(body.scenarios[0]!.cache_state, "warm");
  assert.equal(body.scenarios[0]!.mock, true);
  assert.deepEqual(readdirSync(join(root, "sessions")), [], "replay sessions are cleaned up");

  r = await app.request("/api/replays/run", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scenario: "C", modes: ["0", "3"], forced_delegation: false, cache: "cold" }),
  });
  assert.equal(r.status, 200);
  const all = ((await r.json()) as ReplaysResponse).scenarios;
  assert.deepEqual(all.map((s) => s.scenario), ["A", "C"], "sorted A..D");
  assert.equal(all[1]!.cache_state, "cold");

  r = await app.request("/api/replays");
  assert.deepEqual(((await r.json()) as ReplaysResponse).scenarios.map((s) => s.scenario), ["A", "C"]);
  r = await app.request("/api/replays/c");
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as ReplayScenarioSummary).scenario, "C");
  assert.equal((await app.request("/api/replays/B")).status, 404);

  for (const bad of [{ scenario: "Z" }, { modes: ["7"] }, { cache: "hot" }, { mock: "yes" }, { modes: "0" }]) {
    r = await app.request("/api/replays/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(bad) });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
});
