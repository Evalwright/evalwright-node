import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "evalwright-sdk-check-"));
// Even during a publish dry run, pack and install real files in the temporary directory.
const npm = (cwd, args) => execFileSync("npm", [...args, "--ignore-scripts", "--no-dry-run"], {
  cwd,
  encoding: "utf8",
  env: { ...process.env, npm_config_cache: join(dir, "npm-cache"), npm_config_update_notifier: "false" },
});

const usage = `
import { EvalwrightClient, EvalwrightApiError, EvalwrightClientError, type PromptResolveResult, type PromptsResource } from "@evalwright/sdk";
const client = new EvalwrightClient({
  apiKey: "plx_test",
  baseUrl: "https://example.invalid",
  logging: { logger: { debug() {}, warn() {} } },
});
const prompts: PromptsResource = client.prompts;
if ("revalidate" in prompts || "requestRealtimeGrant" in prompts) throw new Error("Internal API exposed");
const operations: Record<keyof PromptsResource, unknown> = { resolve: prompts.resolve, invalidate: prompts.invalidate };
if (Object.values(operations).some(op => typeof op !== "function")) throw new Error("Missing prompt operations");
async function verifyResolution() {
  const esm = await import("@evalwright/sdk");
  if (esm.EvalwrightApiError !== EvalwrightApiError || esm.EvalwrightClientError !== EvalwrightClientError ||
      esm.EvalwrightClient !== EvalwrightClient) throw new Error("ESM and CommonJS load different SDK classes");
  globalThis.fetch = async () => Response.json({
    environment: "production",
    prompts: [{ promptId: "p", template: ["Hello ", { name: "name" }], version: "v1", promptVersionId: "v" }],
  });
  const result: PromptResolveResult = await prompts.resolve("p", { vars: { name: "Ada" } });
  if (result.prompt !== "Hello Ada" || result.version !== "v1" || result.promptVersionId !== "v") {
    throw new Error("SDK resolution contract changed");
  }
  prompts.invalidate();
}
void verifyResolution().finally(() => client.close());
`;

try {
  const [archive] = JSON.parse(npm(root, ["pack", "--json", "--pack-destination", dir]));
  writeFileSync(join(dir, "package.json"), '{"private":true}');
  npm(dir, ["install", "--offline", "--no-fund", "--no-audit", join(dir, archive.filename)]);
  const installed = join(dir, "node_modules/@evalwright/sdk");
  const read = (path) => readFileSync(join(installed, path), "utf8");
  const manifest = JSON.parse(read("package.json"));
  assert.deepEqual(manifest.dependencies ?? {}, {});
  assert.equal(manifest.license, "MIT");
  const readme = read("README.md");
  assert.match(readme, /^npm install @evalwright\/sdk$/m);
  assert.doesNotMatch(readme, /once published|preview build|(?:before|after) the (?:first )?npm release|git clone|npm pack\b|\.tgz\b/i);
  assert.doesNotMatch(readme, /packages\/sdk|pnpm --filter|EVALWRIGHT_BASE_URL/);
  assert(!manifest.keywords.includes("plexus"), "Remove obsolete keywords");
  assert.deepEqual(archive.files.map(({ path }) => path).sort(), [
    "LICENSE", "README.md", "dist/index.cjs", "dist/index.d.cts", "index.d.ts", "index.js", "package.json",
  ]);
  assert.match(read("LICENSE"), /Permission is hereby granted/);
  for (const file of ["index.js", "dist/index.cjs"]) {
    const code = read(file);
    assert.doesNotMatch(code, /sourceMappingURL|@evalwright\/shared-types|composeSolverPrompt|flowchart|BRAID|benchmark/i);
    const shared = [...code.matchAll(/^\/\/ \.\.\/shared-types\/dist\/([\w-]+)\.js$/gm)].map(m => m[1]);
    for (const name of shared) assert.equal(name, "template-render", "Unexpected shared module");
    // esbuild's module markers and CommonJS note are the only line comments allowed in the published code.
    const comment = code.match(/^\s*\/\/(?! (?:src|\.\.\/shared-types\/dist)\/[\w-]+\.[jt]s$| Annotate the CommonJS export names for ESM import in node:$).*$/m);
    assert(!comment, `${file} publishes an internal comment: ${comment?.[0].trim()}`);
  }
  for (const file of ["index.d.ts", "dist/index.d.cts"]) {
    assert.doesNotMatch(read(file), /@internal|requestRealtimeGrant|revalidate|RealtimeGrant|EnvironmentCache|DeployedPrompt|DeployedTemplate|CachedPrompts|@evalwright\/shared-types/);
  }

  // Exercise the exact example included in the tarball against a synthetic deployment.
  const [template, expected] = [...readme.matchAll(/^```text\r?\n([\s\S]*?)\r?\n```/gm)].map(m => m[1]);
  const example = readme.match(/^```js\r?\n([\s\S]*?)\r?\n```/m)?.[1];
  assert(template && expected && example, "Include the template, JavaScript example and output in README");
  assert.equal(template, "Reply to {{name}} about {{topic}}.");
  writeFileSync(join(dir, "resolve.mjs"), example);
  writeFileSync(join(dir, "mock.mjs"), `
    globalThis.fetch = async (url, init) => {
      if (url !== "https://api.evalwright.com/v1/prompts?format=parts-v1" || init.headers.Authorization !== "Bearer plx_test") {
        throw new Error("Unexpected quick start request");
      }
      return Response.json({
        environment: "development",
        prompts: [{ promptId: "p", template: ["Reply to ", { name: "name" }, " about ", { name: "topic" }, "."], version: "v1", promptVersionId: "v" }],
      });
    };
  `);
  const output = execFileSync(process.execPath, ["--import", "./mock.mjs", "resolve.mjs"], {
    cwd: dir, encoding: "utf8", env: { EVALWRIGHT_API_KEY: "plx_test", EVALWRIGHT_PROMPT_ID: "p" },
  });
  assert.equal(output.trimEnd(), expected, "Quick start output differs from README");

  // Exercise both conditional exports with the shared declarations.
  writeFileSync(join(dir, "use.cts"), usage);
  writeFileSync(join(dir, "use.mts"), usage + `
    // @ts-expect-error The ESM entry has named exports only.
    import sdk from "@evalwright/sdk";
  `);
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [
    tsc, "--strict", "--module", "NodeNext", "--target", "ES2022", "use.mts", "use.cts",
  ], { cwd: dir, stdio: "inherit" });
  for (const file of ["use.mjs", "use.cjs"]) {
    const flags = process.features.require_module ? ["--no-experimental-require-module"] : [];
    execFileSync(process.execPath, ["--unhandled-rejections=strict", ...flags, file], { cwd: dir, stdio: "inherit" });
  }
  // The ESM entry lists each export by hand, because `export *` from CommonJS also exposes
  // `module.exports` on newer Node. Both entries must still expose the same names.
  const exportedNames = (args, script) => execFileSync(process.execPath, [...args, "-e", script], { cwd: dir, encoding: "utf8" });
  const cjsNames = exportedNames([], 'console.log(Object.keys(require("@evalwright/sdk")).sort().join())');
  const esmNames = exportedNames(["--input-type=module"], 'console.log(Object.keys(await import("@evalwright/sdk")).sort().join())');
  assert.equal(esmNames, cjsNames, "The ESM and CommonJS entries export different names");
  console.log(`${archive.filename}: ESM, CommonJS, TypeScript and package contents OK`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
