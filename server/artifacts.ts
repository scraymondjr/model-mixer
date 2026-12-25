// M5 deterministic artifact registry. Extraction and dedupe use zero LLM calls; only askArtifacts() talks to
// the cheap slot, and it sees ONLY the compact artifact index (never the transcript).
import { loadConfig, providerAvailable, effectiveModel } from "./config.js";
import { HttpError, callModel, newStats } from "./common.js";
import type { ArtifactKind, AskArtifactsResponse, Session, SessionArtifact } from "../shared/types.js";

export type ExtractedArtifact = Pick<SessionArtifact, "kind" | "label" | "value" | "content" | "context" | "source_turn" | "source">;
type Source = SessionArtifact["source"];

const TRAILING = /[)\].,:;*_~'"!?>]+$/;
const URL_RE = /https?:\/\/[^\s<>"'`]+/g;
const FILE_EXT = "tsx?|jsx?|mjs|cjs|json|ya?ml|md|py|sh|toml|txt|css|html|go|rs|java|rb|sql|cfg|ini|lock";
// A path: optional dirs, a file name with a known extension, not glued to a longer word / path.
const PATH_RE = new RegExp(`(?<![\\w/.@:-])((?:[\\w.@-]+/)*[\\w@-][\\w.@-]*\\.(?:${FILE_EXT}))(?![\\w/@-])`, "g");
const NOT_FILES = /^(node|next|vue|react|three|d3|express|nuxt|nest|chart|alpine)\.js$/i;
const COMMENT_PATH_RE = new RegExp(`^\\s*(?://|#|--|/\\*|<!--)\\s*(?:file(?:name)?\\s*:\\s*)?([\\w./@-]+\\.(?:${FILE_EXT}))\\s*(?:\\*/|-->)?\\s*$`);
const FENCE_RE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\n[ \t]*\2[ \t]*$/gm;

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const stripPunct = (u: string) => u.replace(TRAILING, "");

/** Classify a URL. `key` is the canonical dedupe form; `value` stays verbatim. */
export function classifyUrl(raw: string): { kind: ArtifactKind; label: string; key: string } {
  const url = stripPunct(raw);
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { kind: "url", label: url, key: url };
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const parts = u.pathname.split("/").filter(Boolean);
  if (host === "github.com" && parts.length >= 2) {
    const owner = parts[0]!;
    const repo = parts[1]!.replace(/\.git$/, "");
    const slug = `${owner}/${repo}`;
    const base = `github.com/${slug}`.toLowerCase();
    const num = parts[3] && /^\d+$/.test(parts[3]) ? parts[3] : null;
    if (parts[2] === "actions" && parts[3] === "runs" && parts[4] && /^\d+$/.test(parts[4]))
      return { kind: "github_actions_run", label: `${slug} run ${parts[4]}`, key: `${base}/actions/runs/${parts[4]}` };
    if (parts[2] === "pull" && num) return { kind: "github_pr", label: `${slug}#${num} (PR)`, key: `${base}/pull/${num}` };
    if (parts[2] === "issues" && num) return { kind: "github_issue", label: `${slug}#${num} (issue)`, key: `${base}/issues/${num}` };
    if (parts.length === 2) return { kind: "github_repo", label: slug, key: base };
  }
  const key = `${host}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  return { kind: "url", label: host + (u.pathname.length > 1 ? clip(u.pathname, 40) : ""), key };
}

const normPath = (p: string) => p.replace(/^\.\//, "");

/** Canonical dedupe key (kind + normalized value). */
export function artifactKey(a: Pick<ExtractedArtifact, "kind" | "value">): string {
  if (a.kind === "file_path" || a.kind === "code_block") return `${a.kind}|${normPath(a.value)}`;
  return `${a.kind}|${classifyUrl(a.value).key}`;
}

/** Path label of a fenced block: info string (`ts server/a.ts`, `title="a.ts"`, `a.ts`) or a leading comment. */
function fenceLabel(info: string, body: string): string | null {
  const fromInfo = [...info.matchAll(new RegExp(PATH_RE.source, "g"))].map((m) => m[1]!);
  if (fromInfo.length) return fromInfo[0]!;
  const first = body.split("\n", 1)[0] ?? "";
  const m = COMMENT_PATH_RE.exec(first);
  return m ? m[1]! : null;
}

/** Context line around a match: the line containing it, minus the match itself noise. */
function lineAround(text: string, index: number): string {
  const start = text.lastIndexOf("\n", index) + 1;
  const end = text.indexOf("\n", index);
  return clip(text.slice(start, end < 0 ? undefined : end), 90);
}

/**
 * Deterministically extract URLs (classified), file paths and named fenced code blocks from text.
 * Order of first appearance is kept; duplicates inside one text collapse (last mention's context wins).
 */
export function extractArtifactsFromText(text: string, sourceTurn: number, source: Source): ExtractedArtifact[] {
  const out = new Map<string, ExtractedArtifact>();
  const add = (a: ExtractedArtifact) => out.set(artifactKey(a), { ...out.get(artifactKey(a)), ...a });

  // Named fenced code blocks (verbatim content); the fences are then blanked for the path scan.
  let prose = text;
  for (const m of text.matchAll(FENCE_RE)) {
    const label = fenceLabel(m[3]!, m[4]!);
    if (label) add({ kind: "code_block", label, value: normPath(label), content: m[4]!, source_turn: sourceTurn, source });
    // Keep the info string (it may name a path) out of the prose scan; the body is code, not prose.
    prose = prose.replace(m[0], " ");
  }

  for (const m of text.matchAll(URL_RE)) {
    const value = stripPunct(m[0]);
    if (!/^https?:\/\/[^/]+\.[^/]+/.test(value) && !/^https?:\/\/localhost/.test(value)) continue;
    const c = classifyUrl(value);
    add({ kind: c.kind, label: c.label, value, context: lineAround(text, m.index ?? 0), source_turn: sourceTurn, source });
  }

  const proseNoUrls = prose.replace(URL_RE, (u) => " ".repeat(u.length));
  for (const m of proseNoUrls.matchAll(PATH_RE)) {
    const value = normPath(m[1]!);
    if (NOT_FILES.test(value) || /^\d+(\.\d+)+$/.test(value)) continue;
    add({ kind: "file_path", label: value.split("/").pop()!, value, context: lineAround(proseNoUrls, m.index ?? 0), source_turn: sourceTurn, source });
  }
  return [...out.values()];
}

/**
 * Merge extracted artifacts into session.artifacts, deduplicated by (kind, normalized value).
 * Existing: refresh updated_at / source_turn (+ context), bump version when code content changed.
 * New: deterministic ids art_1, art_2, ... Returns the artifacts that were added or changed. Does not save.
 */
export function upsertSessionArtifacts(s: Session, extracted: ExtractedArtifact[]): SessionArtifact[] {
  const list = (s.artifacts ??= []);
  const byKey = new Map(list.map((a) => [artifactKey(a), a]));
  const touched: SessionArtifact[] = [];
  const now = new Date().toISOString();
  let next = list.reduce((n, a) => Math.max(n, Number(/^art_(\d+)$/.exec(a.id)?.[1] ?? 0)), 0);
  for (const e of extracted) {
    const key = artifactKey(e);
    const cur = byKey.get(key);
    if (cur) {
      const contentChanged = e.content !== undefined && e.content !== cur.content;
      // Provenance: what the user typed or attached is the reference copy. An assistant reply that re-emits the block
      // (often a partial or rewritten snippet) must not replace it; the stored content, source and turn stay as they are.
      if (contentChanged && cur.content !== undefined && e.source === "assistant" && (cur.source === "user" || cur.source === "attachment")) continue;
      cur.updated_at = now;
      cur.source_turn = e.source_turn;
      if (e.context) cur.context = e.context;
      if (contentChanged) {
        cur.content = e.content;
        cur.version += 1;
        cur.source = e.source; // source always names who supplied the content that is stored
      }
    } else {
      const a: SessionArtifact = {
        id: `art_${++next}`,
        kind: e.kind,
        label: e.label,
        value: e.value,
        ...(e.content !== undefined ? { content: e.content } : {}),
        ...(e.context ? { context: e.context } : {}),
        source_turn: e.source_turn,
        source: e.source,
        created_at: now,
        updated_at: now,
        version: 1,
      };
      list.push(a);
      byKey.set(key, a);
    }
    touched.push(byKey.get(key)!);
  }
  return touched;
}

/** Extract + upsert in one go (the form every turn / monitor hook uses). */
export function recordArtifacts(s: Session, text: string, sourceTurn: number, source: Source): SessionArtifact[] {
  return text ? upsertSessionArtifacts(s, extractArtifactsFromText(text, sourceTurn, source)) : [];
}

/**
 * Compact index, one line per artifact (~25 tokens each):
 *   art_3 | github_actions_run | owner/repo run 1 | <value> | T2 monitor | ctx: ...
 * Code block bodies are NOT included (only their size); use the id to fetch the full content.
 */
export function formatArtifactIndex(artifacts: SessionArtifact[] | undefined, max = 40): string {
  const list = artifacts ?? [];
  if (!list.length) return "(no artifacts)";
  const shown = list.slice(-max);
  const lines = shown.map((a) => {
    const size = a.content !== undefined ? ` (${a.content.length} chars, v${a.version})` : "";
    const ctx = a.context ? ` | ctx: ${clip(a.context, 60)}` : "";
    return `${a.id} | ${a.kind} | ${a.label} | ${a.value}${size} | T${a.source_turn} ${a.source}${ctx}`;
  });
  if (list.length > shown.length) lines.unshift(`(+${list.length - shown.length} older artifacts omitted)`);
  return lines.join("\n");
}

export const ARTIFACT_QA_SYSTEM = `You answer lookup questions about a coding session using ONLY the ARTIFACT INDEX below (ARTIFACT_QA).
Each line: id | kind | label | exact value | turn + source | ctx (text around the mention).
Reply with the exact URL or path copied character-for-character from the index, plus at most one short sentence. Never invent or modify a value. If several artifacts could match, prefer the one whose ctx fits the question and the most recent. If nothing matches, say "not in the artifact index".`;

/** `value` occurs in `text` as a whole token (a repo URL is not "mentioned" by a longer run URL that extends it). */
export function mentions(text: string, value: string): boolean {
  for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + 1)) {
    const next = text[i + value.length];
    if (next === undefined || !/[\w/-]/.test(next)) return true;
  }
  return false;
}

/** Answer a lookup from the compact index via the cheap slot (the transcript is never sent). */
export async function askArtifacts(
  s: Session,
  question: string,
  config: { max_tokens?: number } = {},
): Promise<AskArtifactsResponse> {
  const q = question.trim();
  if (!q) throw new HttpError(400, "question is required");
  const slot = loadConfig().slots.cheap;
  if (!providerAvailable(slot.provider)) throw new HttpError(409, `provider "${slot.provider}" (cheap) is not configured`);
  const turn = s.transcript.filter((t) => t.role === "user").length;
  const result = await callModel(s, turn, newStats(), {
    role: "artifact_qa",
    slot: "cheap",
    messages: [
      { role: "system", content: ARTIFACT_QA_SYSTEM },
      { role: "user", content: `ARTIFACT INDEX:\n${formatArtifactIndex(s.artifacts)}\n\nQUESTION: ${q}` },
    ],
    temperature: 0,
    max_tokens: config.max_tokens ?? 200,
  });
  const answer = result.text.trim();
  const matched = (s.artifacts ?? []).filter((a) => mentions(answer, a.value)).map((a) => a.id);
  return {
    answer,
    matched_ids: matched,
    usage: result.usage,
    latency_ms: result.latency_ms,
    model: effectiveModel(slot),
    provider: slot.provider,
  };
}

/** Artifacts rendered verbatim for a prompt: values and full code-block bodies (capped). */
export function renderVerbatimArtifacts(artifacts: SessionArtifact[], maxItems = 20, maxCode = 4000): string {
  const shown = maxItems > 0 ? artifacts.slice(-maxItems) : [];
  const lines = shown.map((a) =>
    a.content !== undefined
      ? `[${a.id} · code_block · ${a.value} · v${a.version}]\n${a.content.length > maxCode ? `${a.content.slice(0, maxCode)}\n[…truncated]` : a.content}`
      : `[${a.id} · ${a.kind}] ${a.value}${a.context ? `   (${clip(a.context, 70)})` : ""}`,
  );
  // Never drop older artifacts silently: say how many are missing so the model does not assume the list is complete.
  if (artifacts.length > shown.length) lines.unshift(`(+${artifacts.length - shown.length} older artifacts omitted; they are still in the session's artifact registry)`);
  return lines.join("\n");
}
