import type { AgentType } from "../types.ts";
import { piAdapter } from "./pi.ts";
import type { AgentAdapter } from "./types.ts";

export const adapters: Record<AgentType, AgentAdapter> = {
  pi: piAdapter,
};

export function getAdapter(agent: AgentType): AgentAdapter {
  const adapter = adapters[agent];
  if (!adapter) {
    throw new Error(`Unsupported agent: ${agent}`);
  }
  return adapter;
}

export * from "./types.ts";
