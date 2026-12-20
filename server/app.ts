import { Hono } from "hono";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT, SLOT_NAMES, loadConfig, providerAvailable } from "./config.js";
import { createSession, listSessions, loadSession, logEvent, readEvents, readRawJsonl, saveSession, setSessionName, validId } from "./sessions.js";
import { HttpError, runTurn } from "./turns.js";
import { computeTotals } from "./totals.js";
import { optionsFromRequest, readReplaySummaries, readReplaySummary, runReplay } from "./replay.js";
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

app.post("/api/sessions", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { mode?: unknown; forced_delegation?: unknown; scenario?: Session["scenario"]; name?: unknown };
  const { mode, forced } = parseMode(body, loadConfig().defaults.mode);
  if (body.scenario && !getScenario(body.scenario)) throw new HttpError(400, "bad scenario");
  const sc = body.scenario ? getScenario(body.scenario) : undefined;
  if (body.name !== undefined && typeof body.name !== "string") throw new HttpError(400, "name must be a string");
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
  if (name.length > 120) throw new HttpError(400, "name too long (max 120 chars)");
  return serialized(c.req.param("id"), async () => {
    const s = need(c.req.param("id"));
    if (name !== s.name) setSessionName(s, name, "rename");
    return c.json(s);
  });
});

app.post("/api/sessions/:id/turns", async (c) => {
  need(c.req.param("id"));
  const body = (await c.req.json().catch(() => null)) as TurnRequest | null;
  if (!body) throw new HttpError(400, "invalid JSON body");
  return serialized(c.req.param("id"), async () => c.json(await runTurn(need(c.req.param("id")), body)));
});

app.post("/api/sessions/:id/mode", async (c) => {
  need(c.req.param("id"));
  const body = (await c.req.json().catch(() => ({}))) as { mode?: unknown; forced_delegation?: unknown };
  if (body.mode === undefined) throw new HttpError(400, "mode is required");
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
  const body = (await c.req.json().catch(() => ({}))) as { name?: string; text?: string };
  if (!body.name || typeof body.text !== "string") throw new HttpError(400, "name and text are required");
  if (body.name.length > 120 || /[\\/\0]/.test(body.name)) throw new HttpError(400, "bad attachment name");
  if (body.text.length > 400_000) throw new HttpError(400, "attachment too large (max 400000 chars)");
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
  return serialized(c.req.param("id"), async () => c.json(await askArtifacts(need(c.req.param("id")), question)));
});

app.post("/api/sessions/:id/events", async (c) => {
  need(c.req.param("id"));
  const body = (await c.req.json().catch(() => null)) as MonitorEventRequest | null;
  if (!body || typeof body !== "object") throw new HttpError(400, "invalid JSON body");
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
app.post("/api/scopes/query", async (c) => c.json(await queryScopes(getScopeStore(), (await jsonBody(c)) as unknown as ScopeQueryRequest)));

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
  await runReplay(optionsFromRequest(body));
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
const dist = resolve(ROOT, "dist");
if (existsSync(dist)) {
  app.get("*", (c) => {
    const p = new URL(c.req.url).pathname;
    const file = resolve(dist, "." + (p === "/" ? "/index.html" : p));
    const target = file.startsWith(dist) && existsSync(file) && !file.endsWith(dist) ? file : resolve(dist, "index.html");
    const type = target.endsWith(".js") ? "text/javascript" : target.endsWith(".css") ? "text/css" : target.endsWith(".html") ? "text/html" : "application/octet-stream";
    return c.body(readFileSync(target), 200, { "Content-Type": type });
  });
}
