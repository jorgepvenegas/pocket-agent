import type { MutableModels } from "@earendil-works/pi-ai/models";
import {
  defineExtension,
  GenerationTask,
  hook,
  type ConversationId,
  type Extension,
} from "@earendil-works/pi-durable";
import { refreshUnslothProvider } from "../models.ts";
import { ensureUnslothModelLoaded, UNSLOTH_PROVIDER } from "../unsloth.ts";
import { SbxSessionDoc } from "./sbx-context.ts";

export interface CreateUnslothAutoloadExtensionOptions {
  models: MutableModels;
  ensureLoadedFn?: typeof ensureUnslothModelLoaded;
  onStatus?: (sandboxName: string, conversationId: ConversationId, message: string | null) => void;
}

export function createUnslothAutoloadExtension(
  opts: CreateUnslothAutoloadExtensionOptions
): Extension {
  const ensureLoaded = opts.ensureLoadedFn ?? ensureUnslothModelLoaded;

  return defineExtension({
    name: "sbx-unsloth-autoload",
    hooks: [
      hook(GenerationTask, {
        async beforeRequest(_request, api, context) {
          const agent = await api.agent(context);
          if (!agent.model || agent.model.provider !== UNSLOTH_PROVIDER) {
            return undefined;
          }

          const session = await api.snapshot(SbxSessionDoc, api.conversationId, context);
          const sandboxName = session?.sandboxName || "";
          const modelId = agent.model.modelId;

          try {
            const loaded = await ensureLoaded(modelId, {
              signal: context.abortSignal,
              onStatus: (message) => {
                if (sandboxName) {
                  opts.onStatus?.(sandboxName, api.conversationId, message);
                }
              },
            });
            if (loaded.models.length > 0) {
              refreshUnslothProvider(opts.models, loaded.models);
            }
          } finally {
            if (sandboxName) {
              opts.onStatus?.(sandboxName, api.conversationId, null);
            }
          }
          return undefined;
        },
      }),
    ],
  });
}
