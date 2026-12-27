# DSH 0.3 / 0.4: official MCP coverage and migration

[中文](migration.zh.md) | [README](../../README.md) | Adaptation records (Chinese): [0.3](../design/adaptation-dsh-0.3.0-rc.1.md) · [0.4](../design/adaptation-dsh-0.4.0-rc.1.md)

**Skip this plugin for a fixed set of profile-wide servers.** Consider it for shared repository config, per-session workspace isolation, or starting a local process only when searched. This comparison covers DSH 0.3 and 0.4 packages — the official `dsh-mcp-manager` surface is unchanged between them; a headless profile need not include the Web composition.

| Need | Official DSH 0.3 / 0.4 | This plugin |
|---|---|---|
| Declare and update servers | Cordis patches, configuration-only bundles, `plugin_manager` and profile HMR | Watches [seven file layers](layers.md), resolves conflicts by exact name, normalized name and service identity; `dsh-mcp` manages files |
| UI and operations | Web and Desktop include `dsh-mcp-manager` with status, probe, restart and OAuth authorization | Independent `projectMcp` service and [manager page](settings-ui.md); writes managed YAML only, does not take over official inventory, accounts or status |
| Protocol and recovery | `dsh-mcp-client` supports stdio, Streamable HTTP, reconnect, instructions and shared resource tools | Eager uses the official client through an isolated `McpClientHost`. Lazy supports tools only, without resources, instructions or background reconnect. No legacy standalone SSE endpoints |
| Reduce tool definitions | `toolLoading: on-demand` connects and lists tools first; a prompt catalog lets each agent use `mcp__<server>__load_tools` | `mode: lazy` connects on that session's first `mcp_search`, then uses `mcp_describe` / `mcp_call`. No translation between modes |
| Authentication and timeouts | Credential templates, OAuth authorization and startup/close budgets | Only [documented fields](format.md) apply. `${VAR}` is environment expansion, not `${credential:REF}`. Do not rely on forwarding `expandTemplates`, OAuth, `startupTimeoutMs`, `closeTimeoutMs`, `toolLoading` or `catalogDescriptionMaxLength` |
| Project boundaries | Scopes and tool restrictions; no automatic repository discovery of these three files | Uses `session.header.cwd` to discover `.dsh/mcp.yml`, `.dsh/mcp.json` and read-only `.mcp.json`; filters by session, supports [workspace trust](trust.md), tool rules and context estimates |

## Upgrade or switch managers

1. Check host and release line. For the DSH `0.4` line (`^0.4.0-rc.1`), use **v0.15.0** and later. For the DSH `0.3` line (`^0.3.0-rc.1`), stay on the `support/0.3` branch (**v0.14.x**). For the DSH `0.2` line from `0.2.2-rc.1`, stay on the `support/0.2` branch (**v0.13.x**, e.g. `v0.13.1`). Do not mix lines through a version exemption or select the UI bundle separately.
2. Keeping this plugin requires no MCP file conversion. The main and Settings sidebars remain. The old `settingsTab` is ignored, not remapped or guaranteed to be deleted. If the tab was your only entry, restore a sidebar under **Settings → General → MCP management page entries**.
3. To coexist with or switch to/from `dsh-mcp-manager`, back up files and record scope and authentication. **Disable the old row before enabling its replacement.** The plugin reads `mcpManager.list()` and checks for name changes on `mcp-manager/status`. Names held by DSH cause project rows to be renamed and plugin-global rows to be skipped. Identity deduplication does not span managers; renaming cannot prevent duplicate processes. Check for lower layers becoming active again, especially as JSON `enabled:false` does not reserve a name.
4. Move only profile-safe servers to DSH and configure credentials and permissions again. Do not silently broaden a project command's scope. In reverse, map commands or URLs manually: `dsh-mcp import` expects `mcpServers`, not a Cordis patch export. Keep OAuth servers with DSH. Keep secrets out of repositories and set `allowlist` before loading unfamiliar workspaces (`inherit` is the permissive default).
5. Read this plugin's diagnostics with `dsh-mcp status`, then check a tool call in the intended session and isolation in another workspace. Status is not a connection test. To roll back, disable the replacement before restoring the backup and original manager. Hiding the UI alone does not stop loading.
