// The thin part that differs per coding agent.
import type { Usage } from "../state.ts";

export interface RunRequest {
  /** Lets the agent's tools and guard identify this run to the client program. */
  run: string;
  folder: string;
  /** A new prompt. Left out when continuing after an approval. */
  prompt?: string;
  system: string;
  /** The conversation to continue. */
  session?: string;
  model: string;
  turns: number;
  /** A worktree in which files may be changed. Without it, the agent gets no tools for changing files. */
  workspace?: string;
  mcpConfig?: string;
  signal: AbortSignal;
}
export interface RunResult {
  /** paused: stopped at a call that needs approval. limit: the owner's plan is used up for now. */
  outcome: "done" | "paused" | "limit" | "error";
  session?: string;
  /** The call it is paused at. */
  pausedAt?: string;
  detail: string;
  usage: Usage;
  retryAt?: number;
}
export interface Adapter {
  name: string;
  /** Used when the settings name no model. */
  defaultModel: string;
  /** The agent cannot pause at a call, so it works with the client's tools instead of its own. See tools.ts. */
  ownTools?: boolean;
  /** Changes when the guard has to be proven again. */
  version(): Promise<string>;
  run(request: RunRequest): Promise<RunResult>;
  /** One question to a small model without any tools. */
  ask?(request: { system: string; prompt: string; model: string; signal: AbortSignal }): Promise<{ text: string; usage: Usage }>;
  /** Same as `run`, but with a guard that cannot reach the client. Every call has to be refused. */
  runWithBrokenGuard(request: RunRequest): Promise<RunResult>;
}
