// TypeSafe Jev (System One) adapter. Wire format checked against docs.typesafe.ai (/api/system-one, /models,
// /model-jaggedness, /patterns/companion-noul). Live calls are impossible unless allowLive is passed explicitly.
import { compactDiff } from "../triage.js";
import { allScopeIds } from "./providers.js";
import {
  ROUTING_LABELS, TRIAGE_LABELS, type DecisionOutput, type DecisionProvider, type RoutingLabel, type ScopeSelectInput, type TriageInput, type TriageLabel,
} from "./types.js";

export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const JEV_DEFAULT_MODEL = "jev-1.16.0";
/** USD per million input tokens; output tokens are free. The introductory rate ends 2026-12-31 (UTC). */
export const JEV_RATES = { standard: 0.042, intro: 0.021 } as const;

// ---- Wire types ----
/** Instructions and criteria accept plain text or JSON structure. */
export type JevContent = string | Record<string, unknown> | unknown[];
export interface NoulQuestion {
  type: "noul";
  instructions?: JevContent;
  criteria?: { true?: JevContent; false?: JevContent };
}
export interface ChoiceQuestion {
  type: "choice";
  instructions?: JevContent;
  /** Option name -> when it applies; 1-255 options. Key order is the option order Jev sees. */
  criteria: Record<string, JevContent | null>;
}
export interface ScoreQuestion {
  type: "score";
  instructions?: JevContent;
  /** 1-10 ordered level descriptions; the index is the score. */
  criteria: JevContent[];
}
export type JevQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;

/** A Noul is only a probability of "yes"; it has no confidence field. */
export interface NoulAnswer {
  type: "noul";
  noul: number;
}
export interface ChoiceAnswer {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}
export interface ScoreAnswer {
  type: "score";
  score: number;
  legend: Record<string, JevContent>;
  probabilities: Record<string, number>;
  confidence: number;
}
export type JevAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;
export interface SystemOneRequest {
  model: string;
  state: JevContent;
  questions: Record<string, JevQuestion>;
}
export interface SystemOneResponse {
  model: string;
  answers: Record<string, JevAnswer>;
  usage: { input_tokens: number; output_tokens: number };
}

export interface JevOptions {
  apiKey?: string;
  model?: string;
  endpoint?: string;
  /** One Choice over all options, or one independent Noul per option. */
  strategy?: "choice" | "noul_fanout";
  /** Adds a gate Noul: "does any scope answer this?" (scopes) / "does this need action now?" (triage). Routing ignores it. */
  companionNoul?: boolean;
  /** "ab" keeps the natural option order, "ba" reverses it. */
  optionOrder?: "ab" | "ba";
  /** Send the diff / summaries / clipped task instead of the full input. */
  compactState?: boolean;
  /** Escalate when P(escalate) reaches this. Unset: take the most probable label. */
  escalateThreshold?: number;
  /** Keep scopes whose probability reaches this. Default 0.5 for fan-out, 0.25 for Choice (where options share a sum of 1). */
  scopeThreshold?: number;
  /** Gate level for the companion Noul. */
  companionThreshold?: number;
  rate?: keyof typeof JEV_RATES;
  timeoutMs?: number;
  /** Mock transport for tests. */
  fetchImpl?: typeof fetch;
  allowLive?: boolean;
}

const ROUTE_CRITERIA: Record<RoutingLabel, string> = {
  cheap: "The task is copying or reformatting given fields, a short standard function, or finding one fact that is stated in the text.",
  strong: "The task needs exact step-by-step tracing, several interacting rules, date or number arithmetic, or resolving conflicting information.",
};
const TRIAGE_CRITERIA: Record<TriageLabel, string> = {
  ignore: "A progress tick, unchanged health, or a difference only in timestamps, ids, durations and similar jitter.",
  note: "Something finished or changed in a way worth one line later, and nobody has to act now.",
  escalate: "Something is broken, or work was silently skipped, empty, stale, cut short or replaced by a stand-in, or a limit the user set was crossed.",
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.ceil(n * 0.6))}\n…\n${s.slice(-Math.floor(n * 0.4))}` : s);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function createJevProvider(opts: JevOptions = {}): DecisionProvider {
  const mocked = opts.fetchImpl !== undefined && opts.fetchImpl !== globalThis.fetch;
  if (!mocked && opts.allowLive !== true) throw new Error("Live Jev calls are disabled: pass a mock fetchImpl, or allowLive: true to call the real API");
  // The environment key is only read for live use, so a mock can never receive a real credential.
  const apiKey = opts.apiKey ?? (mocked ? "mock-key" : process.env.TYPESAFE_API_KEY);
  if (!apiKey) throw new Error("TYPESAFE_API_KEY is not set");
  const doFetch = opts.fetchImpl ?? globalThis.fetch;
  const strategy = opts.strategy ?? "choice";
  const model = opts.model ?? JEV_DEFAULT_MODEL;
  const rate = JEV_RATES[opts.rate ?? "standard"];
  const gate = opts.companionThreshold ?? 0.5;
  const ordered = <T>(xs: T[]): T[] => (opts.optionOrder === "ba" ? [...xs].reverse() : xs);

  async function ask(state: JevContent, questions: Record<string, JevQuestion>): Promise<SystemOneResponse> {
    const body: SystemOneRequest = { model, state, questions };
    const res = await doFetch(opts.endpoint ?? JEV_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
    if (!res.ok) throw new Error(`Jev ${res.status}: ${(await res.text().catch(() => "")).split(apiKey!).join("[redacted]").slice(0, 300)}`);
    const j = (await res.json()) as SystemOneResponse;
    if (!j?.answers || !isNum(j.usage?.input_tokens) || !isNum(j.usage.output_tokens)) throw new Error("Jev response is missing answers or usage");
    return j;
  }
  const noul = (r: SystemOneResponse, key: string): number => {
    const a = r.answers[key];
    if (a?.type !== "noul" || !isNum(a.noul)) throw new Error(`Jev response has no Noul answer "${key}"`);
    return a.noul;
  };

  /** Option probabilities under either strategy. Fan-out values are independent and need not sum to 1. */
  function optionQuestions(options: [name: string, when: string][], pick: string, fits: (name: string) => string): Record<string, JevQuestion> {
    if (strategy === "choice") return { pick: { type: "choice", instructions: pick, criteria: Object.fromEntries(ordered(options)) } };
    return Object.fromEntries(ordered(options).map(([name, when]) => [`is_${name}`, { type: "noul", instructions: fits(name), criteria: { true: when } } satisfies NoulQuestion]));
  }
  function readOptions(r: SystemOneResponse, names: string[]): { probabilities: Record<string, number>; confidence?: number } {
    if (strategy === "noul_fanout") return { probabilities: Object.fromEntries(names.map((n) => [n, noul(r, `is_${n}`)])) };
    const a = r.answers.pick;
    if (a?.type !== "choice" || !names.includes(a.choice) || !names.every((n) => isNum(a.probabilities?.[n]))) throw new Error("Jev response has no usable Choice answer");
    return { probabilities: Object.fromEntries(names.map((n) => [n, a.probabilities[n]!])), ...(isNum(a.confidence) ? { confidence: a.confidence } : {}) };
  }

  async function run<T>(state: JevContent, questions: Record<string, JevQuestion>, read: (r: SystemOneResponse) => { decision: T; probabilities: Record<string, number>; confidence?: number }, fallback: T): Promise<DecisionOutput<T>> {
    const t0 = performance.now();
    let r: SystemOneResponse | undefined;
    const usage = () => ({
      latency_ms: performance.now() - t0,
      input_tokens: r?.usage.input_tokens ?? 0,
      output_tokens: r?.usage.output_tokens ?? 0,
      cost_usd: ((r?.usage.input_tokens ?? 0) * rate) / 1e6,
    });
    try {
      r = await ask(state, questions);
      return { ...read(r), ...usage(), raw: r };
    } catch (e) {
      return { decision: fallback, ...usage(), ...(r ? { raw: r } : {}), error: (e as Error).message, fail_open: true };
    }
  }
  /** Most probable name; the natural label order breaks ties, so ties do not depend on optionOrder. */
  const argmax = <T extends string>(names: T[], p: Record<string, number>): T => names.reduce((a, b) => (p[b]! > p[a]! ? b : a));

  const triageState = (i: TriageInput): JevContent => ({
    monitor: { source: i.source, kind: i.kind, ...(i.label ? { label: i.label } : {}) },
    ...(opts.compactState
      ? { changes: compactDiff(i.prev_payload, i.payload), new_payload: clip(i.payload, 600) }
      : { previous_payload: i.prev_payload ?? null, new_payload: i.payload }),
    session_context: i.session_context,
  });
  const scopeState = (i: ScopeSelectInput): JevContent => ({
    question: i.question,
    scopes: Object.fromEntries(i.scopes.map((s) => [s.id, {
      title: s.title, status: s.status, summary: s.summary,
      ...(opts.compactState ? {} : { episodes: s.episodes.map((e) => ({ ts: e.ts, role: e.role, content: e.content })) }),
    }])),
  });

  return {
    id: `jev-${strategy}${opts.companionNoul ? "-companion" : ""}${opts.optionOrder === "ba" ? "-ba" : ""}${opts.compactState ? "-compact" : ""}`,
    name: `Jev ${model} (${strategy})`, kind: "jev", supportsProbabilities: true,

    routeModel: (i) => run<RoutingLabel>(
      { task: opts.compactState ? clip(i.prompt, 1500) : i.prompt },
      optionQuestions(ROUTING_LABELS.map((l) => [l, ROUTE_CRITERIA[l]]), "Which kind of task is `task`?", (l) => `Is \`task\` of this kind: ${ROUTE_CRITERIA[l as RoutingLabel]}`),
      (r) => {
        const o = readOptions(r, ROUTING_LABELS);
        return { decision: argmax(ROUTING_LABELS, o.probabilities), ...o };
      },
      "strong",
    ),

    triageEvent: (i) => run<TriageLabel>(
      triageState(i),
      {
        ...optionQuestions(TRIAGE_LABELS.map((l) => [l, TRIAGE_CRITERIA[l]]), "How should the change in `new_payload` be handled, given `session_context`?", (l) => `Does this describe \`new_payload\`, given \`session_context\`: ${TRIAGE_CRITERIA[l as TriageLabel]}`),
        ...(opts.companionNoul ? { needs_action: { type: "noul", instructions: "Does someone need to act on `new_payload` now?", criteria: { true: TRIAGE_CRITERIA.escalate, false: `${TRIAGE_CRITERIA.ignore} Or: ${TRIAGE_CRITERIA.note}` } } satisfies NoulQuestion } : {}),
      },
      (r) => {
        const o = readOptions(r, TRIAGE_LABELS);
        const p = o.probabilities;
        const t = opts.escalateThreshold;
        let decision: TriageLabel = t === undefined ? argmax(TRIAGE_LABELS, p) : p.escalate! >= t ? "escalate" : argmax(["ignore", "note"], p);
        // The companion can only raise the alarm, never silence it.
        if (opts.companionNoul && noul(r, "needs_action") >= gate) decision = "escalate";
        return { decision, ...o };
      },
      "escalate",
    ),

    selectScopes: (i) => {
      const names = i.scopes.map((s) => s.id);
      const threshold = opts.scopeThreshold ?? (strategy === "choice" ? 0.25 : 0.5);
      return run<string[]>(
        scopeState(i),
        {
          ...optionQuestions(
            i.scopes.map((s) => [s.id, `${s.title} (${s.status}): ${s.summary}`]),
            "Which entry of `scopes` contains the answer to `question`? A decided scope outranks exploratory and archived ones on the same topic, unless the question asks about the old idea itself.",
            (id) => `Is the content of \`scopes["${id}"]\` needed to answer \`question\`?`,
          ),
          ...(opts.companionNoul ? { any_relevant: { type: "noul", instructions: "Does any entry of `scopes` contain the answer to `question`?", criteria: { true: "At least one scope states the answer.", false: "Scopes only share words with the question, or cover something else." } } satisfies NoulQuestion } : {}),
        },
        (r) => {
          const o = readOptions(r, names);
          const none = opts.companionNoul === true && noul(r, "any_relevant") < gate;
          return { decision: none ? [] : names.filter((n) => o.probabilities[n]! >= threshold).sort(), ...o };
        },
        allScopeIds(i),
      );
    },
  };
}
