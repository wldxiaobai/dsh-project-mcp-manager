# 适配记录：DSH 0.3（0.3.0-rc.1 – 0.3.0-rc.4）

[上次适配](adaptation-dsh-0.2.2-rc.1.md) · [官方 MCP 覆盖矩阵、适用场景与迁移](../guide/migration.zh.md)

本记录对照 `@deepseek-ai/dsh@0.3.0-rc.4`（当前安装版与 npm `latest`）及 PR #38 的 0.3.0-rc.1 适配方案完成核对。两包 `engines.dsh` 为 `^0.3.0-rc.1`（接受 `0.3.0-rc.1` 及后续 `0.3.x`，上限 `<0.4.0-0`）；运行时依赖中 `@deepseek-ai/dsh-mcp-client` 与 `@deepseek-ai/dsh-native-command` 为 `^0.3.0-rc.1`，lockfile 与精确对齐依赖 `@deepseek-ai/dsh-subprocess` 及 UI devDependencies 锁到 `0.3.0-rc.4`，`@deepseek-ai/cordis` 为 `~4.2.1`，`@deepseek-ai/schemastery` 为 `~3.20.1`。目标 DSH CLI 的 `engines.node` 为 `^24.22.3 || >=26.13.1`。

## 官方能力与边界

- `dsh-web-app` 的 `mcp-manager` 与 `ctx.mcpManager`、`ctx.mcpClientHost`：官方已在 0.3 中提供全局级 MCP 服务器管理（配置、凭据模板、OAuth、状态、探测、重启）。本项目不取代官方管理器，而是补充按仓库自动发现（`.dsh/mcp.yml` / `.dsh/mcp.json` / 只读 `.mcp.json`）、七层合并去重、按会话隔离、可选工作区信任门与延迟建连 Lazy。
- `McpClientHost` 隔离：在 Desktop / Web 组合里，官方 `McpServerManager` 已在根 context 提供 `mcpClientHost`。本插件为自身子实例在隔离的 `mountContext.isolate("mcpClientHost")` 上创建独立的 `McpClientHost`，既不与官方根服务冲突，又把子实例的 `tools.register` 纳入隔离的 `mountContext` 目录追踪。
- 工具注册根与跨工作区隔离：`ctx.tools.schemas()` 在 0.3 中已移除，`ctx.tools.getAll()` 只返回当前选定根的条目（PTC 根仅返回 `run_code`，未选根时抛出 `ToolRegistryUnavailableError`）。本插件一方面在 `src/status.ts` 用 `observeToolFace()` 将未选根和 PTC 视为不可观测、结合 `McpConnectionStatusHandle.current().toolCount` 驱动健康巡检与展示，另一方面在 `mountContext` 拦截自有 Eager/Lazy 的 `tools.register` 维护完整注册目录，确保 PTC 与未选根下跨工作区 `tools.restrict({ deny })`、逐工具开关和预算统计不退化。
- 官方名称同步：`src/host-names.ts` 同时汇总 `ctx.mcpManager.list()` 与静态 Cordis patch 的 `serverName`，并监听 `mcp-manager/status` 在占用名集变化时触发重对账。

## 升级指南核对摘要

按 `@deepseek-ai/dsh@0.3.0-rc.4` 的 `docs/upgrade-guide/README.md` 从 `v0.2.2-rc.1` 逐段核对到 `v0.3.0-rc.2`：

| 指南目录与变更 | 处理 |
|---|---|
| `v0.2.2-rc.2`: `client-module-metadata` | 浏览器构建改为经 `window.__ModuleLoader__.load({ meta: () => ({ stylesheets }) })` 交由 `ui-renderer` 管理样式，移除手插 `<style>` |
| `v0.2.2-rc.3`: `settings-section-plugins-page`、`working-directory-tool-removed` | 移除 `settings.plugins.tab`、`settingsTab` 配置键、相关 locale 键与 `@deepseek-ai/dsh-client-ui-settings-plugins` 依赖；清理文档中把 `working_directory` 当作现存工具的描述 |
| `v0.2.3-alpha.1`: `node-24-22-3` | 在适配文档与迁移说明中标注 DSH CLI 的 Node 引擎要求（`^24.22.3 || >=26.13.1`） |
| `v0.2.3-alpha.2`: `client-packages-dynamic-plugins`、`react-19-client-runtime`、`tool-registry-roots`、`general-settings-group-slots` | UI 客户端导入改为 `@deepseek-ai/dsh-client-ui-primitives/client` 与 `@deepseek-ai/dsh-client-ui-slots/client`；依赖升至 React 19（`react@^19.3.1`、`@types/react@~19.3.2`）；适配 `ctx.tools.getAll()` 与隔离注册目录；通用设置行 `settings.general.item` 继续受支持，保留不变 |
| `v0.2.3-alpha.3` / `v0.2.3-alpha.4` / `v0.3.0-alpha.1` / `v0.3.0-rc.1` / `v0.3.0-rc.2` | 确认 `ctx.emit` 错误隔离、`ctx.agents` 注册表、移除 `rewind`、CUA/Chat 预设变更对本插件无破坏性影响；同步多级子代理沿 `parentSession` 解析且不借用非 subagent/断链/循环的归属策略 |

## 验证范围

- `pnpm install --frozen-lockfile`、`pnpm peers check` 无 peer 冲突。
- `pnpm test` 全部 27 个测试脚本通过（含真 Cordis 4.2.1 下的 `McpClientHost` 隔离、`mcpManager` 占名联动、PTC/未选根追踪、多级子代理归属、`observeToolFace`、`test-dsh-0.3-contract` 与 UI 客户端接线）。
- `tsc` 核心声明生成及 UI host / client 类型检查全部零错误。
