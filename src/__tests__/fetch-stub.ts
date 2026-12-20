import type { DeployedTemplate } from "../contracts.js";
import { EvalwrightClient } from "../index.js";

export const installFetch = (impl: typeof fetch) => {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  return () => {
    globalThis.fetch = original;
  };
};

export const templateResponse = (template: string | DeployedTemplate["template"], version = "v1", promptId = "p") =>
  environmentResponse([{ promptId, template: typeof template === "string" ? [template] : template, version, promptVersionId: `ver-${version}` }]);

export const environmentResponse = (
  prompts: DeployedTemplate[],
  etag = '"etag-1"',
) =>
  new Response(JSON.stringify({ environment: "production", prompts }), {
    status: 200,
    headers: { "Content-Type": "application/json", ETag: etag },
  });

export const recordingFetch = (respond: (url: string) => Response) => {
  const requests: Request[] = [];
  const restore = installFetch(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    requests.push(request);
    return respond(request.url);
  });
  return { requests, restore };
};

export const client = (extra: Partial<ConstructorParameters<typeof EvalwrightClient>[0]> = {}) =>
  new EvalwrightClient({ apiKey: "plx_secret", baseUrl: "https://api.example.com", ...extra });
