import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import "dotenv/config";
import type { Defaults, ModelsConfig, ProviderName, SlotConfig, SlotName } from "../shared/types.js";

export const ROOT = resolve(import.meta.dirname, "..");
/** Overridable (SESSIONS_DIR env) so tests never touch data/. */
export const sessionsDir = () => process.env.SESSIONS_DIR ?? resolve(ROOT, "data", "sessions");

/** Replay output root. Overridable (REPLAYS_DIR env) so tests never touch data/replays. */
export const replaysDir = () => process.env.REPLAYS_DIR ?? resolve(ROOT, "data", "replays");

const DEFAULTS: Pick<Defaults, "window_turns" | "summary_target_tokens" | "state_compact_delta_tokens" | "blackboard_update"> = {
  window_turns: 2,
  summary_target_tokens: 500,
  state_compact_delta_tokens: 1500,
  blackboard_update: "extractor",
};

export function loadConfig(): ModelsConfig {
  // Re-read each call so edits to config/models.json apply without a restart.
  const raw = readFileSync(resolve(ROOT, "config", "models.json"), "utf8");
  const cfg = JSON.parse(raw) as ModelsConfig;
  // MMCL_DEFAULTS (JSON object) overrides defaults per process, e.g. a low compaction threshold in tests.
  const override = process.env.MMCL_DEFAULTS ? (JSON.parse(process.env.MMCL_DEFAULTS) as Partial<Defaults>) : {};
  cfg.defaults = { ...DEFAULTS, ...cfg.defaults, ...override };
  // MMCL_FORCE_MOCK=1 (set by `replay --mock`) routes every slot to the offline mock provider.
  if (process.env.MMCL_FORCE_MOCK === "1") for (const n of SLOT_NAMES) cfg.slots[n].provider = "mock";
  return cfg;
}

export function providerAvailable(p: ProviderName): boolean {
  if (p === "mock") return true;
  return Boolean(process.env.OPENROUTER_API_KEY);
}

/** The model id actually sent, given the slot's provider. */
export function effectiveModel(slot: SlotConfig): string {
  return slot.provider === "openrouter" ? (slot.openrouter_model ?? slot.model) : slot.model;
}

export const SLOT_NAMES: SlotName[] = ["main", "specialist", "cheap"];
