# 代码审查：PR #38（DSH 0.3 兼容适配）

[← 返回 README](../README.zh.md) ｜ 相关：[记录索引](../records.zh.md) · [DSH 0.3 适配记录](../design/adaptation-dsh-0.3.0-rc.1.md)

**审查日期**：2026-12-23 ｜ **分支**：`pr-38`（原始 HEAD `68afb03`，2 个 commit：`e91c764`、`68afb03`）
**基线**：`dev`（merge-base `69adf1d`）｜ **参考宿主**：本机桌面端与 npm `latest`（`@deepseek-ai/dsh@0.3.0-rc.4`、`@deepseek-ai/cordis@4.2.1`）

---

## 1. 结论

PR #38 方向正确，成功把 Eager 装载从 DSH 0.2 的 `ctx.plugin(mcpClient, config)` 迁到 0.3 的 `McpClientHost`，补了 `observeToolFace()`（`getAll()` + `schemas()` 回退）和 `McpConnectionStatusHandle.current().toolCount`，并移除了已退役的 `settings.plugins.tab` 与 `@deepseek-ai/dsh-client-ui-settings-plugins`。

但在真实仓库与 DSH 0.3.0-rc.4 运行时核对中发现 **3 项 P0/P1 阻塞项**与 **5 项 P2 完善项**，已全部在 `pr-38` 分支上补齐并通过完整构建与 27 套回归测试。

---

## 2. 发现与修复清单

### P0（阻塞测试 / 跨工作区隔离安全漏洞）

1. **`test/test-dsh-0.3-contract.mjs` 硬断言 `.git` 不存在**：原始测试 L51-L56 检查 `../.git` 必须为 `ENOENT`（作者在无 `.git` 的隔离复制目录里跑的），在任何真实 git checkout 和 CI 上必然失败；同时硬锁 `root.version === "0.13.0"` 与 `CHANGELOG.md` 的 `[Unreleased]` 段，升版即红。**修复**：移除 `.git` 断言，将版本与依赖契约放宽为面向 0.3 线的稳定断言。
2. **PTC 根或未选根下跨工作区工具隔离退化**：PR #38 的 `registeredToolIds()` 仅读 `listedToolDefinitions(this.ctx)`；在 DSH 0.3 的 PTC 根下 `ctx.tools.getAll()` 只返回 `run_code`（`observeToolFace()` 返回空数组），未选根时抛错，导致 `expandToToolNames`、`toolFilterDeniesForSession`、`applyFailClosedRestriction` 和 `toolStates()` 全部拿不到已注册的 `mcp__*` 工具名，跨工作区 `tools.restrict({ deny })` 失效。同时 `68afb03` 直接复用 Desktop 的根 `ctx.get("mcpClientHost")` 会让子实例挂在官方 `McpServerManager` 的 fiber 之下而不是本插件的隔离 `mountContext` 之下。**修复**：在 `ProjectMcpRegistry` 内通过 `ctx.isolate("tools")` 创建 `mountContext` 追踪所有本插件 Eager/Lazy 的 `tools.register`，并在 `mountContext.isolate("mcpClientHost")` 上构造独立 `McpClientHost`，既不与 Desktop/Web 根 `mcpClientHost` 冲突，又能保证 PTC/未选根下的完整隔离、工具预算与逐工具开关；补充真 Cordis 4.2.1 集成测试。

### P1（宿主协同与安全边界）

3. **未识别官方 `@deepseek-ai/dsh-mcp-manager` 占用的服务器名**：DSH 0.3 Web/Desktop 默认挂载 `ctx.mcpManager`，其管理的服务器不在 loader 静态 `patches` 中。**修复**：新增 `src/host-names.ts` 汇总 `ctx.mcpManager.list()` 与静态 patch 的名称，并在 `src/index.ts` 监听 `mcp-manager/status` 仅在占名集合变化时触发重对账。
4. **多级子代理与不明项目归属边界**：`resolveProject` 原本调用已不再可靠的 `isOwnedBy` 并在断链时兜底回退到 `process.cwd()`，可能把宿主进程 cwd 的项目工具暴露给孤儿或环状子代理。**修复**：仅对 `origin === "subagent"` 沿 `parentSession` 链向上查找（防循环），普通 fork 不沿此链继承，断链或循环直接拒绝项目工具。

### P2（DSH 0.3.0-rc.4 依赖、UI 迁移与文档一致性）

5. **依赖与 `engines.dsh` 对齐 `0.3.0-rc.4` 与 `^0.3.0-rc.1`**：按仓库约定将两包 `engines.dsh` 统一为 `^0.3.0-rc.1`；运行时 `@deepseek-ai/dsh-mcp-client` / `@deepseek-ai/dsh-native-command` 用 `^0.3.0-rc.1`（lockfile 对齐 `0.3.0-rc.4`），`@deepseek-ai/dsh-subprocess` 与 UI devDependencies 对齐 `0.3.0-rc.4`，`@deepseek-ai/cordis` 为 `~4.2.1`，`@deepseek-ai/schemastery` 为 `~3.20.1`，清理 `pnpm-workspace.yaml` 残留的 `0.2.2-rc.1` 排除项，`pnpm peers check` 零告警。
6. **UI 浏览器包补齐 0.3 迁移**：`packages/ui/build-client.mjs` 改为经 `meta: () => ({ stylesheets })` 交由 `ui-renderer` 管理样式（遵循 `v0.2.2-rc.2/client-module-metadata`），移除手插 `<style>`；导入路径切换为 `@deepseek-ai/dsh-client-ui-primitives/client`（遵循 `v0.2.3-alpha.2/client-packages-dynamic-plugins`）；清理 `locales.ts` 残留的 `tab` 与 `entriesSettingsTab` 死键以及 `packages/ui/package.json` / `packages/ui/README.md` 与源码注释里的「三入口」表述。
7. **提示词过滤与代码模式首轮检测**：`filterMcpPrompt` 改为按 `section.name.split(":")[1]` 匹配，兼容官方 `mcp:<server>:tools` 段；`isCodeModeAgent` 同步检查 scoped `tools.getAll(agent)` 中的 `run_code`，在首次模型请求前即识别 PTC；`schemasForAgent` 优先经 `agentTools(agent)` 读取。
8. **文档与致谢补齐**：新增中英双版迁移指南 `docs/guide/migration.md` / `.zh.md` 与适配记录 `docs/design/adaptation-dsh-0.3.0-rc.1.md`，移除文档中把已删除的 `working_directory` 当作现存工具的表述，并在两版 README 致谢区补充 `@m0nstrum`（PR #36、PR #38）。
