import type { SandboxProfile } from "@shared/types.ts";

export interface ProfileFallbackMeta {
  shortLabel: string;
  hint: string;
  subtitle: string;
}

export const PROFILE_META_FALLBACK: Record<string, ProfileFallbackMeta> = {
  coding: {
    shortLabel: "Coding",
    hint: "Send a prompt below — runs continue even if you lock your phone.",
    subtitle: "Code, tests & PRs",
  },
  research: {
    shortLabel: "Research",
    hint: "Ask a question to investigate, compare sources, analyze data, or generate charts.",
    subtitle: "Web, data & charts",
  },
  family: {
    shortLabel: "Family",
    hint: "Ask about meal plans, grocery lists, trips, shopping comparisons, school help, or attach a photo.",
    subtitle: "Meals, trips & lists",
  },
};

export function profileShortLabel(
  id: string | null | undefined,
  profiles?: readonly SandboxProfile[]
): string {
  if (!id) return "";
  const match = profiles?.find((p) => p.id === id);
  if (match) return match.shortLabel || match.label;
  return PROFILE_META_FALLBACK[id]?.shortLabel || id;
}

export function relativeTime(ts: number | null | undefined): string {
  if (!ts) return "";
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 10) return "now";
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

export function formatTokensCompact(n: unknown): string {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return "0";
  if (num < 1000) return String(Math.round(num));
  if (num < 999_500) {
    const k = num / 1000;
    return `${k.toFixed(1).replace(/\.0$/, "")}K`;
  }
  const m = num / 1_000_000;
  const str = m >= 10 ? m.toFixed(1) : m.toFixed(2);
  return `${str.replace(/\.?0+$/, "")}M`;
}

export function formatTokensFull(n: unknown): string {
  const num = Number(n);
  if (!Number.isFinite(num) || num < 0) return "0";
  return Math.round(num).toLocaleString();
}

export function formatCostUsd(cost: unknown): string {
  const num = Number(cost);
  if (!Number.isFinite(num) || num <= 0) return "";
  if (num < 0.0001) return "<$0.0001";
  if (num < 0.01) return `$${num.toFixed(4)}`;
  if (num < 1) return `$${num.toFixed(3)}`;
  return `$${num.toFixed(2)}`;
}

export function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function summarizeToolArgs(name: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const rec = args as Record<string, unknown>;

  if (name === "subagent") {
    if (typeof rec.title === "string" && rec.title) return rec.title;
    if (typeof rec.task === "string" && rec.task) return rec.task;
    return "";
  }

  if (name === "thread") {
    const parts: string[] = [];
    if (typeof rec.action === "string") parts.push(rec.action);
    if (typeof rec.name === "string" && rec.name) parts.push(rec.name);
    else if (Array.isArray(rec.names) && rec.names.length) {
      parts.push(rec.names.map((item) => String(item)).join(", "));
    } else if (typeof rec.conversationId === "number") {
      parts.push(`#${rec.conversationId}`);
    }
    if (typeof rec.title === "string" && rec.title) parts.push(rec.title);
    else if (typeof rec.task === "string" && rec.task) parts.push(rec.task);
    else if (typeof rec.message === "string" && rec.message) parts.push(rec.message);
    return parts.join(" · ");
  }

  if (typeof rec.command === "string") return rec.command;
  if (typeof rec.path === "string") return rec.path;
  if (typeof rec.query === "string") return rec.query;
  if (typeof rec.url === "string") return rec.url;

  const keys = Object.keys(rec);
  if (!keys.length) return "";
  const first = rec[keys[0]];
  return typeof first === "string" ? first : JSON.stringify(rec).slice(0, 80);
}

export function generateRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
