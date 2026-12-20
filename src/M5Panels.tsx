import { useState } from "react";
import type { AskArtifactsResponse, MonitorEventRecord, Session, SessionArtifact } from "../shared/types";
import { api } from "./api";

export const artifactCount = (s: Session) => s.artifacts?.length ?? 0;
export const monitorCount = (s: Session) => s.monitor_events?.length ?? 0;

const usd = (x: number | null) => (x == null ? "n/a" : x === 0 ? "$0" : `$${x.toFixed(6)}`);
const KIND_TONE: Record<string, string> = {
  github_repo: "bg-indigo-50 text-indigo-700 ring-indigo-200",
  github_pr: "bg-violet-50 text-violet-700 ring-violet-200",
  github_issue: "bg-amber-50 text-amber-700 ring-amber-200",
  github_actions_run: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  url: "bg-sky-50 text-sky-700 ring-sky-200",
  file_path: "bg-zinc-100 text-zinc-700 ring-zinc-300",
  code_block: "bg-rose-50 text-rose-700 ring-rose-200",
};
const DECISION_TONE: Record<string, string> = {
  dropped_unchanged: "bg-zinc-100 text-zinc-600 ring-zinc-300",
  ignore: "bg-sky-50 text-sky-700 ring-sky-200",
  note: "bg-amber-50 text-amber-800 ring-amber-300",
  escalate: "bg-red-50 text-red-700 ring-red-300",
};

function Pill({ tone, children, title }: { tone: string; children: React.ReactNode; title?: string }) {
  return (
    <span title={title} className={`inline-flex items-center whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset ${tone}`}>
      {children}
    </span>
  );
}

function ArtifactRow({ a }: { a: SessionArtifact }) {
  const isUrl = /^https?:\/\//.test(a.value);
  return (
    <li className="min-w-0 border-t border-zinc-100 py-1.5 first:border-t-0">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Pill tone={KIND_TONE[a.kind] ?? KIND_TONE.url!}>{a.kind.replace("github_", "gh ").replace("_", " ")}</Pill>
        <span className="text-[10px] text-zinc-500" title={`created ${a.created_at}; updated ${a.updated_at}`}>
          {a.id} · turn {a.source_turn} · {a.source}{a.version > 1 ? ` · v${a.version}` : ""}
        </span>
      </div>
      <div className="mt-0.5 min-w-0 break-all text-xs">
        {isUrl ? (
          <a className="text-indigo-700 hover:underline" href={a.value} target="_blank" rel="noreferrer noopener">{a.value}</a>
        ) : (
          <code className="font-mono text-[11px] text-zinc-800">{a.value}</code>
        )}
      </div>
      {a.content !== undefined && (
        <details className="mt-0.5">
          <summary className="cursor-pointer text-[11px] text-zinc-500">{a.content.length} chars</summary>
          <pre className="my-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-zinc-200 bg-white p-2 font-mono text-[11px] [overflow-wrap:anywhere]">{a.content}</pre>
        </details>
      )}
    </li>
  );
}

/** Deduplicated artifact registry + a one-line "ask the cheap model" lookup (answers from the compact index only). */
export function ArtifactsPanel({ session }: { session: Session }) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<AskArtifactsResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const list = session.artifacts ?? [];
  async function ask() {
    if (!q.trim() || busy) return;
    setBusy(true);
    setErr(null);
    try {
      setRes(await api.askArtifacts(session.id, q));
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }
  return (
    <div className="min-w-0">
      <form className="mb-3 flex min-w-0 gap-1.5" onSubmit={(e) => { e.preventDefault(); void ask(); }}>
        <input
          className="h-8 min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-2 text-xs focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
          placeholder="Ask cheap model: “link me the failing Actions run”"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button className="h-8 shrink-0 rounded-md bg-indigo-600 px-3 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50" disabled={busy || !q.trim() || list.length === 0}>
          {busy ? "…" : "Ask"}
        </button>
      </form>
      {err && <div className="mb-2 break-words rounded-md border border-red-200 bg-red-50 px-2 py-1 text-xs text-red-700">{err}</div>}
      {res && (
        <div className="mb-3 min-w-0 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-1.5 text-xs">
          <div className="break-all font-medium text-emerald-900">{res.answer}</div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] text-emerald-800">
            <Pill tone="bg-white text-emerald-800 ring-emerald-200">{res.provider}:{res.model}</Pill>
            <span className="tabular-nums">{res.usage.input_tokens} in / {res.usage.output_tokens} out · {usd(res.usage.cost_usd)} · {res.latency_ms} ms</span>
            {res.matched_ids.length > 0 && <span>matched {res.matched_ids.join(", ")}</span>}
          </div>
        </div>
      )}
      {list.length === 0 ? (
        <p className="text-sm text-zinc-500">No artifacts yet. URLs, file paths and named code blocks from turns, attachments and monitor events appear here.</p>
      ) : (
        <ul className="min-w-0">{[...list].reverse().map((a) => <ArtifactRow key={a.id} a={a} />)}</ul>
      )}
    </div>
  );
}

function MonitorRow({ e }: { e: MonitorEventRecord }) {
  return (
    <li className="min-w-0 border-t border-zinc-100 py-1.5 first:border-t-0">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Pill tone={DECISION_TONE[e.decision] ?? DECISION_TONE.ignore!}>{e.decision}</Pill>
        {e.fail_open && <Pill tone="bg-fuchsia-50 text-fuchsia-700 ring-fuchsia-200" title="triage failed or was uncertain, so it was escalated">fail-open</Pill>}
        {e.urgency && <Pill tone="bg-zinc-50 text-zinc-600 ring-zinc-200">{e.urgency}</Pill>}
        <span className="text-xs font-medium text-zinc-800">{e.source}</span>
        <span className="text-[10px] text-zinc-500">{e.kind}{e.label ? ` · ${e.label}` : ""}</span>
        {e.escalated_turn != null && <Pill tone="bg-red-50 text-red-700 ring-red-200">→ turn {e.escalated_turn}</Pill>}
      </div>
      <div className="mt-0.5 break-words text-xs text-zinc-700">{e.reason}</div>
      <div className="mt-0.5 text-[10px] tabular-nums text-zinc-500" title={e.model ? `${e.provider}:${e.model}` : "no model call"}>
        {e.id} · {e.input_tokens} in / {e.output_tokens} out · {usd(e.cost_usd)} · {e.latency_ms} ms
      </div>
    </li>
  );
}

/** Audit log of every monitor event the triage gate saw, including dropped duplicates. */
export function MonitorsPanel({ session }: { session: Session }) {
  const events = session.monitor_events ?? [];
  const notes = session.monitor_notes ?? [];
  if (events.length === 0)
    return <p className="text-sm text-zinc-500">No monitor events yet. POST /api/sessions/:id/events with source, kind and payload sends one through the triage gate.</p>;
  return (
    <div className="min-w-0">
      <ul className="min-w-0">{[...events].reverse().map((e) => <MonitorRow key={e.id} e={e} />)}</ul>
      {notes.length > 0 && (
        <>
          <div className="mb-1 mt-3 text-xs font-semibold text-zinc-800">Notes kept without interrupting ({notes.length})</div>
          <ul className="list-disc pl-4 text-xs text-zinc-700">{notes.map((n, i) => <li key={i} className="break-words"><b>{n.source}</b>: {n.note}</li>)}</ul>
        </>
      )}
    </div>
  );
}
