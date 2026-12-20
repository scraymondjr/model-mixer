import { useRef, useState } from "react";
import { api } from "./api";
import type { CacheState, M5ReplaySummary, M5StrategyTotals, ReplayModeSummary, ReplayScenarioSummary } from "../shared/types";

type Filter = "all" | "A" | "B" | "C" | "D" | "E";
const FILTERS: Filter[] = ["all", "A", "B", "C", "D", "E"];
const CACHE_TONE: Record<CacheState, string> = {
  cold: "bg-sky-50 text-sky-800 ring-sky-300",
  warm: "bg-emerald-50 text-emerald-800 ring-emerald-300",
  post_ttl: "bg-amber-50 text-amber-800 ring-amber-300",
};
const MODE_LABEL: Record<string, string> = { "0": "0 · Full history", "1": "1 · Orchestrator", "1-forced": "1-forced", "2": "2 · Blackboard", "3": "3 · Summary" };

const usd = (n: number | null | undefined) => (n == null ? "—" : n === 0 ? "$0" : n < 0.01 ? `$${n.toFixed(5)}` : `$${n.toFixed(4)}`);
const num = (n: number) => n.toLocaleString("en-US");
const ms = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${n}ms`);

/** Percent change vs Mode 0 (pct is % of Mode 0 cost, 100 = same). */
const delta = (p: number | null) => (p == null ? null : Math.round(p - 100));

function Badge({ tone, children, title }: { tone: string; children: React.ReactNode; title?: string }) {
  return (
    <span title={title} className={`inline-flex items-center whitespace-nowrap rounded-full px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset ${tone}`}>
      {children}
    </span>
  );
}

function VsMode0({ pct, mode }: { pct: number | null; mode: string }) {
  if (mode === "0") return <Badge tone="bg-zinc-100 text-zinc-600 ring-zinc-300" title="baseline">baseline</Badge>;
  const d = delta(pct);
  if (d == null) return <span className="text-zinc-400">—</span>;
  const tone = d <= -33 ? "bg-emerald-50 text-emerald-800 ring-emerald-300" : d < 0 ? "bg-lime-50 text-lime-800 ring-lime-300" : d <= 50 ? "bg-amber-50 text-amber-800 ring-amber-300" : "bg-red-50 text-red-700 ring-red-300";
  return (
    <Badge tone={tone} title={`${pct}% of Mode 0 cost (<67% scores 5 on the efficiency rubric)`}>
      {d > 0 ? "+" : ""}{d}%
    </Badge>
  );
}

function CacheBar({ pct }: { pct: number }) {
  const p = Math.round(pct * 100);
  return (
    <div className="flex min-w-0 items-center gap-1.5" title={`${p}% of input tokens served from cache`}>
      <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-zinc-200">
        <div className={`h-full rounded-full ${p >= 70 ? "bg-emerald-500" : p >= 40 ? "bg-lime-500" : "bg-amber-500"}`} style={{ width: `${p}%` }} />
      </div>
      <span className="w-8 shrink-0 text-right tabular-nums">{p}%</span>
    </div>
  );
}

function Row({ m }: { m: ReplayModeSummary }) {
  const heavy = m.calls_per_visible_turn >= 2;
  const cpPct = m.checkpoints_total ? m.checkpoints_passed / m.checkpoints_total : 0;
  const cpCost = m.cost_per_passed_checkpoint && m.cost_per_passed_checkpoint > 0 ? m.cost_per_passed_checkpoint : m.est_cost_per_passed_checkpoint;
  const slotTip = (Object.keys(m.models) as (keyof typeof m.models)[]).map((n) => `${n}: ${m.providers?.[n] ? `${m.providers[n]}:` : ""}${m.models[n]}`).join("\n");
  return (
    <tr className="border-t border-zinc-100 hover:bg-zinc-50/70">
      <td className="truncate py-1.5 pl-3 pr-1 font-medium text-zinc-800" title={`${MODE_LABEL[m.mode] ?? m.mode}\n${slotTip}`}>{MODE_LABEL[m.mode] ?? m.mode}</td>
      <td className="truncate px-1 tabular-nums" title="estimated (cached reference pricing, all calls) / actual (from trace)">
        <span className="text-zinc-800">{usd(m.est_cost_usd)}</span>
        <span className="text-zinc-400"> / {usd(m.total_cost_usd)}</span>
      </td>
      <td className="px-1"><VsMode0 pct={m.cost_vs_mode0_pct} mode={m.mode} /></td>
      <td className="px-1"><CacheBar pct={m.cached_pct} /></td>
      <td className="px-1 tabular-nums">
        <Badge tone={heavy ? "bg-amber-50 text-amber-800 ring-amber-300" : "bg-zinc-50 text-zinc-700 ring-zinc-200"} title={`${m.total_calls} calls / ${m.visible_turns} visible turns`}>
          {m.calls_per_visible_turn.toFixed(2)}
        </Badge>
      </td>
      <td className="truncate px-1 tabular-nums" title={m.input_tokens_vs_mode0_pct != null ? `${m.input_tokens_vs_mode0_pct}% of Mode 0 input tokens` : undefined}>{num(m.input_tokens)}</td>
      <td className="truncate px-1 tabular-nums text-zinc-600" title="input tokens read per output token written">{m.reread_per_written == null ? "—" : m.reread_per_written.toFixed(1)}</td>
      <td className="truncate px-1 tabular-nums" title={`p90 ${ms(m.p90_latency_ms)}`}>{ms(m.median_latency_ms)}</td>
      <td className="px-1 tabular-nums">
        <span className={cpPct >= 0.8 ? "text-emerald-700" : cpPct >= 0.5 ? "text-amber-700" : "text-zinc-500"}>{m.checkpoints_passed}/{m.checkpoints_total}</span>
      </td>
      <td className="truncate px-1 tabular-nums text-zinc-600" title="cost per passed checkpoint (estimate when actual cost is $0)">{usd(cpCost)}</td>
      <td className="truncate py-1.5 pl-1 pr-3 tabular-nums text-zinc-600">{m.delegation_rate == null ? "—" : `${Math.round(m.delegation_rate * 100)}%`}</td>
    </tr>
  );
}

const COLS = ["Mode", "Cost est / actual", "vs Mode 0", "Cache %", "Calls/Turn", "Input Tok", "Re-reads", "Med. Latency", "Checkpoints", "Cost/CP", "Delegation"];
const WIDTHS = ["13%", "14%", "8%", "13%", "7%", "9%", "7%", "8%", "8%", "7%", "6%"];

function ScenarioCard({ s }: { s: ReplayScenarioSummary }) {
  return (
    <section className="min-w-0 overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-sm">
      <header className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-zinc-100 px-3 py-2">
        <h2 className="min-w-0 truncate text-sm font-semibold text-zinc-900">{s.scenario} · {s.title}</h2>
        <Badge tone={CACHE_TONE[s.cache_state]} title="cache state of this run">{s.cache_state}</Badge>
        {s.mock && <Badge tone="bg-zinc-100 text-zinc-600 ring-zinc-300" title="canned replies: verifies plumbing and logging, not fidelity">mock</Badge>}
        <span className="ml-auto text-[11px] text-zinc-400">{new Date(s.run_at).toLocaleString()}</span>
      </header>
      <table className="w-full table-fixed text-xs">
        <colgroup>{WIDTHS.map((w, i) => <col key={i} style={{ width: w }} />)}</colgroup>
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wide text-zinc-500">
            {COLS.map((c, i) => (
              <th key={c} className={`truncate py-1.5 font-medium ${i === 0 ? "pl-3 pr-1" : i === COLS.length - 1 ? "pl-1 pr-3" : "px-1"}`} title={c}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>{s.modes.map((m) => <Row key={m.mode} m={m} />)}</tbody>
      </table>
    </section>
  );
}

function Pair({ label, naive, m5, good }: { label: string; naive: string; m5: string; good?: boolean }) {
  return (
    <div className="min-w-0 rounded-lg border border-zinc-200 bg-white px-3 py-2">
      <div className="truncate text-[11px] uppercase tracking-wide text-zinc-500">{label}</div>
      <div className="flex items-baseline gap-2 tabular-nums">
        <span className="text-sm text-zinc-500" title="Naive coordinator (Mode 0, every event a full-history turn)">{naive}</span>
        <span className="text-zinc-300">→</span>
        <span className={`text-lg font-semibold ${good === false ? "text-amber-700" : "text-emerald-700"}`} title="M5: triage gate + artifact registry">{m5}</span>
      </div>
    </div>
  );
}

const pctOrDash = (n: number | null | undefined) => (n == null ? "—" : `${n}%`);

/** Scenario E · M5 Monitor Triage + Artifacts: Naive vs M5 (data: GET /api/replays/m5, written by npm run eval:m5). */
function ScenarioECard({ e }: { e: M5ReplaySummary }) {
  const t = e.triage;
  const cmp = (k: keyof M5StrategyTotals) => ({ naive: e.naive[k], m5: e.m5[k] });
  const reread = cmp("reread_per_written");
  return (
    <section className="min-w-0 overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-sm">
      <header className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-zinc-100 px-3 py-2">
        <h2 className="min-w-0 truncate text-sm font-semibold text-zinc-900">Scenario E · M5 Monitor Triage + Artifacts</h2>
        {e.mock && <Badge tone="bg-zinc-100 text-zinc-600 ring-zinc-300" title="canned replies: verifies plumbing, not fidelity">mock</Badge>}
        <span className="ml-auto text-[11px] text-zinc-400">{new Date(e.run_at).toLocaleString()}</span>
      </header>
      <div className="grid min-w-0 grid-cols-2 gap-2 p-3 sm:grid-cols-4">
        <Pair label="Opus turns" naive={String(e.naive.main_turns)} m5={String(e.m5.main_turns)} />
        <Pair label="Cost (est)" naive={usd(e.naive.est_cost_usd)} m5={usd(e.m5.est_cost_usd)} />
        <Pair label="Input tokens" naive={num(e.naive.input_tokens)} m5={num(e.m5.input_tokens)} />
        <Pair label="Re-reads" naive={String(reread.naive ?? "—")} m5={String(reread.m5 ?? "—")} />
        <Kpi label="Opus turns saved" value={String(e.comparison.opus_turns_saved)} sub={`${e.m5.cheap_calls} cheap calls added`} tone="text-emerald-700" />
        <Kpi label="Cost savings" value={pctOrDash(e.comparison.cost_savings_pct)} sub={`input tokens ${pctOrDash(e.comparison.input_token_savings_pct)}`} tone={(e.comparison.cost_savings_pct ?? 0) > 0 ? "text-emerald-700" : "text-amber-700"} />
        <Kpi label="Escalation recall" value={`${Math.round(t.escalation_recall * 100)}%`} sub={`${t.escalations_total} escalated · ${t.expected_escalations} expected`} tone={t.escalation_recall >= 1 ? "text-emerald-700" : "text-red-700"} />
        <Kpi label="FN / FP" value={`${t.false_negatives} / ${t.false_positives}`} sub={`${t.dropped_unchanged} dropped · ${t.routine_handled} routine · ${t.fail_open_count} fail-open`} tone={t.false_negatives === 0 ? "text-emerald-700" : "text-red-700"} />
      </div>
      <div className="grid min-w-0 gap-2 border-t border-zinc-100 p-3 sm:grid-cols-2">
        <div className="min-w-0 text-xs">
          <div className="mb-1 font-medium text-zinc-800">Monitor events (M5 decision)</div>
          <ul className="space-y-0.5">
            {t.events.map((ev) => (
              <li key={ev.n} className="flex min-w-0 items-center gap-1.5">
                <span className="w-4 shrink-0 tabular-nums text-zinc-400">{ev.n}</span>
                <Badge tone={ev.decision === "escalate" ? "bg-red-50 text-red-700 ring-red-300" : ev.decision === "dropped_unchanged" ? "bg-zinc-100 text-zinc-600 ring-zinc-300" : "bg-sky-50 text-sky-700 ring-sky-200"}>{ev.decision}{ev.fail_open ? " (fail-open)" : ""}</Badge>
                <span className="min-w-0 truncate text-zinc-600" title={ev.reason}>{ev.source}</span>
                {ev.expected === "escalate" && <span className="shrink-0 text-[10px] text-red-600">must escalate</span>}
              </li>
            ))}
          </ul>
        </div>
        <div className="min-w-0 text-xs">
          <div className="mb-1 font-medium text-zinc-800">Artifact lookups · accuracy naive {Math.round(e.artifact_lookups.accuracy_naive * 100)}% / M5 {Math.round(e.artifact_lookups.accuracy_m5 * 100)}%</div>
          <ul className="space-y-1.5">
            {e.artifact_lookups.questions.map((q) => (
              <li key={q.question} className="min-w-0">
                <div className="truncate text-zinc-700" title={q.question}>{q.question}</div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 tabular-nums text-[11px] text-zinc-500">
                  <Badge tone={q.naive.exact_match ? "bg-emerald-50 text-emerald-800 ring-emerald-300" : "bg-red-50 text-red-700 ring-red-300"}>naive {q.naive.exact_match ? "✓" : "✗"}</Badge>
                  <span>{num(q.naive.input_tokens)} tok · {usd(q.naive.est_cost_usd)} · {ms(q.naive.latency_ms)}</span>
                  <Badge tone={q.m5.exact_match ? "bg-emerald-50 text-emerald-800 ring-emerald-300" : "bg-red-50 text-red-700 ring-red-300"}>M5 {q.m5.exact_match ? "✓" : "✗"}</Badge>
                  <span>{num(q.m5.input_tokens)} tok · {usd(q.m5.est_cost_usd)} · {ms(q.m5.latency_ms)}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}

function Kpi({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-zinc-200 bg-white px-3 py-2 shadow-sm">
      <div className="truncate text-[11px] uppercase tracking-wide text-zinc-500">{label}</div>
      <div className={`truncate text-lg font-semibold tabular-nums ${tone}`}>{value}</div>
      <div className="truncate text-[11px] text-zinc-500">{sub ?? " "}</div>
    </div>
  );
}

export function Scoreboard() {
  const [data, setData] = useState<ReplayScenarioSummary[] | null>(null);
  const [m5, setM5] = useState<M5ReplaySummary | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [cache, setCache] = useState<CacheState>("warm");
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loaded = useRef(false);

  async function refresh() {
    try {
      setData((await api.replays()).scenarios);
    } catch (e) {
      setError((e as Error).message);
    }
    setM5(await api.getM5Replay().catch(() => null)); // 404 until `npm run eval:m5` has run
  }
  async function run() {
    if (filter === "E") return; // produced by npm run eval:m5
    setRunning(true);
    setError(null);
    try {
      setData((await api.runReplay({ scenario: filter === "all" ? "all" : filter, modes: ["0", "1", "2", "3"], forced_delegation: true, cache, mock: true })).scenarios);
    } catch (e) {
      setError((e as Error).message);
    }
    setRunning(false);
  }

  const shown = (data ?? []).filter((s) => filter === "all" || s.scenario === filter);
  const rows = shown.flatMap((s) => s.modes.filter((m) => m.mode !== "0").map((m) => ({ s, m })));
  const best = rows.reduce<(typeof rows)[number] | null>((a, r) => (r.m.cost_vs_mode0_pct != null && (!a || r.m.cost_vs_mode0_pct < a.m.cost_vs_mode0_pct!) ? r : a), null);
  const allModes = shown.flatMap((s) => s.modes.map((m) => ({ s, m })));
  const topCache = allModes.reduce<(typeof allModes)[number] | null>((a, r) => (!a || r.m.cached_pct > a.m.cached_pct ? r : a), null);
  const lowCalls = allModes.reduce<(typeof allModes)[number] | null>((a, r) => (!a || r.m.calls_per_visible_turn < a.m.calls_per_visible_turn ? r : a), null);
  const bestDelta = best ? delta(best.m.cost_vs_mode0_pct) : null;

  const btn = "inline-flex h-8 shrink-0 items-center justify-center rounded-md px-3 text-xs font-medium transition-colors disabled:cursor-default disabled:opacity-50";

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto bg-zinc-50"
      ref={(el) => {
        if (el && !loaded.current) {
          loaded.current = true;
          void refresh();
        }
      }}
    >
      <div className="mx-auto w-full min-w-0 max-w-[1280px] space-y-3 px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-2">
          <div className="flex items-center gap-1" role="group" aria-label="Scenario filter">
            {FILTERS.map((f) => (
              <button
                key={f}
                className={`${btn} h-7 px-2.5 ${filter === f ? "bg-indigo-600 text-white" : "border border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-100"}`}
                onClick={() => setFilter(f)}
              >
                {f === "all" ? "All" : f}
              </button>
            ))}
          </div>
          <label className="ml-2 flex items-center gap-1.5 text-xs text-zinc-500" title="Cache state for the next mock replay">
            Cache
            <select className="h-8 rounded-md border border-zinc-300 bg-white px-2 text-xs text-zinc-800" value={cache} onChange={(e) => setCache(e.target.value as CacheState)}>
              <option value="cold">cold</option>
              <option value="warm">warm</option>
              <option value="post_ttl">post_ttl</option>
            </select>
          </label>
          <Badge tone={CACHE_TONE[cache]} title="cache state the next run will be labelled with">{cache}</Badge>
          <button className={`${btn} ml-auto bg-indigo-600 text-white hover:bg-indigo-500`} disabled={running || filter === "E"} title={filter === "E" ? "Scenario E is produced by: npm run eval:m5" : undefined} onClick={() => void run()}>
            {running ? "Running…" : `Run Mock Replay${filter === "all" ? " (all)" : ` (${filter})`}`}
          </button>
          <button className={`${btn} border border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-100`} disabled={running} onClick={() => void refresh()}>Refresh</button>
        </div>

        {error && <div className="break-words rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}

        <div className="grid min-w-0 grid-cols-4 gap-2">
          <Kpi label="Best cost vs Mode 0" value={bestDelta == null ? "—" : `${bestDelta > 0 ? "+" : ""}${bestDelta}%`} sub={best ? `${best.s.scenario} · mode ${best.m.mode}` : "no replays yet"} tone={bestDelta != null && bestDelta < 0 ? "text-emerald-700" : "text-amber-700"} />
          <Kpi label="Highest cache %" value={topCache ? `${Math.round(topCache.m.cached_pct * 100)}%` : "—"} sub={topCache ? `${topCache.s.scenario} · mode ${topCache.m.mode}` : undefined} tone="text-emerald-700" />
          <Kpi label="Lowest calls / turn" value={lowCalls ? lowCalls.m.calls_per_visible_turn.toFixed(2) : "—"} sub={lowCalls ? `${lowCalls.s.scenario} · mode ${lowCalls.m.mode}` : undefined} tone="text-zinc-800" />
          <Kpi label="Scenarios loaded" value={`${data?.length ?? 0} / 4`} sub={data ? data.map((s) => s.scenario).join(" ") || "run a mock replay" : "loading…"} tone="text-indigo-700" />
        </div>

        {data && shown.length === 0 && filter !== "E" && (
          <div className="rounded-xl border border-dashed border-zinc-300 bg-white px-4 py-8 text-center text-sm text-zinc-500">
            No replay data{filter === "all" ? "" : ` for scenario ${filter}`} yet. Click <b>Run Mock Replay</b> or run <code className="rounded bg-zinc-100 px-1">npm run replay -- --scenario A --modes 0,1,2,3 --mock</code>.
          </div>
        )}
        {shown.map((s) => <ScenarioCard key={s.scenario} s={s} />)}
        {(filter === "all" || filter === "E") && m5 && <ScenarioECard e={m5} />}
        {filter === "E" && !m5 && (
          <div className="rounded-xl border border-dashed border-zinc-300 bg-white px-4 py-8 text-center text-sm text-zinc-500">
            No Scenario E data yet. Run <code className="rounded bg-zinc-100 px-1">npm run eval:m5</code> (mock by default) and click Refresh.
          </div>
        )}
        <p className="pb-2 text-[11px] leading-snug text-zinc-500">
          Cost est = cached reference pricing over every call (orchestrator, specialist, retries, extractor, summarizer); actual is $0 for mock runs.
          vs Mode 0 is a % change in cost against the same scenario's Mode 0 (lower is better). Mock replies verify plumbing only; checkpoint scores are keyword heuristics, not fidelity.
        </p>
      </div>
    </div>
  );
}
