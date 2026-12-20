import { useRef, useState } from "react";
import { api } from "./api";
import { Inspector } from "./Inspector";
import type {
  ConfigResponse, Scenario, ScenarioHint, Session, SessionListItem, SessionTotals, SlotName, TraceEvent,
} from "../shared/types";

type ModeChoice = "0" | "1" | "1f";
const MODE_LABEL: Record<ModeChoice, string> = {
  "0": "Mode 0 · Full history",
  "1": "Mode 1 · Orchestrator",
  "1f": "Mode 1 · Forced delegation",
};
const choiceOf = (mode: number, forced?: boolean): ModeChoice | null =>
  mode === 0 ? "0" : mode === 1 ? (forced ? "1f" : "1") : null;
const modeArgs = (c: ModeChoice) => [c === "0" ? 0 : 1, c === "1f"] as const;
const modeLabel = (mode: number, forced?: boolean) => {
  const c = choiceOf(mode, forced);
  return c ? MODE_LABEL[c] : `Mode ${mode}`;
};

export function App() {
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

  return (
    <div className="app" ref={(el) => { if (el && !booted.current) { booted.current = true; void bootstrap(); } }}>
      <header>
        <h1>Multi-Model Scoped-Context Lab</h1>
        <span className="badge">{session ? modeLabel(session.mode, session.forced_delegation) : "no session"}</span>
        <label title="Mode used by New session and scenario starts">
          Mode{" "}
          <select value={modeChoice} onChange={(e) => setModeChoice(e.target.value as ModeChoice)}>
            {(Object.keys(MODE_LABEL) as ModeChoice[]).map((m) => (
              <option key={m} value={m}>{MODE_LABEL[m]}</option>
            ))}
          </select>
        </label>
        <button
          className="small secondary"
          disabled={!session || choiceOf(session.mode, session.forced_delegation) === modeChoice}
          title="Switch the current session to the selected mode (logged as mode_switch)"
          onClick={() => void applyModeToSession()}
        >
          Switch this session
        </button>
        <label>
          Session{" "}
          <select value={session?.id ?? ""} onChange={(e) => void openSession(e.target.value)}>
            {sessions.map((s) => (
              <option key={s.id} value={s.id} title={s.id}>
                {s.name || `${s.id}${s.scenario ? ` [${s.scenario}]` : ""}`} · {modeLabel(s.mode, s.forced_delegation)} · {s.turns} msgs
              </option>
            ))}
          </select>
        </label>
        {renaming ? (
          <span className="rename">
            <input
              autoFocus
              value={renameText}
              placeholder="Session name"
              onChange={(e) => setRenameText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submitRename();
                if (e.key === "Escape") { setRenaming(false); setRenameError(null); }
              }}
            />
            <button className="small" onClick={() => void submitRename()}>Save</button>
            <button className="small secondary" onClick={() => { setRenaming(false); setRenameError(null); }}>Cancel</button>
            {renameError && <span className="rename-error">{renameError}</span>}
          </span>
        ) : (
          <button
            className="small secondary"
            disabled={!session}
            title="Rename this session"
            onClick={() => { setRenameText(session?.name ?? ""); setRenameError(null); setRenaming(true); }}
          >
            Rename
          </button>
        )}
        <button className="small" onClick={() => void start()}>New session</button>
        <label>
          Scenario{" "}
          <select value="" onChange={(e) => e.target.value !== "" && void start(e.target.value === "none" ? undefined : e.target.value)}>
            <option value="">{session?.scenario ? `${session.scenario} (active)` : "None"} — start new…</option>
            <option value="none">None</option>
            {scenarios.map((s) => (
              <option key={s.id} value={s.id}>{s.id} — {s.title}</option>
            ))}
          </select>
        </label>
      </header>

      <main>
        <section className="chat">
          <div className="transcript">
            {session?.transcript.length === 0 && <p className="hint">Send a message to start.</p>}
            {session?.transcript.map((t) => (
              <div key={t.index} className={`msg ${t.role}`}>
                <div className="who">
                  {t.role === "user" ? "You" : `${t.slot ?? "assistant"} · ${t.model ?? ""}`}
                </div>
                {t.attachments?.map((a) => <span key={a} className="chip sent">📎 {a}</span>)}
                <div className="body">{t.text}</div>
              </div>
            ))}
            <div ref={endRef} />
          </div>

          {hint?.turn && (
            <div className="hintbox">
              {hint.idle_before && <div className="idle">⏳ Idle marker: {hint.idle_before.text}</div>}
              <div>
                <b>Next scripted turn {hint.done + 1}/{hint.total}</b> · suggested slot{" "}
                <code>{hint.turn.slot}</code>
                {hint.turn.attachments?.length ? <> · attach {hint.turn.attachments.join(", ")}</> : null}
                <button type="button" className="small" onClick={useHint}>Use hint</button>
              </div>
              <div className="hinttext">{hint.turn.text}</div>
              {hint.turn.checkpoints && <div className="hint">{hint.turn.checkpoints.join(" · ")}</div>}
            </div>
          )}
          {hint && hint.scenario && !hint.turn && <div className="hintbox">Scenario {hint.scenario} script finished.</div>}

          {error && <div className="error">{error}</div>}

          <div className="chips">
            {session &&
              Object.keys(session.attachments).map((n) => (
                <button
                  type="button"
                  key={n}
                  className={`chip ${selected.includes(n) ? "on" : ""}`}
                  title={sentNames.has(n) ? "already in context; click to attach again" : "click to attach to next message"}
                  onClick={() => toggle(n)}
                >
                  {selected.includes(n) ? "✔ " : ""}📎 {n}{sentNames.has(n) ? " (sent)" : ""}
                </button>
              ))}
          </div>
          {pasting && (
            <div className="paste">
              <input placeholder="name, e.g. notes.md" value={pasteName} onChange={(e) => setPasteName(e.target.value)} />
              <textarea placeholder="paste file text" value={pasteText} onChange={(e) => setPasteText(e.target.value)} />
              <button
                type="button"
                className="small"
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
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <select value={slot} onChange={(e) => setSlot(e.target.value as SlotName)} title={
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
            <textarea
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
            <input ref={fileRef} type="file" multiple hidden onChange={(e) => void onFile(e.target.files)} />
            <button type="button" className="secondary" disabled={!session} onClick={() => fileRef.current?.click()}>
              Attach
            </button>
            <button type="button" className="secondary" disabled={!session} onClick={() => setPasting((p) => !p)}>
              Paste
            </button>
            <button disabled={busy || !text.trim() || !session}>{busy ? "Sending…" : "Send"}</button>
          </form>
        </section>

        {session ? <Inspector id={session.id} events={events} totals={totals} /> : <aside />}
      </main>
    </div>
  );
}
