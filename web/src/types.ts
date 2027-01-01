export type AgentType = "pi" | "omp" | "agy";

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

export interface SandboxRecord {
  name: string;
  repo_path: string | null;
  repo_name: string | null;
  clone_mode: number;
  agent: AgentType;
  model: string | null;
  working_dir: string | null;
  pi_session_id: string | null;
  omp_session_id: string | null;
  agy_conversation_id: string | null;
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
