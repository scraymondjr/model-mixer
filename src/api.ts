// Thin HTTP client. No business logic: every call maps 1:1 to a server endpoint.
import type {
  ArtifactsResponse, AskArtifactsResponse, M5ReplaySummary, MonitorEventRequest, MonitorEventResponse, MonitorEventsResponse,
  ConfigResponse, ReplayRunRequest, ReplaysResponse, Scenario, ScenarioHint, Session, SessionListItem, SessionTotals, SlotName, Mode, TraceEvent, TurnResponse,
} from "../shared/types";
import type { WorkspaceViewData } from "../shared/workspace-types";

async function j<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body as T;
}
const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export const api = {
  config: () => fetch("/api/config").then(j<ConfigResponse>),
  scenarios: () => fetch("/api/scenarios").then(j<Scenario[]>),
  sessions: () => fetch("/api/sessions").then(j<SessionListItem[]>),
  createSession: (mode: Mode, forced_delegation: boolean, scenario?: string) =>
    post("/api/sessions", { mode, forced_delegation, scenario }).then(j<Session>),
  setMode: (id: string, mode: Mode, forced_delegation: boolean) =>
    post(`/api/sessions/${id}/mode`, { mode, forced_delegation }).then(j<Session>),
  renameSession: (id: string, name: string) =>
    fetch(`/api/sessions/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) }).then(j<Session>),
  session: (id: string) => fetch(`/api/sessions/${id}`).then(j<Session>),
  summary: (id: string) => fetch(`/api/sessions/${id}/summary`).then(j<SessionTotals>),
  hint: (id: string) => fetch(`/api/sessions/${id}/hint`).then(j<ScenarioHint>),
  sendTurn: (id: string, text: string, slot: SlotName, attachments: string[]) =>
    post(`/api/sessions/${id}/turns`, { text, slot, attachments }).then(j<TurnResponse>),
  addAttachment: (id: string, name: string, text: string) =>
    post(`/api/sessions/${id}/attachments`, { name, text }).then(j<{ name: string; chars: number }>),
  events: (id: string) => fetch(`/api/sessions/${id}/events`).then(j<TraceEvent[]>),
  replays: () => fetch("/api/replays").then(j<ReplaysResponse>),
  runReplay: (req: ReplayRunRequest) => post("/api/replays/run", req).then(j<ReplaysResponse>),
  getArtifacts: (id: string) => fetch(`/api/sessions/${id}/artifacts`).then(j<ArtifactsResponse>),
  askArtifacts: (id: string, question: string) => post(`/api/sessions/${id}/ask-artifacts`, { question }).then(j<AskArtifactsResponse>),
  getMonitorEvents: (id: string) => fetch(`/api/sessions/${id}/monitor-events`).then(j<MonitorEventsResponse>),
  postMonitorEvent: (id: string, e: MonitorEventRequest) => post(`/api/sessions/${id}/events`, e).then(j<MonitorEventResponse>),
  getM5Replay: () => fetch("/api/replays/m5").then(j<M5ReplaySummary>),
  workspaceDemo: () => fetch("/api/workspace-demo").then(j<WorkspaceViewData>),
  exportUrl: (id: string) => `/api/sessions/${id}/export`,
};
