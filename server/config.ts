import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import "dotenv/config";
import type { ModelsConfig, ProviderName, SlotConfig, SlotName } from "../shared/types.js";

export const ROOT = resolve(import.meta.dirname, "..");
/** Overridable (SESSIONS_DIR env) so tests never touch data/. */
export const sessionsDir = () => process.env.SESSIONS_DIR ?? resolve(ROOT, "data", "sessions");

export function loadConfig(): ModelsConfig {
  // Re-read each call so edits to config/models.json apply without a restart.
  const raw = readFileSync(resolve(ROOT, "config", "models.json"), "utf8");
  return JSON.parse(raw) as ModelsConfig;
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
