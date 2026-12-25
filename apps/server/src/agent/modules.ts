// Stub owned by the agent team, already started by the runner process (runner/agent.ts): replace the
// body with the agent's modules (processes, log files, DogStatsD, integration checks...) and keep the
// export names. Modules must never throw out of start() or stop(); log failures with ctx.log instead.

export interface AgentContext {
  /** The Opsvorn server URL, without a trailing slash. */
  baseUrl: string;
  /** Authorization (runner token) and content-type headers for requests to the server. */
  headers: Record<string, string>;
  hostName: string;
  /** Host tags from OPSVORN_HOST_TAGS (key → value). */
  tags: Record<string, string>;
  version: string;
  log: (message: string) => void;
}

export interface AgentModules {
  stop(): Promise<void>;
}

export function startAgentModules(_ctx: AgentContext): AgentModules {
  return { stop: async () => undefined };
}
