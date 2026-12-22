// Deterministic helpers for authoring cases: seeded filler, a seeded shuffle, and Track 1 verifiers.
import vm from "node:vm";
import type { VerifyResult } from "./types.js";

/** Small seeded PRNG (mulberry32), so generated filler is byte-identical on every run. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededShuffle<T>(items: T[], seedText: string): T[] {
  let h = 2166136261;
  for (const ch of seedText) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const r = rng(h);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

const NOISE: ((n: (max: number) => number) => string)[] = [
  (n) => `[cache] restored key deps-${n(9999)} (${n(400) + 20} MB)`,
  (n) => `[http] GET /v2/projects/${n(900)}/members 200 in ${n(80) + 4}ms`,
  (n) => `[worker-${n(12)}] picked up job ${n(99999)} from queue default`,
  (n) => `[gc] minor collection freed ${n(64) + 1} MB`,
  (n) => `[bundle] emitted chunk vendor-${n(9999)}.js ${n(300) + 10} kB`,
  (n) => `[auth] refreshed session for service account ci-${n(40)}`,
  (n) => `[http] POST /v2/telemetry/batch 202 in ${n(30) + 2}ms`,
  (n) => `[index] segment ${n(500)} merged, ${n(9000) + 100} docs`,
  (n) => `[tsc] program reused, ${n(1200) + 50} files unchanged`,
  (n) => `[db] checkpoint complete, wrote ${n(700) + 3} buffers`,
  (n) => `[queue] depth=${n(20)} consumers=${n(8) + 1}`,
  (n) => `[dns] resolved artifacts-${n(20)}.internal in ${n(9) + 1}ms`,
  (n) => `[lint] ${n(800) + 40} files scanned`,
  (n) => `[metrics] flushed ${n(300) + 12} series`,
];

/** `lines` of ordinary, healthy-looking tool output. */
export function noiseLines(seed: number, lines: number): string[] {
  const r = rng(seed);
  const n = (max: number) => Math.floor(r() * max);
  return Array.from({ length: lines }, () => NOISE[n(NOISE.length)]!(n));
}

// ---------------------------------------------------------------------------------------------
// Verifiers. `desc` spells out the expected value, so the split hash covers it.
// ---------------------------------------------------------------------------------------------
export interface Verifier {
  desc: string;
  verify: (output: string) => VerifyResult;
}
const ok = (reason: string): VerifyResult => ({ pass: true, reason });
const no = (reason: string): VerifyResult => ({ pass: false, reason });

/** Text after the LAST `FINAL_ANSWER:` marker (markdown emphasis tolerated), or null. */
export function finalAnswer(output: string): string | null {
  const m = [...output.matchAll(/FINAL[_ ]ANSWER\**\s*:\s*\**[ \t]*([^\n]+)/gi)];
  const v = m.at(-1)?.[1];
  return v === undefined ? null : v.trim().replace(/^[*`"'\s]+|[*`"'\s]+$/g, "").replace(/\.$/, "").trim();
}

const normText = (s: string) => s.toLowerCase().replace(/[`"']/g, "").replace(/\s*([,>])\s*/g, "$1").replace(/\s+/g, " ").trim();

/** Exact match (case, quote and separator-spacing insensitive) on the final answer; `alts` are equivalent spellings. */
export function answerIs(expected: string, ...alts: string[]): Verifier {
  const accepted = [expected, ...alts].map(normText);
  return {
    desc: `FINAL_ANSWER equals ${[expected, ...alts].map((x) => JSON.stringify(x)).join(" or ")}`,
    verify(output) {
      const a = finalAnswer(output);
      if (a === null) return no("no FINAL_ANSWER line");
      return accepted.includes(normText(a)) ? ok(`answer ${a}`) : no(`expected ${expected}, got ${a.slice(0, 80)}`);
    },
  };
}

/** Numeric final answer; thousands separators, a leading $ and a trailing unit word are tolerated. */
export function numberIs(expected: number): Verifier {
  return {
    desc: `FINAL_ANSWER is the number ${expected}`,
    verify(output) {
      const a = finalAnswer(output);
      if (a === null) return no("no FINAL_ANSWER line");
      const m = /^\$?\s*(-?\d[\d,]*(?:\.\d+)?)\s*%?(?:\s+[a-z ]+)?$/i.exec(a);
      if (!m) return no(`not a single number: ${a.slice(0, 80)}`);
      return Math.abs(Number(m[1]!.replace(/,/g, "")) - expected) < 1e-9 ? ok(`answer ${a}`) : no(`expected ${expected}, got ${a}`);
    },
  };
}

/** JSON with recursively sorted object keys: equal strings <=> equal values. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

/** First parseable JSON value in a reply: whole text, a fenced block (last wins), or the outermost braces/brackets. */
export function extractJson(output: string): unknown {
  const tries = [output.trim(), ...[...output.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)].map((m) => m[1]!.trim()).reverse()];
  for (const [open, close] of [["{", "}"], ["[", "]"]] as const) {
    const i = output.indexOf(open);
    const j = output.lastIndexOf(close);
    if (i >= 0 && j > i) tries.push(output.slice(i, j + 1));
  }
  for (const t of tries) {
    try {
      const v = JSON.parse(t) as unknown;
      if (v && typeof v === "object") return v;
    } catch {
      /* next candidate */
    }
  }
  return undefined;
}

export function jsonIs(expected: unknown): Verifier {
  const want = canonicalJson(expected);
  return {
    desc: `Reply is JSON deep-equal (object key order ignored) to ${want}`,
    verify(output) {
      const got = extractJson(output);
      if (got === undefined) return no("no parseable JSON");
      const g = canonicalJson(got);
      return g === want ? ok("JSON matches") : no(`expected ${want.slice(0, 160)}, got ${g.slice(0, 160)}`);
    },
  };
}

/**
 * Runs the function in the reply against fixed cases inside an empty vm context (no host objects are passed in, string
 * code generation is off, 500 ms limit). vm is isolation for well-meaning model output, not a boundary for hostile code.
 */
export function codePasses(fn: string, tests: { args: unknown[]; want: unknown }[]): Verifier {
  return {
    desc: `Reply defines ${fn}(); it returns the expected value for ${JSON.stringify(tests)}`,
    verify(output) {
      const blocks = [...output.matchAll(/```(?:js|javascript|ts|typescript)?\s*\n([\s\S]*?)```/gi)].map((m) => m[1]!);
      const code = (blocks.filter((b) => b.includes(fn)).at(-1) ?? output).replace(/^\s*export\s+(?:default\s+)?/gm, "");
      if (!code.includes(fn)) return no(`no definition of ${fn}`);
      try {
        const ctx = vm.createContext(Object.create(null) as vm.Context, { codeGeneration: { strings: false, wasm: false } });
        const src = `${code}\n;JSON.stringify(${JSON.stringify(tests.map((t) => t.args))}.map((a) => { const r = ${fn}(...a); return r === undefined ? null : r; }))`;
        const out = vm.runInContext(src, ctx, { timeout: 500 }) as unknown;
        if (typeof out !== "string") return no("no result");
        const got = JSON.parse(out) as unknown[];
        const bad = tests.findIndex((t, i) => canonicalJson(got[i]) !== canonicalJson(t.want));
        return bad < 0 ? ok(`${tests.length} checks passed`) : no(`${fn}(${JSON.stringify(tests[bad]!.args).slice(1, -1)}) returned ${JSON.stringify(got[bad])}`);
      } catch (e) {
        return no(`code failed: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
      }
    },
  };
}
