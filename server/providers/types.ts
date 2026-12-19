import type { ChatRequest, ChatResult } from "../../shared/types.js";

export interface Provider {
  name: string;
  chat(req: ChatRequest, onToken?: (t: string) => void): Promise<ChatResult>;
}

/** Per-call pricing (USD per million tokens), taken from config/models.json. */
export interface Prices {
  in: number | null;
  cachedIn: number | null;
  out: number | null;
}
