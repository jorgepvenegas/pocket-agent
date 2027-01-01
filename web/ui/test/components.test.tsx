import "@testing-library/jest-dom/vitest";
import type {
  ChatItem,
  DurableViewSnapshot,
  SandboxProfile,
  SandboxSummary,
} from "@shared/types.ts";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeView } from "~/components/HomeView";
import { ChatView } from "~/components/chat/ChatView";
import { Composer } from "~/components/chat/Composer";
import { QueueStrip } from "~/components/chat/QueueStrip";
import { ConfirmDialog } from "~/components/sheets/ConfirmDialog";
import { NewSandboxSheet } from "~/components/sheets/NewSandboxSheet";
import { ResetContextDialog } from "~/components/sheets/ResetContextDialog";
import {
  applyViewSnapshot,
  chatState,
  composerState,
  createState,
  loadHealth,
  loadProfiles,
  loadSandboxes,
  openConfirmDialog,
  openNewSandboxSheet,
  openResetDialog,
  openSandbox,
  resetAllStateForTests,
} from "~/state/app-store";

class MockEventSource {
  addEventListener() {}
  close() {}
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeMessage(overrides: Partial<ChatItem> & { id: string }): ChatItem {
  return {
    role: "assistant",
    model: "deepseek/deepseek-flash",
    content: "",
    thinking: "",
    tool_calls: [],
    images: [],
    status: "done",
    error: null,
    created_at: 1_700_000_000_000,
    updated_at: 1_700_000_000_000,
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<DurableViewSnapshot> = {},
): Partial<DurableViewSnapshot> {
  return {
    sessionId: 1,
    busy: false,
    statusMessage: null,
    model: "deepseek/deepseek-flash",
    thinkingLevel: null,
    totalCostUsd: 0,
    queue: [],
    retry: null,
    compacting: false,
    compactions: [],
    compactionFailure: null,
    runFailure: null,
    canContinue: false,
    hasEarlier: false,
    beforeEntryId: null,
    messages: [],
    ...overrides,
  };
}

const SAMPLE_PROFILES: SandboxProfile[] = [
  {
    id: "coding",
    label: "Coding",
    shortLabel: "Coding",
    description: "Autonomous coding sandbox",
    defaultModel: "deepseek/deepseek-v4-pro",
    workspaceMode: "clone",
    defaultWorkspace: "repo",
    namePrefix: "code",
    syncGit: true,
    order: 1,
  },
  {
    id: "research",
    label: "Research",
    shortLabel: "Research",
    description: "Web & data analysis sandbox",
    defaultModel: "deepseek/deepseek-flash",
    workspaceMode: "readonly",
    defaultWorkspace: "empty",
    namePrefix: "research",
    syncGit: false,
    order: 2,
  },
  {
    id: "family",
    label: "Family",
    shortLabel: "Family",
    description: "Household planning assistant",
    defaultModel: "unsloth/qwen3",
    workspaceMode: "none",
    defaultWorkspace: "empty",
    namePrefix: "family",
    syncGit: false,
    order: 3,
  },
];

describe("UI Components", () => {
  beforeEach(() => {
    resetAllStateForTests();
    vi.stubGlobal("EventSource", MockEventSource);
    vi.stubGlobal("scrollTo", () => {});
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
    }
  });

  afterEach(() => {
    cleanup();
    resetAllStateForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("HomeView", () => {
    it("renders provider warning banner when DeepSeek is not configured, dismisses it, and renders empty state", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === "/api/health") {
            return jsonResponse({
              ok: true,
              time: Date.now(),
              runtime: "node",
              providers: { deepseek: false, unsloth: true },
            });
          }
          if (url === "/api/sandboxes") {
            return jsonResponse({ sandboxes: [] });
          }
          return jsonResponse({});
        }),
      );

      await loadHealth();
      await loadSandboxes();

      const { getByRole, getByText, queryByRole } = render(() => <HomeView />);

      const alert = getByRole("status");
      expect(alert).toHaveTextContent("DEEPSEEK_API_KEY");
      expect(alert).toHaveTextContent("Unsloth Studio is available");
      expect(getByText("No active sandboxes yet.")).toBeInTheDocument();

      fireEvent.click(getByRole("button", { name: "Dismiss" }));
      expect(queryByRole("status")).toBeNull();
    });

    it("renders sandbox cards with profile, workspace, thread, and status badges", async () => {
      const sandboxes: SandboxSummary[] = [
        {
          name: "api-refactor",
          profile: "coding",
          vmStatus: "running",
          runStatus: "busy",
          agent: "pi",
          model: "deepseek/deepseek-v4-pro",
          repoName: "sandbox-docker",
          repoPath: "/Users/jorge/code/sandbox-docker",
          cloneMode: true,
          workingDir: "/workspace",
          activeSessionId: 1,
          sessionCount: 3,
          lastPreview: "Refactoring frontend to SolidJS",
          lastActivityAt: Date.now() - 30_000,
          createdAt: Date.now() - 60_000,
          managed: true,
        },
        {
          name: "family-helper",
          profile: "family",
          vmStatus: "stopped",
          runStatus: "idle",
          agent: "pi",
          model: null,
          repoName: null,
          repoPath: null,
          cloneMode: false,
          workingDir: "/workspace",
          activeSessionId: 2,
          sessionCount: 1,
          lastPreview: "Weekly meal plan",
          lastActivityAt: Date.now() - 120_000,
          createdAt: Date.now() - 240_000,
          managed: true,
        },
      ];

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === "/api/profiles") {
            return jsonResponse({ profiles: SAMPLE_PROFILES });
          }
          if (url === "/api/sandboxes") {
            return jsonResponse({ sandboxes });
          }
          if (url === "/api/health") {
            return jsonResponse({
              ok: true,
              time: Date.now(),
              runtime: "node",
              providers: { deepseek: true, unsloth: false },
            });
          }
          return jsonResponse({});
        }),
      );

      await loadProfiles();
      await loadHealth();
      await loadSandboxes();

      const { getByText, queryByRole } = render(() => <HomeView />);

      expect(queryByRole("status")).toBeNull();
      expect(getByText("api-refactor")).toBeInTheDocument();
      expect(getByText("Coding")).toBeInTheDocument();
      expect(getByText("sandbox-docker · clone")).toBeInTheDocument();
      expect(getByText("3 threads")).toBeInTheDocument();
      expect(getByText("running turn")).toBeInTheDocument();
      expect(getByText("Refactoring frontend to SolidJS")).toBeInTheDocument();

      expect(getByText("family-helper")).toBeInTheDocument();
      expect(getByText("Family")).toBeInTheDocument();
      expect(getByText("household workspace")).toBeInTheDocument();
      expect(getByText("stopped")).toBeInTheDocument();
    });
  });

  describe("ChatView, MessageList & ToolCallCard streaming preservation", () => {
    it("keeps ToolCallCard expanded and does not replace earlier message DOM node across streaming snapshots", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes("/messages")) {
            return jsonResponse({
              ...makeSnapshot({
                sessionId: 1,
                busy: true,
                messages: [
                  makeMessage({
                    id: "m1",
                    entryId: 1,
                    role: "user",
                    content: "Check test status",
                    status: "done",
                  }),
                  makeMessage({
                    id: "m2",
                    entryId: 2,
                    role: "assistant",
                    content: "Running tests now…",
                    status: "streaming",
                    tool_calls: [
                      {
                        id: "tc-bash-1",
                        name: "bash",
                        args: { command: "npm test" },
                        output: "line 1: running",
                        status: "running",
                      },
                    ],
                  }),
                ],
              }),
              sessions: [],
            });
          }
          return jsonResponse({});
        }),
      );

      await openSandbox("qa-box");

      const { container, getByText } = render(() => <ChatView />);

      const earlierNodeBefore = container.querySelector('[data-msg-id="m1"]');
      expect(earlierNodeBefore).not.toBeNull();
      expect(getByText("Check test status")).toBeInTheDocument();

      const toolWrapper = container.querySelector(
        '[data-tool-key="tool-m2-tc-bash-1"]',
      );
      expect(toolWrapper).not.toBeNull();
      const trigger = toolWrapper!.querySelector("button")!;
      expect(trigger).not.toHaveAttribute("data-expanded");

      // Expand ToolCallCard
      fireEvent.click(trigger);

      await waitFor(() => {
        expect(trigger).toHaveAttribute("data-expanded");
        expect(toolWrapper).toHaveTextContent("line 1: running");
      });

      // Stream a new snapshot updating the same assistant message & tool output
      applyViewSnapshot(
        makeSnapshot({
          sessionId: 1,
          busy: true,
          messages: [
            makeMessage({
              id: "m1",
              entryId: 1,
              role: "user",
              content: "Check test status",
              status: "done",
            }),
            makeMessage({
              id: "m2",
              entryId: 2,
              role: "assistant",
              content: "Running tests now… all 34 tests passed!",
              status: "streaming",
              tool_calls: [
                {
                  id: "tc-bash-1",
                  name: "bash",
                  args: { command: "npm test" },
                  output: "line 1: running\nline 2: 34 passing",
                  status: "done",
                  durationMs: 850,
                },
              ],
            }),
          ],
        }),
      );

      await waitFor(() => {
        expect(
          getByText("Running tests now… all 34 tests passed!"),
        ).toBeInTheDocument();
        expect(toolWrapper).toHaveTextContent("line 2: 34 passing");
      });

      // Collapsible remains expanded & earlier message DOM node is identical
      expect(trigger).toHaveAttribute("data-expanded");
      expect(container.querySelector('[data-msg-id="m1"]')).toBe(
        earlierNodeBefore,
      );
    });
  });

  describe("Composer & QueueStrip", () => {
    it("toggles Queue/Steer when busy and withdraws queued items", async () => {
      const deletedIds: number[] = [];

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = (init?.method || "GET").toUpperCase();

          if (method === "GET" && url.includes("/messages")) {
            return jsonResponse({
              ...makeSnapshot({
                sessionId: 3,
                busy: true,
                queue: [
                  { id: 101, mode: "followUp", preview: "Also update README" },
                  { id: 102, mode: "steer", preview: "Use pnpm instead" },
                ],
                messages: [],
              }),
              sessions: [],
            });
          }

          if (method === "DELETE" && url.includes("/queue/")) {
            const id = Number(url.split("/queue/")[1].split("?")[0]);
            deletedIds.push(id);
            return jsonResponse({
              ok: true,
              status: "aborted",
              sessionId: 3,
              submissionId: id,
            });
          }

          return jsonResponse({});
        }),
      );

      await openSandbox("busy-box");

      const { getByRole, getByText, getAllByRole, queryByText } = render(
        () => (
          <div>
            <QueueStrip />
            <Composer />
          </div>
        ),
      );

      // Busy mode shows Queue / Steer radios
      const queueRadio = getByRole("radio", { name: "Queue" });
      const steerRadio = getByRole("radio", { name: "Steer" });
      expect(queueRadio).toHaveAttribute("aria-checked", "true");
      expect(steerRadio).toHaveAttribute("aria-checked", "false");
      expect(composerState.whenBusy).toBe("followUp");

      // Switch to Steer
      fireEvent.click(steerRadio);
      expect(composerState.whenBusy).toBe("steer");
      expect(steerRadio).toHaveAttribute("aria-checked", "true");
      expect(getByRole("button", { name: "Steer now" })).toBeInTheDocument();

      // Queued items render with withdraw buttons
      expect(getByText("Also update README")).toBeInTheDocument();
      expect(getByText("Use pnpm instead")).toBeInTheDocument();

      const withdrawButtons = getAllByRole("button", {
        name: "Withdraw queued message",
      });
      expect(withdrawButtons).toHaveLength(2);

      fireEvent.click(withdrawButtons[0]);

      await waitFor(() => {
        expect(deletedIds).toEqual([101]);
        expect(queryByText("Also update README")).toBeNull();
      });
      expect(chatState.queue.map((q) => q.id)).toEqual([102]);
    });
  });

  describe("NewSandboxSheet", () => {
    it("updates defaultModel across profiles until manually touched and hides repo selector for workspaceMode === 'none'", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === "/api/profiles") {
            return jsonResponse({ profiles: SAMPLE_PROFILES });
          }
          if (url === "/api/repos") {
            return jsonResponse({
              repos: [
                {
                  name: "sandbox-docker",
                  path: "/Users/jorge/code/sandbox-docker",
                  branch: "main",
                },
              ],
            });
          }
          if (url === "/api/unsloth/models") {
            return jsonResponse({ available: false, models: [] });
          }
          return jsonResponse({});
        }),
      );

      render(() => <NewSandboxSheet />);
      await openNewSandboxSheet();

      const modelInput = document.getElementById(
        "new-sandbox-model",
      ) as HTMLInputElement;
      expect(modelInput).not.toBeNull();
      expect(modelInput.value).toBe("deepseek/deepseek-v4-pro");
      expect(document.querySelector('select[name="repoPath"]')).not.toBeNull();

      // Switch to research -> defaultModel updates, repo still visible
      const researchRadio = Array.from(
        document.querySelectorAll('button[role="radio"]'),
      ).find((el) => el.textContent?.includes("Research"))!;
      fireEvent.click(researchRadio);

      expect(createState.profile).toBe("research");
      expect(modelInput.value).toBe("deepseek/deepseek-flash");
      expect(document.querySelector('select[name="repoPath"]')).not.toBeNull();

      // Switch to family -> defaultModel updates and repo selector is hidden
      const familyRadio = Array.from(
        document.querySelectorAll('button[role="radio"]'),
      ).find((el) => el.textContent?.includes("Family"))!;
      fireEvent.click(familyRadio);

      expect(createState.profile).toBe("family");
      expect(modelInput.value).toBe("unsloth/qwen3");
      expect(document.querySelector('select[name="repoPath"]')).toBeNull();

      // Manually edit model -> modelTouched prevents subsequent profile switches from overwriting it
      fireEvent.input(modelInput, { target: { value: "custom/my-model" } });
      expect(createState.modelTouched).toBe(true);
      expect(createState.model).toBe("custom/my-model");

      const codingRadio = Array.from(
        document.querySelectorAll('button[role="radio"]'),
      ).find((el) => el.textContent?.includes("Coding"))!;
      fireEvent.click(codingRadio);

      expect(createState.profile).toBe("coding");
      expect(createState.model).toBe("custom/my-model");
      expect(modelInput.value).toBe("custom/my-model");
      expect(document.querySelector('select[name="repoPath"]')).not.toBeNull();
    });
  });

  describe("ResetContextDialog & ConfirmDialog", () => {
    it("renders ResetContextDialog and submits reset with handoff note", async () => {
      const resetBodies: Array<Record<string, unknown>> = [];

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = (init?.method || "GET").toUpperCase();

          if (method === "GET" && url.includes("/messages")) {
            return jsonResponse({
              ...makeSnapshot({ sessionId: 7, messages: [] }),
              sessions: [],
            });
          }
          if (method === "POST" && url.includes("/reset")) {
            resetBodies.push(JSON.parse(String(init?.body || "{}")));
            return jsonResponse({ ok: true, sessionId: 7 });
          }
          return jsonResponse({});
        }),
      );

      await openSandbox("reset-box");

      render(() => <ResetContextDialog />);
      openResetDialog();

      await waitFor(() => {
        expect(document.body).toHaveTextContent(
          "Start a fresh context window while keeping visible history.",
        );
      });

      const textarea = document.querySelector("textarea") as HTMLTextAreaElement;
      expect(textarea).not.toBeNull();
      fireEvent.input(textarea, {
        target: { value: "Carry over auth token notes" },
      });

      const submitBtn = Array.from(document.querySelectorAll("button")).find(
        (btn) => btn.getAttribute("type") === "submit",
      )!;
      fireEvent.click(submitBtn);

      await waitFor(() => {
        expect(resetBodies).toHaveLength(1);
      });
      expect(resetBodies[0]).toEqual({
        handoff: "Carry over auth token notes",
        sessionId: 7,
      });
    });

    it("renders ConfirmDialog cleanly and invokes onConfirm action", async () => {
      const onConfirm = vi.fn();

      render(() => <ConfirmDialog />);
      openConfirmDialog({
        title: "Delete sandbox?",
        description: "This permanently destroys the microVM.",
        confirmLabel: "Delete",
        cancelLabel: "Keep",
        destructive: true,
        onConfirm,
      });

      await waitFor(() => {
        expect(document.body).toHaveTextContent("Delete sandbox?");
        expect(document.body).toHaveTextContent(
          "This permanently destroys the microVM.",
        );
      });

      const confirmBtn = Array.from(document.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Delete",
      )!;
      expect(confirmBtn).toBeDefined();
      fireEvent.click(confirmBtn);

      await waitFor(() => {
        expect(onConfirm).toHaveBeenCalledTimes(1);
      });
    });
  });
});
