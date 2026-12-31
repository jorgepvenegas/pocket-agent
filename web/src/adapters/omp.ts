import { createPiLikeParser } from "./pi.ts";
import { buildRemoteWrapper, shellQuote, type AgentAdapter } from "./types.ts";

export const ompAdapter: AgentAdapter = {
  name: "omp",
  defaultModel: "deepseek/deepseek-flash",
  buildCommand({ sessionId, model, workingDir, runId }) {
    const sid = (sessionId || crypto.randomUUID()).toLowerCase();
    const chosenModel = model?.trim() || this.defaultModel;
    const args = ["omp", "-p", "--mode=json", `--session-id=${shellQuote(sid)}`];
    if (chosenModel) {
      args.push(`--model=${shellQuote(chosenModel)}`);
    }
    args.push("--", '"$PROMPT"');
    return {
      sessionId: sid,
      remoteScript: buildRemoteWrapper({
        workingDir,
        runId,
        commandLine: args.join(" "),
      }),
    };
  },
  createParser: createPiLikeParser,
};
