import type { SessionTotals, TraceEvent } from "../shared/types.js";

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export function computeTotals(events: TraceEvent[]): SessionTotals {
  let calls = 0, input = 0, cached = 0, output = 0, wall = 0, visible = 0;
  let cost = 0, anyCost = false;
  for (const e of events) {
    if (e.event === "turn_summary") visible++;
    if (e.event !== "call") continue;
    calls++;
    input += e.usage.input_tokens;
    cached += e.usage.cached_input_tokens;
    output += e.usage.output_tokens;
    wall += e.latency_ms;
    if (e.usage.cost_usd != null) {
      cost += e.usage.cost_usd;
      anyCost = true;
    }
  }
  return {
    calls,
    visible_turns: visible,
    input_tokens: input,
    cached_input_tokens: cached,
    cached_pct: input > 0 ? r3(cached / input) : 0,
    output_tokens: output,
    cost_usd: anyCost ? cost : null,
    calls_per_visible_turn: visible > 0 ? r3(calls / visible) : 0,
    wall_time_ms: wall,
  };
}
