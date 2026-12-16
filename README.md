# Evalwright Node.js SDK

Load a deployed prompt from [Evalwright](https://evalwright.com/) and fill in its variables on your server. The SDK returns text for your model. It makes no model calls and has no runtime dependencies.

## Install

<!-- #region install -->
Use Node.js 18 or later. The example below uses Node.js 20.6+ to load a `.env` file.

**Before the first npm release**, build the SDK from its public repository with Node.js 22 or 24 and npm 11. Run these commands next to your backend directory.

```sh
git clone https://github.com/Evalwright/evalwright-node.git
cd evalwright-node
npm ci
npm run build
npm pack --ignore-scripts
```

In your backend directory, install the archive. If your shell does not expand `*`, use the filename printed by `npm pack`.

```sh
npm install ../evalwright-node/evalwright-sdk-*.tgz
```

**After the npm release**, replace the steps above with this command in your backend.

```sh
npm install @evalwright/sdk
```
<!-- #endregion install -->

## Deploy a prompt

<!-- #region deploy -->
In [Evalwright](https://evalwright.com/), open a project and select **Prompts → New Prompt**. Name it `Support reply`, select **Create** and paste this text into the editor.

```text
Reply to {{name}} about {{topic}}.
```

1. Select **Save as new version**. In **History**, choose **Deploy to Development** for `v1`.
2. Copy **Prompt ID** beside the prompt name.
3. In the same project, open **API keys → New API key**. Enter a name, choose **Development** and select **Create**. Copy the key now. It is shown only once.
<!-- #endregion deploy -->

## Run the example

<!-- #region run -->
Create a `.env` file in your backend directory and replace both values. Keep the key on the server and add `.env` to `.gitignore`.

```dotenv
EVALWRIGHT_API_KEY=your_development_key
EVALWRIGHT_PROMPT_ID=your_prompt_id
```

Save this as `resolve.mjs` in the same directory.

```js
import { EvalwrightClient } from "@evalwright/sdk";

const client = new EvalwrightClient({ apiKey: process.env.EVALWRIGHT_API_KEY });
const id = process.env.EVALWRIGHT_PROMPT_ID;
if (!id) throw new Error("Set EVALWRIGHT_PROMPT_ID");

const { version, prompt } = await client.prompts.resolve(id, {
  vars: { name: "Ada", topic: "billing" },
});

console.log(version, prompt);
```

```sh
node --env-file=.env resolve.mjs
```

If your server already sets both variables, run `node resolve.mjs`. For a new prompt, expect this output.

```text
v1 Reply to Ada about billing.
```

Pass `prompt` to your model as the system message. Avoid logging real prompts in production.
<!-- #endregion run -->

## Next steps

- [Choose the right API key](https://evalwright.com/docs/api-keys) for each environment.
- [Configure caching and realtime updates](https://evalwright.com/docs/resolve#caching) for long-running services.
- [Troubleshoot errors](https://evalwright.com/docs/errors) or browse the [API reference](https://evalwright.com/docs/reference/).

[MIT license](./LICENSE)
