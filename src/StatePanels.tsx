import type {
  BbArtifact, Blackboard, BlackboardKey, PatchOp, RollingSummary, Session, StateDelta, TombstoneRecord,
} from "../shared/types";

const SUMMARY_CAP = 500;
const pill = "inline-flex shrink-0 items-center whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset";
const card = "min-w-0 rounded-lg border border-zinc-200 bg-white";

export const Turn = ({ n }: { n: number }) => (
  <span className={`${pill} bg-zinc-100 text-zinc-600 ring-zinc-200 tabular-nums`}>T{n}</span>
);

function Empty({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-lg border border-dashed border-zinc-300 bg-zinc-50 px-4 py-6 text-center">
      <div className="text-sm font-medium text-zinc-700">{title}</div>
      <p className="mt-1 break-words text-xs text-zinc-500">{body}</p>
    </div>
  );
}

function Stat({ label, value, tone = "" }: { label: string; value: string | number; tone?: string }) {
  return (
    <div className="min-w-0 rounded-md border border-zinc-200 bg-zinc-50 px-2 py-1">
      <div className="truncate text-[10px] uppercase tracking-wide text-zinc-500">{label}</div>
      <div className={`truncate text-xs font-semibold tabular-nums ${tone || "text-zinc-900"}`}>{value}</div>
    </div>
  );
}

function Section({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section className={`${card} overflow-hidden`}>
      <h3 className="flex items-center gap-2 border-b border-zinc-100 bg-zinc-50 px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-zinc-600">
        {title}
        {count !== undefined && <span className="font-normal normal-case text-zinc-400">{count}</span>}
      </h3>
      <div className="min-w-0 px-3 py-2">{children}</div>
    </section>
  );
}

const none = <p className="text-xs italic text-zinc-400">none</p>;

function Item({ turn, children, tone = "" }: { turn: number; children: React.ReactNode; tone?: string }) {
  return (
    <li className={`flex min-w-0 items-start gap-2 py-1 text-xs ${tone}`}>
      <Turn n={turn} />
      <div className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{children}</div>
    </li>
  );
}

const HYP_TONE = {
  open: "bg-zinc-100 text-zinc-600 ring-zinc-300",
  likely: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  unlikely: "bg-rose-50 text-rose-700 ring-rose-200",
} as const;
const OP_TONE = {
  add: "bg-emerald-50 text-emerald-700 ring-emerald-200",
  update: "bg-amber-50 text-amber-800 ring-amber-200",
  tombstone: "bg-rose-50 text-rose-700 ring-rose-200",
} as const;

const show = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.text === "string") return o.text;
    if (typeof o.name === "string") return o.name;
  }
  try { return JSON.stringify(v) ?? ""; } catch { return String(v); }
};

function TextList({ items }: { items: { id: string; text: string; source_turn: number }[] }) {
  if (items.length === 0) return none;
  return <ul className="divide-y divide-zinc-100">{items.map((i) => <Item key={i.id} turn={i.source_turn}>{i.text}</Item>)}</ul>;
}

function ArtifactList({ items }: { items: BbArtifact[] }) {
  if (items.length === 0) return none;
  return (
    <ul className="divide-y divide-zinc-100">
      {items.map((a) => (
        <Item key={a.id} turn={a.source_turn}>
          <span className="font-medium text-zinc-800">{a.name}</span>{" "}
          <span className={`${pill} bg-indigo-50 text-indigo-700 ring-indigo-200`}>{a.kind}</span>{" "}
          <span className="text-zinc-400">updated T{a.updated_turn}</span>
        </Item>
      ))}
    </ul>
  );
}

function Tombstones({ items }: { items: TombstoneRecord[] }) {
  return (
    <ul className="divide-y divide-rose-100">
      {items.map((t, i) => (
        <Item key={`${t.id}-${i}`} turn={t.source_turn} tone="opacity-90">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={`${pill} bg-rose-50 text-rose-700 ring-rose-200`}>superseded</span>
            <code className="font-mono text-[11px] text-zinc-500">{t.key}/{t.id}</code>
          </div>
          <div className="mt-0.5 text-zinc-500 line-through decoration-rose-300">{show(t.previous_value)}</div>
          {t.reason && <div className="text-zinc-600">Reason: {t.reason}</div>}
        </Item>
      ))}
    </ul>
  );
}

function opSummary(op: PatchOp) {
  if (op.op === "tombstone") return op.reason ?? "";
  return show(op.value);
}

function DeltaLog({ deltas }: { deltas: StateDelta[] }) {
  return (
    <ol className="space-y-2">
      {deltas.map((d, i) => (
        <li key={i} className="min-w-0">
          <div className="mb-0.5 flex items-center gap-1.5 text-[11px] font-medium text-zinc-500"><Turn n={d.turn} /> {d.ops.length} op{d.ops.length === 1 ? "" : "s"}</div>
          <ul className="space-y-1 border-l-2 border-zinc-100 pl-2">
            {d.ops.map((op, k) => (
              <li key={k} className="flex min-w-0 flex-wrap items-start gap-x-1.5 gap-y-0.5 text-xs">
                <span className={`${pill} ${OP_TONE[op.op]}`}>{op.op}</span>
                <code className="font-mono text-[11px] text-zinc-500">{op.key as BlackboardKey}{op.id ? `/${op.id}` : ""}</code>
                <Turn n={op.source_turn} />
                <span className="min-w-0 basis-full break-words text-zinc-700 [overflow-wrap:anywhere]">{opSummary(op)}</span>
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ol>
  );
}

export function stateCount(s: Session): number {
  return s.blackboard ? s.blackboard.deltas.reduce((n, d) => n + d.ops.length, 0) : 0;
}

export function StatePanel({ session }: { session: Session }) {
  const bs = session.blackboard;
  if (!bs) {
    return (
      <Empty
        title={session.mode === 2 ? "Blackboard is empty" : "Not in Mode 2"}
        body={session.mode === 2 ? "The extractor builds the blackboard after the first turn." : "Switch this session to Mode 2 · Blackboard to see structured state here."}
      />
    );
  }
  const m: Blackboard = bs.materialized;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
        <Stat label="base turn" value={`T${bs.base_turn}`} />
        <Stat label="compactions" value={bs.compaction_count} />
        <Stat label="active deltas" value={bs.deltas.length} />
        <Stat label="tombstones" value={bs.tombstones.length} tone={bs.tombstones.length ? "text-rose-700" : ""} />
      </div>
      <Section title="Goal">
        {m.goal ? <p className="break-words text-xs text-zinc-800 [overflow-wrap:anywhere]">{m.goal}</p> : none}
      </Section>
      <Section title="Constraints" count={m.constraints.length}><TextList items={m.constraints} /></Section>
      <Section title="Confirmed facts" count={m.confirmed_facts.length}><TextList items={m.confirmed_facts} /></Section>
      <Section title="Ruled out" count={m.ruled_out.length}>
        {m.ruled_out.length === 0 ? none : (
          <ul className="divide-y divide-zinc-100">
            {m.ruled_out.map((r) => (
              <Item key={r.id} turn={r.source_turn}>{r.text}{r.reason && <div className="text-zinc-500">because {r.reason}</div>}</Item>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Hypotheses" count={m.hypotheses.length}>
        {m.hypotheses.length === 0 ? none : (
          <ul className="divide-y divide-zinc-100">
            {m.hypotheses.map((h) => (
              <Item key={h.id} turn={h.source_turn}>
                <span className={`${pill} ${HYP_TONE[h.status] ?? HYP_TONE.open} mr-1.5`}>{h.status}</span>
                {h.text}
                {h.evidence && <div className="text-zinc-500">evidence: {h.evidence}</div>}
              </Item>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Decisions" count={m.decisions.length}>
        {m.decisions.length === 0 ? none : (
          <ul className="divide-y divide-zinc-100">
            {m.decisions.map((d) => (
              <Item key={d.id} turn={d.source_turn}>{d.text}{d.rationale && <div className="text-zinc-500">why: {d.rationale}</div>}</Item>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Open questions" count={m.open_questions.length}><TextList items={m.open_questions} /></Section>
      <Section title="Preferences" count={m.preferences.length}><TextList items={m.preferences} /></Section>
      <Section title="Artifacts" count={m.artifacts.length}><ArtifactList items={m.artifacts} /></Section>
      {bs.tombstones.length > 0 && (
        <section className="min-w-0 overflow-hidden rounded-lg border border-rose-200 bg-rose-50/40">
          <h3 className="border-b border-rose-100 px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-rose-700">
            Tombstones <span className="font-normal normal-case text-rose-400">{bs.tombstones.length}</span>
          </h3>
          <div className="min-w-0 px-3 py-2"><Tombstones items={bs.tombstones} /></div>
        </section>
      )}
      <Section title="Append-only delta log" count={bs.deltas.length}>
        {bs.deltas.length === 0 ? <p className="text-xs italic text-zinc-400">no deltas since base snapshot (T{bs.base_turn})</p> : <DeltaLog deltas={bs.deltas} />}
      </Section>
    </div>
  );
}

const LABELS = [
  "GOAL", "CONSTRAINTS", "DECISIONS", "FACTS ESTABLISHED", "TRIED AND REJECTED",
  "USER PREFERENCES", "OPEN QUESTIONS", "CURRENT ARTIFACT",
];
const LABEL_RE = new RegExp(`^\\s*[#*\\-\\s]*(${LABELS.join("|")})\\s*\\**\\s*:?\\s*(.*)$`, "i");

function SummaryBody({ text }: { text: string }) {
  const lines = text.split("\n");
  return (
    <div className="space-y-0.5 text-xs leading-relaxed text-zinc-800">
      {lines.map((line, i) => {
        const m = LABEL_RE.exec(line);
        if (m) {
          return (
            <div key={i} className="break-words pt-1.5 [overflow-wrap:anywhere]">
              <span className="mr-1.5 rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-indigo-700">{m[1]!.toUpperCase()}</span>
              {m[2]}
            </div>
          );
        }
        return line.trim() ? <div key={i} className="break-words pl-1 [overflow-wrap:anywhere]">{line}</div> : null;
      })}
    </div>
  );
}

export function summaryCount(s: Session): number {
  return s.summary?.text ? s.summary.approx_tokens : 0;
}

export function SummaryPanel({ session, windowTurns }: { session: Session; windowTurns: number }) {
  const sm: RollingSummary | undefined = session.summary;
  const visible = session.transcript.filter((t) => t.role === "user").length;
  const from = Math.max(1, visible - windowTurns + 1);
  const winText = visible === 0 ? "no turns yet" : from === visible ? `turn ${visible}` : `turns ${from}–${visible}`;
  if (!sm || !sm.text) {
    return (
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-1.5">
          <Stat label="window" value={`last ${windowTurns} turns`} />
          <Stat label="in window" value={winText} />
        </div>
        <Empty
          title={session.mode === 3 ? "No summary yet" : "Not in Mode 3"}
          body={session.mode === 3
            ? `The summary is created once turns age past the active window (last ${windowTurns} turns are sent verbatim).`
            : "Switch this session to Mode 3 · Summary to see the rolling summary here."}
        />
      </div>
    );
  }
  const frac = Math.min(1, sm.approx_tokens / SUMMARY_CAP);
  return (
    <div className="space-y-3">
      <div className={`${card} space-y-2 p-3`}>
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <span className="font-semibold tabular-nums text-zinc-900">{sm.approx_tokens} / {SUMMARY_CAP} tokens</span>
          <span className="text-zinc-500">covers through T{sm.covers_through_turn}</span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-zinc-100" role="progressbar" aria-valuenow={sm.approx_tokens} aria-valuemax={SUMMARY_CAP}>
          <div className={`h-full rounded-full ${frac > 0.9 ? "bg-amber-500" : "bg-indigo-500"}`} style={{ width: `${frac * 100}%` }} />
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-zinc-500">
          <span>Window: last {windowTurns} turns ({winText})</span>
          <span>refreshed after T{sm.updated_at_turn}</span>
        </div>
      </div>
      <Section title="Rolling summary"><SummaryBody text={sm.text} /></Section>
    </div>
  );
}
