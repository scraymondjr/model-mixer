// Meta Agent Workspace prototype: Left rail (projects, charter, topics) · Center stage · Right rail (zero-scroll context).
// No useEffect (see scripts/lint.mjs): data loads from a bootstrapped-ref callback, everything else is event-driven state.
import { useRef, useState } from "react";
import { api } from "./api";
import { navigate, type View } from "./route";
import type {
  ArtifactKind, EpisodeBucket, ScopedTopic, WorkspaceArtifact, WorkspaceCharter, WorkspaceEpisode, WorkspaceMonitor,
  WorkspaceProject, WorkspaceSubagentSummary, WorkspaceViewData,
} from "../shared/workspace-types";

// ---------- helpers ----------

const usd = (n: number) => (n === 0 ? "$0" : n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);
const usdWhole = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const num = (n: number) => n.toLocaleString("en-US");
const compact = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n));

type Mode = "clean" | "raw";
type Filter = "all" | "opus" | "escalations" | "topics" | "noise";
type Tab = "artifacts" | "monitors";
type KindFilter = "all" | ArtifactKind;

const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" }, { id: "opus", label: "Opus Decisions" }, { id: "escalations", label: "Escalations" },
  { id: "topics", label: "Scoped Topics" }, { id: "noise", label: "Noise" },
];
const KIND_FILTERS: { id: KindFilter; label: string }[] = [
  { id: "all", label: "All" }, { id: "github_repo", label: "Repos" }, { id: "github_pr_issue", label: "PRs & Issues" },
  { id: "doc_file", label: "Docs" }, { id: "url", label: "URLs" },
];
const KIND_LABEL: Record<ArtifactKind, string> = { github_repo: "Repo", github_pr_issue: "PR / Issue", doc_file: "Doc", url: "URL" };
const KIND_TONE: Record<ArtifactKind, string> = {
  github_repo: "bg-zinc-100 text-zinc-700 ring-zinc-300",
  github_pr_issue: "bg-sky-50 text-sky-800 ring-sky-300",
  doc_file: "bg-amber-50 text-amber-800 ring-amber-300",
  url: "bg-indigo-50 text-indigo-800 ring-indigo-300",
};
const BUCKET_LABEL: Record<EpisodeBucket, string> = {
  opus_worthy: "Opus decision", monitor_noise: "Monitor noise", routine_cheap: "Routine", isolated_topic: "Scoped topic", artifact_lookup: "Artifact lookup",
};
const BUCKET_TONE: Record<EpisodeBucket, string> = {
  opus_worthy: "bg-violet-50 text-violet-800 ring-violet-300",
  monitor_noise: "bg-zinc-100 text-zinc-600 ring-zinc-300",
  routine_cheap: "bg-zinc-100 text-zinc-600 ring-zinc-300",
  isolated_topic: "bg-indigo-50 text-indigo-800 ring-indigo-300",
  artifact_lookup: "bg-sky-50 text-sky-800 ring-sky-300",
};
const isNoise = (e: WorkspaceEpisode) => (e.bucket === "monitor_noise" || e.bucket === "routine_cheap") && !e.is_escalation;

function tierTone(tier: string) {
  const t = tier.toLowerCase();
  if (t.includes("opus")) return "bg-violet-50 text-violet-800 ring-violet-300";
  if (t.includes("sonnet")) return "bg-indigo-50 text-indigo-800 ring-indigo-300";
  if (t.includes("glm")) return "bg-fuchsia-50 text-fuchsia-800 ring-fuchsia-300";
  return "bg-zinc-100 text-zinc-700 ring-zinc-300";
}

const matches = (q: string, ...fields: (string | undefined)[]) => {
  const n = q.trim().toLowerCase();
  return !n || fields.some((f) => f?.toLowerCase().includes(n));
};

// ---------- small UI atoms ----------

function Badge({ tone, children, title }: { tone: string; children: React.ReactNode; title?: string }) {
  return (
    <span title={title} className={`inline-flex items-center whitespace-nowrap rounded-full px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset ${tone}`}>
      {children}
    </span>
  );
}

function SectionTitle({ children, aside }: { children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <div className="mb-2 flex items-center justify-between gap-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">{children}</h3>
      {aside}
    </div>
  );
}

function Pills<T extends string>({ items, value, onChange }: { items: { id: T; label: string }[]; value: T; onChange: (v: T) => void }) {
  return (
    <div className="flex flex-wrap gap-1">
      {items.map((it) => (
        <button
          key={it.id}
          aria-pressed={value === it.id}
          onClick={() => onChange(it.id)}
          className={`h-6 rounded-full px-2.5 text-[11px] font-medium ring-1 ring-inset transition-colors ${value === it.id ? "bg-zinc-900 text-white ring-zinc-900" : "bg-white text-zinc-600 ring-zinc-200 hover:bg-zinc-50 hover:text-zinc-900"}`}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

const inputCls = "h-8 w-full rounded-md border border-zinc-200 bg-white px-2.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-zinc-400 focus:outline-none focus:ring-2 focus:ring-zinc-200";

/** Chat · Scoreboard · Workspace segmented switcher, shared by every view's top bar. */
export function ViewNav({ view }: { view: View }) {
  const items: { id: View; label: string }[] = [{ id: "chat", label: "Chat" }, { id: "scoreboard", label: "Scoreboard" }, { id: "workspace", label: "Workspace" }];
  return (
    <nav className="flex shrink-0 items-center rounded-md border border-zinc-200 bg-zinc-100 p-0.5" aria-label="View">
      {items.map((v) => (
        <button
          key={v.id}
          aria-current={view === v.id ? "page" : undefined}
          className={`h-6 rounded px-2.5 text-xs font-medium transition-colors ${view === v.id ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-800"}`}
          onClick={() => navigate(v.id)}
        >
          {v.label}
        </button>
      ))}
    </nav>
  );
}

function Charter({ charter }: { charter: WorkspaceCharter }) {
  return (
    <div className="rounded-lg border border-zinc-200 bg-white p-2.5 text-xs">
      <SectionTitle>Charter</SectionTitle>
      <p className="mb-2 leading-snug text-zinc-800">{charter.goal}</p>
      <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">Active tracks</p>
      <div className="mb-2 flex flex-wrap gap-1">
        {charter.active_tracks.map((t) => <span key={t} className="inline-block rounded-md bg-emerald-50 px-2 py-0.5 text-[11px] font-medium leading-snug text-emerald-800 ring-1 ring-inset ring-emerald-200">{t}</span>)}
      </div>
      <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">Constraints</p>
      <ul className="space-y-0.5 text-zinc-600">
        {charter.constraints.map((c) => <li key={c} className="flex gap-1.5"><span className="text-zinc-300">—</span><span>{c}</span></li>)}
      </ul>
    </div>
  );
}

function Kpi({ label, value, sub, tone = "text-zinc-900" }: { label: string; value: React.ReactNode; sub?: string; tone?: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-zinc-200 bg-white px-3 py-2">
      <div className="truncate text-[10px] font-semibold uppercase tracking-wider text-zinc-400">{label}</div>
      <div className={`truncate text-lg font-semibold tabular-nums ${tone}`}>{value}</div>
      {sub && <div className="truncate text-[11px] text-zinc-500">{sub}</div>}
    </div>
  );
}

// ---------- episodes ----------

function EpisodeCard({ e, detail, onOpenTopic, topicTitle }: { e: WorkspaceEpisode; detail: boolean; onOpenTopic?: (id: string) => void; topicTitle?: string }) {
  const esc = e.is_escalation;
  return (
    <article id={`ep-${e.episode}`} className={`min-w-0 rounded-lg border bg-white p-3 shadow-sm ${esc ? "border-amber-200 border-l-4 border-l-amber-400" : "border-zinc-200"}`}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-[11px] font-semibold tabular-nums text-zinc-400">#{e.episode}</span>
        <h4 className="min-w-0 flex-1 truncate text-sm font-semibold text-zinc-900" title={e.title}>{e.title}</h4>
        {esc && <Badge tone="bg-amber-50 text-amber-900 ring-amber-300">Fail-open caught</Badge>}
        <Badge tone={BUCKET_TONE[e.bucket]}>{BUCKET_LABEL[e.bucket]}</Badge>
        <Badge tone="bg-zinc-50 text-zinc-600 ring-zinc-200">{e.trigger}</Badge>
        <span className="text-[11px] tabular-nums text-zinc-500">{usd(e.cost_usd)}</span>
        <span className="text-[11px] text-zinc-400">{e.timestamp_pt}</span>
      </div>
      {esc && e.escalation_reason && <p className="mt-1.5 rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-900">{e.escalation_reason}</p>}
      {e.reason && <p className="mt-1.5 text-xs text-zinc-600">{e.reason}</p>}
      {detail ? (
        <div className="mt-2 grid min-w-0 gap-2 md:grid-cols-2">
          <div className="min-w-0">
            <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">Input · {compact(e.input_tokens)} tok</div>
            <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-words rounded-md bg-zinc-50 p-2 font-mono text-[11px] text-zinc-700">{e.input_snippet}</pre>
          </div>
          <div className="min-w-0">
            <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-400">Output · {compact(e.output_tokens)} tok · {e.api_calls} call{e.api_calls === 1 ? "" : "s"}</div>
            <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-words rounded-md bg-zinc-50 p-2 font-mono text-[11px] text-zinc-700">{e.output_snippet}</pre>
          </div>
        </div>
      ) : (
        e.output_snippet && <p className="mt-1.5 line-clamp-2 text-xs text-zinc-700">{e.output_snippet}</p>
      )}
      {e.topic_id && onOpenTopic && (
        <button className="mt-2 text-[11px] font-medium text-indigo-700 hover:underline" onClick={() => onOpenTopic(e.topic_id!)}>
          Open topic: {topicTitle ?? e.topic_id} →
        </button>
      )}
    </article>
  );
}

type Group =
  | { kind: "single"; ep: WorkspaceEpisode }
  | { kind: "noise"; key: string; eps: WorkspaceEpisode[] }
  | { kind: "topic"; key: string; topicId: string; eps: WorkspaceEpisode[] };

/** Collapse consecutive noise into one group and consecutive same-topic runs into a redirect pill. */
function groupEpisodes(eps: WorkspaceEpisode[]): Group[] {
  const out: Group[] = [];
  for (const e of eps) {
    const last = out[out.length - 1];
    if (isNoise(e)) {
      if (last?.kind === "noise") last.eps.push(e);
      else out.push({ kind: "noise", key: `n${e.episode}`, eps: [e] });
    } else if (e.bucket === "isolated_topic" && e.topic_id) {
      if (last?.kind === "topic" && last.topicId === e.topic_id) last.eps.push(e);
      else out.push({ kind: "topic", key: `t${e.episode}`, topicId: e.topic_id, eps: [e] });
    } else out.push({ kind: "single", ep: e });
  }
  return out;
}

function NoisePill({ g, open, onToggle }: { g: Extract<Group, { kind: "noise" }>; open: boolean; onToggle: () => void }) {
  const monitors = g.eps.filter((e) => e.bucket === "monitor_noise").length;
  const routine = g.eps.length - monitors;
  const parts = [monitors > 0 && `${monitors} monitor poll${monitors === 1 ? "" : "s"}`, routine > 0 && `${routine} routine ack${routine === 1 ? "" : "s"}`].filter(Boolean).join(" + ");
  return (
    <div className="min-w-0">
      <button
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full min-w-0 items-center gap-2 rounded-full border border-zinc-200 bg-zinc-100/70 px-3 py-1 text-left text-xs text-zinc-600 transition-colors hover:bg-zinc-100"
      >
        <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
        <span className="min-w-0 flex-1 truncate">{parts} · <span className="text-emerald-700">$0 auto-re-armed</span> · 0 escalations</span>
        <span className="shrink-0 text-[10px] text-zinc-400">#{g.eps[0]!.episode}{g.eps.length > 1 ? `–${g.eps[g.eps.length - 1]!.episode}` : ""} {open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <ul className="ml-4 mt-1 space-y-0.5 border-l border-zinc-200 pl-3">
          {g.eps.map((e) => (
            <li key={e.episode} className="flex min-w-0 items-center gap-2 text-[11px] text-zinc-500">
              <span className="tabular-nums text-zinc-400">#{e.episode}</span>
              <span className="min-w-0 flex-1 truncate">{e.title}</span>
              <span className="shrink-0 text-zinc-400">{e.timestamp_pt.slice(-5)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function TopicPill({ g, topic, onOpen }: { g: Extract<Group, { kind: "topic" }>; topic?: ScopedTopic; onOpen: () => void }) {
  return (
    <button onClick={onOpen} className="flex w-full min-w-0 items-center gap-2 rounded-full border border-indigo-200 bg-indigo-50/60 px-3 py-1 text-left text-xs text-indigo-900 transition-colors hover:bg-indigo-50">
      <span className="shrink-0">↳</span>
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium">{topic?.title ?? g.topicId}</span> · {g.eps.length} episode{g.eps.length === 1 ? "" : "s"} kept out of Main Opus
      </span>
      {topic && <Badge tone={tierTone(topic.model_tier)}>{topic.model_tier}</Badge>}
      <span className="shrink-0 text-[10px] text-indigo-500">open →</span>
    </button>
  );
}

// ---------- right rail ----------

interface Tagged<T> { item: T; projectId: string; projectName: string }

function ArtifactCard({ a, project, copied, showProject, onCopy, onJump }: {
  a: WorkspaceArtifact; project: string; copied: boolean; showProject: boolean; onCopy: () => void; onJump: () => void;
}) {
  const link = /^https?:\/\//i.test(a.value);
  return (
    <div className="min-w-0 rounded-lg border border-zinc-200 bg-white p-2.5">
      <div className="flex min-w-0 items-center gap-1.5">
        <Badge tone={KIND_TONE[a.kind]}>{KIND_LABEL[a.kind]}</Badge>
        {showProject && <span className="min-w-0 truncate text-[10px] text-zinc-400">{project}</span>}
        <button onClick={onJump} title="Jump to this episode" className="ml-auto shrink-0 rounded-full bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-zinc-600 hover:bg-zinc-200">Ep #{a.episode}</button>
      </div>
      <div className="mt-1.5 truncate text-xs font-semibold text-zinc-900" title={a.label}>{a.label}</div>
      {a.note && <p className="mt-0.5 line-clamp-2 text-[11px] text-zinc-500">{a.note}</p>}
      <div className="mt-1.5 flex min-w-0 items-center gap-1.5">
        {link ? (
          <a href={a.value} target="_blank" rel="noopener noreferrer" className="min-w-0 flex-1 truncate text-[11px] text-indigo-700 hover:underline" title={a.value}>{a.value}</a>
        ) : (
          <code className="min-w-0 flex-1 truncate text-[11px] text-zinc-600" title={a.value}>{a.value}</code>
        )}
        <button onClick={onCopy} className={`h-5 shrink-0 rounded px-1.5 text-[10px] font-medium ring-1 ring-inset ${copied ? "bg-emerald-50 text-emerald-800 ring-emerald-300" : "bg-white text-zinc-600 ring-zinc-200 hover:bg-zinc-50"}`}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

function MonitorCard({ m, project, showProject, onJump }: { m: WorkspaceMonitor; project: string; showProject: boolean; onJump: (ep: number) => void }) {
  return (
    <div className="min-w-0 rounded-lg border border-zinc-200 bg-white p-2.5">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
        <span className="min-w-0 flex-1 truncate text-xs font-semibold text-zinc-900" title={m.name}>{m.name}</span>
        {m.auto_rearm && <Badge tone="bg-emerald-50 text-emerald-800 ring-emerald-300">$0 Auto-Re-arm</Badge>}
      </div>
      {showProject && <div className="text-[10px] text-zinc-400">{project}</div>}
      <p className="mt-1 text-[11px] text-zinc-500">{m.watch_rule}</p>
      <div className="mt-2 grid grid-cols-3 gap-1 text-center">
        <div className="rounded bg-zinc-50 py-1"><div className="text-xs font-semibold tabular-nums text-zinc-800">{m.absorbed_count}</div><div className="text-[9px] uppercase text-zinc-400">absorbed</div></div>
        <div className={`rounded py-1 ${m.escalated_count > 0 ? "bg-amber-50" : "bg-zinc-50"}`}><div className={`text-xs font-semibold tabular-nums ${m.escalated_count > 0 ? "text-amber-800" : "text-zinc-800"}`}>{m.escalated_count}</div><div className="text-[9px] uppercase text-zinc-400">escalated</div></div>
        <div className="rounded bg-emerald-50 py-1"><div className="text-xs font-semibold tabular-nums text-emerald-800">{usd(m.cost_saved_usd)}</div><div className="text-[9px] uppercase text-emerald-700/70">saved</div></div>
      </div>
      {m.notable_escalation && (
        <button onClick={() => onJump(m.notable_escalation!.episode)} className="mt-2 flex w-full min-w-0 items-center gap-1.5 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-left text-[11px] text-amber-900 hover:bg-amber-100">
          <span className="shrink-0 font-semibold">Ep #{m.notable_escalation.episode}</span>
          <span className="min-w-0 truncate">{m.notable_escalation.label}</span>
        </button>
      )}
    </div>
  );
}

function SubagentsCard({ s, open, onToggle }: { s: WorkspaceSubagentSummary; open: boolean; onToggle: () => void }) {
  return (
    <div className="min-w-0 rounded-lg border border-zinc-200 bg-white p-2.5">
      <div className="flex items-center gap-1.5">
        <span className="text-xs font-semibold text-zinc-900">Subagents</span>
        <span className="text-xs tabular-nums text-zinc-500">{s.total}</span>
        <Badge tone="bg-emerald-50 text-emerald-800 ring-emerald-300" title="Green relays that never woke the coordinator">{s.green_relays_absorbed} green relays absorbed</Badge>
      </div>
      <div className="mt-1.5 flex gap-1.5">
        <Badge tone={tierTone("sonnet")}>{s.sonnet_count} Sonnet</Badge>
        <Badge tone={tierTone("opus")}>{s.opus_count} Opus</Badge>
      </div>
      {s.items.length > 0 && (
        <>
          <button aria-expanded={open} onClick={onToggle} className="mt-2 text-[11px] font-medium text-zinc-500 hover:text-zinc-900">{open ? "Hide" : "Show"} list {open ? "▾" : "▸"}</button>
          {open && (
            <ul className="mt-1 space-y-1">
              {s.items.map((it) => (
                <li key={it.id} className="flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-700">
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${it.status.toLowerCase().includes("green") || it.status.toLowerCase().includes("done") || it.status.toLowerCase().includes("complete") ? "bg-emerald-500" : "bg-amber-400"}`} title={it.status} />
                  <span className="min-w-0 flex-1 truncate" title={it.description}>{it.description}</span>
                  <Badge tone={tierTone(it.model)}>{it.model}</Badge>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

// ---------- main component ----------

export function Workspace() {
  const [data, setData] = useState<WorkspaceViewData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [topicId, setTopicId] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("clean");
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [focusEp, setFocusEp] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [tab, setTab] = useState<Tab>("artifacts");
  const [kind, setKind] = useState<KindFilter>("all");
  const [ctxQuery, setCtxQuery] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [subOpen, setSubOpen] = useState(false);
  const booted = useRef(false);

  async function load() {
    try {
      setData(await api.workspaceDemo());
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const root = (el: HTMLDivElement | null) => {
    if (el && !booted.current) {
      booted.current = true;
      void load();
    }
  };

  const shell = (children: React.ReactNode) => <div ref={root} className="flex min-h-screen min-w-0 flex-col bg-zinc-50 text-zinc-900 lg:h-screen lg:overflow-hidden">{children}</div>;

  if (!data) {
    return shell(
      <>
        <header className="flex shrink-0 items-center gap-3 border-b border-zinc-200 bg-white px-4 py-2">
          <h1 className="text-sm font-semibold tracking-tight">Model Mixer</h1>
          <ViewNav view="workspace" />
        </header>
        <p className={`p-6 text-sm ${error ? "text-red-700" : "text-zinc-500"}`}>{error ? `Could not load workspace: ${error}` : "Loading workspace…"}</p>
      </>,
    );
  }

  const cos = data.chief_of_staff;
  const viewId = activeId ?? data.default_project;
  const project: WorkspaceProject | null = data.projects.find((p) => p.id === viewId) ?? null;
  const topic = project && topicId ? project.scoped_topics.find((t) => t.id === topicId) ?? null : null;
  const nameOf = (id: string) => (id === cos.id ? cos.name : data.projects.find((p) => p.id === id)?.name ?? id);

  const selectView = (id: string) => {
    setActiveId(id);
    setTopicId(null);
    setFocusEp(null);
    setFilter("all");
    setQuery("");
    setExpanded(new Set());
  };
  const jumpToEpisode = (projectId: string, ep: number) => {
    selectView(projectId);
    setFocusEp(ep);
  };
  const openTopic = (id: string) => { setTopicId(id); setFocusEp(null); };
  const toggle = (key: string) => setExpanded((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const copy = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(id);
      setTimeout(() => setCopied((c) => (c === id ? null : c)), 1500);
    } catch {
      setError("Clipboard unavailable in this context");
    }
  };

  // KPI pill
  const pill = project
    ? { wakes: project.kpis.raw_wakes, dec: project.kpis.workspace_decisions, saved: project.kpis.savings_usd, pct: project.kpis.savings_pct }
    : { wakes: cos.combined_kpis.raw_wakes_total, dec: cos.combined_kpis.workspace_decisions_total, saved: cos.combined_kpis.savings_usd, pct: cos.combined_kpis.savings_pct };

  // Right-rail aggregation (all projects on Chief of Staff, otherwise the active project)
  const scope = project ? [project] : data.projects;
  const showProject = !project;
  const artifacts: Tagged<WorkspaceArtifact>[] = scope.flatMap((p) => p.artifacts.map((item) => ({ item, projectId: p.id, projectName: p.name })))
    .filter(({ item }) => (kind === "all" || item.kind === kind) && matches(ctxQuery, item.label, item.value, item.note, KIND_LABEL[item.kind]));
  const monitors: Tagged<WorkspaceMonitor>[] = scope.flatMap((p) => p.monitors.map((item) => ({ item, projectId: p.id, projectName: p.name })))
    .filter(({ item }) => matches(ctxQuery, item.name, item.watch_rule, item.notable_escalation?.label));
  const subagents: WorkspaceSubagentSummary = {
    total: scope.reduce((a, p) => a + p.subagents.total, 0),
    sonnet_count: scope.reduce((a, p) => a + p.subagents.sonnet_count, 0),
    opus_count: scope.reduce((a, p) => a + p.subagents.opus_count, 0),
    green_relays_absorbed: scope.reduce((a, p) => a + p.subagents.green_relays_absorbed, 0),
    items: scope.flatMap((p) => p.subagents.items),
  };

  // Center-stage episodes
  const topicTitle = (id: string) => project?.scoped_topics.find((t) => t.id === id)?.title;
  let episodes: WorkspaceEpisode[] = [];
  if (project) {
    if (topic) {
      const ids = new Set(topic.episode_ids);
      episodes = project.episodes.filter((e) => ids.has(e.episode));
    } else if (focusEp != null) {
      episodes = project.episodes.filter((e) => e.episode === focusEp);
    } else {
      episodes = project.episodes.filter((e) => {
        const f =
          filter === "all" ? true :
          filter === "opus" ? e.bucket === "opus_worthy" :
          filter === "escalations" ? e.is_escalation :
          filter === "topics" ? e.bucket === "isolated_topic" : isNoise(e);
        return f && matches(query, e.title, e.reason, e.input_snippet, e.output_snippet, e.trigger, e.escalation_reason ?? undefined);
      });
    }
  }
  const flat = mode === "raw" || focusEp != null;

  return shell(
    <>
      {/* Top bar */}
      <header className="shrink-0 border-b border-zinc-200 bg-white px-4 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="text-sm font-semibold tracking-tight">Model Mixer</h1>
          <ViewNav view="workspace" />
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full bg-emerald-50 px-3 py-1 text-xs font-medium text-emerald-900 ring-1 ring-inset ring-emerald-200" title="Before vs. after for the current view">
            <span className="tabular-nums">{num(pill.wakes)} wakes</span>
            <span className="text-emerald-500">→</span>
            <span className="tabular-nums">{num(pill.dec)} Opus decisions</span>
            <span className="text-emerald-400">·</span>
            <span className="tabular-nums">~{usdWhole(pill.saved)} saved (−{pill.pct}%)</span>
          </span>
          {project && !topic && (
            <div className="ml-auto flex items-center rounded-lg border border-zinc-200 bg-zinc-100 p-0.5" role="group" aria-label="Stream mode">
              {([["clean", "Workspace (De-noised)"], ["raw", `Raw Stream (${num(project.kpis.raw_wakes)} wakes)`]] as const).map(([m, label]) => (
                <button
                  key={m}
                  aria-pressed={mode === m}
                  onClick={() => setMode(m)}
                  className={`h-7 rounded-md px-3 text-xs font-medium transition-colors ${mode === m ? (m === "clean" ? "bg-white text-emerald-800 shadow-sm" : "bg-white text-zinc-900 shadow-sm") : "text-zinc-500 hover:text-zinc-800"}`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[256px_minmax(0,1fr)] xl:grid-cols-[256px_minmax(0,1fr)_312px]">
        {/* Left rail */}
        <aside className="min-h-0 space-y-4 border-b border-zinc-200 bg-white/60 p-3 lg:overflow-y-auto lg:border-b-0 lg:border-r">
          <section>
            <SectionTitle>Projects</SectionTitle>
            <div className="space-y-1">
              {[{ id: cos.id, name: cos.name, badge: cos.badge }, ...data.projects.map((p) => ({ id: p.id, name: p.name, badge: p.badge }))].map((p) => (
                <button
                  key={p.id}
                  aria-current={viewId === p.id || (!project && p.id === cos.id) ? "page" : undefined}
                  onClick={() => selectView(p.id)}
                  className={`flex w-full min-w-0 items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors ${(project ? project.id : cos.id) === p.id ? "bg-zinc-900 text-white" : "text-zinc-700 hover:bg-zinc-100"}`}
                >
                  <span className="min-w-0 flex-1 truncate font-medium">{p.name}</span>
                  <span className={`shrink-0 rounded px-1 text-[10px] ${(project ? project.id : cos.id) === p.id ? "bg-white/15 text-white/80" : "bg-zinc-100 text-zinc-500"}`}>{p.badge}</span>
                </button>
              ))}
            </div>
          </section>

          <Charter charter={project ? project.charter : cos.charter} />

          {project && (
            <>
              <section>
                <button
                  onClick={() => { setTopicId(null); setFocusEp(null); }}
                  className={`flex w-full items-center gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors ${!topic ? "border-violet-300 bg-violet-50 text-violet-900" : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"}`}
                >
                  <span className="flex-1 font-medium">Main Coordinator</span>
                  <Badge tone={tierTone("opus")}>{num(project.kpis.workspace_decisions)} Opus decisions</Badge>
                </button>
              </section>
              <section>
                <SectionTitle>Scoped Topics</SectionTitle>
                {project.scoped_topics.length === 0 && <p className="text-xs text-zinc-400">No scoped topics.</p>}
                <div className="space-y-1.5">
                  {project.scoped_topics.map((t) => (
                    <button
                      key={t.id}
                      onClick={() => openTopic(t.id)}
                      className={`w-full min-w-0 rounded-md border px-2.5 py-1.5 text-left transition-colors ${topicId === t.id ? "border-indigo-300 bg-indigo-50" : "border-zinc-200 bg-white hover:bg-zinc-50"}`}
                    >
                      <div className="truncate text-xs font-medium text-zinc-900" title={t.title}>{t.title}</div>
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        <Badge tone={tierTone(t.model_tier)}>{t.model_tier}</Badge>
                        <span className="text-[10px] text-zinc-500">{t.episode_count} ep</span>
                        <Badge tone="bg-emerald-50 text-emerald-800 ring-emerald-200" title="Tokens kept out of the main coordinator">{compact(t.tokens_isolated)} isolated</Badge>
                      </div>
                    </button>
                  ))}
                </div>
              </section>
            </>
          )}
        </aside>

        {/* Center stage */}
        <main className="min-h-0 min-w-0 space-y-4 p-4 lg:overflow-y-auto">
          {!project ? (
            <>
              <div>
                <h2 className="text-base font-semibold">{cos.name}</h2>
                <p className="text-xs text-zinc-500">{cos.span} · {cos.charter.goal}</p>
              </div>
              <div className="grid grid-cols-2 gap-2 md:grid-cols-3 2xl:grid-cols-6">
                <Kpi label="Active projects" value={cos.combined_kpis.projects_active} />
                <Kpi label="Wakes → Decisions" value={<>{num(cos.combined_kpis.raw_wakes_total)} <span className="text-zinc-300">→</span> {num(cos.combined_kpis.workspace_decisions_total)}</>} />
                <Kpi label="Total savings" value={usdWhole(cos.combined_kpis.savings_usd)} sub={`−${cos.combined_kpis.savings_pct}% · ${usdWhole(cos.combined_kpis.raw_cost_usd)} → ${usdWhole(cos.combined_kpis.workspace_cost_usd)}`} tone="text-emerald-700" />
                <Kpi label="Artifacts indexed" value={num(cos.combined_kpis.artifacts_indexed)} />
                <Kpi label="Subagents managed" value={num(cos.combined_kpis.subagents_managed)} />
                <Kpi label="Monitors active" value={num(cos.combined_kpis.monitors_active)} />
              </div>

              <section>
                <SectionTitle>Projects</SectionTitle>
                <div className="grid gap-3 md:grid-cols-2">
                  {cos.project_cards.map((c) => (
                    <button key={c.project_id} onClick={() => selectView(c.project_id)} className="min-w-0 rounded-xl border border-zinc-200 bg-white p-3 text-left shadow-sm transition-shadow hover:shadow-md">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{c.name}</span>
                        <Badge tone="bg-emerald-50 text-emerald-800 ring-emerald-300">{c.status}</Badge>
                      </div>
                      <div className="text-[11px] text-zinc-500">{c.role}</div>
                      <div className="mt-2 flex items-baseline gap-2 text-sm tabular-nums">
                        <span>{num(c.raw_wakes)} wakes</span><span className="text-zinc-300">→</span><span className="font-semibold text-violet-800">{num(c.decisions)} decisions</span>
                      </div>
                      <div className="mt-1 text-xs font-medium text-emerald-700">{c.savings_label}</div>
                      {c.highlight && <p className="mt-1.5 line-clamp-2 text-xs text-zinc-600">{c.highlight}</p>}
                      <div className="mt-2 text-[11px] font-medium text-indigo-700">Open project →</div>
                    </button>
                  ))}
                </div>
              </section>

              <section>
                <SectionTitle aside={<Badge tone="bg-emerald-50 text-emerald-800 ring-emerald-300">digests, not transcripts</Badge>}>Cross-Project Handoffs (Zero Transcript Bleed)</SectionTitle>
                <ol className="space-y-0">
                  {cos.handoffs.map((h) => (
                    <li key={h.id} className="relative border-l-2 border-zinc-200 pb-4 pl-4 last:pb-0">
                      <span className="absolute -left-[5px] top-1.5 h-2 w-2 rounded-full bg-zinc-400" />
                      <div className="min-w-0 rounded-lg border border-zinc-200 bg-white p-3">
                        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                          <span className="font-medium text-zinc-700">{nameOf(h.from_project)}</span><span className="text-zinc-400">→</span><span className="font-medium text-zinc-700">{nameOf(h.to_project)}</span>
                          <span className="ml-auto text-[11px] text-zinc-400">{h.timestamp_pt}</span>
                        </div>
                        <h4 className="mt-1 text-sm font-semibold">{h.title}</h4>
                        <p className="mt-0.5 text-xs text-zinc-600">{h.digest}</p>
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          <Badge tone="bg-indigo-50 text-indigo-800 ring-indigo-200">{compact(h.tokens_passed)} tokens passed</Badge>
                          <Badge tone="bg-emerald-50 text-emerald-800 ring-emerald-300">{compact(h.tokens_avoided)} tokens avoided</Badge>
                          <Badge tone="bg-zinc-100 text-zinc-700 ring-zinc-300">{h.outcome}</Badge>
                        </div>
                      </div>
                    </li>
                  ))}
                </ol>
              </section>
            </>
          ) : topic ? (
            <>
              <section className="rounded-xl border border-indigo-200 bg-white p-4 shadow-sm">
                <button onClick={() => setTopicId(null)} className="mb-2 text-xs font-medium text-indigo-700 hover:underline">← Back to Main Coordinator</button>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <h2 className="min-w-0 flex-1 text-base font-semibold">{topic.title}</h2>
                  <Badge tone={tierTone(topic.model_tier)}>{topic.model_tier}</Badge>
                </div>
                <p className="mt-1 text-sm text-zinc-600">{topic.summary}</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Badge tone="bg-emerald-50 text-emerald-800 ring-emerald-300">{num(topic.tokens_isolated)} tokens kept out of Main Opus</Badge>
                  <Badge tone="bg-zinc-100 text-zinc-700 ring-zinc-300">{usd(topic.cost_usd)} cost</Badge>
                  <Badge tone="bg-zinc-100 text-zinc-700 ring-zinc-300">{topic.episode_count} episodes</Badge>
                </div>
              </section>
              <div className="space-y-2">
                {episodes.map((e) => <EpisodeCard key={e.episode} e={e} detail />)}
              </div>
            </>
          ) : (
            <>
              <div className="flex min-w-0 flex-wrap items-end gap-x-3 gap-y-1">
                <div className="min-w-0 flex-1">
                  <h2 className="truncate text-base font-semibold">{project.name} · Main Coordinator</h2>
                  <p className="truncate text-xs text-zinc-500">{project.span} · {project.charter.goal}</p>
                </div>
                {mode === "clean" && (
                  <span className="text-[11px] text-zinc-500">
                    Re-reads <span className="tabular-nums line-through">{num(project.kpis.rereads_raw)}</span> → <span className="font-semibold tabular-nums text-emerald-700">{num(project.kpis.rereads_workspace)}</span>
                    {" · "}lost escalations <span className="font-semibold tabular-nums text-emerald-700">{project.kpis.lost_escalations}</span>
                  </span>
                )}
              </div>

              <div className="sticky top-0 z-10 -mx-1 space-y-2 bg-zinc-50/95 px-1 pb-2 backdrop-blur">
                <input
                  className={inputCls}
                  placeholder="Search episodes…"
                  value={query}
                  onChange={(e) => { setQuery(e.target.value); setFocusEp(null); }}
                  aria-label="Search episodes"
                />
                <Pills items={FILTERS} value={filter} onChange={(f) => { setFilter(f); setFocusEp(null); }} />
                {focusEp != null && (
                  <div className="flex items-center gap-2 text-xs text-zinc-600">
                    Showing only episode #{focusEp}
                    <button className="font-medium text-indigo-700 hover:underline" onClick={() => setFocusEp(null)}>Show all</button>
                  </div>
                )}
              </div>

              {episodes.length === 0 && <p className="py-8 text-center text-sm text-zinc-400">No episodes match.</p>}
              {flat ? (
                <div className="space-y-2">
                  {episodes.map((e) => <EpisodeCard key={e.episode} e={e} detail onOpenTopic={openTopic} topicTitle={e.topic_id ? topicTitle(e.topic_id) : undefined} />)}
                </div>
              ) : (
                <div className="space-y-2">
                  {groupEpisodes(episodes).map((g) =>
                    g.kind === "noise" ? (
                      <NoisePill key={g.key} g={g} open={expanded.has(g.key)} onToggle={() => toggle(g.key)} />
                    ) : g.kind === "topic" ? (
                      <TopicPill key={g.key} g={g} topic={project.scoped_topics.find((t) => t.id === g.topicId)} onOpen={() => openTopic(g.topicId)} />
                    ) : (
                      <EpisodeCard key={g.ep.episode} e={g.ep} detail={false} />
                    ),
                  )}
                </div>
              )}
            </>
          )}
        </main>

        {/* Right rail */}
        <aside className="min-h-0 space-y-3 border-t border-zinc-200 bg-white/60 p-3 lg:col-span-2 xl:col-span-1 xl:overflow-y-auto xl:border-l xl:border-t-0">
          <div>
            <input className={inputCls} placeholder="Quick context search…" value={ctxQuery} onChange={(e) => setCtxQuery(e.target.value)} aria-label="Quick context search" />
            <p className="mt-1 text-[10px] text-zinc-400">Local lookup · zero Opus tokens{project ? "" : " · all projects"}</p>
          </div>
          <div className="flex rounded-md border border-zinc-200 bg-zinc-100 p-0.5" role="tablist">
            {([["artifacts", `Artifacts & Links (${artifacts.length})`], ["monitors", `Monitors & Agents (${monitors.length})`]] as const).map(([t, label]) => (
              <button
                key={t}
                role="tab"
                aria-selected={tab === t}
                onClick={() => setTab(t)}
                className={`h-6 min-w-0 flex-1 truncate rounded px-1.5 text-[11px] font-medium transition-colors ${tab === t ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-800"}`}
              >
                {label}
              </button>
            ))}
          </div>

          {tab === "artifacts" ? (
            <>
              <Pills items={KIND_FILTERS} value={kind} onChange={setKind} />
              <div className="space-y-2">
                {artifacts.length === 0 && <p className="py-4 text-center text-xs text-zinc-400">No artifacts match.</p>}
                {artifacts.map(({ item, projectId, projectName }) => (
                  <ArtifactCard
                    key={`${projectId}:${item.id}`}
                    a={item}
                    project={projectName}
                    showProject={showProject}
                    copied={copied === `${projectId}:${item.id}`}
                    onCopy={() => void copy(`${projectId}:${item.id}`, item.value)}
                    onJump={() => jumpToEpisode(projectId, item.episode)}
                  />
                ))}
              </div>
            </>
          ) : (
            <div className="space-y-2">
              {monitors.length === 0 && <p className="py-4 text-center text-xs text-zinc-400">No monitors match.</p>}
              {monitors.map(({ item, projectId, projectName }) => (
                <MonitorCard key={`${projectId}:${item.id}`} m={item} project={projectName} showProject={showProject} onJump={(ep) => jumpToEpisode(projectId, ep)} />
              ))}
              <SubagentsCard s={subagents} open={subOpen} onToggle={() => setSubOpen((o) => !o)} />
            </div>
          )}
          {error && <p className="text-[11px] text-red-700">{error}</p>}
        </aside>
      </div>
    </>,
  );
}
