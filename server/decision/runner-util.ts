// Shared plumbing for the CLI runners: data files, flags, bounded concurrency.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT } from "../config.js";

/** data/decision-suite/<name>. Overridable (DECISION_DATA_DIR env) so tests never touch data/. */
export const dataFile = (name: string) => resolve(process.env.DECISION_DATA_DIR ?? resolve(ROOT, "data", "decision-suite"), name);

export const readJson = <T>(path: string): T | null => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null);
/** Write-then-rename, so an interrupted run never leaves a half-written file behind. */
export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2) + "\n");
  renameSync(`${path}.tmp`, path);
}

export const CONCURRENCY = 3;
/** Runs `fn` over the items, at most `limit` at a time. */
export async function pool<T>(items: T[], fn: (item: T) => Promise<void>, limit = CONCURRENCY): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

/** `--name` and `--name=value` flags; anything not in `allowed` is an error. */
export function parseFlags(argv: string[], allowed: string[]): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  for (const a of argv) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
    if (!m || !allowed.includes(m[1]!)) throw new Error(`unknown argument ${a} (allowed: ${allowed.map((x) => `--${x}`).join(", ")})`);
    out[m[1]!] = m[2] ?? true;
  }
  return out;
}

/** Runs `main` only when the module is the entry point; errors end the process with code 1. */
export async function runMain(moduleUrl: string, main: () => Promise<void> | void): Promise<void> {
  if (!process.argv[1] || moduleUrl !== pathToFileURL(process.argv[1]).href) return;
  try {
    await main();
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
}

export const pct = (x: number) => (Number.isFinite(x) ? `${(100 * x).toFixed(1)}%` : "n/a");
export const showCI = (c: { rate: number; low: number; high: number }) => `${pct(c.rate)} [${pct(c.low)}, ${pct(c.high)}]`;
