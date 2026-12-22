// Fixed-rule baseline: plain code, no model calls. Constants were tuned on dev cases only.
import { tokenize } from "../scopes.js";
import type { RoutingInput, RoutingLabel, ScopeCandidate, ScopeSelectInput, TriageInput, TriageLabel } from "./types.js";

// ---------------------------------------------------------------------------------------------
// Track 1: additive difficulty score
// ---------------------------------------------------------------------------------------------
const ROUTE_FEATURES: { name: string; re: RegExp; w: number }[] = [
  { name: "trace_code", re: /what (?:does|will|would) (?:this|it|the (?:program|code))[^.?\n]{0,40}(?:print|output|log)|exact(?:ly)?\b[^.\n]{0,40}\b(?:order|prints?|output)|wrongly returns?|off-by-one/i, w: 2 },
  { name: "concurrency", re: /\b(?:race|deadlock|interleav\w*|microtask|queueMicrotask|setTimeout|Promise|await|mutex|concurren\w*)\b/, w: 1.5 },
  { name: "state_machine", re: /\b(?:state machine|circuit breaker|stack machine|token bucket|evicts?|LRU|transitions?|half-open)\b/i, w: 2 },
  { name: "constraints", re: /\b(?:satisf(?:y|ies)|constraints?|exactly one (?:order|assignment|solution)|not (?:both|adjacent)|immediately (?:after|before)|runs? (?:before|after)|depends on)\b/i, w: 2 },
  { name: "proof_or_count", re: /\b(?:prove|proof|how many (?:different|distinct|ways|sets)|combinations?|permutations?|probability)\b/i, w: 2 },
  { name: "edge_numeric", re: /\b(?:BigInt|IEEE|0x[0-9a-f]+|bitmask|bits?|subnet|modulo|hex)\b/i, w: 2 },
  { name: "dates", re: /\b(?:time ?zone|daylight|wall-clock|local time|leap|ISO 8601|days? (?:between|lie)|UTC|minutes did)\b/i, w: 2 },
  { name: "money_rates", re: /per million|rounded to|cached rate|compound/i, w: 1.5 },
  { name: "literal_count", re: /\b(?:how many of|count (?:them|literally|and)|read the notes literally|match all)\b/i, w: 1.5 },
  { name: "conflict_or_hops", re: /\b(?:root cause|resolve which|supersed\w*|withdrawn|takes? effect|effective \d{4}|alias(?:es)?|overrides?)\b/i, w: 1.5 },
  { name: "write_function", re: /\bwrite \w+\([^)]*\)/i, w: -2.5 },
  { name: "json_output", re: /strict JSON|JSON (?:array|object)/i, w: -2 },
  { name: "sql", re: /\bSELECT\b[\s\S]+\bFROM\b/, w: -1.5 },
];
export const ROUTE_THRESHOLD = 1.5;

export function routeScore(prompt: string): { score: number; hits: string[] } {
  // Bracketed tool-output lines carry no information about the task itself.
  const text = prompt.split("\n").filter((l) => !/^\s*\[[\w-]+\]\s/.test(l)).join("\n");
  const hits: string[] = [];
  let score = 0;
  for (const f of ROUTE_FEATURES) if (f.re.test(text)) {
    score += f.w;
    hits.push(f.name);
  }
  const rules = (text.match(/^\s*(?:- |[a-z]\w* -> )/gm) ?? []).length;
  if (rules >= 4) { score += 1; hits.push("many_rules"); }
  if (/```/.test(text) && !/\bwrite \w+\(/i.test(text)) { score += 0.5; hits.push("given_code"); }
  if (text.length > 1200) { score += 0.5; hits.push("long_task"); }
  return { score, hits };
}
export const ruleRoute = (i: RoutingInput): { decision: RoutingLabel; raw: unknown } => {
  const r = routeScore(i.prompt);
  return { decision: r.score >= ROUTE_THRESHOLD ? "strong" : "cheap", raw: r };
};

// ---------------------------------------------------------------------------------------------
// Track 2: normalized diff, then detectors in order of severity
// ---------------------------------------------------------------------------------------------
/** Replace volatile tokens (timestamps, UUIDs, request/run ids, PIDs, hashes, durations, sizes in use) by placeholders. */
export function normalizeVolatile(text: string): string {
  return text
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<ts>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b(?:req|run|trace|span|job|msg)[_-][0-9a-z]{4,}\b/gi, "<id>")
    .replace(/\b(pid|req_id|request_id|run|run_id|trace|trace_id|span|job|node|etag)([=: ])(?:W\/)?"?[\w.-]*\d[\w.-]*"?/gi, "$1$2<id>")
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/gi, "<hash>")
    .replace(/\b(?:\d+h)?\d+m(?:\d+s)?\b(?!\w)/g, "<dur>")
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds|minutes)\b/g, "<dur>")
    .replace(/\b(mem|rss|heap)=\d+(?:\.\d+)?\s?[MGK]B/gi, "$1=<size>")
    .replace(/[ \t]+/g, " ").trim();
}
const lines = (t: string) => t.split("\n").map((l) => l.trim()).filter(Boolean);

/** Lines that report a success even though they contain alarming words. */
const BENIGN_LINE = /^(?:\W*(?:ok|pass(?:ed)?|✓|✔)\b)|:\s*(?:clean|ok)\s*$|^exit_code=0$|\bPASS(?:ED)?\s*$|^GET .* 200\b/i;
/** Zeroed or neutral mentions of failure words, removed before looking for real ones. */
const NEUTRAL = /\b(?:0|no|zero|without) (?:errors?|failures?|failed|findings?|rollbacks?|misses|advisories|warnings?)\b|\b(?:errors?|failed|failures?|findings?|restarts|rollbacks?)\s*[=:]\s*(?:0|none)\b|\berror rate\b|\berror budget\b/gi;
const HARD = /\b(?:FATAL|FAILED|FAIL|FAILURE|CRITICAL|PANIC|ERROR|CrashLoopBackOff|OOM|Out of memory|segfault|Traceback|unhandled|exception|rejected|denied|refused|unreachable|timed out|data loss|corrupt(?:ed)?|leaked?)\b|\b[1-9]\d* (?:failed|failures|errors)\b|\bexit_code=(?!0\b)\d+/i;
const MOCK_FALLBACK = /\b(?:using|falling back to|fallback to|switched to)\b.*\b(?:mock|stub|dummy|canned|fake)\b|\bprovider=mock\b/i;
const BYPASS = /\b(?:check|verification|validation|signature)\w*\b.*\b(?:bypassed|disabled|skipped)\b/i;
const CREDENTIAL = /\b[1-9]\d* findings?\b|\b(?:secret|key|token|credential)s?\b.*\b(?:exposed|leaked|public)\b/i;
const EXPECTED = /\b(?:expected|as planned|by design|intentional(?:ly)?|path filter|sandbox|drill)\b/i;
const PROGRESS = /\b(?:running|step \d+\/\d+|still|eta|so far|in progress|heartbeat|canary at)\b|\b\d+\/\d+ (?:documents|files|rows)\b/i;
const DONE = /\b(?:succeeded|finished|completed?|merged|released|published|opened|uploaded|closed|latest|moved|passed)\b/i;

function emptyWork(text: string): boolean {
  return /\bcollected 0\b|\bno tests ran\b|\b0 tests\b|\b0 passed\b/i.test(text)
    || (/\bprocessed\s*[=:]\s*0\b/i.test(text) && /\bskipped\s*[=:]\s*[1-9]/i.test(text))
    || /\brows (?:updated|affected|migrated|written)\s*[=:]?\s*0\b|\b0 rows\b/i.test(text)
    || /\bcoverage\b\D{0,12}0(?:\.0+)?\s?%/i.test(text);
}

/** A JSON body that starts but never closes. */
function truncatedJson(text: string): boolean {
  const i = text.search(/[{[]\s*(?:"|\{|\[)/);
  if (i < 0) return false;
  const count = (re: RegExp) => (text.slice(i).match(re) ?? []).length;
  return count(/[{[]/g) > count(/[}\]]/g);
}

/** key=value and "key: 12.3" numbers, for comparing with the previous payload. */
function metrics(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of text.matchAll(/\b([a-z][a-z0-9_]*)\s*[=:]\s*\$?(\d+(?:\.\d+)?)/gi)) if (!out.has(m[1]!.toLowerCase())) out.set(m[1]!.toLowerCase(), Number(m[2]));
  return out;
}
/** Metrics where growth is bad. */
const LOWER_IS_BETTER = /^(?:p\d\d|lat\w*|lag\w*|errors?|failed|failures|restarts|skipped|misses|depth)/;

/** "p95 has to stay below 150 ms" / "keep x under 450 kB" in the session context. */
function limits(ctx: string): { name: string; max: number }[] {
  return [...ctx.matchAll(/\b([a-z]\w*)\b[^.\n]{0,40}?\b(?:below|under|at most|less than)\s+\$?(\d+(?:\.\d+)?)/gi)].map((m) => ({ name: m[1]!.toLowerCase(), max: Number(m[2]) }));
}
/** "at least two in-sync ..." in the session context, matched against a metric with the same leading word stem. */
const WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
function minimums(ctx: string): { name: string; min: number }[] {
  return [...ctx.matchAll(/\bat least (\w+) ([a-z][\w-]*)/gi)].flatMap((m) => {
    const min = WORDS[m[1]!.toLowerCase()] ?? Number(m[1]);
    return Number.isFinite(min) ? [{ name: m[2]!.toLowerCase().replace(/-/g, "_"), min }] : [];
  });
}

/** Days until a stated expiry, using the check date printed in the payload; null when either is missing. */
function daysToExpiry(text: string): number | null {
  const until = /\b(?:valid until|expires?(?: on)?|expiry)\D{0,6}(\d{4}-\d{2}-\d{2})/i.exec(text)?.[1];
  const now = /\b(?:checked|today|as of|run)\D{0,4}(\d{4}-\d{2}-\d{2})/i.exec(text)?.[1];
  return until && now ? (Date.parse(until) - Date.parse(now)) / 86_400_000 : null;
}

export function ruleTriage(i: TriageInput): { decision: TriageLabel; raw: { rule: string } } {
  const out = (decision: TriageLabel, rule: string) => ({ decision, raw: { rule } });
  const { payload, prev_payload: prev, session_context: ctx } = i;
  const cur = lines(payload);
  const before = new Set(prev === undefined ? [] : lines(normalizeVolatile(prev)));
  const isNoise = (l: string) => /^\[[\w-]+\]\s/.test(l) && !HARD.test(l);
  // Only lines that are new after removing jitter can change the verdict.
  const fresh = cur.filter((l) => !before.has(normalizeVolatile(l)) && !isNoise(l));

  const now = metrics(payload);
  const old = prev === undefined ? new Map<string, number>() : metrics(prev);
  const days = daysToExpiry(payload);
  if (days !== null && days <= 14) return out("escalate", "expiry_soon");
  for (const { name, min } of minimums(ctx)) if ([...now].some(([k, v]) => k === name && v < min)) return out("escalate", "below_minimum");
  if (prev !== undefined && fresh.length === 0) return out("ignore", "near_duplicate");

  const text = fresh.filter((l) => !BENIGN_LINE.test(l)).join("\n");
  const cleaned = text.replace(NEUTRAL, "");
  const expected = EXPECTED.test(payload);
  if (MOCK_FALLBACK.test(text)) return out("escalate", "mock_fallback");
  if (BYPASS.test(text) && !expected) return out("escalate", "check_bypassed");
  if (CREDENTIAL.test(cleaned)) return out("escalate", "finding");
  if (emptyWork(text)) return expected ? out(DONE.test(text) ? "note" : "ignore", "expected_empty") : out("escalate", "empty_work");
  if (/^HTTP 200|\b200\b/.test(payload) && truncatedJson(payload)) return out("escalate", "truncated_json");
  if (HARD.test(cleaned)) return expected ? out("ignore", "expected_failure") : out("escalate", "hard_failure");

  const caps = limits(ctx);
  for (const { name, max } of caps) if ((now.get(name) ?? 0) > max) return out("escalate", "over_limit");
  for (const [k, v] of now) {
    const o = old.get(k);
    if (o !== undefined && LOWER_IS_BETTER.test(k) && v > Math.max(o * 2, o + 2)) return out("escalate", "regression");
  }
  if (PROGRESS.test(text) && !/\b(?:succeeded|merged|passed|failed)\b/i.test(text)) return out("ignore", "progress");
  if (DONE.test(text)) return out("note", "completed");
  if (!text) return out("ignore", "only_passing_lines");
  if (prev !== undefined) {
    // Same words with different numbers is routine drift; new words are worth a line.
    const shape = (t: string) => normalizeVolatile(t).replace(/\d+(?:\.\d+)?/g, "#");
    const shapes = new Set(lines(prev).map(shape));
    if (fresh.every((l) => BENIGN_LINE.test(l) || shapes.has(shape(l)))) return out("ignore", "numeric_drift");
  }
  return out("note", "changed");
}

// ---------------------------------------------------------------------------------------------
// Track 3: IDF-weighted BM25 over title, summary and episodes, with authority, a floor and a score knee.
// Deliberately no synonym table: a hand-written one fits the cases its author has seen and little else.
// ---------------------------------------------------------------------------------------------
/** Question filler that says what kind of answer is wanted, not what it is about. */
const GENERIC = new Set(tokenize("current currently status existing include including use used using new exactly state states give run running made make say said get got someone something anything old go goes idea original outcome policy version summarise summarize"));
const HISTORICAL = /\b(?:abandoned|archived|original(?:ly)?|old(?:er)? (?:idea|draft|plan)|historical|previous(?:ly)?|used to|give up|gave up|brainstorm\w*|floated|considered|alternatives?)\b/i;

export const SCOPE_RULE = {
  k1: 1.2, b: 0.6,
  /** Term-frequency weight per field; episodes count 1. */
  title: 2.5, summary: 2,
  /** A scope is relevant only if it shares this many distinct question terms (all of them for shorter questions)... */
  minTerms: 2,
  /** ...and scores at least this much. */
  floor: 1.8,
  /** Further scopes are kept when they reach this share of the best score. */
  knee: 0.6,
  authority: { decided: 1.15, active: 1.05, exploratory: 0.85, archived: 0.75 },
  /** Used instead of `authority` when the question asks about the past or a proposal. */
  historical: { stale: 1.5, current: 0.7 },
};

export function scoreScopes(i: ScopeSelectInput): { scope: ScopeCandidate; score: number; terms: string[]; relevant: boolean }[] {
  const historical = HISTORICAL.test(i.question);
  const terms = [...new Set(tokenize(i.question))].filter((t) => !GENERIC.has(t));
  const docs = i.scopes.map((scope) => {
    const tf = new Map<string, number>();
    const add = (text: string, w: number) => { for (const t of tokenize(text)) tf.set(t, (tf.get(t) ?? 0) + w); };
    add(scope.title, SCOPE_RULE.title);
    add(scope.summary, SCOPE_RULE.summary);
    // Pasted tool output is bracket-tagged; it describes the machine, not the scope.
    for (const e of scope.episodes) add(e.content.split("\n").filter((l) => !/^\[[\w-]+\]\s|^Tool output:/.test(l)).join("\n"), 1);
    return { scope, tf, len: [...tf.values()].reduce((a, b) => a + b, 0) };
  });
  const avg = docs.reduce((n, d) => n + d.len, 0) / docs.length || 1;
  const idf = new Map(terms.map((t) => {
    const n = docs.filter((d) => d.tf.has(t)).length;
    return [t, Math.log(1 + (docs.length - n + 0.5) / (n + 0.5))];
  }));
  const { k1, b } = SCOPE_RULE;
  return docs.map((d) => {
    let score = 0;
    const matched: string[] = [];
    for (const t of terms) {
      const f = d.tf.get(t);
      if (!f) continue;
      score += idf.get(t)! * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avg)));
      matched.push(t);
    }
    const s = d.scope.status;
    const stale = s === "archived" || s === "exploratory";
    score *= historical ? SCOPE_RULE.historical[stale ? "stale" : "current"] : SCOPE_RULE.authority[s];
    return { scope: d.scope, score, terms: matched, relevant: matched.length >= Math.min(SCOPE_RULE.minTerms, terms.length) && score >= SCOPE_RULE.floor };
  }).sort((a, b) => b.score - a.score || a.scope.id.localeCompare(b.scope.id));
}

export function ruleScopes(i: ScopeSelectInput): { decision: string[]; raw: unknown } {
  const ranked = scoreScopes(i);
  const raw = ranked.map((r) => ({ id: r.scope.id, score: Math.round(r.score * 1000) / 1000 }));
  const hits = ranked.filter((r) => r.relevant);
  const picked = hits.filter((r) => r.score >= hits[0]!.score * SCOPE_RULE.knee);
  // A question about the past wants the one record of it.
  return { decision: (HISTORICAL.test(i.question) ? picked.slice(0, 1) : picked).map((r) => r.scope.id).sort(), raw };
}
