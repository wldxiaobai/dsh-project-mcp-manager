import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";

const read = async (path) =>
  (await readFile(new URL(`../${path}`, import.meta.url), "utf8")).replaceAll("\r\n", "\n");
const root = JSON.parse(await read("package.json"));
const ui = JSON.parse(await read("packages/ui/package.json"));
const index = await read("src/index.ts");
const registry = await read("src/registry.ts");
const status = await read("src/status.ts");
const uiClient = await read("packages/ui/src/client/index.ts");
const uiEntries = await read("packages/ui/src/client/entries-registry.ts");
const uiSettings = await read("packages/ui/src/client/entries-settings.ts");
const readme = await read("README.md");
const readmeZh = await read("docs/README.zh.md");

assert.equal(ui.version, root.version, "manager and UI stay version-locked");
assert.match(root.engines.dsh, /^\^0\.4\./, "manager targets the DSH 0.4 line");
assert.match(ui.engines.dsh, /^\^0\.4\./, "UI targets the DSH 0.4 line");
assert.match(root.dependencies["@deepseek-ai/dsh-mcp-client"], /^\^0\.4\./);
assert.match(root.dependencies["@deepseek-ai/dsh-subprocess"], /^0\.4\./);
assert.match(root.dependencies["@deepseek-ai/schemastery"], /^~3\.21\./);
assert.match(root.devDependencies["@deepseek-ai/cordis"], /^~4\.3\./);
assert.match(ui.dependencies["@deepseek-ai/dsh-native-command"], /^\^0\.4\./);
assert.ok(!ui.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-settings-plugins"), "removed slot owner must not be injected");
assert.ok(ui.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-sidebar"));
assert.ok(ui.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-layout"));
assert.ok(ui.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-settings"));

assert.match(index, /import \{ McpClientHost \} from "@deepseek-ai\/dsh-mcp-client"/);
assert.match(index, /new McpClientHost\(/);
assert.match(index, /createMcpHost:/);
assert.match(registry, /this\.mcpHost\.mount\(built\.config as any\)/);
assert.match(registry, /instance\.ready\.then\(/);
assert.doesNotMatch(registry, /ctx\.plugin\(mcpClient/);
assert.doesNotMatch(registry, /state\.fiber\b/);
assert.match(status, /toolsLayer\.getAll\(\)/, "0.3+ tool inspection uses getAll()");
assert.match(status, /toolsLayer\.schemas\(\)/, "0.2 fallback is retained");

assert.doesNotMatch(uiClient, /settings\.plugins\.tab/, "the removed 0.2 slot must not be registered");
assert.doesNotMatch(uiEntries, /settings\.plugins\.tab|settingsTab/, "entries metadata must not name the removed slot/tab");
assert.doesNotMatch(uiSettings, /settingsTab/, "entry flags must be sidebar + settingsSection only");

assert.match(readme, /0\.4\.0-rc\.1/);
assert.match(readmeZh, /0\.4\.0-rc\.1/);
await access(new URL("../docs/guide/settings-ui.md", import.meta.url));
await access(new URL("../docs/guide/settings-ui.zh.md", import.meta.url));
await access(new URL("../docs/design/adaptation-dsh-0.4.0-rc.1.md", import.meta.url));

console.log("PASS  DSH 0.4 port manifest, host, UI slot and changelog boundaries");
