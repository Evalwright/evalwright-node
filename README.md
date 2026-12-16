# @evalwright/sdk

Official TypeScript SDK for [Evalwright](https://github.com/Evalwright/evalwright) — resolve versioned prompts via API key, zero runtime dependencies.

## What it does

You define a prompt in Evalwright, benchmark its versions, and deploy one to an environment of its project — every project starts with **development**, **staging** and **production**, and can add its own. From your backend, resolve it at runtime with an API key for one of those environments. Variables in the prompt body (`{{name}}`) are filled in your process from the `vars` you pass, and the **ready-to-run prompt text** is returned to you — the same text the version's benchmark ran.

The SDK resolves text locally after fetching the deployed templates. It makes no model call.
Run the result with your own provider.

## Install

Requires Node.js 18 or later with native `fetch`. Install the SDK in your backend.

```bash
npm install @evalwright/sdk
```

Use the final HTTPS API URL. The SDK rejects credentials, query strings and fragments in the URL and does not follow API redirects. Local development also supports HTTP on `localhost`, `127.0.0.1` or `[::1]`.

## Quick start

1. In **Prompts**, create a prompt with the text `Reply to {{name}} about {{topic}}.`
2. Choose **Save as new version**, then **Deploy to Development** in **History**.
   Copy **Prompt ID** into `EVALWRIGHT_PROMPT_ID`.
3. In **API keys**, create a **Development** key for the same project and store it as
   `EVALWRIGHT_API_KEY` on your server. It is shown only at creation.

With those environment variables set, save this as `resolve.mjs` and run
`node resolve.mjs`.

```js
import { EvalwrightClient } from "@evalwright/sdk";

const client = new EvalwrightClient({
  apiKey: process.env.EVALWRIGHT_API_KEY,
});

const id = process.env.EVALWRIGHT_PROMPT_ID;
if (!id) throw new Error("Set EVALWRIGHT_PROMPT_ID");

const { prompt, version } = await client.prompts.resolve(id, {
  vars: { name: "Ada", topic: "billing" },
});

console.log(version, prompt);
```

For a new prompt the output is `v1 Reply to Ada about billing.`
Pass the resolved text to your model as the system message.

Use `client.prompts` for both `resolve()` and `invalidate()`. The SDK exports
the `PromptsResource` type for annotations.
The client creates the resource and manages realtime updates.

`resolve()` returns:

| Field | Type | Description |
|---|---|---|
| `prompt` | `string` | Ready-to-run prompt text, as the version's benchmark ran it. A classic prompt has its values written in. A BRAID graph comes framed, with its values listed beside the flowchart rather than written into its labels. |
| `promptVersionId` | `string` | Id of the exact version that was resolved. |
| `version` | `string` | Label of the version deployed in the key's environment, e.g. `"v1"`. |

## Which prompt, which version

`resolve()` takes the prompt's **id**, not its name: the page of any of the prompt's versions in the app shows it at the top, beside the prompt's name, labelled **Prompt ID** with a copy button. A name — `"intent-classifier"` — fails with `404`.

You get the version deployed in your key's environment. A key belongs to one environment of one project; you pass the prompt id and nothing else:

```ts
await client.prompts.resolve(id, { vars: { name: "Ada", topic: "returns" } });
```

Deploying a version is therefore the one action that moves your callers, and rolling back means deploying the previous version again. A prompt with nothing deployed in the key's environment fails with `404`.

## Diagnostics

Quiet by default — a `resolve()` that works prints nothing. Raise the level, or hand it your own logger, and the SDK writes there instead of to the console:

```ts
const client = new EvalwrightClient({
  apiKey: process.env.EVALWRIGHT_API_KEY!,
  logging: { level: "debug", logger: myPinoInstance },
});
```

| Option | | |
|---|---|---|
| `level` | `"debug" \| "info" \| "warn" \| "error" \| "silent"` | Default `"warn"`. `"silent"` turns it off entirely. The SDK writes only `debug` and `warn` lines, so `"info"` shows the same as `"warn"` and `"error"` the same as `"silent"`. |
| `prefix` | `string` | Prepended to each line. Default `"[Evalwright]"`. |
| `logger` | `{ debug, warn }` | Only these two methods are required. Defaults to `console`. |

A refused call is logged at `warn` with its status and code, and still throws. If your logger throws, the SDK call still returns.

## Caching

The first `resolve()` fetches all deployed prompts in one request. By default, the SDK serves that snapshot for 30 seconds. After that it refreshes in the background until the snapshot is five minutes old, when the next call waits for a refresh. The API returns `304` if the ETag still matches.

During a temporary outage, cached prompts remain available. If a prompt is missing, `resolve()` reports the refresh error (such as `429` or `503`) throughout the retry window. The SDK waits for pending deployment checks before reporting a missing prompt with `404`. Reads retry after one TTL. On `429` and `503`, the SDK also honors `Retry-After` across deployment events, cold reads and manual invalidation. When present, `EvalwrightApiError.retryAt` gives the server’s earliest retry time in Unix milliseconds. For overlapping responses, the SDK waits until the latest retry time.

```ts
const client = new EvalwrightClient({ apiKey, cache: { ttlMs: 10_000 } });

client.prompts.invalidate(); // drop the cached environment now
```

A `401` or `403` from either SDK API endpoint clears the cache, stops realtime updates and cancels pending reads. This also applies when the refused request started before `invalidate()`. The next call fetches a new snapshot. A database cancellation also clears the cache.

Transient refresh failures keep the last copy available and log a warning. The cache lives in the process, so a cold serverless function starts empty.

Each request to the API gives up after 10 seconds with a `TimeoutError`; change it with `timeoutMs`. A refresh that times out is like any other failed one: the last copy keeps serving.

### Limits

Prompt reads are limited to 600 per minute per API key, shared by every process using the key. Realtime tokens are
limited to 20 per 15 minutes per API key, shared by every process using the key;
each process takes one at start and about one an hour after that. When a limit
is reached, the SDK waits for `Retry-After` and keeps serving its snapshot. See
the [resolve guide](https://evalwright.com/docs/resolve#limits) for sizing a
fleet.

### Realtime

Set `realtime: true` to refresh the cache on deployment. Realtime is off by default. Call `client.close()` on shutdown to release the connection.

Repeated disconnects increase the reconnect delay from one second to one minute. A longer `Retry-After` from the token or stream endpoint takes precedence. An invalid stream URL stops realtime updates. The normal cache TTL still applies.

```ts
const client = new EvalwrightClient({ apiKey, realtime: true });
process.on("SIGTERM", () => client.close());
```

## Variables

Variables are referenced in the prompt body as `{{name}}` placeholders. The SDK:

- Fills every `{{ref}}` from `vars` in your process, with the same rules the server uses. The values are never sent.
- Throws `EvalwrightClientError` naming every **missing** ref. A value given as `undefined` counts as missing.
- Throws `EvalwrightClientError` for a value that is not a string — `null`, a number, an object. Format them yourself.
- Silently ignores unknown caller-provided keys (OpenAI/Anthropic-style — unused fields don't error).

For a BRAID version the values are not written into the flowchart: a value carrying `]` would close the label it landed in and change the graph. They are listed beside it in `<value>` blocks; in a value containing `<value>` or `</value>`, that `<` is written as `&lt;` so it cannot end its block.

Bulk processing — concurrent calls for the same prompt share one fetch:

```ts
const resolved = await Promise.all(
  customers.map((c) =>
    client.prompts.resolve(WELCOME_EMAIL_ID, {
      vars: { name: c.name, plan: c.plan },
    }),
  ),
);
```

## Cancellation

Pass an `AbortSignal` to stop a call waiting. An already aborted signal starts no request. Once a fetch begins, it stays available to other callers in the same environment.

```ts
const controller = new AbortController();
const promise = client.prompts.resolve(SLOW_PROMPT_ID, {
  vars: {},
  signal: controller.signal,
});
setTimeout(() => controller.abort(), 5000);
```

## Errors

```ts
import { EvalwrightApiError, EvalwrightClientError } from "@evalwright/sdk";

try {
  await client.prompts.resolve(id, { vars: { name: "Ada", topic: "billing" } });
} catch (err) {
  if (err instanceof EvalwrightApiError) {
    console.error(err.status, err.code);
  } else if (err instanceof EvalwrightClientError) {
    console.error(err.message);
  }
  throw err;
}
```

A `401` means the API refused the key. For a `404`, check the prompt ID and
the deployment in the key's environment. See [Errors](https://evalwright.com/docs/errors)
for retry guidance.

## API keys

Create / list / revoke keys from the Evalwright dashboard at `/api-keys`. The token format is `plx_<id>_<secret>` and each key has:

- **Name** — UI label
- **Environment** — one environment of the project the key is created in. The key reads every prompt of that project deployed there, and nothing deployed anywhere else.

The plaintext key is shown **exactly once** at creation — Evalwright only stores its hash.

## License

MIT. See [LICENSE](./LICENSE) in this package.
