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
export type RunStatus = "running" | "done" | "error" | "cancelled";

export interface ImageAttachment {
  url: string;
  mimeType: string;
  alt?: string;
  path?: string;
}

export interface ToolCallItem {
  id: string;
  name: string;
  args: unknown;
  output: string;
  status: "running" | "done" | "error";
  durationMs?: number;
  images?: ImageAttachment[];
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
  pi_session_id: string | null;
  context_usage: ContextUsage | null;
  created_at: number;
  updated_at: number;
}

export interface MessageRecord {
  id: number;
  sandbox_name: string;
  run_id: string | null;
  role: "user" | "assistant" | "system";
  agent: AgentType | null;
  model: string | null;
  content: string;
  thinking: string;
  tool_calls: ToolCallItem[];
  images: ImageAttachment[];
  status: MessageStatus;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export interface RunRecord {
  id: string;
  sandbox_name: string;
  agent: AgentType;
  model: string | null;
  prompt: string;
  assistant_message_id: number | null;
  status: RunStatus;
  exit_code: number | null;
  error: string | null;
  started_at: number;
  finished_at: number | null;
}

export interface LogEntry {
  id: number;
  sandbox_name: string;
  run_id: string | null;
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
