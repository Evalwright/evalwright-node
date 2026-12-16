export interface DeployedTemplate {
  promptId: string;
  template: string;
  version: string;
  promptVersionId: string;
}

export interface RealtimeGrant {
  streamUrl: string;
  idToken: string;
  expiresInSeconds: number;
}

/** What the SDK's `client.prompts.resolve()` returns. */
export interface PromptResolveResult {
  /** Rendered text for the system message. BRAID values appear beside the graph to preserve its structure. */
  prompt: string;
  /** ID of the resolved version for tracing requests. */
  promptVersionId: string;
  /** Label of the version deployed to the key's environment, e.g. `"v1"`. */
  version: string;
}
