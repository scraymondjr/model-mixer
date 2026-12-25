import { appendFileSync, existsSync, rmSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { sessionsDir } from "./config.js";
import type { Mode, Session, SessionListItem, TraceEvent } from "../shared/types.js";

const ID_RE = /^s_[A-Za-z0-9_-]{1,40}$/;
export const validId = (id: string) => ID_RE.test(id);

const jsonlPath = (id: string) => resolve(sessionsDir(), `${id}.jsonl`);
const statePath = (id: string) => resolve(sessionsDir(), `${id}.state.json`);

export function createSession(
  mode: Mode,
  scenario?: Session["scenario"],
  attachments: Record<string, string> = {},
  forcedDelegation = false,
  name?: string,
): Session {
  mkdirSync(sessionsDir(), { recursive: true });
  const id = `s_${new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}_${randomBytes(2).toString("hex")}`;
  const s: Session = {
    id,
    created: new Date().toISOString(),
    mode,
    forced_delegation: mode === 1 && forcedDelegation,
    ...(name ? { name } : {}),
    scenario,
    transcript: [],
    attachments: { ...attachments },
  };
  saveSession(s);
  writeFileSync(jsonlPath(id), "");
  return s;
}

export function loadSession(id: string): Session | null {
  if (!validId(id) || !existsSync(statePath(id))) return null;
  return JSON.parse(readFileSync(statePath(id), "utf8")) as Session;
}

/** Write-then-rename, so a crash or a full disk mid-write never leaves a truncated state file behind. */
export function saveSession(s: Session): void {
  const path = statePath(s.id);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, path);
}

/** Remove a session's state + trace files (used by the replay runner after copying its trace). */
export function deleteSession(id: string): void {
  if (!validId(id)) return;
  rmSync(statePath(id), { force: true });
  rmSync(`${statePath(id)}.tmp`, { force: true });
  rmSync(jsonlPath(id), { force: true });
}

export function listSessions(): SessionListItem[] {
  if (!existsSync(sessionsDir())) return [];
  return readdirSync(sessionsDir())
    .filter((f) => f.endsWith(".state.json"))
    .flatMap((f): Session[] => {
      // One corrupt or truncated state file must not take the whole session list down.
      try {
        const s = JSON.parse(readFileSync(resolve(sessionsDir(), f), "utf8")) as Session;
        if (s && typeof s === "object" && typeof s.id === "string" && typeof s.created === "string" && Array.isArray(s.transcript)) return [s];
        console.warn(`skipping session file with an unexpected shape: ${f}`);
      } catch (e) {
        console.warn(`skipping unreadable session file ${f}: ${(e as Error).message}`);
      }
      return [];
    })
    .map((s) => ({
      id: s.id,
      created: s.created,
      name: s.name,
      mode: s.mode,
      forced_delegation: Boolean(s.forced_delegation),
      turns: s.transcript.length,
      scenario: s.scenario,
    }))
    .sort((a, b) => b.created.localeCompare(a.created));
}

/**
 * Set the session name and persist it. Manual renames log a session_rename event; auto-naming does
 * not (the name is derivable from the first user_turn, and c2's export test pins the exact event list).
 */
export function setSessionName(s: Session, name: string, source: "rename" | "auto"): void {
  const from = s.name;
  s.name = name;
  saveSession(s);
  if (source === "auto") return;
  logEvent({
    session: s.id,
    event: "session_rename",
    turn: s.transcript.filter((t) => t.role === "user").length,
    ...(from ? { from } : {}),
    to: name,
    source,
  });
}

/** Name derived from the first user message: whitespace collapsed, max 48 chars incl. trailing "…". */
export function autoName(text: string, max = 48): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : t.slice(0, max - 1).trimEnd() + "…";
}

/** Append one trace event (one JSON line). */
type Unstamped<T> = T extends unknown ? Omit<T, "ts"> : never;
export function logEvent(e: Unstamped<TraceEvent>): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...e });
  appendFileSync(jsonlPath((e as { session: string }).session), line + "\n");
}

export function readEvents(id: string): TraceEvent[] {
  if (!validId(id) || !existsSync(jsonlPath(id))) return [];
  const out: TraceEvent[] = [];
  let bad = 0;
  for (const l of readFileSync(jsonlPath(id), "utf8").split("\n")) {
    if (!l.trim()) continue;
    // A half-written line (crash mid-append) is skipped; the rest of the trace stays readable.
    try {
      out.push(JSON.parse(l) as TraceEvent);
    } catch {
      bad++;
    }
  }
  if (bad) console.warn(`trace ${id}: skipped ${bad} unparseable line(s)`);
  return out;
}

export function readRawJsonl(id: string): string | null {
  if (!validId(id) || !existsSync(jsonlPath(id))) return null;
  return readFileSync(jsonlPath(id), "utf8");
}
