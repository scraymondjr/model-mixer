import { useState } from "react";
import type { CallEvent, SessionTotals, TraceEvent } from "../shared/types";
import { api } from "./api";

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const usd = (x: number | null) => (x == null ? "n/a" : `$${x.toFixed(6)}`);

export function Inspector({ id, events, totals }: { id: string; events: TraceEvent[]; totals: SessionTotals | null }) {
  const [tab, setTab] = useState<"Inspector" | "State" | "Summary">("Inspector");
  const [open, setOpen] = useState<number | null>(null);
  const calls = events.filter((e): e is CallEvent => e.event === "call");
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
                  <th>#</th><th>mode</th><th>role</th><th>slot / model</th><th>prov</th>
                  <th>in</th><th>cached</th><th>out</th><th>cache%</th><th>lat</th><th>ttft</th><th>cost</th>
                </tr>
              </thead>
              <tbody>
                {calls.map((c, i) => (
                  <CallRows key={i} c={c} open={open === i} toggle={() => setOpen(open === i ? null : i)} />
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </aside>
  );
}

function CallRows({ c, open, toggle }: { c: CallEvent; open: boolean; toggle: () => void }) {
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
        <td>{c.turn}</td><td>{c.mode}</td><td>{c.role}</td>
        <td>{c.slot} · {c.model}</td><td>{c.provider}</td>
        <td>{c.usage.input_tokens}</td><td>{c.usage.cached_input_tokens}</td><td>{c.usage.output_tokens}</td>
        <td>{pct(c.cached_pct)}</td><td>{c.latency_ms}</td><td>{c.ttft_ms ?? "–"}</td><td>{usd(c.usage.cost_usd)}</td>
      </tr>
      {open && (
        <tr className="detail">
          <td colSpan={12}>
            <dl>
              <dt>input / cached / output</dt>
              <dd>{c.usage.input_tokens} / {c.usage.cached_input_tokens} / {c.usage.output_tokens}</dd>
              <dt>cache_reported</dt><dd>{String(c.usage.cache_reported)}</dd>
              <dt>cached_pct</dt><dd>{pct(c.cached_pct)}</dd>
              <dt>latency / TTFT</dt><dd>{c.latency_ms} ms / {c.ttft_ms ?? "n/a"} ms</dd>
              <dt>cost</dt><dd>{usd(c.usage.cost_usd)}</dd>
            </dl>
            <div className="prompthead">
              Exact prompt ({c.request_messages.length} messages)
              <button type="button" className="small" onClick={copy}>{copied ? "Copied" : "Copy"}</button>
            </div>
            {c.request_messages.map((m, k) => (
              <div key={k} className="pmsg">
                <b>{m.role}</b>
                <pre>{m.content}</pre>
              </div>
            ))}
          </td>
        </tr>
      )}
    </>
  );
}
