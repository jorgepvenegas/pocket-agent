import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type Extension, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { openProcess } from "@earendil-works/pi-env";
import { limitMcpContent, McpClient, PipeTransport, toLlmContent } from "@earendil-works/pi-mcp";
import { arr, bool, int, obj, opt, str } from "@earendil-works/pi-schema";
import type { SandboxEnvPool } from "../env-pool.ts";
import { SbxSessionDoc } from "./sbx-context.ts";

export interface WebAccessMcpCaller {
  callTool(
    name: string,
    args: Record<string, unknown>,
    opts?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<Awaited<ReturnType<McpClient["callTool"]>>>;
}

export interface CreateWebAccessExtensionOptions {
  envPool: SandboxEnvPool;
  /** Optional DI hook for unit tests to inject a mock MCP client per sandbox. */
  getClientForSandbox?: (sandboxName: string, cwd: string) => Promise<WebAccessMcpCaller>;
  /** Command argv launched inside the sandbox via pi-env openProcess. Default: ["pi-web-access-mcp"]. */
  argv?: readonly string[];
}

export function createWebAccessExtension(opts: CreateWebAccessExtensionOptions): Extension {
  const argv = opts.argv ?? ["pi-web-access-mcp"];
  const clients = new Map<string, Promise<McpClient>>();
  const closeHookRegistered = new Set<string>();

  async function closeClient(sandboxName: string): Promise<void> {
    const pending = clients.get(sandboxName);
    clients.delete(sandboxName);
    if (!pending) return;
    try {
      const client = await pending;
      await client.close();
    } catch {
      // ignore close errors
    }
  }

  async function getOrStartMcpClient(sandboxName: string, cwd: string): Promise<WebAccessMcpCaller> {
    if (opts.getClientForSandbox) {
      return opts.getClientForSandbox(sandboxName, cwd);
    }

    const existing = clients.get(sandboxName);
    if (existing) {
      try {
        const client = await existing;
        if (client.connectionState === "connected") {
          return client;
        }
      } catch {
        // previous connect failed; recreate below
      }
      clients.delete(sandboxName);
    }

    if (!closeHookRegistered.has(sandboxName)) {
      closeHookRegistered.add(sandboxName);
      opts.envPool.onSandboxClose(sandboxName, async () => {
        closeHookRegistered.delete(sandboxName);
        await closeClient(sandboxName);
      });
    }

    const connectPromise = (async () => {
      const connection = opts.envPool.getConnection(sandboxName);
      const transport = new PipeTransport({
        open: async (handlers) => {
          return openProcess(connection, {
            cwd: cwd || "/home/agent/workspace",
            argv,
            onStdout: handlers.onStdout,
            onStderr: handlers.onStderr,
          });
        },
      });
      const client = new McpClient({
        name: "sbx-web",
        version: "0.2.0",
        requestTimeoutMs: 120_000,
        connectTimeoutMs: 30_000,
      });
      client.onClose(() => {
        if (clients.get(sandboxName) === connectPromise) {
          clients.delete(sandboxName);
        }
      });
      await client.connect(transport);
      return client;
    })();

    clients.set(sandboxName, connectPromise);
    try {
      return await connectPromise;
    } catch (err) {
      if (clients.get(sandboxName) === connectPromise) {
        clients.delete(sandboxName);
      }
      throw err;
    }
  }

  async function invokeWebTool(
    toolName: string,
    args: Record<string, unknown>,
    api: ToolExecutionApi,
    context: Context
  ) {
    const session = await api.snapshot(SbxSessionDoc, api.conversationId, context);
    const sandboxName = session?.sandboxName;
    if (!sandboxName) {
      return {
        isError: true,
        output: [{ type: "text" as const, text: "No sandbox associated with this conversation." }],
      };
    }

    const agent = await api.agent(context);
    const cwd = agent.cwd || "/home/agent/workspace";

    let client: WebAccessMcpCaller;
    try {
      client = await getOrStartMcpClient(sandboxName, cwd);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const hint = /not found|enoent|spawn/i.test(msg)
        ? " Rebuild the sandbox image (`agents/agents.dockerfile`) or run `npm install -g pi-web-access` inside the sandbox."
        : "";
      return {
        isError: true,
        output: [
          {
            type: "text" as const,
            text: `pi-web-access-mcp is unavailable in sandbox '${sandboxName}': ${msg}.${hint}`,
          },
        ],
      };
    }

    try {
      const result = await client.callTool(toolName, args, {
        signal: context.abortSignal,
        timeoutMs: 120_000,
      });
      const llmContent = toLlmContent(result);
      const limited = await limitMcpContent(llmContent);
      return {
        isError: Boolean(result.isError),
        output:
          limited.content.length > 0
            ? limited.content
            : [{ type: "text" as const, text: "(no output)" }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        output: [{ type: "text" as const, text: `${toolName} failed: ${msg}` }],
      };
    }
  }

  const webSearchTool = defineTool({
    name: "web_search",
    description:
      "Search the web for current information using pi-web-access inside the sandbox. Supports single or multiple queries and returns summarized results with URLs.",
    replay: "safe",
    parameters: obj(
      {
        query: opt(str({ description: "Single search query string." })),
        queries: opt(arr(str(), { description: "Multiple search queries to run in parallel." })),
        numResults: opt(int({ description: "Maximum number of results to return.", minimum: 1, maximum: 20 })),
        recencyFilter: opt(str({ description: "Optional recency filter (e.g. day, week, month, year)." })),
        domainFilter: opt(arr(str(), { description: "Optional list of domains to include or exclude." })),
        includeContent: opt(bool({ description: "Whether to include fetched page content excerpts." })),
      },
      { open: true }
    ),
    async execute(args, api, context) {
      return invokeWebTool("web_search", args as Record<string, unknown>, api, context);
    },
  });

  const fetchContentTool = defineTool({
    name: "fetch_content",
    description:
      "Fetch and extract readable content from one or more URLs (web pages, PDFs, GitHub repos, YouTube videos) inside the sandbox.",
    replay: "safe",
    parameters: obj(
      {
        url: opt(str({ description: "Single URL to fetch." })),
        urls: opt(arr(str(), { description: "Multiple URLs to fetch." })),
        prompt: opt(str({ description: "Optional extraction focus or question for media/long pages." })),
        forceClone: opt(bool({ description: "Force cloning a GitHub repository instead of API summary." })),
      },
      { open: true }
    ),
    async execute(args, api, context) {
      return invokeWebTool("fetch_content", args as Record<string, unknown>, api, context);
    },
  });

  const getSearchContentTool = defineTool({
    name: "get_search_content",
    description:
      "Retrieve stored full content from a previous web_search or fetch_content response by responseId.",
    replay: "safe",
    parameters: obj(
      {
        responseId: str({ description: "Response ID from a prior web_search or fetch_content call." }),
        query: opt(str({ description: "Specific query text to retrieve." })),
        queryIndex: opt(int({ description: "Zero-based query index to retrieve." })),
        url: opt(str({ description: "Specific URL to retrieve." })),
        urlIndex: opt(int({ description: "Zero-based URL index to retrieve." })),
      },
      { open: true }
    ),
    async execute(args, api, context) {
      return invokeWebTool("get_search_content", args as Record<string, unknown>, api, context);
    },
  });

  const sourceCheckTool = defineTool({
    name: "source_check",
    description:
      "Verify claims or inspect source credibility and primary evidence for URLs using pi-web-access inside the sandbox.",
    replay: "safe",
    parameters: obj(
      {
        url: opt(str({ description: "Primary URL to check." })),
        urls: opt(arr(str(), { description: "Multiple URLs to check." })),
        claim: opt(str({ description: "Claim to verify against the source." })),
        claims: opt(arr(str(), { description: "Multiple claims to verify." })),
      },
      { open: true }
    ),
    async execute(args, api, context) {
      return invokeWebTool("source_check", args as Record<string, unknown>, api, context);
    },
  });

  return defineExtension({
    name: "sbx-web-access",
    tools: [webSearchTool, fetchContentTool, getSearchContentTool, sourceCheckTool],
  });
}
