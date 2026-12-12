export type ConnectionOptions = { baseUrl: string } & (
  | { token: string; agentToken?: never }
  | { agentToken: string; token?: never }
);

export interface Snapshot {
  seq: number;
  host: { id: string; name: string; version: string; dataEpoch?: string | undefined };
  projects: { id: string; name: string; personal: boolean }[];
  workspaces: { id: string; projectId: string; name: string; path: string; branch: string | null }[];
  agents: { id: string; workspaceId: string; title: string; executor: string; state: string }[];
}

export interface Receipt {
  commandId: string;
  status: "accepted" | "rejected";
  result: Record<string, string> | null;
  error: { code: string; message: string } | null;
  at: number;
}

export interface RamulusClient {
  snapshot(signal?: AbortSignal): Promise<Snapshot>;
  /** The latest 20 turns and their visible user and Agent messages. */
  conversation(
    agentId: string,
    signal?: AbortSignal,
  ): Promise<{
    hasMore: boolean;
    turns: { id: string; status: string }[];
    messages: {
      id: string;
      turnId: string;
      kind: "user_message" | "agent_message";
      text: string;
      streaming: boolean;
    }[];
  }>;
  /** Resume after the last durable cursor on the same Host and data epoch. */
  events(since: number, signal: AbortSignal): AsyncGenerator<{ seq: number; type: string }>;
  createProject(name: string, commandId?: string): Promise<Receipt>;
  /** Passing null or omitting projectId creates a project for the folder. */
  addWorkspace(
    input: { path: string; name?: string | null; projectId?: string | null },
    commandId?: string,
  ): Promise<Receipt>;
  /** Queue a text prompt on an existing Agent. Acceptance does not imply turn completion. */
  send(agentId: string, text: string, commandId?: string): Promise<Receipt>;
  receipt(commandId: string, signal?: AbortSignal): Promise<Receipt | null>;
}

export declare function connect(options: ConnectionOptions): RamulusClient;
export declare function newCommandId(): string;
export declare class HostRequestError extends Error {
  readonly status: number;
  readonly code: string;
}
export declare class CommandOutcomeUnknownError extends Error {
  readonly commandId: string;
}
export declare class HostProtocolDecodeError extends Error {
  readonly scope: string;
}
export declare class HostEventDecodeError extends Error {}
