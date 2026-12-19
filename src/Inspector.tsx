import { useState } from "react";
import type { CallEvent, SessionTotals, TraceEvent, TurnSummaryEvent } from "../shared/types";
import { api } from "./api";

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
      className={s.delegated ? "chip on" : "chip"}
      title={`delegations ${s.delegations ?? 0}, refused by cap ${s.delegations_refused ?? 0}, visible slot ${s.visible_slot}`}
    >
      delegated {s.delegated ? "✓" : "✗"}
      {s.forced_delegation ? " · forced" : ""}
    </span>
  );
}

export function Inspector({ id, events, totals }: { id: string; events: TraceEvent[]; totals: SessionTotals | null }) {
  const [tab, setTab] = useState<"Inspector" | "State" | "Summary">("Inspector");
  const [open, setOpen] = useState<number | null>(null);
  const calls = events.filter((e): e is CallEvent => e.event === "call");
  const byTurn = new Map<number, TurnSummaryEvent>();
  for (const e of events) if (e.event === "turn_summary") byTurn.set(e.turn, e);
  const mode1 = [...byTurn.values()].filter((x) => x.mode === 1);
  const delegatedCount = mode1.filter((x) => x.delegated).length;
  return (
    <aside>
      <div className="tabs">
        {(["Inspector", "State", "Summary"] as const).map((t) => (
          <button key={t} className={t === tab ? "tab active" : "tab"} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </div>
      {tab === "State" && <p className="hint">Mode 2 blackboard state appears here (not built yet).</p>}
      {tab === "Summary" && <p className="hint">Mode 3 rolling summary appears here (not built yet).</p>}
      {tab === "Inspector" && (
        <>
          <div className="totals">
            {totals ? (
              <>
                <span>calls {totals.calls}</span>
                <span>in {totals.input_tokens}</span>
                <span>cached {totals.cached_input_tokens} ({pct(totals.cached_pct)})</span>
                <span>out {totals.output_tokens}</span>
                <span>cost {usd(totals.cost_usd)}</span>
                <span>calls/turn {totals.calls_per_visible_turn}</span>
                <span>wall {totals.wall_time_ms} ms</span>
                {mode1.length > 0 && (
                  <span>
                    delegated {delegatedCount}/{mode1.length} Mode 1 turns
                  </span>
                )}
              </>
            ) : (
              <span className="hint">no totals yet</span>
            )}
            <a className="exportbtn" href={api.exportUrl(id)} download>
              Export JSONL
            </a>
          </div>
          {calls.length === 0 && <p className="hint">No calls yet.</p>}
          {calls.length > 0 && (
            <table className="calls">
              <thead>
                <tr>
                  <th>turn</th><th>mode</th><th>role</th><th>slot / model</th><th>prov</th>
                  <th>in</th><th>cached</th><th>out</th><th>cache%</th><th>lat</th><th>ttft</th><th>cost</th><th>deleg</th>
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
          )}
        </>
      )}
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
      <tr className={open ? "row open" : "row"} onClick={toggle}>
        <td>{c.turn}</td><td>{c.mode}</td>
        <td>
          {c.role}
          {c.delegation_index !== undefined ? ` #${c.delegation_index}` : ""}
          {c.need_context ? " · need_context" : ""}
          {c.tool_calls.length ? ` → ${c.tool_calls.length} ask_model` : ""}
        </td>
        <td>{c.slot} · {c.model}</td><td>{c.provider}</td>
        <td>{c.usage.input_tokens}</td><td>{c.usage.cached_input_tokens}</td><td>{c.usage.output_tokens}</td>
        <td>{pct(c.cached_pct)}</td><td>{c.latency_ms}</td><td>{c.ttft_ms ?? "–"}</td><td>{usd(c.usage.cost_usd)}</td>
        <td><DelegationBadge s={summary} /></td>
      </tr>
      {open && (
        <tr className="detail">
          <td colSpan={13}>
            <dl>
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
                <div className="prompthead">ask_model args (brief written by the orchestrator)</div>
                <pre>{JSON.stringify(c.ask_model_args, null, 2)}</pre>
              </>
            )}
            {c.tool_calls.length > 0 && (
              <>
                <div className="prompthead">Tool calls ({c.tool_calls.length})</div>
                {c.tool_calls.map((tc) => (
                  <div key={tc.id} className="pmsg">
                    <b>{tc.function.name} · {tc.id}</b>
                    <pre>{prettyArgs(tc.function.arguments)}</pre>
                  </div>
                ))}
              </>
            )}
            {c.response_text && (
              <>
                <div className="prompthead">Response</div>
                <pre>{c.response_text}</pre>
              </>
            )}
            <div className="prompthead">
              Exact prompt ({c.request_messages.length} messages)
              <button type="button" className="small" onClick={copy}>{copied ? "Copied" : "Copy"}</button>
            </div>
            {c.request_messages.map((m, k) => (
              <div key={k} className="pmsg">
                <b>{m.role}{m.tool_call_id ? ` (result of ${m.tool_call_id})` : ""}</b>
                {m.content ? <pre>{m.content}</pre> : null}
                {m.tool_calls?.map((tc) => (
                  <pre key={tc.id}>→ {tc.function.name} [{tc.id}] {prettyArgs(tc.function.arguments)}</pre>
                ))}
              </div>
            ))}
          </td>
        </tr>
      )}
    </>
  );
}
