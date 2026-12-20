import { useRef, useState } from "react";
import { api } from "./api";
import { Inspector } from "./Inspector";
import { Scoreboard } from "./Scoreboard";
import { navigate, useView } from "./route";
import type {
  ConfigResponse, Scenario, ScenarioHint, Session, SessionListItem, SessionTotals, SlotName, TraceEvent, Mode,
} from "../shared/types";

type ModeChoice = "0" | "1" | "1f" | "2" | "3";
const MODE_LABEL: Record<ModeChoice, string> = {
  "0": "Mode 0 · Full history",
  "1": "Mode 1 · Orchestrator",
  "1f": "Mode 1 · Forced delegation",
  "2": "Mode 2 · Blackboard",
  "3": "Mode 3 · Summary",
};
const choiceOf = (mode: number, forced?: boolean): ModeChoice | null =>
  mode === 0 ? "0" : mode === 1 ? (forced ? "1f" : "1") : mode === 2 ? "2" : mode === 3 ? "3" : null;
const modeArgs = (c: ModeChoice) => [c === "1f" ? 1 : (Number(c) as Mode), c === "1f"] as const;
const modeLabel = (mode: number, forced?: boolean) => {
  const c = choiceOf(mode, forced);
  return c ? MODE_LABEL[c] : `Mode ${mode}`;
};

export function App() {
  const view = useView();
  const [config, setConfig] = useState<ConfigResponse | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [sessions, setSessions] = useState<SessionListItem[]>([]);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [events, setEvents] = useState<TraceEvent[]>([]);
  const [totals, setTotals] = useState<SessionTotals | null>(null);
  const [hint, setHint] = useState<ScenarioHint | null>(null);
  const [slot, setSlot] = useState<SlotName>("main");
  const [modeChoice, setModeChoice] = useState<ModeChoice>("0");
  const [text, setText] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [pasting, setPasting] = useState(false);
  const [pasteName, setPasteName] = useState("");
  const [pasteText, setPasteText] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const booted = useRef(false);
  const endRef = useRef<HTMLDivElement>(null);
  const scrollToEnd = () => requestAnimationFrame(() => endRef.current?.scrollIntoView({ block: "end" }));
  const fileRef = useRef<HTMLInputElement>(null);

  const fail = (e: unknown) => setError((e as Error).message);

  async function load(id: string) {
    const [s, ev, t, h] = await Promise.all([api.session(id), api.events(id), api.summary(id), api.hint(id)]);
    setSession(s);
    setEvents(ev);
    setTotals(t);
    setHint(h);
    setSessions(await api.sessions());
    scrollToEnd();
  }

  async function start(scenario?: string) {
    try {
      setError(null);
      const s = await api.createSession(...modeArgs(modeChoice), scenario);
      setText("");
      setSelected([]);
      setRenaming(false);
      await load(s.id);
    } catch (e) {
      fail(e);
    }
  }

  async function bootstrap() {
    try {
      setConfig(await api.config());
      setScenarios(await api.scenarios());
      const existing = await api.sessions();
      if (existing[0]) await load(existing[0].id);
      else await start();
    } catch (e) {
      fail(e);
    }
  }

  async function applyModeToSession() {
    if (!session) return;
    try {
      setError(null);
      await api.setMode(session.id, ...modeArgs(modeChoice));
      await load(session.id);
    } catch (e) {
      fail(e);
    }
  }

  async function submitRename() {
    if (!session) return;
    try {
      await api.renameSession(session.id, renameText);
      setRenaming(false);
      setRenameError(null);
      await load(session.id);
    } catch (e) {
      setRenameError((e as Error).message);
    }
  }

  async function openSession(id: string) {
    try {
      setError(null);
      setRenaming(false);
      setText("");
      setSelected([]);
      await load(id);
    } catch (e) {
      fail(e);
    }
  }

  async function send() {
    if (!session || !text.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.sendTurn(session.id, text, slot, selected);
      setText("");
      setSelected([]);
    } catch (e) {
      fail(e);
    }
    try {
      await load(session.id);
    } catch (e) {
      fail(e);
    }
    setBusy(false);
  }

  async function addAttachment(name: string, body: string) {
    if (!session || !name.trim()) return;
    try {
      await api.addAttachment(session.id, name.trim(), body);
      setSession(await api.session(session.id));
      setSelected((s) => (s.includes(name.trim()) ? s : [...s, name.trim()]));
    } catch (e) {
      fail(e);
    }
  }

  async function onFile(files: FileList | null) {
    for (const f of Array.from(files ?? [])) await addAttachment(f.name, await f.text());
    if (fileRef.current) fileRef.current.value = "";
  }

  function useHint() {
    if (!hint?.turn) return;
    setText(hint.turn.text);
    if (hint.turn.slot) setSlot(hint.turn.slot);
    setSelected(hint.turn.attachments ?? []);
  }

  const sentNames = new Set(session?.transcript.flatMap((t) => t.attachments ?? []));
  const toggle = (n: string) => setSelected((s) => (s.includes(n) ? s.filter((x) => x !== n) : [...s, n]));

  const btn = "inline-flex h-8 shrink-0 items-center justify-center rounded-md px-3 text-xs font-medium transition-colors disabled:cursor-default disabled:opacity-50";
  const primary = `${btn} bg-indigo-600 text-white hover:bg-indigo-500`;
  const outline = `${btn} border border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-100`;
  const ghost = `${btn} text-zinc-600 hover:bg-zinc-200/70`;
  const field = "h-8 min-w-0 rounded-md border border-zinc-300 bg-white px-2 text-xs text-zinc-800 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20";
  const modeTone = session?.mode === 0
    ? "bg-zinc-100 text-zinc-700 ring-zinc-300"
    : session?.mode === 2
      ? "bg-emerald-50 text-emerald-800 ring-emerald-300"
      : session?.mode === 3
        ? "bg-sky-50 text-sky-800 ring-sky-300"
    : session?.forced_delegation
      ? "bg-amber-50 text-amber-800 ring-amber-300"
      : "bg-indigo-50 text-indigo-700 ring-indigo-300";

  return (
    <div className="flex h-screen min-w-0 flex-col overflow-hidden" ref={(el) => { if (el && view === "chat" && !booted.current) { booted.current = true; void bootstrap(); } }}>
      <header className="shrink-0 border-b border-zinc-200 bg-white px-4 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="text-sm font-semibold tracking-tight text-zinc-900">Model Mixer</h1>
          <nav className="flex shrink-0 items-center rounded-md border border-zinc-200 bg-zinc-100 p-0.5" aria-label="View">
            {(["chat", "scoreboard"] as const).map((v) => (
              <button
                key={v}
                aria-current={view === v ? "page" : undefined}
                className={`h-6 rounded px-2.5 text-xs font-medium transition-colors ${view === v ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-800"}`}
                onClick={() => navigate(v)}
              >
                {v === "chat" ? "Chat" : "Scoreboard"}
              </button>
            ))}
          </nav>
          {view === "chat" && (
            <span className={`whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${modeTone}`}>
              {session ? modeLabel(session.mode, session.forced_delegation) : "no session"}
            </span>
          )}
          {view === "chat" && <div className="flex min-w-0 flex-1 items-center gap-2">
            <label className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-zinc-500">
              Session
              <select className={`${field} min-w-0 flex-1 truncate`} value={session?.id ?? ""} onChange={(e) => void openSession(e.target.value)}>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id} title={s.id}>
                    {s.name || `${s.id}${s.scenario ? ` [${s.scenario}]` : ""}`} · {modeLabel(s.mode, s.forced_delegation)} · {s.turns} msgs
                  </option>
                ))}
              </select>
            </label>
            {renaming ? (
              <span className="flex min-w-0 items-center gap-1.5">
                <input
                  autoFocus
                  className={`${field} w-40`}
                  value={renameText}
                  placeholder="Session name"
                  onChange={(e) => setRenameText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void submitRename();
                    if (e.key === "Escape") { setRenaming(false); setRenameError(null); }
                  }}
                />
                <button className={primary} onClick={() => void submitRename()}>Save</button>
                <button className={outline} onClick={() => { setRenaming(false); setRenameError(null); }}>Cancel</button>
                {renameError && <span className="truncate text-xs text-red-600" title={renameError}>{renameError}</span>}
              </span>
            ) : (
              <button
                className={outline}
                disabled={!session}
                title="Rename this session"
                onClick={() => { setRenameText(session?.name ?? ""); setRenameError(null); setRenaming(true); }}
              >
                Rename
              </button>
            )}
          </div>}
        </div>
        {view === "chat" && <div className="mt-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-2 text-xs text-zinc-500">
          <label className="flex items-center gap-1.5" title="Mode used by New session and scenario starts">
            Mode
            <select className={field} value={modeChoice} onChange={(e) => setModeChoice(e.target.value as ModeChoice)}>
              {(Object.keys(MODE_LABEL) as ModeChoice[]).map((m) => (
                <option key={m} value={m}>{MODE_LABEL[m]}</option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1.5">
            Scenario
            <select className={`${field} max-w-64`} value="" onChange={(e) => e.target.value !== "" && void start(e.target.value === "none" ? undefined : e.target.value)}>
              <option value="">{session?.scenario ? `${session.scenario} (active)` : "None"} — start new…</option>
              <option value="none">None</option>
              {scenarios.map((s) => (
                <option key={s.id} value={s.id}>{s.id} — {s.title}</option>
              ))}
            </select>
          </label>
          <button className={primary} onClick={() => void start()}>+ New session</button>
          <span className="mx-1 h-5 w-px bg-zinc-200" />
          <button
            className={outline}
            disabled={!session || choiceOf(session.mode, session.forced_delegation) === modeChoice}
            title="Switch the current session to the selected mode (logged as mode_switch)"
            onClick={() => void applyModeToSession()}
          >
            Switch this session
          </button>
        </div>}
      </header>

      {view === "scoreboard" ? <Scoreboard /> : <main className="grid min-h-0 flex-1 grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <section className="flex min-h-0 min-w-0 flex-col bg-zinc-50">
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overflow-x-hidden px-4 py-4">
            {session?.transcript.length === 0 && <p className="text-sm text-zinc-500">Send a message to start.</p>}
            {session?.transcript.map((t) => (
              <div
                key={t.index}
                className={`min-w-0 max-w-[88%] rounded-xl border px-3.5 py-2.5 text-sm leading-relaxed shadow-sm ${
                  t.role === "user"
                    ? "self-end border-indigo-200 bg-indigo-50 text-indigo-950"
                    : "self-start border-zinc-200 bg-white text-zinc-800"
                }`}
              >
                <div className="mb-1 flex items-center gap-1.5 text-[11px] text-zinc-500">
                  {t.role === "user" ? (
                    <span className="font-medium">You</span>
                  ) : (
                    <>
                      <span className="rounded-full bg-zinc-100 px-2 py-0.5 font-medium text-zinc-700">{t.slot ?? "assistant"}</span>
                      <span className="truncate font-mono">{t.model ?? ""}</span>
                    </>
                  )}
                </div>
                {t.attachments?.length ? (
                  <div className="mb-1.5 flex flex-wrap gap-1">
                    {t.attachments.map((a) => (
                      <span key={a} className="rounded-md border border-zinc-200 bg-white/70 px-1.5 py-0.5 text-[11px] text-zinc-600">📎 {a}</span>
                    ))}
                  </div>
                ) : null}
                <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{t.text}</div>
              </div>
            ))}
            <div ref={endRef} />
          </div>

          <div className="shrink-0 space-y-2 border-t border-zinc-200 bg-zinc-50/95 px-4 py-3">
            {hint?.turn && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                {hint.idle_before && <div className="mb-1 font-semibold text-amber-800">⏳ Idle marker: {hint.idle_before.text}</div>}
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                  <b>Next scripted turn {hint.done + 1}/{hint.total}</b>
                  <span>· suggested slot <code className="rounded bg-amber-100 px-1 font-mono">{hint.turn.slot}</code></span>
                  {hint.turn.attachments?.length ? <span>· attach {hint.turn.attachments.join(", ")}</span> : null}
                  <button type="button" className={`${primary} ml-auto h-7`} onClick={useHint}>Use hint</button>
                </div>
                <div className="mt-1 max-h-24 overflow-y-auto break-words italic text-amber-900">{hint.turn.text}</div>
                {hint.turn.checkpoints && <div className="mt-1 text-amber-700">{hint.turn.checkpoints.join(" · ")}</div>}
              </div>
            )}
            {hint && hint.scenario && !hint.turn && (
              <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-900">Scenario {hint.scenario} script finished.</div>
            )}

            {error && <div className="break-words rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}

            {session && Object.keys(session.attachments).length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {Object.keys(session.attachments).map((n) => (
                  <button
                    type="button"
                    key={n}
                    className={`max-w-full truncate rounded-md border px-2 py-0.5 text-xs transition-colors ${
                      selected.includes(n)
                        ? "border-emerald-300 bg-emerald-50 text-emerald-800"
                        : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-100"
                    }`}
                    title={sentNames.has(n) ? "already in context; click to attach again" : "click to attach to next message"}
                    onClick={() => toggle(n)}
                  >
                    {selected.includes(n) ? "✔ " : ""}📎 {n}{sentNames.has(n) ? " (sent)" : ""}
                  </button>
                ))}
              </div>
            )}
            {pasting && (
              <div className="flex min-w-0 gap-2">
                <input className={`${field} w-36`} placeholder="name, e.g. notes.md" value={pasteName} onChange={(e) => setPasteName(e.target.value)} />
                <textarea
                  className="h-16 min-w-0 flex-1 resize-none rounded-md border border-zinc-300 bg-white p-2 font-mono text-xs focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                  placeholder="paste file text"
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                />
                <button
                  type="button"
                  className={primary}
                  onClick={() => {
                    void addAttachment(pasteName, pasteText);
                    setPasting(false);
                    setPasteName("");
                    setPasteText("");
                  }}
                >
                  Add
                </button>
              </div>
            )}
            <form
              className="flex min-w-0 flex-col gap-2 rounded-xl border border-zinc-300 bg-white p-2 shadow-sm focus-within:border-indigo-400"
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
            >
              <textarea
                className="max-h-40 min-h-[3.5rem] w-full resize-none bg-transparent px-1 py-1 text-sm [field-sizing:content] placeholder:text-zinc-400 focus:outline-none"
                value={text}
                placeholder="Type a message…"
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <div className="flex min-w-0 items-center gap-1.5">
                <select
                  className={`${field} max-w-[50%] truncate`}
                  value={slot}
                  onChange={(e) => setSlot(e.target.value as SlotName)}
                  title={
                    session?.mode === 1 && !session.forced_delegation
                      ? "Mode 1: main orchestrates every turn and may delegate; this pick is not used"
                      : session?.forced_delegation
                        ? "Scripted slot: answers this turn from main's brief only"
                        : "Model for this turn"
                  }
                >
                  {config &&
                    (Object.keys(config.slots) as SlotName[]).map((n) => (
                      <option key={n} value={n}>
                        {n} ({config.slots[n].provider}: {config.slots[n].model})
                      </option>
                    ))}
                </select>
                <input ref={fileRef} type="file" multiple hidden onChange={(e) => void onFile(e.target.files)} />
                <button type="button" className={ghost} disabled={!session} onClick={() => fileRef.current?.click()}>
                  Attach
                </button>
                <button type="button" className={ghost} disabled={!session} onClick={() => setPasting((p) => !p)}>
                  Paste
                </button>
                <button className={`${primary} ml-auto px-4`} disabled={busy || !text.trim() || !session}>{busy ? "Sending…" : "Send"}</button>
              </div>
            </form>
          </div>
        </section>

        {session ? <Inspector id={session.id} session={session} events={events} totals={totals} windowTurns={config?.defaults.window_turns ?? 2} /> : <aside className="border-l border-zinc-200 bg-white" />}
      </main>}
    </div>
  );
}
