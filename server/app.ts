import { Hono } from "hono";
import { readFileSync, existsSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { ROOT, SLOT_NAMES, loadConfig, providerAvailable } from "./config.js";
import { createSession, listSessions, loadSession, logEvent, readEvents, readRawJsonl, saveSession, setSessionName, validId } from "./sessions.js";
import { HttpError, runTurn } from "./turns.js";
import { computeTotals } from "./totals.js";
import { isReplayRunning, optionsFromRequest, readReplaySummaries, readReplaySummary, runReplay } from "./replay.js";
import { askArtifacts } from "./artifacts.js";
import { ingestMonitorEvent } from "./triage.js";
import { readM5Summary } from "./eval-m5.js";
import { readM6Summary } from "./eval-m6.js";
import { getScopeStore, isVirtualScopeId, queryScopes } from "./scopes.js";
import { loadWorkspaceView } from "./workspace-demo.js";
import { SCENARIOS, getScenario, nextHint, scenarioIds } from "./scenarios.js";
import type { ScopeQueryRequest, ArtifactsResponse, ConfigResponse, Mode, MonitorEventRequest, MonitorEventsResponse, ReplayRunRequest, ReplaysResponse, Session, TurnRequest } from "../shared/types.js";

export const app = new Hono();

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
  console.error("unhandled error:", err.message);
  return c.json({ error: "internal error" }, 500);
});

/** localhost / 127.0.0.1 / [::1], any port. */
const LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;
const isLocalOrigin = (origin: string): boolean => {
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && LOCAL_HOST_RE.test(u.host);
  } catch {
    return false;
  }
};

/**
 * Local-only API guard (defensive: this server holds provider keys and can start paid runs).
 *   - Host, when present, must be a loopback name: blocks DNS rebinding.
 *   - Origin, when present, must be a loopback origin: blocks other web pages from driving the API.
 *   - POST/PATCH/PUT/DELETE with a body must be application/json, so a cross-site "simple" form/text POST never
 *     reaches a handler (and a JSON one needs a CORS preflight, which this server does not answer).
 * Requests without Host/Origin (in-process app.request, curl) pass.
 */
app.use("/api/*", async (c, next) => {
  const host = c.req.header("host");
  if (host !== undefined && !LOCAL_HOST_RE.test(host.trim())) throw new HttpError(403, "forbidden: this API only answers on localhost");
  const origin = c.req.header("origin");
  if (origin !== undefined && !isLocalOrigin(origin.trim())) throw new HttpError(403, "forbidden: cross-origin requests are not allowed");
  const method = c.req.method.toUpperCase();
  if (method === "POST" || method === "PATCH" || method === "PUT" || method === "DELETE") {
    const len = c.req.header("content-length");
    const hasBody = len !== undefined ? Number(len) > 0 : c.req.header("transfer-encoding") !== undefined || c.req.raw.body !== null;
    if (hasBody && !/^application\/json\b/i.test((c.req.header("content-type") ?? "").trim()))
      throw new HttpError(415, "Content-Type must be application/json");
  }
  await next();
});

/** 409 while a replay runs: it forces providers process-wide, so a live call would silently use the replay's provider. */
function rejectDuringReplay(): void {
  if (isReplayRunning()) throw new HttpError(409, "replay in progress: try again when it has finished");
}

/** JSON body as an object ({} when missing, unparseable or not an object). */
const objectBody = async (c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> => {
  const b = await c.req.json().catch(() => null);
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
};

app.get("/api/health", (c) => c.json({ ok: true, time: new Date().toISOString() }));

app.get("/api/config", (c) => {
  const cfg = loadConfig();
  const slots = Object.fromEntries(
    SLOT_NAMES.map((n) => [n, { ...cfg.slots[n], available: providerAvailable(cfg.slots[n].provider) }]),
  ) as ConfigResponse["slots"];
  const body: ConfigResponse = {
    slots,
    defaults: cfg.defaults,
    providers: { mock: { available: true }, openrouter: { available: providerAvailable("openrouter") }, "claude-cli": { available: providerAvailable("claude-cli") }, "opencode-go": { available: providerAvailable("opencode-go") } },
  };
  return c.json(body);
});

app.get("/api/sessions", (c) => c.json(listSessions()));

/** Parse { mode, forced_delegation } for session creation / mode switch (modes 0-3). */
function parseMode(body: { mode?: unknown; forced_delegation?: unknown }, fallback: number): { mode: Mode; forced: boolean } {
  const mode = body.mode ?? fallback;
  if (mode !== 0 && mode !== 1 && mode !== 2 && mode !== 3) throw new HttpError(400, "mode must be 0, 1, 2 or 3");
  if (body.forced_delegation !== undefined && typeof body.forced_delegation !== "boolean")
    throw new HttpError(400, "forced_delegation must be a boolean");
  if (body.forced_delegation === true && mode !== 1) throw new HttpError(400, "forced_delegation requires mode 1");
  return { mode, forced: body.forced_delegation === true };
}

const MAX_NAME_CHARS = 120;

app.post("/api/sessions", async (c) => {
  const body = (await objectBody(c)) as { mode?: unknown; forced_delegation?: unknown; scenario?: unknown; name?: unknown };
  const { mode, forced } = parseMode(body, loadConfig().defaults.mode);
  if (body.scenario !== undefined && body.scenario !== null && typeof body.scenario !== "string") throw new HttpError(400, "bad scenario");
  const sc = body.scenario ? getScenario(body.scenario as string) : undefined;
  if (body.scenario && !sc) throw new HttpError(400, "bad scenario");
  if (body.name !== undefined && typeof body.name !== "string") throw new HttpError(400, "name must be a string");
  if (body.name !== undefined && body.name.trim().length > MAX_NAME_CHARS) throw new HttpError(400, `name too long (max ${MAX_NAME_CHARS} chars)`);
  const name = body.name?.trim() || (sc ? `Scenario ${sc.id} · ${sc.title}` : undefined);
  return c.json(createSession(mode, sc?.id, sc?.attachments, forced, name), 201);
});

app.get("/api/scenarios", (c) => c.json(scenarioIds.map((id) => SCENARIOS[id])));
app.get("/api/scenarios/:id", (c) => {
  const sc = getScenario(c.req.param("id"));
  if (!sc) throw new HttpError(404, "scenario not found");
  return c.json(sc);
});

/**
 * Per-session serialization of mutating requests: a turn (incl. its Mode 2 patch / Mode 3 summary
 * refresh) finishes and persists before the next turn, mode switch or attachment change on the same
 * session starts, and each request re-loads the session from disk inside the lock.
 */
const locks = new Map<string, Promise<unknown>>();
function serialized<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(id) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(id, tail);
  void tail.then(() => {
    if (locks.get(id) === tail) locks.delete(id);
  });
  return run;
}

function need(id: string): Session {
  if (!validId(id)) throw new HttpError(400, "bad session id");
  const s = loadSession(id);
  if (!s) throw new HttpError(404, "session not found");
  return s;
}

app.get("/api/sessions/:id", (c) => c.json(need(c.req.param("id"))));
app.get("/api/sessions/:id/summary", (c) => c.json(computeTotals(readEvents(need(c.req.param("id")).id))));
app.get("/api/sessions/:id/hint", (c) => c.json(nextHint(need(c.req.param("id")))));

app.patch("/api/sessions/:id", async (c) => {
  need(c.req.param("id"));
  const body = (await c.req.json().catch(() => null)) as { name?: unknown } | null;
  if (!body || typeof body.name !== "string") throw new HttpError(400, "name (string) is required");
  const name = body.name.trim();
  if (!name) throw new HttpError(400, "name must not be blank");
  if (name.length > MAX_NAME_CHARS) throw new HttpError(400, `name too long (max ${MAX_NAME_CHARS} chars)`);
  rejectDuringReplay();
  return serialized(c.req.param("id"), async () => {
    const s = need(c.req.param("id"));
    if (name !== s.name) setSessionName(s, name, "rename");
    return c.json(s);
  });
});

app.post("/api/sessions/:id/turns", async (c) => {
  need(c.req.param("id"));
  const body = (await c.req.json().catch(() => null)) as TurnRequest | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "invalid JSON body");
  rejectDuringReplay();
  return serialized(c.req.param("id"), async () => c.json(await runTurn(need(c.req.param("id")), body)));
});

app.post("/api/sessions/:id/mode", async (c) => {
  need(c.req.param("id"));
  const body = (await objectBody(c)) as { mode?: unknown; forced_delegation?: unknown };
  if (body.mode === undefined) throw new HttpError(400, "mode is required");
  rejectDuringReplay();
  return serialized(c.req.param("id"), async () => {
    const s = need(c.req.param("id"));
    const { mode, forced } = parseMode(body, s.mode);
    const from = s.mode;
    const forcedFrom = Boolean(s.forced_delegation);
    s.mode = mode;
    s.forced_delegation = forced;
    saveSession(s);
    logEvent({
      session: s.id,
      event: "mode_switch",
      turn: s.transcript.length,
      from,
      to: s.mode,
      forced_from: forcedFrom,
      forced_to: forced,
    });
    return c.json(s);
  });
});

app.post("/api/sessions/:id/attachments", async (c) => {
  need(c.req.param("id"));
  const body = (await objectBody(c)) as { name?: unknown; text?: unknown };
  if (typeof body.name !== "string" || !body.name || typeof body.text !== "string") throw new HttpError(400, "name and text are required");
  if (body.name.length > 120 || /[\\/\0]/.test(body.name)) throw new HttpError(400, "bad attachment name");
  if (body.text.length > 400_000) throw new HttpError(400, "attachment too large (max 400000 chars)");
  rejectDuringReplay();
  const name = body.name;
  const text = body.text;
  return serialized(c.req.param("id"), async () => {
    const s = need(c.req.param("id"));
    s.attachments[name] = text;
    saveSession(s);
    return c.json({ name, chars: text.length }, 201);
  });
});

app.get("/api/sessions/:id/events", (c) => {
  need(c.req.param("id"));
  return c.json(readEvents(c.req.param("id")));
});

// ---- M5: artifact registry + monitor triage gate ----
app.get("/api/sessions/:id/artifacts", (c) =>
  c.json({ artifacts: need(c.req.param("id")).artifacts ?? [] } satisfies ArtifactsResponse),
);

app.post("/api/sessions/:id/ask-artifacts", async (c) => {
  need(c.req.param("id"));
  const body = (await c.req.json().catch(() => null)) as { question?: unknown } | null;
  if (!body || typeof body.question !== "string" || !body.question.trim()) throw new HttpError(400, "question (string) is required");
  const question = body.question;
  rejectDuringReplay();
  return serialized(c.req.param("id"), async () => c.json(await askArtifacts(need(c.req.param("id")), question)));
});

app.post("/api/sessions/:id/events", async (c) => {
  need(c.req.param("id"));
  const body = (await c.req.json().catch(() => null)) as MonitorEventRequest | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "invalid JSON body");
  rejectDuringReplay();
  return serialized(c.req.param("id"), async () => c.json(await ingestMonitorEvent(need(c.req.param("id")), body)));
});

// NOTE: GET /api/sessions/:id/events (above) is the raw trace and keeps returning a plain array, so the monitor
// audit log lives next to it at /monitor-events.
app.get("/api/sessions/:id/monitor-events", (c) => {
  const s = need(c.req.param("id"));
  return c.json({ events: s.monitor_events ?? [], notes: s.monitor_notes ?? [] } satisfies MonitorEventsResponse);
});

app.get("/api/sessions/:id/export", (c) => {
  const id = c.req.param("id");
  need(id);
  const raw = readRawJsonl(id) ?? "";
  return c.body(raw, 200, {
    "Content-Type": "application/x-ndjson",
    "Content-Disposition": `attachment; filename="${id}.jsonl"`,
  });
});

// ---- M6: scoped contexts. Write-local (concrete scope:<id> only); scope:* is a read-only virtual view. ----
const jsonBody = async (c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> => {
  const b = await c.req.json().catch(() => null);
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new HttpError(400, "invalid JSON body");
  return b as Record<string, unknown>;
};

app.get("/api/scopes", (c) => c.json(getScopeStore().index()));

app.post("/api/scopes", async (c) => {
  const b = await jsonBody(c);
  return c.json(getScopeStore().createScope({ id: b.id, title: b.title, status: b.status, summary: b.summary }), 201);
});

// Registered before the /:id routes.
app.post("/api/scopes/query", async (c) => {
  const body = (await jsonBody(c)) as unknown as ScopeQueryRequest;
  rejectDuringReplay(); // synthesis calls the cheap slot, which a running replay may have re-pointed
  return c.json(await queryScopes(getScopeStore(), body));
});

app.patch("/api/scopes/:id", async (c) => {
  const b = await jsonBody(c);
  return c.json(getScopeStore().updateScope(c.req.param("id"), { title: b.title, status: b.status, summary: b.summary }));
});

app.post("/api/scopes/:id/messages", async (c) => {
  const id = c.req.param("id");
  if (isVirtualScopeId(id)) throw new HttpError(405, "scope:* is a read-only virtual view; writes must target a concrete scope:<id>");
  const b = await jsonBody(c);
  return c.json(getScopeStore().appendMessage(id, { episode_id: b.episode_id, role: b.role, content: b.content, timestamp: b.timestamp }), 201);
});

app.post("/api/scopes/:id/promote", async (c) => {
  const id = c.req.param("id");
  if (isVirtualScopeId(id)) throw new HttpError(405, "scope:* is a read-only virtual view; writes must target a concrete scope:<id>");
  const b = await jsonBody(c);
  return c.json(getScopeStore().promote(id, { text: b.text, kind: b.kind, episode_id: b.episode_id }), 201);
});

app.get("/api/scopes/:id/episodes/:episodeId", (c) => c.json(getScopeStore().episode(c.req.param("id"), c.req.param("episodeId"))));

// ---- Scoreboard (replay summaries under data/replays/) ----
app.get("/api/replays", (c) => c.json({ scenarios: readReplaySummaries() } satisfies ReplaysResponse));

// Registered before /:scenario so "run" is never read as a scenario id.
app.post("/api/replays/run", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as ReplayRunRequest | null;
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "invalid JSON body");
  const options = optionsFromRequest(body);
  if (isReplayRunning()) throw new HttpError(409, "replay in progress: wait for it to finish before starting another");
  if (locks.size > 0) throw new HttpError(409, "a live session request is in progress: try again when it has finished");
  await runReplay(options);
  return c.json({ scenarios: readReplaySummaries() } satisfies ReplaysResponse);
});

// Scenario E (M5 benchmark, npm run eval:m5). Registered before /:scenario.
app.get("/api/replays/m5", (c) => {
  const m5 = readM5Summary();
  if (!m5) throw new HttpError(404, "no Scenario E run yet (npm run eval:m5)");
  return c.json(m5);
});

// Scenario F (M6 benchmark, npm run eval:m6). Registered before /:scenario.
app.get("/api/replays/m6", (c) => {
  const m6 = readM6Summary();
  if (!m6) throw new HttpError(404, "no Scenario F run yet (npm run eval:m6)");
  return c.json(m6);
});

app.get("/api/replays/:scenario", (c) => {
  const sc = readReplaySummary(c.req.param("scenario").toUpperCase());
  if (!sc) throw new HttpError(404, "no replay for that scenario");
  return c.json(sc);
});

app.get("/api/workspace-demo", (c) => c.json(loadWorkspaceView()));

// Serve the built UI when present (npm run build && npm start).
/**
 * File to serve for a URL path: a regular file strictly inside `distDir`, else index.html (SPA fallback).
 * Directories and anything outside `distDir` (incl. a sibling such as "dist-old") fall back too.
 */
export function resolveStaticFile(distDir: string, pathname: string): string {
  const index = resolve(distDir, "index.html");
  const file = resolve(distDir, "." + (pathname === "/" ? "/index.html" : pathname));
  if (!file.startsWith(distDir + sep)) return index;
  try {
    return statSync(file).isFile() ? file : index;
  } catch {
    return index;
  }
}

const dist = resolve(ROOT, "dist");
if (existsSync(dist)) {
  app.get("*", (c) => {
    const target = resolveStaticFile(dist, new URL(c.req.url).pathname);
    if (!existsSync(target)) throw new HttpError(404, "not found");
    const type = target.endsWith(".js") ? "text/javascript" : target.endsWith(".css") ? "text/css" : target.endsWith(".html") ? "text/html" : "application/octet-stream";
    return c.body(readFileSync(target), 200, { "Content-Type": type });
  });
}
