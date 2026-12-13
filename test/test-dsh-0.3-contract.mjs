import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";

const read = async (path) =>
  (await readFile(new URL(`../${path}`, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const root = JSON.parse(await read("package.json"));
const ui = JSON.parse(await read("packages/ui/package.json"));
const index = await read("src/index.ts");
const registry = await read("src/registry.ts");
const status = await read("src/status.ts");
const uiClient = await read("packages/ui/src/client/index.ts");
const uiEntries = await read("packages/ui/src/client/entries-registry.ts");
const uiSettings = await read("packages/ui/src/client/entries-settings.ts");
const changelog = await read("CHANGELOG.md");
const readme = await read("README.md");
const readmeZh = await read("docs/README.zh.md");

assert.equal(root.version, "0.13.0", "the compatibility branch must not bump the manager version");
assert.equal(ui.version, root.version, "manager and UI stay version-locked");
assert.match(root.engines.dsh, />=0\.3\.0-rc\.1 <0\.4\.0/, "manager targets the DSH 0.3 line");
assert.match(ui.engines.dsh, />=0\.3\.0-rc\.1 <0\.4\.0/, "UI targets the DSH 0.3 line");
assert.equal(root.dependencies["@deepseek-ai/dsh-mcp-client"], "0.3.0-rc.1");
assert.equal(root.dependencies["@deepseek-ai/dsh-subprocess"], "0.3.0-rc.1");
assert.equal(root.dependencies["@deepseek-ai/schemastery"], "~3.20.0");
assert.equal(ui.dependencies["@deepseek-ai/dsh-native-command"], "0.3.0-rc.1");
assert.ok(!ui.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-settings-plugins"), "removed slot owner must not be injected");
assert.ok(ui.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-sidebar"));
assert.ok(ui.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-layout"));
assert.ok(ui.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-settings"));

assert.match(index, /import \{ McpClientHost \} from "@deepseek-ai\/dsh-mcp-client"/);
assert.match(index, /new McpClientHost\(/);
assert.match(index, /mcpHost,\n/);
assert.match(registry, /this\.mcpHost\.mount\(built\.config as any\)/);
assert.match(registry, /instance\.ready\.then\(/);
assert.doesNotMatch(registry, /ctx\.plugin\(mcpClient/);
assert.doesNotMatch(registry, /state\.fiber\b/);
assert.match(status, /toolsLayer\.getAll\(\)/, "0.3 tool inspection uses getAll()");
assert.match(status, /toolsLayer\.schemas\(\)/, "0.2 fallback is retained");

assert.doesNotMatch(uiClient, /settings\.plugins\.tab/, "the removed 0.2 slot must not be registered");
assert.doesNotMatch(uiEntries, /settings\.plugins\.tab|settingsTab/, "entries metadata must not name the removed slot/tab");
assert.doesNotMatch(uiSettings, /settingsTab/, "entry flags must be sidebar + settingsSection only");

assert.match(changelog, /## \[Unreleased\][\s\S]*0\.3\.0-rc\.1/, "CHANGELOG needs an Unreleased 0.3 entry");
assert.match(readme, /0\.3\.0-rc\.1/);
assert.match(readmeZh, /0\.3\.0-rc\.1/);
await access(new URL("../docs/guide/settings-ui.md", import.meta.url));
await access(new URL("../docs/guide/settings-ui.zh.md", import.meta.url));

try {
  await access(new URL("../.git", import.meta.url));
  throw new Error(".git must not be copied into the isolated port");
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}

console.log("PASS  DSH 0.3 port manifest, host, UI slot and changelog boundaries");
