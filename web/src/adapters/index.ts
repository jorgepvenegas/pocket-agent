import type { AgentType } from "../types.ts";
import { agyAdapter } from "./agy.ts";
import { ompAdapter } from "./omp.ts";
import { piAdapter } from "./pi.ts";
import type { AgentAdapter } from "./types.ts";

export const adapters: Record<AgentType, AgentAdapter> = {
  pi: piAdapter,
  omp: ompAdapter,
  agy: agyAdapter,
};

export function getAdapter(agent: AgentType): AgentAdapter {
  const adapter = adapters[agent];
  if (!adapter) {
    throw new Error(`Unsupported agent: ${agent}`);
  }
  return adapter;
}

export * from "./types.ts";
