// Deterministic mock behaviour for the M5 cheap-slot calls (artifact lookup + monitor triage) and for a
// full-history coordinator answering "what was the URL / link me ..." (the naive Scenario E control).
// Markers are copied from the prompts in server/artifacts.ts and server/triage.ts (kept literal so the
// providers layer never imports server logic).

export const ARTIFACT_QA_MARK = "ARTIFACT_QA";
export const TRIAGE_MARK = "MONITOR_TRIAGE";

interface Cand {
  kind: string;
  value: string;
  ctx: string;
}

/** Pick the artifact a lookup question is about: question words -> kind, "failing" -> ctx mentions a failure, latest wins. */
export function pickCandidate(question: string, cands: Cand[]): Cand | null {
  const q = question.toLowerCase();
  const last = (list: Cand[]) => list[list.length - 1] ?? null;
  const kind = (k: string) => cands.filter((c) => c.kind === k);
  if (/\b(fail|failing|failed|broken|red)\b/.test(q) && /\b(run|actions|ci)\b/.test(q)) {
    const bad = kind("github_actions_run").filter((c) => /fail|error/i.test(c.ctx));
    return last(bad) ?? last(kind("github_actions_run"));
  }
  if (/\b(pr|pull request)\b/.test(q)) return last(kind("github_pr"));
  if (/\bissue\b/.test(q)) return last(kind("github_issue"));
  if (/\brepo(sitory)?\b/.test(q)) return last(kind("github_repo"));
  if (/\brun\b/.test(q)) return last(kind("github_actions_run"));
  if (/\b(workflow|file|path|yml|yaml)\b/.test(q)) return last(kind("file_path"));
  return last(cands.filter((c) => c.kind !== "file_path" && c.kind !== "code_block")) ?? last(cands);
}

/** ARTIFACT_QA: answer from the compact index lines "id | kind | label | value | Tn source | ctx: ...". */
export function mockArtifactAnswer(userContent: string): string {
  const question = /QUESTION:\s*([\s\S]*)$/.exec(userContent)?.[1] ?? "";
  const index = /ARTIFACT INDEX:\n([\s\S]*?)\n\nQUESTION:/.exec(userContent)?.[1] ?? "";
  const cands: Cand[] = [];
  for (const line of index.split("\n")) {
    const p = line.split(" | ");
    if (p.length < 5) continue;
    cands.push({ kind: p[1]!, value: p[3]!.replace(/ \(\d+ chars, v\d+\)$/, ""), ctx: p.slice(5).join(" | ") });
  }
  const hit = pickCandidate(question, cands);
  return hit ? `${hit.value}\n(mock artifact lookup: ${hit.kind})` : "not in the artifact index";
}

const FAILURE_RE = /failed with|exit code [1-9]|\bTypeError\b|\bException\b|\bFAILED\b|skipped=[1-9]|0 tests collected|rate_limit|silent|regress/i;

/** MONITOR_TRIAGE: escalate failures and silent regressions; ignore healthy/queued status; note other progress. */
export function mockTriage(userContent: string): string {
  const payload = /NEW PAYLOAD:\n([\s\S]*?)\n\nSESSION CONTEXT:/.exec(userContent)?.[1] ?? userContent;
  if (FAILURE_RE.test(payload))
    return JSON.stringify({ decision: "escalate", reason: "payload reports a failure or a silent regression (mock triage)", urgency: "high" });
  if (/\b(queued|healthy)\b/i.test(payload)) return JSON.stringify({ decision: "ignore", reason: "routine queued/healthy status (mock triage)", urgency: "low" });
  return JSON.stringify({ decision: "note", reason: "routine progress (mock triage)", note: payload.replace(/\s+/g, " ").slice(0, 80), urgency: "low" });
}

const HISTORY_ASK_RE = /\b(url of|link me|link to)\b/i;

/** Full-history coordinator: answer a URL lookup from URLs found in earlier messages (null = not such a question). */
export function mockHistoryLookup(messages: { role: string; content: string }[]): string | null {
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  if (!lastUser || !HISTORY_ASK_RE.test(lastUser.content)) return null;
  const cands: Cand[] = [];
  for (const m of messages.slice(0, messages.lastIndexOf(lastUser)).filter((x) => x.role === "user")) {
    for (const line of m.content.split("\n")) {
      for (const u of line.match(/https?:\/\/[^\s<>"'`]+/g) ?? []) {
        const value = u.replace(/[)\].,:;'"!?>]+$/, "");
        const kind = /\/actions\/runs\/\d+/.test(value) ? "github_actions_run"
          : /\/pull\/\d+/.test(value) ? "github_pr"
          : /\/issues\/\d+/.test(value) ? "github_issue"
          : /^https?:\/\/github\.com\/[^/]+\/[^/]+\/?$/.test(value) ? "github_repo" : "url";
        cands.push({ kind, value, ctx: line });
      }
    }
  }
  const hit = pickCandidate(lastUser.content, cands);
  return hit ? `[mock full-history coordinator] ${hit.value}` : null;
}
