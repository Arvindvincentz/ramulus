export interface TextPrompt {
  sessionId: string;
  text: string;
  links: { uri: string; name: string }[];
  signal: AbortSignal;
}

/** Occupies the process's stdio until the ACP client disconnects. */
export declare function runTextAgent(options: {
  name: string;
  version: string;
  respond(prompt: TextPrompt): string | Promise<string>;
}): Promise<void>;
