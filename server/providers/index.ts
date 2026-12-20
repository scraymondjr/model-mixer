import { loadConfig } from "../config.js";
import type { ProviderName, SlotConfig } from "../../shared/types.js";
import { createMockProvider } from "./mock.js";
import { createClaudeCliProvider } from "./claude-cli.js";
import { createOpenCodeProvider } from "./opencode.js";
import { createOpenRouterProvider } from "./openrouter.js";
import type { Provider } from "./types.js";

const mock = createMockProvider();
const openrouter = createOpenRouterProvider((model) => {
  const slots = Object.values(loadConfig().slots);
  const s = slots.find((x) => x.openrouter_model === model || x.model === model);
  return s ? { in: s.price_in_per_m, cachedIn: s.price_cached_in_per_m, out: s.price_out_per_m } : undefined;
});

const opencode = createOpenCodeProvider((model) => {
  const slots = Object.values(loadConfig().slots);
  const s = slots.find((x) => x.opencode_model === model || x.model === model);
  return s ? { in: s.price_in_per_m, cachedIn: s.price_cached_in_per_m, out: s.price_out_per_m } : undefined;
});

const claudeCli = createClaudeCliProvider();

export function getProvider(name: ProviderName): Provider {
  if (name === "openrouter") return openrouter;
  if (name === "claude-cli") return claudeCli;
  if (name === "opencode-go") return opencode;
  return mock;
}
export type { Provider, SlotConfig };
