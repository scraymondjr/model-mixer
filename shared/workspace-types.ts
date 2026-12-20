// Types for the meta Agent Workspace prototype view model (GET /api/workspace-demo).

export type EpisodeBucket = "opus_worthy" | "monitor_noise" | "routine_cheap" | "isolated_topic" | "artifact_lookup";
export type ArtifactKind = "github_repo" | "github_pr_issue" | "doc_file" | "url";
export type ProjectKind = "coordinator" | "assistant" | "meta";

export interface WorkspaceCharter {
  goal: string;
  active_tracks: string[];
  constraints: string[];
}

export interface WorkspaceKpis {
  raw_wakes: number;
  workspace_decisions: number;
  raw_cost_usd: number;
  workspace_cost_usd: number;
  savings_usd: number;
  savings_pct: number;
  rereads_raw: number;
  rereads_workspace: number;
  lost_escalations: number;
  api_calls_raw: number;
  input_tokens_m: number;
}

export interface ScopedTopic {
  id: string;
  title: string;
  model_tier: string;
  episode_count: number;
  tokens_isolated: number;
  cost_usd: number;
  summary: string;
  episode_ids: number[];
}

export interface WorkspaceEpisode {
  episode: number;
  timestamp_pt: string;
  trigger: string;
  bucket: EpisodeBucket;
  api_calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  title: string;
  reason: string;
  input_snippet: string;
  output_snippet: string;
  topic_id: string | null;
  notable: boolean;
  is_escalation: boolean;
  escalation_reason: string | null;
}

export interface WorkspaceArtifact {
  id: string;
  kind: ArtifactKind;
  label: string;
  value: string;
  episode: number;
  note: string;
}

export interface WorkspaceMonitor {
  id: string;
  name: string;
  watch_rule: string;
  auto_rearm: boolean;
  total_events: number;
  absorbed_count: number;
  escalated_count: number;
  cost_saved_usd: number;
  notable_escalation: { episode: number; label: string } | null;
}

export interface WorkspaceSubagentItem {
  id: string;
  description: string;
  model: string;
  status: string;
}

export interface WorkspaceSubagentSummary {
  total: number;
  sonnet_count: number;
  opus_count: number;
  green_relays_absorbed: number;
  items: WorkspaceSubagentItem[];
}

export interface WorkspaceMoment {
  title: string;
  episodes: string;
  timestamp_pt: string;
  bucket: EpisodeBucket;
  tokens_m: number;
  cost_usd: number;
  what_happened: string;
  workspace_alternative: string;
}

export interface WorkspaceProject {
  id: string;
  name: string;
  kind: ProjectKind;
  badge: string;
  span: string;
  charter: WorkspaceCharter;
  kpis: WorkspaceKpis;
  scoped_topics: ScopedTopic[];
  episodes: WorkspaceEpisode[];
  artifacts: WorkspaceArtifact[];
  monitors: WorkspaceMonitor[];
  subagents: WorkspaceSubagentSummary;
  moments: WorkspaceMoment[];
}

export interface WorkspaceHandoff {
  id: string;
  timestamp_pt: string;
  from_project: string;
  to_project: string;
  title: string;
  digest: string;
  tokens_passed: number;
  tokens_avoided: number;
  outcome: string;
}

export interface WorkspaceProjectCard {
  project_id: string;
  name: string;
  role: string;
  status: string;
  raw_wakes: number;
  decisions: number;
  savings_label: string;
  highlight: string;
}

export interface ChiefOfStaffView {
  id: string;
  name: string;
  kind: string;
  badge: string;
  span: string;
  charter: WorkspaceCharter;
  combined_kpis: {
    projects_active: number;
    raw_wakes_total: number;
    workspace_decisions_total: number;
    raw_cost_usd: number;
    workspace_cost_usd: number;
    savings_usd: number;
    savings_pct: number;
    artifacts_indexed: number;
    subagents_managed: number;
    monitors_active: number;
  };
  handoffs: WorkspaceHandoff[];
  project_cards: WorkspaceProjectCard[];
}

export interface WorkspaceViewData {
  source: string;
  generated_at: string;
  default_project: string;
  chief_of_staff: ChiefOfStaffView;
  projects: WorkspaceProject[];
}
