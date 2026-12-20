import { useState } from "react";
import type { CallEvent, Session, SessionTotals, TraceEvent, TurnSummaryEvent } from "../shared/types";
import { api } from "./api";
import { ArtifactsPanel, MonitorsPanel, artifactCount, monitorCount } from "./M5Panels";
import { StatePanel, SummaryPanel, stateCount, summaryCount } from "./StatePanels";

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const usd = (x: number | null) => (x == null ? "n/a" : `$${x.toFixed(6)}`);
const prettyArgs = (a: string) => {
  try {
    return JSON.stringify(JSON.parse(a), null, 2);
  } catch {
    return a;
  }
};

/** Mode 1 turn badge: "delegated ✓/✗" plus "forced" (display only; values come from turn_summary). */
function DelegationBadge({ s }: { s?: TurnSummaryEvent }) {
  if (!s || s.mode !== 1 || s.delegated === undefined) return null;
  return (
    <span
      className={`inline-flex flex-col items-center whitespace-nowrap rounded-lg px-1.5 py-0.5 text-[10px] font-medium leading-tight ring-1 ring-inset ${
        s.delegated ? "bg-emerald-50 text-emerald-700 ring-emerald-200" : "bg-zinc-100 text-zinc-500 ring-zinc-200"
      }`}
      title={`delegations ${s.delegations ?? 0}, refused by cap ${s.delegations_refused ?? 0}, visible slot ${s.visible_slot}`}
    >
      <span>delegated {s.delegated ? "✓" : "✗"}</span>
      {s.forced_delegation && <span>forced</span>}
    </span>
  );
}

export function Inspector({ id, session, events, totals, windowTurns }: { id: string; session: Session; events: TraceEvent[]; totals: SessionTotals | null; windowTurns: number }) {
  const [tab, setTab] = useState<"Inspector" | "State" | "Summary" | "Artifacts" | "Monitors">("Inspector");
  const [open, setOpen] = useState<number | null>(null);
  const calls = events.filter((e): e is CallEvent => e.event === "call");
  const byTurn = new Map<number, TurnSummaryEvent>();
  for (const e of events) if (e.event === "turn_summary") byTurn.set(e.turn, e);
  const mode1 = [...byTurn.values()].filter((x) => x.mode === 1);
  const delegatedCount = mode1.filter((x) => x.delegated).length;
  const kpi = (label: string, value: string | number) => (
    <div className="min-w-0 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1">
      <div className="text-[10px] uppercase tracking-wide text-zinc-500">{label}</div>
      <div className="truncate text-xs font-semibold tabular-nums text-zinc-900">{value}</div>
    </div>
  );
  const th = "px-1 py-1.5 text-left text-[10px] font-medium uppercase tracking-normal text-zinc-500 whitespace-nowrap";
  return (
    <aside className="flex min-h-0 min-w-0 flex-col border-l border-zinc-200 bg-white">
      <div className="shrink-0 px-4 pt-3">
        <div className="inline-flex rounded-lg bg-zinc-100 p-0.5">
          {(["Inspector", "State", "Summary", "Artifacts", "Monitors"] as const).map((t) => {
            const n = t === "Inspector" ? calls.length : t === "State" ? stateCount(session) : t === "Summary" ? summaryCount(session) : t === "Artifacts" ? artifactCount(session) : monitorCount(session);
            return (
              <button
                key={t}
                className={`flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition-colors ${t === tab ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-800"}`}
                onClick={() => setTab(t)}
              >
                {t === "Inspector" ? "Calls" : t}
                {n > 0 && <span className="rounded-full bg-zinc-200 px-1.5 text-[10px] tabular-nums text-zinc-700">{t === "Summary" ? `${n}t` : n}</span>}
              </button>
            );
          })}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-3">
        {tab === "State" && <StatePanel session={session} />}
        {tab === "Summary" && <SummaryPanel session={session} windowTurns={windowTurns} />}
        {tab === "Artifacts" && <ArtifactsPanel session={session} />}
        {tab === "Monitors" && <MonitorsPanel session={session} />}
        {tab === "Inspector" && (
          <>
            <div className="mb-3 flex min-w-0 items-stretch gap-2">
              <div className="grid min-w-0 flex-1 grid-cols-3 gap-1.5 sm:grid-cols-6">
                {totals ? (
                  <>
                    {kpi("calls", totals.calls)}
                    {kpi("in", totals.input_tokens)}
                    {kpi("cached", `${totals.cached_input_tokens} (${pct(totals.cached_pct)})`)}
                    {kpi("out", totals.output_tokens)}
                    {kpi("cost", usd(totals.cost_usd))}
                    {kpi("delegated", mode1.length > 0 ? `${delegatedCount}/${mode1.length}` : "–")}
                  </>
                ) : (
                  <span className="col-span-full text-xs text-zinc-500">no totals yet</span>
                )}
              </div>
              <a
                className="inline-flex shrink-0 items-center rounded-md bg-indigo-600 px-3 text-xs font-medium text-white hover:bg-indigo-500"
                href={api.exportUrl(id)}
                download
              >
                Export JSONL
              </a>
            </div>
            {totals && (
              <p className="mb-2 text-[11px] text-zinc-500">
                calls/turn {totals.calls_per_visible_turn} · wall {totals.wall_time_ms} ms
                {mode1.length > 0 && <> · delegated {delegatedCount}/{mode1.length} Mode 1 turns</>}
              </p>
            )}
            {calls.length === 0 && <p className="text-sm text-zinc-500">No calls yet.</p>}
            {calls.length > 0 && (
              <div className="overflow-hidden rounded-lg border border-zinc-200">
                <table className="w-full table-fixed border-collapse text-[11px] tabular-nums">
                  <colgroup>
                    <col className="w-8" /><col className="w-9" /><col className="w-[88px]" /><col /><col className="w-[46px]" />
                    <col className="w-9" /><col className="w-[46px]" /><col className="w-9" /><col className="w-[52px]" />
                    <col className="w-10" /><col className="w-10" /><col className="w-16" /><col className="w-20" />
                  </colgroup>
                  <thead className="bg-zinc-50">
                    <tr>
                      <th className={th}>turn</th><th className={th}>mode</th><th className={th}>role</th><th className={th}>slot / model</th><th className={th}>prov</th>
                      <th className={th}>in</th><th className={th}>cached</th><th className={th}>out</th><th className={th}>cache%</th>
                      <th className={th}>lat</th><th className={th}>ttft</th><th className={th}>cost</th><th className={th}>deleg</th>
                    </tr>
                  </thead>
                  <tbody>
                    {calls.map((c, i) => (
                      <CallRows
                        key={i}
                        c={c}
                        summary={i === 0 || calls[i - 1]!.turn !== c.turn ? byTurn.get(c.turn) : undefined}
                        open={open === i}
                        toggle={() => setOpen(open === i ? null : i)}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}

function CallRows({
  c,
  summary,
  open,
  toggle,
}: {
  c: CallEvent;
  summary?: TurnSummaryEvent;
  open: boolean;
  toggle: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const prompt = JSON.stringify(c.request_messages, null, 2);
  async function copy() {
    try {
      await navigator.clipboard.writeText(prompt);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = prompt;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }
  return (
    <>
      <tr className={`cursor-pointer border-t border-zinc-100 align-top hover:bg-indigo-50/60 ${open ? "bg-indigo-50/60" : ""} [&>td]:px-1 [&>td]:py-1.5 [&>td]:whitespace-nowrap`} onClick={toggle}>
        <td>{c.turn}</td><td>{c.mode}</td>
        <td>
          <span className={`rounded px-1 py-0.5 text-[10px] font-medium ${c.role === "orchestrator" ? "bg-indigo-100 text-indigo-700" : c.role === "extractor" ? "bg-emerald-100 text-emerald-700" : c.role === "summarizer" ? "bg-sky-100 text-sky-700" : c.role === "triage" || c.role === "artifact_qa" ? "bg-fuchsia-100 text-fuchsia-700" : "bg-zinc-100 text-zinc-700"}`}>{c.role}</span>
          {c.delegation_index !== undefined ? ` #${c.delegation_index}` : ""}
          {c.need_context && <div className="text-zinc-500">need_context</div>}
          {c.tool_calls.length > 0 && <div className="text-zinc-500">→ {c.tool_calls.length} ask_model</div>}
        </td>
        <td><span className="inline-block rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium text-zinc-700">{c.slot}</span><div className="font-mono text-zinc-500">{c.model}</div></td><td className="text-zinc-500">{c.provider}</td>
        <td>{c.usage.input_tokens}</td><td>{c.usage.cached_input_tokens}</td><td>{c.usage.output_tokens}</td>
        <td><span className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${c.cached_pct > 0 ? "bg-emerald-50 text-emerald-700" : "bg-zinc-100 text-zinc-500"}`}>{pct(c.cached_pct)}</span></td><td>{c.latency_ms}</td><td>{c.ttft_ms ?? "–"}</td><td>{usd(c.usage.cost_usd)}</td>
        <td><DelegationBadge s={summary} /></td>
      </tr>
      {open && (
        <tr className="border-t border-zinc-100 bg-zinc-50">
          <td colSpan={13} className="min-w-0 px-3 py-3 text-xs">
            <dl className="mb-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-0.5 [&_dt]:text-zinc-500 [&_dd]:m-0 [&_dd]:break-words">
              <dt>input / cached / output</dt>
              <dd>{c.usage.input_tokens} / {c.usage.cached_input_tokens} / {c.usage.output_tokens}</dd>
              <dt>cache_reported</dt><dd>{String(c.usage.cache_reported)}</dd>
              <dt>cached_pct</dt><dd>{pct(c.cached_pct)}</dd>
              <dt>latency / TTFT</dt><dd>{c.latency_ms} ms / {c.ttft_ms ?? "n/a"} ms</dd>
              <dt>cost</dt><dd>{usd(c.usage.cost_usd)}</dd>
              {c.hop !== undefined && (<><dt>orchestrator hop</dt><dd>{c.hop}</dd></>)}
              {c.slot_overridden_from && (<><dt>slot override</dt><dd>{c.slot_overridden_from} → {c.slot} (forced: scripted slot)</dd></>)}
              {c.skipped_files?.length ? (<><dt>skipped files</dt><dd>{c.skipped_files.join(", ")}</dd></>) : null}
              {c.need_context !== undefined && (<><dt>need_context</dt><dd>{String(c.need_context)}</dd></>)}
            </dl>
            {c.ask_model_args && (
              <>
                <div className="mb-1 mt-3 flex items-center gap-2 text-xs font-semibold text-zinc-800">ask_model args (brief written by the orchestrator)</div>
                <pre className="my-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-relaxed [overflow-wrap:anywhere]">{JSON.stringify(c.ask_model_args, null, 2)}</pre>
              </>
            )}
            {c.tool_calls.length > 0 && (
              <>
                <div className="mb-1 mt-3 flex items-center gap-2 text-xs font-semibold text-zinc-800">Tool calls ({c.tool_calls.length})</div>
                {c.tool_calls.map((tc) => (
                  <div key={tc.id} className="min-w-0">
                    <b>{tc.function.name} · {tc.id}</b>
                    <pre className="my-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-relaxed [overflow-wrap:anywhere]">{prettyArgs(tc.function.arguments)}</pre>
                  </div>
                ))}
              </>
            )}
            {c.response_text && (
              <>
                <div className="mb-1 mt-3 flex items-center gap-2 text-xs font-semibold text-zinc-800">Response</div>
                <pre className="my-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-relaxed [overflow-wrap:anywhere]">{c.response_text}</pre>
              </>
            )}
            <div className="mb-1 mt-3 flex items-center gap-2 text-xs font-semibold text-zinc-800">
              Exact prompt ({c.request_messages.length} messages)
              <button type="button" className="ml-auto rounded-md border border-zinc-300 bg-white px-2 py-0.5 text-[11px] font-medium text-zinc-700 hover:bg-zinc-100" onClick={copy}>{copied ? "Copied" : "Copy"}</button>
            </div>
            {c.request_messages.map((m, k) => (
              <div key={k} className="min-w-0">
                <b>{m.role}{m.tool_call_id ? ` (result of ${m.tool_call_id})` : ""}</b>
                {m.content ? <pre className="my-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-relaxed [overflow-wrap:anywhere]">{m.content}</pre> : null}
                {m.tool_calls?.map((tc) => (
                  <pre key={tc.id} className="my-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border border-zinc-200 bg-white p-2 font-mono text-[11px] leading-relaxed [overflow-wrap:anywhere]">→ {tc.function.name} [{tc.id}] {prettyArgs(tc.function.arguments)}</pre>
                ))}
              </div>
            ))}
          </td>
        </tr>
      )}
    </>
  );
}
