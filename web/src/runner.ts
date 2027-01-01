import { basename } from "node:path";
import { getAdapter, type NormalizedEvent } from "./adapters/index.ts";
import {
  buildContextUsage,
  calculateContextTokensFromRaw,
  CHARS_PER_TOKEN,
  ESTIMATED_IMAGE_CHARS,
  extractLatestUsageFromLogs,
  resolveModelContextWindow,
} from "./context.ts";
import type { StateDB } from "./db.ts";
import { MediaStore } from "./media.ts";
import { cancelRemoteRun, sshBaseArgs } from "./sbx.ts";
import type {
  AgentType,
  ContextUsage,
  ImageAttachment,
  LogEntry,
  MessageRecord,
  ToolCallItem,
} from "./types.ts";
import {
  ensureUnslothModelLoaded,
  extractUnslothModelId,
  isUnslothModel,
  syncUnslothToSandbox,
} from "./unsloth.ts";

export interface StreamEvent {
  event: string;
  data: unknown;
}

type Subscriber = (evt: StreamEvent) => void;

interface ActiveRun {
  runId: string;
  sandboxName: string;
  agent: AgentType;
  model: string | null;
  prompt: string;
  remoteScript: string;
  assistantMessageId: number;
  proc: ReturnType<typeof Bun.spawn> | null;
  abortController: AbortController;
  statusMessage: string | null;
  cancelled: boolean;
  content: string;
  thinking: string;
  toolCalls: ToolCallItem[];
  images: ImageAttachment[];
  contextWindow: number | null;
  baselineTokens: number;
  baselineInput: number;
  baselineOutput: number;
  baselineCacheRead: number;
  baselineCacheWrite: number;
  baselineReasoning: number;
  pendingStreamChars: number;
  pendingStreamImages: number;
  hasExactUsage: boolean;
  compacting: boolean;
  contextUsage: ContextUsage;
}

function computeActiveContextUsage(active: ActiveRun): ContextUsage {
  const estChars =
    active.pendingStreamChars + active.pendingStreamImages * ESTIMATED_IMAGE_CHARS;
  const streamingTokens = estChars > 0 ? Math.ceil(estChars / CHARS_PER_TOKEN) : 0;
  const usedTokens = active.baselineTokens + streamingTokens;
  const estimated = !active.hasExactUsage || streamingTokens > 0;
  return buildContextUsage({
    usedTokens,
    contextWindow: active.contextWindow,
    inputTokens: active.baselineInput,
    outputTokens: active.baselineOutput,
    cacheReadTokens: active.baselineCacheRead,
    cacheWriteTokens: active.baselineCacheWrite,
    reasoningTokens: active.baselineReasoning,
    streamingTokens,
    estimated,
    compacting: active.compacting,
    model: active.model,
  });
}

export class TurnRunner {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly subscribers = new Map<string, Set<Subscriber>>();

  constructor(
    private readonly db: StateDB,
    private readonly media: MediaStore = new MediaStore(null)
  ) {}

  isBusy(sandboxName: string): boolean {
    return this.activeRuns.has(sandboxName);
  }

  getActiveRunSnapshot(sandboxName: string): {
    runId: string;
    agent: AgentType;
    model: string | null;
    statusMessage: string | null;
    message: MessageRecord | null;
    contextUsage: ContextUsage;
  } | null {
    const active = this.activeRuns.get(sandboxName);
    if (!active) return null;
    const base = this.db.getMessage(active.assistantMessageId);
    const message: MessageRecord | null = base
      ? {
          ...base,
          content: active.content,
          thinking: active.thinking,
          tool_calls: active.toolCalls,
          images: active.images,
        }
      : null;
    return {
      runId: active.runId,
      agent: active.agent,
      model: active.model,
      statusMessage: active.statusMessage,
      message,
      contextUsage: active.contextUsage,
    };
  }

  subscribe(sandboxName: string, fn: Subscriber): () => void {
    let set = this.subscribers.get(sandboxName);
    if (!set) {
      set = new Set();
      this.subscribers.set(sandboxName, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
      if (set && set.size === 0) {
        this.subscribers.delete(sandboxName);
      }
    };
  }

  publish(sandboxName: string, event: string, data: unknown): void {
    const set = this.subscribers.get(sandboxName);
    if (!set) return;
    for (const fn of set) {
      try {
        fn({ event, data });
      } catch {
        // ignore broken subscriber
      }
    }
  }

  log(
    sandboxName: string,
    stream: LogEntry["stream"],
    line: string,
    runId: string | null = null
  ): LogEntry {
    const entry = this.db.appendLog(sandboxName, stream, line, runId);
    this.publish(sandboxName, "log", entry);
    return entry;
  }

  async startTurn(opts: {
    sandboxName: string;
    prompt: string;
    promptForAgent?: string;
    userImages?: ImageAttachment[];
    agent?: AgentType;
    model?: string | null;
    workingDir: string;
  }): Promise<{
    runId: string;
    userMessage: MessageRecord;
    assistantMessage: MessageRecord;
  }> {
    if (this.activeRuns.has(opts.sandboxName)) {
      throw new Error("A turn is already running in this sandbox. Cancel it or wait for it to finish.");
    }

    const record = this.db.getSandbox(opts.sandboxName) ??
      this.db.upsertSandbox({
        name: opts.sandboxName,
        agent: opts.agent ?? "pi",
        model: opts.model ?? null,
        working_dir: opts.workingDir,
      });

    const agent: AgentType = "pi";
    const adapter = getAdapter(agent);
    const model =
      opts.model !== undefined
        ? opts.model
        : record.model !== null
          ? record.model
          : adapter.defaultModel;

    const existingSessionId = this.db.getSessionId(record);
    const runId = crypto.randomUUID();
    const spec = adapter.buildCommand({
      sessionId: existingSessionId,
      model,
      workingDir: opts.workingDir || record.working_dir || "/home/agent/workspace",
      runId,
    });

    if (spec.sessionId && spec.sessionId !== existingSessionId) {
      this.db.setSessionId(opts.sandboxName, spec.sessionId);
    }

    const userMessage = this.db.createMessage({
      sandbox_name: opts.sandboxName,
      run_id: runId,
      role: "user",
      agent,
      model,
      content: opts.prompt,
      images: opts.userImages ?? [],
      status: "done",
    });

    const assistantMessage = this.db.createMessage({
      sandbox_name: opts.sandboxName,
      run_id: runId,
      role: "assistant",
      agent,
      model,
      content: "",
      thinking: "",
      tool_calls: [],
      images: [],
      status: "streaming",
    });

    const agentPrompt = opts.promptForAgent ?? opts.prompt;

    this.db.createRun({
      id: runId,
      sandbox_name: opts.sandboxName,
      agent,
      model,
      prompt: agentPrompt,
      assistant_message_id: assistantMessage.id,
    });

    const prevUsage =
      record.context_usage ??
      extractLatestUsageFromLogs(this.db.listLogs(opts.sandboxName, 200), model);
    const contextWindow = resolveModelContextWindow(model);

    const active: ActiveRun = {
      runId,
      sandboxName: opts.sandboxName,
      agent,
      model,
      prompt: agentPrompt,
      remoteScript: spec.remoteScript,
      assistantMessageId: assistantMessage.id,
      proc: null,
      abortController: new AbortController(),
      statusMessage: null,
      cancelled: false,
      content: "",
      thinking: "",
      toolCalls: [],
      images: [],
      contextWindow,
      baselineTokens: prevUsage?.usedTokens ?? 0,
      baselineInput: prevUsage?.inputTokens ?? 0,
      baselineOutput: prevUsage?.outputTokens ?? 0,
      baselineCacheRead: prevUsage?.cacheReadTokens ?? 0,
      baselineCacheWrite: prevUsage?.cacheWriteTokens ?? 0,
      baselineReasoning: prevUsage?.reasoningTokens ?? 0,
      pendingStreamChars: agentPrompt.length,
      pendingStreamImages: (opts.userImages ?? []).length,
      hasExactUsage: false,
      compacting: false,
      contextUsage: buildContextUsage({
        usedTokens: prevUsage?.usedTokens ?? 0,
        contextWindow,
        model,
      }),
    };
    active.contextUsage = computeActiveContextUsage(active);
    this.activeRuns.set(opts.sandboxName, active);

    this.log(
      opts.sandboxName,
      "system",
      `Started ${agent}${model ? ` (${model})` : ""} turn ${runId.slice(0, 8)}`,
      runId
    );
    this.publish(opts.sandboxName, "run_start", {
      runId,
      userMessage,
      assistantMessage,
      contextUsage: active.contextUsage,
    });
    this.publish(opts.sandboxName, "context", {
      runId,
      contextUsage: active.contextUsage,
    });

    // Run autoload + stream consumption detached from the HTTP request lifecycle
    void this.consumeRun(active, adapter.createParser());

    return { runId, userMessage, assistantMessage };
  }

  private setRunStatus(active: ActiveRun, message: string | null): void {
    active.statusMessage = message;
    this.publish(active.sandboxName, "status", {
      runId: active.runId,
      message,
    });
  }

  async cancelTurn(sandboxName: string): Promise<boolean> {
    const active = this.activeRuns.get(sandboxName);
    if (!active) return false;
    active.cancelled = true;
    active.abortController.abort();
    this.log(sandboxName, "system", `Cancelling turn ${active.runId.slice(0, 8)}...`, active.runId);

    if (active.proc) {
      // Send SIGINT to remote agent process via PID file, then kill local ssh
      await cancelRemoteRun(sandboxName, active.runId);
      try {
        active.proc.kill("SIGINT");
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          active.proc?.kill("SIGTERM");
        } catch {
          // ignore
        }
      }, 800);
    }
    return true;
  }

  private async consumeRun(
    active: ActiveRun,
    parser: { parseLine(line: string): NormalizedEvent[] }
  ): Promise<void> {
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let contextTimer: ReturnType<typeof setTimeout> | null = null;
    let errorMessage: string | null = null;
    const stderrTail: string[] = [];

    const emitContextNow = (persist = false) => {
      if (contextTimer) {
        clearTimeout(contextTimer);
        contextTimer = null;
      }
      active.contextUsage = computeActiveContextUsage(active);
      if (persist) {
        this.db.setContextUsage(active.sandboxName, active.contextUsage);
      }
      this.publish(active.sandboxName, "context", {
        runId: active.runId,
        contextUsage: active.contextUsage,
      });
    };

    const scheduleContextEmit = () => {
      if (!contextTimer) {
        contextTimer = setTimeout(() => emitContextNow(false), 350);
      }
    };

    const flushToDb = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (contextTimer) {
        clearTimeout(contextTimer);
        contextTimer = null;
      }
      active.compacting = false;
      active.contextUsage = computeActiveContextUsage(active);
      if (active.contextUsage.usedTokens > 0 && (active.hasExactUsage || finalStatus === "done")) {
        this.db.setContextUsage(active.sandboxName, active.contextUsage);
      }
      this.db.updateMessage(active.assistantMessageId, {
        content: active.content,
        thinking: active.thinking,
        tool_calls: active.toolCalls,
        images: active.images,
      });
    };

    const scheduleFlush = () => {
      if (!flushTimer) {
        flushTimer = setTimeout(flushToDb, 150);
      }
    };

    const applyEvent = (evt: NormalizedEvent) => {
      switch (evt.type) {
        case "session":
          this.db.setSessionId(active.sandboxName, evt.sessionId);
          break;
        case "thinking_delta":
          active.thinking += evt.delta;
          active.pendingStreamChars += evt.delta.length;
          scheduleFlush();
          scheduleContextEmit();
          this.publish(active.sandboxName, "thinking_delta", {
            runId: active.runId,
            messageId: active.assistantMessageId,
            delta: evt.delta,
          });
          break;
        case "text_delta":
          active.content += evt.delta;
          active.pendingStreamChars += evt.delta.length;
          scheduleFlush();
          scheduleContextEmit();
          this.publish(active.sandboxName, "text_delta", {
            runId: active.runId,
            messageId: active.assistantMessageId,
            delta: evt.delta,
          });
          break;
        case "usage": {
          const usedTokens = calculateContextTokensFromRaw(evt.usage);
          if (usedTokens > 0) {
            active.baselineTokens = usedTokens;
            active.baselineInput = evt.usage.input;
            active.baselineOutput = evt.usage.output;
            active.baselineCacheRead = evt.usage.cacheRead;
            active.baselineCacheWrite = evt.usage.cacheWrite;
            active.baselineReasoning = evt.usage.reasoning ?? 0;
            active.pendingStreamChars = 0;
            active.pendingStreamImages = 0;
            active.hasExactUsage = true;
            active.compacting = false;
            emitContextNow(true);
          }
          break;
        }
        case "compaction_start":
          active.compacting = true;
          this.setRunStatus(active, "Compacting conversation context…");
          this.log(
            active.sandboxName,
            "system",
            `Context compaction started${evt.reason ? ` (${evt.reason})` : ""}`,
            active.runId
          );
          emitContextNow(false);
          break;
        case "compaction_end":
          active.compacting = false;
          if (active.statusMessage === "Compacting conversation context…") {
            this.setRunStatus(active, null);
          }
          this.log(
            active.sandboxName,
            "system",
            evt.aborted
              ? "Context compaction aborted"
              : evt.errorMessage
                ? `Context compaction failed: ${evt.errorMessage}`
                : "Context compaction finished",
            active.runId
          );
          emitContextNow(false);
          break;
        case "tool_start": {
          const item: ToolCallItem = {
            id: evt.id,
            name: evt.name,
            args: evt.args,
            output: "",
            status: "running",
          };
          const idx = active.toolCalls.findIndex((t) => t.id === evt.id);
          if (idx >= 0) active.toolCalls[idx] = item;
          else active.toolCalls.push(item);
          flushToDb();
          this.publish(active.sandboxName, "tool_start", {
            runId: active.runId,
            messageId: active.assistantMessageId,
            tool: item,
          });
          break;
        }
        case "tool_update": {
          const existing = active.toolCalls.find((t) => t.id === evt.id);
          if (existing) {
            existing.output = evt.output;
            scheduleFlush();
            this.publish(active.sandboxName, "tool_update", {
              runId: active.runId,
              messageId: active.assistantMessageId,
              tool: existing,
            });
          }
          break;
        }
        case "tool_end": {
          let existing = active.toolCalls.find((t) => t.id === evt.id);
          if (!existing) {
            existing = {
              id: evt.id,
              name: evt.name,
              args: {},
              output: evt.output,
              status: evt.isError ? "error" : "done",
              durationMs: evt.durationMs,
            };
            active.toolCalls.push(existing);
          } else {
            existing.output = evt.output || existing.output;
            existing.status = evt.isError ? "error" : "done";
            if (evt.durationMs !== undefined) existing.durationMs = evt.durationMs;
          }

          if (evt.images && evt.images.length > 0) {
            const argsObj =
              existing.args && typeof existing.args === "object"
                ? (existing.args as Record<string, unknown>)
                : null;
            const sourcePath =
              typeof argsObj?.path === "string" ? argsObj.path : undefined;
            const saved: ImageAttachment[] = [];
            for (const rawImg of evt.images) {
              try {
                const attachment = this.media.saveBase64({
                  sandboxName: active.sandboxName,
                  data: rawImg.data,
                  mimeType: rawImg.mimeType,
                  alt: sourcePath ? basename(sourcePath) : `${existing.name} image`,
                  path: sourcePath,
                });
                saved.push(attachment);
                const dupIdx = sourcePath
                  ? active.images.findIndex((img) => img.path === sourcePath)
                  : -1;
                if (dupIdx >= 0) {
                  active.images[dupIdx] = attachment;
                } else {
                  active.images.push(attachment);
                }
              } catch {
                // Skip invalid or oversized image blocks without failing the turn
              }
            }
            if (saved.length > 0) {
              existing.images = [...(existing.images ?? []), ...saved];
            }
          }

          if (evt.output) {
            active.pendingStreamChars += evt.output.length;
          }
          if (evt.images && evt.images.length > 0) {
            active.pendingStreamImages += evt.images.length;
          }

          flushToDb();
          emitContextNow(false);
          this.publish(active.sandboxName, "tool_end", {
            runId: active.runId,
            messageId: active.assistantMessageId,
            tool: existing,
            images: active.images,
          });
          break;
        }
        case "done":
          if (evt.sessionId) {
            this.db.setSessionId(active.sandboxName, evt.sessionId);
          }
          if (evt.finalText && !active.content) {
            active.content = evt.finalText;
            this.publish(active.sandboxName, "text_delta", {
              runId: active.runId,
              messageId: active.assistantMessageId,
              delta: evt.finalText,
            });
          }
          flushToDb();
          break;
        case "error":
          errorMessage = evt.message;
          break;
      }
    };

    const readStreamLines = async (
      stream: ReadableStream<Uint8Array> | null,
      onLine: (line: string) => void
    ) => {
      if (!stream) return;
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx = buf.indexOf("\n");
          while (idx !== -1) {
            const line = buf.slice(0, idx).replace(/\r$/, "");
            buf = buf.slice(idx + 1);
            if (line.length > 0) onLine(line);
            idx = buf.indexOf("\n");
          }
        }
        buf += decoder.decode();
        const rest = buf.replace(/\r$/, "");
        if (rest.length > 0) onLine(rest);
      } finally {
        reader.releaseLock();
      }
    };

    try {
      if (isUnslothModel(active.model)) {
        const unslothModelId = extractUnslothModelId(active.model!);
        const { alreadyLoaded, models } = await ensureUnslothModelLoaded(unslothModelId, {
          signal: active.abortController.signal,
          onStatus: (msg) => {
            this.setRunStatus(active, msg);
            this.log(active.sandboxName, "system", msg, active.runId);
          },
        });
        if (active.cancelled) {
          throw new Error("Turn stopped by user");
        }
        if (!alreadyLoaded) {
          this.log(
            active.sandboxName,
            "system",
            `Loaded Unsloth model ${unslothModelId}`,
            active.runId
          );
        }
        // Ensure sandbox pi config and UNSLOTH_API_KEY placeholder are in sync
        const matchedUnsloth = models.find((m) => m.id === unslothModelId);
        const resolvedWin = resolveModelContextWindow(
          active.model,
          matchedUnsloth?.contextWindow
        );
        if (resolvedWin !== active.contextWindow) {
          active.contextWindow = resolvedWin;
          emitContextNow(false);
        }
        const syncModels = matchedUnsloth
          ? models
          : [...models, { id: unslothModelId, displayName: unslothModelId.split("/").pop() || unslothModelId }];
        await syncUnslothToSandbox(active.sandboxName, syncModels);
        this.setRunStatus(active, null);
      }

      if (active.cancelled) {
        throw new Error("Turn stopped by user");
      }

      const proc = Bun.spawn(
        [...sshBaseArgs(active.sandboxName), "bash", "-lc", active.remoteScript],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        }
      );
      active.proc = proc;

      if (proc.stdin) {
        proc.stdin.write(active.prompt);
        proc.stdin.end();
      }

      await Promise.all([
        readStreamLines(proc.stdout as ReadableStream<Uint8Array>, (line) => {
          this.log(active.sandboxName, "stdout", line, active.runId);
          for (const evt of parser.parseLine(line)) {
            applyEvent(evt);
          }
        }),
        readStreamLines(proc.stderr as ReadableStream<Uint8Array>, (line) => {
          this.log(active.sandboxName, "stderr", line, active.runId);
          stderrTail.push(line);
          if (stderrTail.length > 20) stderrTail.shift();
        }),
      ]);

      const exitCode = await proc.exited;

      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (contextTimer) {
        clearTimeout(contextTimer);
        contextTimer = null;
      }
      active.compacting = false;
      active.contextUsage = computeActiveContextUsage(active);
      if (active.contextUsage.usedTokens > 0 && (active.hasExactUsage || finalStatus === "done")) {
        this.db.setContextUsage(active.sandboxName, active.contextUsage);
      }

      // Close any lingering running tools
      for (const tool of active.toolCalls) {
        if (tool.status === "running") {
          tool.status = active.cancelled ? "error" : "done";
        }
      }

      let finalStatus: "done" | "error" | "cancelled" = "done";
      if (active.cancelled) {
        finalStatus = "cancelled";
        errorMessage = errorMessage || "Turn stopped by user";
      } else if (errorMessage) {
        finalStatus = "error";
      } else if (exitCode !== 0 && !active.content) {
        finalStatus = "error";
        errorMessage =
          stderrTail.slice(-5).join("\n").trim() ||
          `${active.agent} exited with code ${exitCode}`;
      } else if (exitCode !== 0) {
        // Partial output produced before non-zero exit
        finalStatus = "error";
        errorMessage =
          stderrTail.slice(-3).join("\n").trim() ||
          `${active.agent} exited with code ${exitCode}`;
      }

      this.db.updateMessage(active.assistantMessageId, {
        content: active.content,
        thinking: active.thinking,
        tool_calls: active.toolCalls,
        images: active.images,
        status: finalStatus,
        error: errorMessage,
      });
      this.db.finishRun(active.runId, {
        status: finalStatus,
        exit_code: exitCode,
        error: errorMessage,
      });

      this.log(
        active.sandboxName,
        "system",
        `Turn ${active.runId.slice(0, 8)} finished (${finalStatus}, exit ${exitCode})`,
        active.runId
      );

      const finalMessage = this.db.getMessage(active.assistantMessageId);
      this.publish(active.sandboxName, "run_end", {
        runId: active.runId,
        status: finalStatus,
        exitCode,
        error: errorMessage,
        message: finalMessage,
        contextUsage: active.contextUsage,
      });
    } catch (err) {
      if (contextTimer) {
        clearTimeout(contextTimer);
        contextTimer = null;
      }
      active.compacting = false;
      active.contextUsage = computeActiveContextUsage(active);
      const msg = active.cancelled
        ? "Turn stopped by user"
        : err instanceof Error
          ? err.message
          : String(err);
      const finalStatus = active.cancelled ? "cancelled" : "error";
      this.setRunStatus(active, null);
      this.db.updateMessage(active.assistantMessageId, {
        content: active.content,
        thinking: active.thinking,
        tool_calls: active.toolCalls,
        images: active.images,
        status: finalStatus,
        error: msg,
      });
      this.db.finishRun(active.runId, {
        status: finalStatus,
        error: msg,
      });
      this.log(active.sandboxName, "system", `Turn ${active.runId.slice(0, 8)} ${finalStatus}: ${msg}`, active.runId);
      this.publish(active.sandboxName, "run_end", {
        runId: active.runId,
        status: finalStatus,
        error: msg,
        message: this.db.getMessage(active.assistantMessageId),
        contextUsage: active.contextUsage,
      });
    } finally {
      if (contextTimer) {
        clearTimeout(contextTimer);
        contextTimer = null;
      }
      this.setRunStatus(active, null);
      this.activeRuns.delete(active.sandboxName);
    }
  }
}
