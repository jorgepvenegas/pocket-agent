export type AgentType = "pi";
export type ProfileWorkspaceMode = "clone" | "readonly" | "mount" | "none";

export interface SandboxProfile {
  id: string;
  label: string;
  shortLabel: string;
  description: string;
  defaultModel: string | null;
  workspaceMode: ProfileWorkspaceMode;
  defaultWorkspace: "repo" | "empty";
  namePrefix: string;
  syncGit: boolean;
  order: number;
}

export type MessageStatus = "streaming" | "done" | "error" | "cancelled";

export interface ImageAttachment {
  url: string;
  mimeType: string;
  alt?: string;
  path?: string;
}

export interface ToolDiagnosticItem {
  severity: "info" | "warn" | "error";
  message: string;
  code?: string;
}

export type SessionKind = "user" | "subagent" | "worker";

export interface ToolCallItem {
  id: string;
  name: string;
  args: unknown;
  output: string;
  status: "running" | "done" | "error";
  slotStatus?: "pending" | "running" | "sleeping" | "waiting" | "done";
  durationMs?: number;
  details?: Record<string, unknown>;
  images?: ImageAttachment[];
  diagnostics?: ToolDiagnosticItem[];
}

export interface ContextUsage {
  usedTokens: number;
  contextWindow: number | null;
  availableTokens: number | null;
  percentUsed: number | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  streamingTokens: number;
  totalCostUsd: number;
  estimated: boolean;
  compacting: boolean;
  model: string | null;
  updatedAt: number;
}

export interface SandboxRecord {
  name: string;
  profile: string | null;
  repo_path: string | null;
  repo_name: string | null;
  clone_mode: number;
  agent: AgentType;
  model: string | null;
  working_dir: string | null;
  active_conversation_id: number | null;
  created_at: number;
  updated_at: number;
}

export interface SandboxSessionRecord {
  conversation_id: number;
  sandbox_name: string;
  title: string;
  parent_conversation_id: number | null;
  kind: SessionKind;
  archived: number;
  created_at: number;
  updated_at: number;
}

export interface SessionSummary {
  id: number;
  title: string;
  parentConversationId: number | null;
  kind: SessionKind;
  busy: boolean;
  model: string | null;
  thinkingLevel: string | null;
  lastPreview: string | null;
  createdAt: number;
  updatedAt: number;
  isActive: boolean;
}

export interface QueuedInputItem {
  id: number;
  mode: "steer" | "followUp";
  preview: string;
}

export interface RunFailureInfo {
  reason: string;
  detail?: string;
  canContinue: boolean;
}

export interface RetryStatusInfo {
  attempt: number;
  from: number;
  at: number;
  error: string;
}

export interface CompactionStatusInfo {
  trigger: string;
  blocking: boolean;
  attempt: number;
  retry?: {
    from: number;
    at: number;
    error: string;
  };
}

export interface ChatItem {
  id: string;
  entryId?: number;
  role: "user" | "assistant" | "system" | "compaction" | "reset";
  model: string | null;
  content: string;
  thinking: string;
  tool_calls: ToolCallItem[];
  images: ImageAttachment[];
  status: MessageStatus;
  error: string | null;
  stopReason?: string;
  compactionReason?: string;
  created_at: number;
  updated_at: number;
}

export interface DurableViewSnapshot {
  sessionId: number;
  busy: boolean;
  statusMessage: string | null;
  model: string | null;
  thinkingLevel: string | null;
  contextUsage: ContextUsage;
  totalCostUsd: number;
  queue: QueuedInputItem[];
  retry: RetryStatusInfo | null;
  compacting: boolean;
  compactions: CompactionStatusInfo[];
  compactionFailure: string | null;
  runFailure: RunFailureInfo | null;
  canContinue: boolean;
  hasEarlier: boolean;
  beforeEntryId: number | null;
  messages: ChatItem[];
}

export interface LogEntry {
  id: number;
  sandbox_name: string;
  stream: "stdout" | "stderr" | "system" | "cmd";
  line: string;
  created_at: number;
}

export interface SbxLiveInfo {
  name: string;
  id?: string;
  agent?: string;
  status: string;
  last_used_at?: string;
  created_at?: string;
  effective_working_dir?: string;
}

export interface SandboxSummary {
  name: string;
  profile: string | null;
  vmStatus: string;
  runStatus: "busy" | "idle" | "creating";
  agent: AgentType;
  model: string | null;
  repoName: string | null;
  repoPath: string | null;
  cloneMode: boolean;
  workingDir: string;
  activeSessionId: number | null;
  sessionCount: number;
  lastPreview: string | null;
  lastActivityAt: number;
  createdAt: number;
  managed: boolean;
}

export interface RepoInfo {
  name: string;
  path: string;
  branch: string | null;
}

export interface ProvidersStatus {
  deepseek: boolean;
  unsloth: boolean;
}

export interface PublishedPortInfo {
  sandboxPort: number;
  hostIp: string | null;
  hostPort: number | null;
  protocol: string;
  active: boolean;
  previewUrl: string;
}

export interface ListeningPortInfo {
  port: number;
  bindAddress: string;
  process: string | null;
  pid: number | null;
  previewUrl: string;
}

export interface SandboxPortsOverview {
  sandbox: string;
  vmStatus: string;
  keepaliveActive: boolean;
  listening: ListeningPortInfo[];
  published: PublishedPortInfo[];
}
