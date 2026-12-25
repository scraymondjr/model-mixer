import { existsSync, readFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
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
  // Precedence (highest first): MMCL_FORCE_MOCK > per-slot MMCL_SLOT_OVERRIDES > MMCL_FORCE_PROVIDER > config.
  // MMCL_FORCE_PROVIDER=mixed (or unset) means no forcing: each slot keeps its configured/overridden provider.
  const force = process.env.MMCL_FORCE_PROVIDER;
  if (isProviderName(force)) for (const n of SLOT_NAMES) cfg.slots[n].provider = force;
  // MMCL_SLOT_OVERRIDES (JSON {slot:{provider, model}}) re-points single slots, so one run can mix providers.
  if (process.env.MMCL_SLOT_OVERRIDES) {
    const ov = JSON.parse(process.env.MMCL_SLOT_OVERRIDES) as Partial<Record<SlotName, { provider: ProviderName; model: string }>>;
    for (const n of SLOT_NAMES) {
      const o = ov[n];
      if (!o || !isProviderName(o.provider) || !o.model) continue;
      const slot = cfg.slots[n];
      slot.provider = o.provider;
      slot[MODEL_FIELD[o.provider]] = o.model;
    }
  }
  // MMCL_FORCE_MOCK=1 wins over MMCL_FORCE_PROVIDER.
  if (process.env.MMCL_FORCE_MOCK === "1") for (const n of SLOT_NAMES) cfg.slots[n].provider = "mock";
  return cfg;
}

export const PROVIDER_NAMES: ProviderName[] = ["mock", "openrouter", "claude-cli", "opencode-go"];
export const isProviderName = (v: unknown): v is ProviderName => PROVIDER_NAMES.includes(v as ProviderName);

/** The SlotConfig field holding the model id for each provider. */
const MODEL_FIELD = { mock: "model", openrouter: "openrouter_model", "claude-cli": "claude_model", "opencode-go": "opencode_model" } as const;

/**
 * Parse "provider:model" specs keyed by slot (CLI `--slot main=opencode-go:glm-5.3-flash`, API `slots`).
 * Model ids may contain "/" and ":", so only the FIRST ":" splits. Throws Error on a bad slot/provider/model.
 */
export function parseSlotSpecs(specs: Record<string, string | undefined>): Partial<Record<SlotName, { provider: ProviderName; model: string }>> {
  const out: Partial<Record<SlotName, { provider: ProviderName; model: string }>> = {};
  for (const [name, spec] of Object.entries(specs)) {
    if (!(SLOT_NAMES as string[]).includes(name)) throw new Error(`bad slot "${name}" (${SLOT_NAMES.join(", ")})`);
    const i = typeof spec === "string" ? spec.indexOf(":") : -1;
    const provider = i > 0 ? spec!.slice(0, i) : "";
    const model = i > 0 ? spec!.slice(i + 1) : "";
    if (!isProviderName(provider)) throw new Error(`bad provider "${provider}" for slot ${name} (${PROVIDER_NAMES.join(", ")}); use provider:model`);
    if (!model) throw new Error(`slot ${name} needs a model: ${provider}:<model>`);
    out[name as SlotName] = { provider, model };
  }
  return out;
}

/** Where the Claude CLI was installed on the original dev box; still preferred when it exists. */
export const LEGACY_CLAUDE_CLI_BIN = "/home/box/.local/bin/claude";

/**
 * Claude CLI binary: CLAUDE_CLI_BIN, else the legacy dev-box path when it exists, else the first `claude` on PATH.
 * When nothing is found the legacy path is returned, so providerAvailable("claude-cli") is simply false.
 */
export function resolveClaudeCliBin(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync): string {
  const explicit = env.CLAUDE_CLI_BIN?.trim();
  if (explicit) return explicit;
  if (exists(LEGACY_CLAUDE_CLI_BIN)) return LEGACY_CLAUDE_CLI_BIN;
  const names = process.platform === "win32" ? ["claude.exe", "claude.cmd", "claude"] : ["claude"];
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean))
    for (const n of names) {
      const candidate = join(dir, n);
      if (exists(candidate)) return candidate;
    }
  return LEGACY_CLAUDE_CLI_BIN;
}
export const claudeCliBin = () => resolveClaudeCliBin();

/** Upper bound for one provider call (MMCL_CALL_TIMEOUT_MS, default 5 minutes), so a hung call cannot hold a session lock forever. */
export const DEFAULT_CALL_TIMEOUT_MS = 300_000;
export function callTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MMCL_CALL_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_CALL_TIMEOUT_MS;
}

export function providerAvailable(p: ProviderName): boolean {
  if (p === "mock") return true;
  if (p === "claude-cli") return existsSync(claudeCliBin());
  if (p === "opencode-go") return Boolean(process.env.OPENCODE_API_KEY);
  return Boolean(process.env.OPENROUTER_API_KEY);
}

/** The model id actually sent, given the slot's provider. */
export function effectiveModel(slot: SlotConfig): string {
  if (slot.provider === "claude-cli") return slot.claude_model ?? slot.model;
  if (slot.provider === "opencode-go") return slot.opencode_model ?? slot.model;
  return slot.provider === "openrouter" ? (slot.openrouter_model ?? slot.model) : slot.model;
}

export const SLOT_NAMES: SlotName[] = ["main", "specialist", "cheap"];
