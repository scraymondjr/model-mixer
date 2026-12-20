import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT } from "./config.js";
import type {
  EpisodeBucket, WorkspaceArtifact, WorkspaceEpisode, WorkspaceMonitor, WorkspaceProject, WorkspaceViewData,
} from "../shared/workspace-types.js";

/** Minimal shape check so a stray/foreign JSON file falls through to the next source. */
function isWorkspaceView(x: unknown): x is WorkspaceViewData {
  const v = x as Partial<WorkspaceViewData> | null;
  return !!v && typeof v === "object" && !!v.chief_of_staff && typeof v.chief_of_staff === "object" && Array.isArray(v.projects);
}

function tryRead(path: string | undefined): WorkspaceViewData | null {
  if (!path || !existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isWorkspaceView(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Lookup order: customPath, MMCL_WORKSPACE_VIEW, .local/workspace_view.json, generic fallback fixture. */
export function loadWorkspaceView(customPath?: string): WorkspaceViewData {
  return (
    tryRead(customPath) ??
    tryRead(process.env.MMCL_WORKSPACE_VIEW) ??
    tryRead(resolve(ROOT, ".local/workspace_view.json")) ??
    fallbackWorkspaceView()
  );
}

// ---------- generic fallback fixture (no private data) ----------

const round = (n: number, d = 2) => Number(n.toFixed(d));

interface Spec {
  bucket: EpisodeBucket;
  trigger: string;
  title: string;
  topic?: string;
  escalation?: string;
  notable?: boolean;
}

function buildEpisodes(specs: Spec[], startHour: number): WorkspaceEpisode[] {
  return specs.map((s, i) => {
    const n = i + 1;
    const minutes = startHour * 60 + i * 7;
    const hh = String(Math.floor(minutes / 60) % 24).padStart(2, "0");
    const mm = String(minutes % 60).padStart(2, "0");
    const cost = s.bucket === "opus_worthy" ? 0.42 : s.bucket === "isolated_topic" ? 0.06 : s.bucket === "artifact_lookup" ? 0.02 : s.bucket === "routine_cheap" ? 0.015 : 0.01;
    const input = s.bucket === "opus_worthy" ? 48000 : s.bucket === "isolated_topic" ? 22000 : 9000;
    return {
      episode: n,
      timestamp_pt: `2026-01-12 ${hh}:${mm}`,
      trigger: s.trigger,
      bucket: s.bucket,
      api_calls: s.bucket === "opus_worthy" ? 4 : 1,
      input_tokens: input,
      output_tokens: s.bucket === "opus_worthy" ? 1800 : 240,
      cost_usd: cost,
      title: s.title,
      reason:
        s.bucket === "opus_worthy" ? "Needs cross-cutting judgment" :
        s.bucket === "monitor_noise" ? "Green status poll, nothing changed" :
        s.bucket === "routine_cheap" ? "Routine acknowledgement" :
        s.bucket === "isolated_topic" ? "Self-contained side topic" : "Pointer lookup from the registry",
      input_snippet: `[${s.trigger}] ${s.title} — payload excerpt for demo purposes.`,
      output_snippet: s.escalation ? `Escalating: ${s.escalation}` : `Handled: ${s.title.toLowerCase()}.`,
      topic_id: s.topic ?? null,
      notable: !!s.notable,
      is_escalation: !!s.escalation,
      escalation_reason: s.escalation ?? null,
    };
  });
}

const noise = (title: string): Spec => ({ bucket: "monitor_noise", trigger: "monitor", title });
const cheap = (title: string): Spec => ({ bucket: "routine_cheap", trigger: "user", title });
const opus = (title: string, extra: Partial<Spec> = {}): Spec => ({ bucket: "opus_worthy", trigger: "user", title, ...extra });
const topic = (title: string, t: string): Spec => ({ bucket: "isolated_topic", trigger: "user", title, topic: t });

function kpisFor(eps: WorkspaceEpisode[]) {
  const raw = round(eps.reduce((a, e) => a + e.cost_usd, 0) * 4);
  const decisions = eps.filter((e) => e.bucket === "opus_worthy").length;
  const ws = round(eps.filter((e) => e.bucket === "opus_worthy" || e.is_escalation).reduce((a, e) => a + e.cost_usd, 0));
  return {
    raw_wakes: eps.length,
    workspace_decisions: decisions,
    raw_cost_usd: raw,
    workspace_cost_usd: ws,
    savings_usd: round(raw - ws),
    savings_pct: Math.round(((raw - ws) / raw) * 100),
    rereads_raw: eps.length * 3,
    rereads_workspace: decisions,
    lost_escalations: 0,
    api_calls_raw: eps.reduce((a, e) => a + e.api_calls, 0),
    input_tokens_m: round(eps.reduce((a, e) => a + e.input_tokens, 0) / 1e6, 2),
  };
}

function demoProject(): WorkspaceProject[] {
  const coordSpecs: Spec[] = [
    opus("Kick off release train planning"),
    noise("CI poll: main green"), noise("CI poll: main green"), noise("CI poll: main green"), noise("Deploy watcher: idle"),
    cheap("Ack: standup notes filed"), cheap("Ack: calendar updated"),
    topic("Draft changelog wording", "t-changelog"), topic("Tighten changelog tone", "t-changelog"), topic("Changelog final pass", "t-changelog"),
    opus("Decide rollout order for the two services"),
    noise("CI poll: main green"), noise("CI poll: main green"), noise("Deploy watcher: idle"), noise("CI poll: main green"),
    { bucket: "monitor_noise", trigger: "monitor", title: "CI poll: flaky test failed twice", escalation: "Same test failed on two consecutive runs; the triage gate failed open", notable: true },
    opus("Approve hotfix branch and cut RC", { notable: true }),
    { bucket: "artifact_lookup", trigger: "user", title: "Where is the rollout checklist?" },
    noise("Deploy watcher: idle"), noise("CI poll: main green"), cheap("Ack: RC announced"),
    opus("Go / no-go on promoting RC"),
  ];
  const engSpecs: Spec[] = [
    opus("Choose caching strategy for the registry"),
    noise("Bench monitor: within budget"), noise("Bench monitor: within budget"), noise("Bench monitor: within budget"),
    topic("Profile cold-start path", "t-profile"), topic("Compare two serializers", "t-profile"),
    cheap("Ack: lint config tweak"),
    opus("Resolve API shape disagreement between services"),
    noise("Bench monitor: within budget"), noise("Bench monitor: within budget"),
    { bucket: "monitor_noise", trigger: "monitor", title: "Bench monitor: p95 regression 18%", escalation: "Latency regression crossed the fail-open threshold", notable: true },
    opus("Decide whether to revert the regression", { notable: true }),
    { bucket: "artifact_lookup", trigger: "user", title: "Link to the profiling notes" },
    noise("Bench monitor: within budget"), cheap("Ack: revert merged"), noise("Bench monitor: within budget"),
  ];
  const coordEps = buildEpisodes(coordSpecs, 8);
  const engEps = buildEpisodes(engSpecs, 9);

  const art = (id: string, kind: WorkspaceArtifact["kind"], label: string, value: string, episode: number, note: string): WorkspaceArtifact =>
    ({ id, kind, label, value, episode, note });
  const mon = (id: string, name: string, rule: string, total: number, esc: number, saved: number, ne: WorkspaceMonitor["notable_escalation"]): WorkspaceMonitor => ({
    id, name, watch_rule: rule, auto_rearm: true, total_events: total, absorbed_count: total - esc, escalated_count: esc, cost_saved_usd: saved, notable_escalation: ne,
  });
  const topics = (eps: WorkspaceEpisode[], defs: { id: string; title: string; tier: string; summary: string }[]) =>
    defs.map((d) => {
      const mine = eps.filter((e) => e.topic_id === d.id);
      return {
        id: d.id, title: d.title, model_tier: d.tier, episode_count: mine.length,
        tokens_isolated: mine.reduce((a, e) => a + e.input_tokens + e.output_tokens, 0),
        cost_usd: round(mine.reduce((a, e) => a + e.cost_usd, 0)), summary: d.summary, episode_ids: mine.map((e) => e.episode),
      };
    });
  const moment = (title: string, eps: string, bucket: EpisodeBucket, what: string, alt: string) => ({
    title, episodes: eps, timestamp_pt: "2026-01-12 10:00", bucket, tokens_m: 0.4, cost_usd: 1.2, what_happened: what, workspace_alternative: alt,
  });

  return [
    {
      id: "coordinator-demo", name: "Coordinator Demo", kind: "coordinator", badge: "Coordinator", span: "2026-01-12 · 1 day",
      charter: {
        goal: "Ship the weekly release train without waking the expensive model for green signals.",
        active_tracks: ["Release candidate", "Changelog", "Rollout checklist"],
        constraints: ["Escalate real failures only", "No transcript sharing across projects"],
      },
      kpis: kpisFor(coordEps),
      scoped_topics: topics(coordEps, [{ id: "t-changelog", title: "Changelog drafting", tier: "Sonnet", summary: "Wording passes on the release notes, kept out of the main thread." }]),
      episodes: coordEps,
      artifacts: [
        art("c-a1", "github_repo", "demo-org/release-tools", "https://github.com/example/release-tools", 1, "Primary repo for the release train"),
        art("c-a2", "github_pr_issue", "PR #128 hotfix branch", "https://github.com/example/release-tools/pull/128", 17, "Hotfix approved in the escalation"),
        art("c-a3", "doc_file", "rollout-checklist.md", "docs/rollout-checklist.md", 18, "Step-by-step rollout checklist"),
        art("c-a4", "url", "Status dashboard", "https://status.example.com", 5, "Public status page"),
      ],
      monitors: [
        mon("c-m1", "CI watcher", "main branch pipeline status", 9, 1, 0.09, { episode: 16, label: "Flaky test failed twice" }),
        mon("c-m2", "Deploy watcher", "deploy queue idle/busy", 4, 0, 0.04, null),
      ],
      subagents: {
        total: 3, sonnet_count: 2, opus_count: 1, green_relays_absorbed: 6,
        items: [
          { id: "c-s1", description: "Changelog drafter", model: "Sonnet", status: "green" },
          { id: "c-s2", description: "Checklist verifier", model: "Sonnet", status: "green" },
          { id: "c-s3", description: "Rollout planner", model: "Opus", status: "green" },
        ],
      },
      moments: [moment("Flaky test streak", "16", "monitor_noise", "Two consecutive CI failures looked like noise.", "Fail-open gate escalated exactly one wake to Opus.")],
    },
    {
      id: "engine-demo", name: "Engine Demo", kind: "assistant", badge: "Engineering", span: "2026-01-12 · 1 day",
      charter: {
        goal: "Keep the engine fast while iterating on the registry design.",
        active_tracks: ["Caching strategy", "Cold-start profiling"],
        constraints: ["Perf budget p95 < 120ms", "Side investigations stay scoped"],
      },
      kpis: kpisFor(engEps),
      scoped_topics: topics(engEps, [{ id: "t-profile", title: "Cold-start profiling", tier: "GLM-5.3", summary: "Profiling runs and serializer comparison, isolated from the main thread." }]),
      episodes: engEps,
      artifacts: [
        art("e-a1", "github_repo", "demo-org/engine", "https://github.com/example/engine", 1, "Engine repo"),
        art("e-a2", "github_pr_issue", "Issue #77 latency regression", "https://github.com/example/engine/issues/77", 11, "Regression tracked here"),
        art("e-a3", "doc_file", "profiling-notes.md", "docs/profiling-notes.md", 13, "Flame graph notes"),
      ],
      monitors: [mon("e-m1", "Bench monitor", "p95 latency vs. budget", 8, 1, 0.08, { episode: 11, label: "p95 regression 18%" })],
      subagents: {
        total: 2, sonnet_count: 1, opus_count: 1, green_relays_absorbed: 4,
        items: [
          { id: "e-s1", description: "Profiler runner", model: "Sonnet", status: "green" },
          { id: "e-s2", description: "Design reviewer", model: "Opus", status: "green" },
        ],
      },
      moments: [moment("Latency regression", "11–12", "opus_worthy", "A benchmark watcher crossed the budget.", "Escalated once with a compact digest; revert decided in one Opus wake.")],
    },
  ];
}

export function fallbackWorkspaceView(): WorkspaceViewData {
  const projects = demoProject();
  const sum = (f: (p: WorkspaceProject) => number) => projects.reduce((a, p) => a + f(p), 0);
  const raw = round(sum((p) => p.kpis.raw_cost_usd));
  const ws = round(sum((p) => p.kpis.workspace_cost_usd));
  return {
    source: "generic-demo-fallback",
    generated_at: "2026-01-12T00:00:00Z",
    default_project: "chief-of-staff",
    chief_of_staff: {
      id: "chief-of-staff", name: "Chief of Staff", kind: "meta", badge: "Meta", span: "2026-01-12 · 1 day",
      charter: {
        goal: "Keep every project calm: route wakes, absorb noise, hand off digests instead of transcripts.",
        active_tracks: ["Cross-project handoffs", "Noise absorption", "Artifact registry"],
        constraints: ["Zero transcript bleed between projects", "Human steers; the workspace never nags"],
      },
      combined_kpis: {
        projects_active: projects.length,
        raw_wakes_total: sum((p) => p.kpis.raw_wakes),
        workspace_decisions_total: sum((p) => p.kpis.workspace_decisions),
        raw_cost_usd: raw,
        workspace_cost_usd: ws,
        savings_usd: round(raw - ws),
        savings_pct: Math.round(((raw - ws) / raw) * 100),
        artifacts_indexed: sum((p) => p.artifacts.length),
        subagents_managed: sum((p) => p.subagents.total),
        monitors_active: sum((p) => p.monitors.length),
      },
      handoffs: [
        {
          id: "h1", timestamp_pt: "2026-01-12 10:20", from_project: "engine-demo", to_project: "coordinator-demo",
          title: "Regression reverted, safe to cut RC", digest: "Engine reverted the change behind the p95 regression; bench is back within budget.",
          tokens_passed: 420, tokens_avoided: 61000, outcome: "Coordinator proceeded to RC",
        },
        {
          id: "h2", timestamp_pt: "2026-01-12 11:05", from_project: "coordinator-demo", to_project: "engine-demo",
          title: "Freeze window announced", digest: "Release freeze starts at 14:00; only hotfixes land after that.",
          tokens_passed: 180, tokens_avoided: 38000, outcome: "Engine paused non-critical merges",
        },
      ],
      project_cards: projects.map((p) => ({
        project_id: p.id, name: p.name, role: p.badge, status: "Green",
        raw_wakes: p.kpis.raw_wakes, decisions: p.kpis.workspace_decisions,
        savings_label: `~$${p.kpis.savings_usd.toFixed(2)} saved (−${p.kpis.savings_pct}%)`,
        highlight: p.moments[0]?.title ?? "",
      })),
    },
    projects,
  };
}
