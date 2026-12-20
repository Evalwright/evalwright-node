export type TemplatePart = string | { name: string; escape?: "value" };
export type PreparedTemplate = TemplatePart[] | { error: string };

export interface DeployedTemplate<T = PreparedTemplate> {
  promptId: string;
  template: T;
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
  /** Rendered text for the system message. */
  prompt: string;
  /** ID of the resolved version for tracing requests. */
  promptVersionId: string;
  /** Label of the version deployed to the key's environment, e.g. `"v1"`. */
  version: string;
}
