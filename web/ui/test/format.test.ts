import type { SandboxProfile } from "@shared/types.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatCostUsd,
  formatElapsed,
  formatTokensCompact,
  formatTokensFull,
  profileShortLabel,
  relativeTime,
  summarizeToolArgs,
} from "~/lib/format";

describe("formatTokensCompact", () => {
  it("formats zero, invalid, small, K, and M token counts", () => {
    expect(formatTokensCompact(0)).toBe("0");
    expect(formatTokensCompact(-50)).toBe("0");
    expect(formatTokensCompact(Number.NaN)).toBe("0");
    expect(formatTokensCompact("not-a-number")).toBe("0");
    expect(formatTokensCompact(42)).toBe("42");
    expect(formatTokensCompact(999)).toBe("999");
    expect(formatTokensCompact(1000)).toBe("1K");
    expect(formatTokensCompact(1500)).toBe("1.5K");
    expect(formatTokensCompact(12_340)).toBe("12.3K");
    expect(formatTokensCompact(999_499)).toBe("999.5K");
    expect(formatTokensCompact(1_000_000)).toBe("1M");
    expect(formatTokensCompact(1_250_000)).toBe("1.25M");
    expect(formatTokensCompact(12_340_000)).toBe("12.3M");
  });
});

describe("formatTokensFull", () => {
  it("formats rounded integers with locale separators and handles invalid inputs", () => {
    expect(formatTokensFull(0)).toBe("0");
    expect(formatTokensFull(-1)).toBe("0");
    expect(formatTokensFull(undefined)).toBe("0");
    expect(formatTokensFull(12345.6)).toBe((12346).toLocaleString());
  });
});

describe("formatCostUsd", () => {
  it("formats costs across precision tiers", () => {
    expect(formatCostUsd(0)).toBe("");
    expect(formatCostUsd(-0.5)).toBe("");
    expect(formatCostUsd(Number.NaN)).toBe("");
    expect(formatCostUsd(0.00001)).toBe("<$0.0001");
    expect(formatCostUsd(0.00234)).toBe("$0.0023");
    expect(formatCostUsd(0.1234)).toBe("$0.123");
    expect(formatCostUsd(2.5)).toBe("$2.50");
  });
});

describe("formatElapsed", () => {
  it("formats milliseconds into m:ss", () => {
    expect(formatElapsed(-5000)).toBe("0:00");
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(5_400)).toBe("0:05");
    expect(formatElapsed(65_000)).toBe("1:05");
    expect(formatElapsed(600_000)).toBe("10:00");
  });
});

describe("relativeTime", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("formats relative durations cleanly", () => {
    const now = 1_700_000_000_000;
    vi.useFakeTimers();
    vi.setSystemTime(now);

    expect(relativeTime(null)).toBe("");
    expect(relativeTime(undefined)).toBe("");
    expect(relativeTime(now)).toBe("now");
    expect(relativeTime(now - 9_000)).toBe("now");
    expect(relativeTime(now + 5_000)).toBe("now");
    expect(relativeTime(now - 45_000)).toBe("45s");
    expect(relativeTime(now - 5 * 60_000)).toBe("5m");
    expect(relativeTime(now - 3 * 3600_000)).toBe("3h");
    expect(relativeTime(now - 2 * 86_400_000)).toBe("2d");
  });
});

describe("summarizeToolArgs", () => {
  it("summarizes subagent args", () => {
    expect(summarizeToolArgs("subagent", { title: "Audit CSS", task: "long" })).toBe(
      "Audit CSS",
    );
    expect(summarizeToolArgs("subagent", { task: "Run tests" })).toBe("Run tests");
    expect(summarizeToolArgs("subagent", {})).toBe("");
  });

  it("summarizes thread args", () => {
    expect(
      summarizeToolArgs("thread", {
        action: "spawn",
        name: "worker-1",
        title: "Build UI",
      }),
    ).toBe("spawn · worker-1 · Build UI");

    expect(
      summarizeToolArgs("thread", {
        action: "wait",
        names: ["a", "b"],
      }),
    ).toBe("wait · a, b");

    expect(
      summarizeToolArgs("thread", {
        action: "send",
        conversationId: 7,
        message: "check status",
      }),
    ).toBe("send · #7 · check status");

    expect(
      summarizeToolArgs("thread", {
        action: "run",
        task: "lint repo",
      }),
    ).toBe("run · lint repo");
  });

  it("summarizes command, path, query, url, and fallback fields", () => {
    expect(summarizeToolArgs("bash", { command: "npm test" })).toBe("npm test");
    expect(summarizeToolArgs("read", { path: "web/ui/src/App.tsx" })).toBe(
      "web/ui/src/App.tsx",
    );
    expect(summarizeToolArgs("web_search", { query: "solidjs reconcile" })).toBe(
      "solidjs reconcile",
    );
    expect(summarizeToolArgs("fetch", { url: "https://example.com" })).toBe(
      "https://example.com",
    );
    expect(summarizeToolArgs("custom", { label: "hello" })).toBe("hello");

    const big = { nested: { text: "x".repeat(120) } };
    const fallback = summarizeToolArgs("custom", big);
    expect(fallback.length).toBe(80);
    expect(fallback.startsWith('{"nested":')).toBe(true);

    expect(summarizeToolArgs("custom", {})).toBe("");
    expect(summarizeToolArgs("custom", null)).toBe("");
  });
});

describe("profileShortLabel", () => {
  const profiles: SandboxProfile[] = [
    {
      id: "coding",
      label: "Coding Sandbox",
      shortLabel: "Code",
      description: "",
      defaultModel: null,
      workspaceMode: "clone",
      defaultWorkspace: "repo",
      namePrefix: "code",
      syncGit: true,
      order: 1,
    },
    {
      id: "custom",
      label: "Custom Label",
      shortLabel: "",
      description: "",
      defaultModel: null,
      workspaceMode: "none",
      defaultWorkspace: "empty",
      namePrefix: "custom",
      syncGit: false,
      order: 2,
    },
  ];

  it("prefers profile metadata, then fallback map, then raw id", () => {
    expect(profileShortLabel("coding", profiles)).toBe("Code");
    expect(profileShortLabel("custom", profiles)).toBe("Custom Label");
    expect(profileShortLabel("research", profiles)).toBe("Research");
    expect(profileShortLabel("family")).toBe("Family");
    expect(profileShortLabel("unknown-kit", profiles)).toBe("unknown-kit");
    expect(profileShortLabel(null, profiles)).toBe("");
    expect(profileShortLabel(undefined, profiles)).toBe("");
  });
});
