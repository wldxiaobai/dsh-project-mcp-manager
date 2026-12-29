# 适配记录：DSH 0.4（0.4.0-rc.1）

[上次适配](adaptation-dsh-0.3.0-rc.1.md) · [官方 MCP 覆盖与迁移](../guide/migration.zh.md)

本记录对照 `@deepseek-ai/dsh@0.4.0-rc.1`（Desktop 当前安装版；相对 `0.3.0-rc.5`）完成核对，并记录本次适配的设计决策。两包 `engines.dsh` 为 `^0.4.0-rc.1`（接受 `0.4.0-rc.1` 及后续 `0.4.x`，上限 `<0.5.0-0`，**不再接受 0.3 宿主**）；运行时依赖 `@deepseek-ai/dsh-mcp-client` 与 UI 的 `@deepseek-ai/dsh-native-command` 为 `^0.4.0-rc.1`，lockfile 与精确对齐依赖 `@deepseek-ai/dsh-subprocess` 及 UI devDependencies 锁到 `0.4.0-rc.1`，`@deepseek-ai/cordis` 为 `~4.3.0`，`@deepseek-ai/schemastery` 为 `~3.21.0`，`@modelcontextprotocol/client` 仍为 `2.2.0`。目标 DSH CLI 的 `engines.node` 仍为 `^24.22.3 || >=26.13.1`。0.3 线由 `support/0.3` 分支（自 `dev@06c824d`，v0.14.1）继续服务。

## 官方能力与边界（0.4.0-rc.1 相对 0.3.0-rc.5）

- **依赖线**：cordis `~4.2.1 → ~4.3.0`、schemastery `~3.20.1 → ~3.21.0`、cordis-plugin-loader / include `~1.2.1 → ~1.3.0`、timer `~1.3.1 → ~1.4.0`；`dsh-mcp-client` 把 `dsh-subprocess` 列为 peer（`0.4.0-rc.1`）。`dsh-agent-tool-presentation`、`dsh-workflow-ptc`、ralph bundle 等包在 rc.1 已移除（0.3.0-rc.5 的 npm 清单仍带）。
- **`@deepseek-ai/dsh-mcp-client` 公共 API 逐字未变**：入口导出、`Config` / `StdioConfig` / `StreamableHttpConfig`、`McpClientHost`（`validate` / `mount` / `probe` / `authorization`、`McpServerInstance`）、`McpConnectionStatusHandle` 与 `connected.toolCount`、`createMcpToolDefinition` / `McpToolDefinitionOptions`、`publicToolName` 的 64 字符 / 12 位 hex 口径、`config.ts` 的 `ReconnectSchema`（`MAX_TIMER_DELAY_MS` 来自 `dsh-timeout`，仍为 `2147483647`）、`transport` 值域仍只有 `stdio | streamable-http`。serverName 预留仍按注册作用域（`scopeOf`）。
- **`@deepseek-ai/dsh-subprocess`**：`scrubbedParentEnv()` 签名与语义不变（去 `KEY|PASSWORD|SECRET|TOKEN` 与 `DSH_*`，叠加代理环境）。**`@deepseek-ai/dsh-native-command`**：`openNativeTextFile` 仍在。
- **事件面全部健在、签名一致**：`agent/created`（serial，`{ agent, source, signal? }`）、`agent/disposed`、`session/created` / `session/disposed` / `session/event`、`tools/change`、`tools/pre-execute`（waterfall）、`system-prompt/assemble`（waterfall，`AssembleContext { session, scope, signal }`）、`mcp-manager/status`（`ctx.parallel(name, status)`）。官方 `mcpManager.list()` 仍返回 `{ name, configured, status, authorization? }`。
- **`tools.restrict()` 与 0.3.0-rc.5 逐字相同**：只校验 `allow` 里的未知名，`deny` 接受任意名、未注册名被静默忽略；非 `agent.ctx` 作用域、空过滤或点名 `run_code` 才抛错（见决策 D4）。
- **`dsh-token-meter`** 估算常量（4 字符/token、块 +4、角色 +4、`estimateToolsTokens = ceil(JSON.stringify(tools).length / 4) + 4`）与 `src/context-cost.ts` 的镜像一致。
- **UI 半区**：`sidebar.panellist`、`settings.section` / `settings.section.icon`、`settings.general.item`、`plugins.bundle.config`、`main` 槽位都在；`configForms`、`layout.selectPanel`、`connection.fetch.register({ path, methods, requestBody, fetch })` 在；`@deepseek-ai/dsh-client-ui-primitives/client` 用到的 18 个组件导出全在。
- **工作区模型（`v0.4.0-alpha.1`）**：`workspace` 存储域升到 v3，工作区拥有带序目录列表的 environment（`{ kind: 'dir', path }`），`defaultEnvironmentId` 指向主目录，新会话从主目录起始；`attachSession` 不再比对会话 cwd。`dsh-session-environment` 在一轮第一步写 `environment/change { id }`，为其它目录授予 `workspace-write` 并在系统提示词里列一行 `Other directories of this session: [...]`。**宿主自己的 skills 与 `AGENTS.md` 只沿会话 cwd → 最近 `.git` 这一条链读取，不读其它目录**（其 README「Known Limitations」明文）。

## 升级指南核对摘要

按 `@deepseek-ai/dsh@0.4.0-rc.1` 的 `docs/upgrade-guide/README.md` 从 `v0.3.0-rc.3` 逐段核对到 `v0.4.0-alpha.3`（0.3.0-rc.5 的 npm 清单仍带 `dsh-agent-tool-presentation`、workflow / ralph 包，说明 `v0.3.0-rc.3/`、`v0.3.0-rc.4/` 两节描述的移除在 rc.5 之后才落地）：

| 指南目录与变更 | 处理 |
|---|---|
| `v0.3.0-rc.3`：exec-host 系列、`session/page` 移除、workflow / Ralph 移除 | 未使用，无影响 |
| `v0.3.0-rc.4`：agent 工厂 `start`、`agent/request-finish`、compaction、credentials 启动必需、CUA、forge worktree、`/client/directories` 移除、持久化删除成员、SSH 超时、subagent 结果、`tool-registry-selector`（移除 `dsh-agent-tool-presentation`） | 均未使用；工具根观测早已把未选根与 PTC 视为不可观测，无需改 |
| `v0.4.0-alpha.1`：`agentCarrier → scopeTarget`、辅助模型、compaction 压力阈值、**cordis 关联服务键 `.` → `:`**、**cordis 监听器选项改 `EventOptions`**、`JobRegistry.detach`、文档预览、pi-ai 目录、subagent 父选项、**workspace 拥有 environment / follow 流携带 environments / 按 id 标识工作区** | 两条 cordis 断裂未命中（源码无 `ctx.on(..., true/false)`；插件用 `ctx.inject(["connection"])` 与属性访问，正是指南写明不变的写法）；插件不读宿主 workspace 注册表，「工作区」由 `session.header.cwd → findProjectRoot` 推导，不构成断裂，语义影响记为决策 D1 |
| `v0.4.0-alpha.2`：`agentLoop.create → agents.create`、`client-commands` 先于 `ui-commands`、滚动标记、**`timer → std:timer`**、CUA helper、**Workspace Files 改 `WorkspaceLocation`**、Forge、输入触发、PTC 运行时、会话搜索、fork、团队模式、正文宽度、`workspace/session-stop` 改列表 | 全部用全局 `setTimeout` / `setInterval`，无 `ctx.timer`；无 Web 组合、不用 `commandUi`；不调用 `workspaceFiles.*`，`openConfigFile` 走 `openNativeTextFile`；不监听 `session-stop` |
| `v0.4.0-alpha.3`：LLM 类型映射迁到 `dsh-llm/types` | 插件无 `declare module '@deepseek-ai/dsh-llm'`（唯一的模块增强是 `src/service.ts` 对 `@deepseek-ai/cordis` 的 `projectMcp`） |

## 设计决策

### D1 · 沿用宿主对 `.dsh/` 的读取行为（单链，不聚合 environment 其它目录）

- **背景**：DSH 0.4 的工作区可含多个目录，`dsh-session-environment` 把它们以写权限 + 一行上下文的形式交给会话；但宿主自己的 skills 发现（`dsh-skill-filesystem/src/discover.ts`：`projectCwd` 向上找最近 `.git`，只扫那一个根的 `.dsh/skills` 与 `.agents/skills`）和 `AGENTS.md` 发现（`dsh-agent-instructions`：`ancestorChain(projectRoot, cwd)` + 工具触达的子目录 + 用户层）都只沿会话 cwd 这一条链。
- **选项**：A. 沿用宿主规则，`.dsh/mcp.yml` / `.dsh/mcp.json` 继续只从 `findProjectRoot(session.header.cwd)` 读取；B. 对跟随某 environment 的会话聚合其它目录的 `.dsh/mcp.yml`；C. B 加显式开关。
- **决定**：**A**。
- **理由**：(1) 与宿主对 `.dsh/skills`、`AGENTS.md` 的处理一致，用户只需记住一条规则；(2) 项目层文件是可执行代码载体（stdio 行会在宿主进程 spawn），扩大发现范围就是扩大信任边界，而 environment 的其它目录并不经 `projectTrust` 信任门中「当前工作区」的路径；(3) 管理页「当前工作区」= 会话 cwd 推导的项目根，语义保持稳定；(4) 对照：Cursor / Grok Build 的多根工作区会扫所有根的 rules / skills（globs 按根隔离），但其多根 MCP 聚合自 2026‑08 起回归为已知 bug、官方无 ETA——「按根隔离」是用户依赖的安全边界，DSH 选择的单链模型更保守、更可预测。
- **后果**：一个宿主工作区（多目录 environment）会对应插件里的多个「工作区」，各自按会话 cwd 出现；在目录 A 起步的会话看不到目录 B 的 `.dsh/mcp.yml`，要看到就把会话工作目录切进 B（`workspace-root/change`）。本插件对此**不改代码**，只把语义写进 `how-it-works` 与 `settings-ui` 指南；UI 的「工作区」文案不改（D5）。
- **重新评估条件**：宿主日后若让 skills / `AGENTS.md` 跟随 environment，再评估 B，且优先做成显式开关而非默认行为。

### D2 · `engines.dsh` 仅 0.4 线

`^0.4.0-rc.1`（上限 `<0.5.0-0`），不跨 0.3 / 0.4：依赖已钉到 `0.4.0-rc.1`，`dsh-mcp-client` 的 peer 在 0.3 宿主上会错位；延续「一个插件版本服务一条 dsh 线」的惯例，0.3 宿主上以 `incompatible-version` 拒载，用户留在 `support/0.3` 的 v0.14.x。CI 兼容检查脚本参数改为 `0.4`。

### D3 · 版本号 0.15.0 与 `support/0.3`

换宿主线按惯例升 minor（对照 0.3 线用 0.14.0），两包同步；`support/0.3` 自 `dev@06c824d`（v0.14.1）切出，承接 0.3 线的维护。

### D4 · 修正 `tools.restrict` 对 `deny` 未知名的描述（非 0.4 变更）

核对时发现 AGENTS.md 与 `src/registry.ts` 的「tools.restrict 对 unknown names 报错」在 0.3.0-rc.5 就已不成立。改写为：`deny` 接受任意名、未注册名被静默忽略，只有非 `agent.ctx` 作用域、空过滤或点名 `run_code` 才抛错；展开为已注册工具名仍必要（否则 deny 不命中），fail-closed 兜底由真实抛错路径触发。独立 commit，不改逻辑。

### D5 · UI「工作区」文案不改

界面上的「当前工作区」继续指会话 cwd 推导的项目根；不改 locale 与组件，避免为宿主的内部模型变化引入 UI 回归。语义在 `settings-ui` 指南说明。

## 验证范围

- `pnpm install`（lockfile 更新到 0.4.0-rc.1，34 个包替换）与 `node .github/scripts/check-dsh-compat.mjs 0.4` 通过：依赖声明、lockfile 与包版本均在 0.4 线，`dsh-subprocess` 与官方 client 的 peer 一致，`@modelcontextprotocol/client` 2.2.0 与官方 client 依赖一致；`pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 与 lockfile 实际解析的 `@deepseek-ai/*` 集合一致。
- `pnpm test` 全部 27 个测试脚本通过（含真 Cordis 4.3.0 下的 `McpClientHost` 隔离、`mcpManager` 占名联动、PTC / 未选根追踪、`test-dsh-0.4-contract` 与 UI 客户端接线）。
- `tsc` 核心声明生成及 UI host / client 类型检查全部零错误。

## 适配后重构（PR #41，2026-12-28）

release 提交（`4b5b780`，2026-12-27）之后、`v0.15.0` 打 tag 之前，`refactor/dsh-0.4-apis`（PR #41）把上文核对过的官方 API 真正用进代码，并一并纳入 v0.15.0。对外服务面、配置格式、信任门与会话隔离不变；管理页有一处可见变化（第四条）。CHANGELOG 记在 `[0.15.0]`，发布说明见 [v0.15.0](../releases/v0.15.0.md)。

- **挂载走官方校验器**：`toOfficialConfig()` 改为返回官方 `ConfigInput`，只投影插件支持的字段；`closeTimeoutMs` / `expandTemplates` / `toolLoading` / `catalogDescriptionMaxLength` 等运行时默认值不再由插件镜像，交给 `McpClientHost.validate()` 补齐后再 `mount()`。被官方校验器拒绝的行以 `config-invalid` 跳过，诊断只记 `MCP 客户端配置校验失败：<生效名>`——传输字段此时已展开，校验器原文可能含明文凭据，不回显；`mount()` 本身抛错才记 `plugin-throw`。`ProjectServerState.instance` / `status` 改用官方 `McpServerInstance` / `McpConnectionStatusHandle` 类型。
- **工具面观测只剩 `getAll()`**：`readToolDefinitions()` / `observeToolFace()` 统一只读 `tools.getAll()`，删掉 0.2 的 `schemas()` 回退（`engines.dsh` 已是 0.4 线）；`CODE_MODE_TOOL_NAME` / `isCodeModeTools()` 移到 `src/status.ts`，`context-cost.ts` 再导出。
- **结果占用直接复用官方计价器**：`estimateMessageTokens` / `estimateContentTokens` 改为调用 `@deepseek-ai/dsh-token-meter/estimate` 的 `estimateMessage` / `estimateContent` / `ROLE_OVERHEAD`，不再手写镜像上文「官方能力与边界」里的常量；`@deepseek-ai/dsh-token-meter@0.4.0-rc.1` 成为精确运行时依赖，`pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 同步。非标准消息仍按逐块宽容口径回退；定义口径不变。
- **管理页占用标签跟随浏览器会话**（唯一的行为修复）：DSH 0.4 的 `sessions.list()` 只枚举在线会话，「当前选中」属于各浏览器，原先按 `list().current` 冷启动对齐焦点的逻辑不再成立。UI 经全局 `useSessions` 取 `retainedBy.mainView` 的会话并以 `?sessionId=` 传给 state 路由，切换会话只重读、不改 SSE 与表单草稿；registry 删除 `hostFocusSealed` / `userChoseFocus` / `alignForegroundToHost` / `hostCurrentSessionId`，占用签名按会话去重（`contextUsageSignatures`），`contextCost(id)` / `resultCost(id)` 指定 id 不在线时保持零值而不再回退。工作区、信任与写入目标仍由宿主决定。指南 `how-it-works` / `service` / `settings-ui` 已同步。

测试随重构更新：`test-lazy-naming` 把官方 `Config` 一并传给 `ctx.plugin`，对拍 MCP 工具名时由它补全关闭超时；registry / UI 用例改为断言按会话签名与 `?sessionId=` 接线。
