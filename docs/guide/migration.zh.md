# DSH 0.3 / 0.4：官方 MCP 覆盖与迁移

[English](migration.md) | [中文 README](../README.zh.md) | 适配记录：[0.3](../design/adaptation-dsh-0.3.0-rc.1.md) · [0.4](../design/adaptation-dsh-0.4.0-rc.1.md)

**只给一个 profile 配几台固定服务器，可以跳过本插件。** 需要随仓库共享配置、按会话隔离工作区，或希望搜索时才启动本地进程，再考虑安装。下表针对 DSH 0.3 与 0.4 发行包——官方 `dsh-mcp-manager` 的能力面在两版之间没有变化；具体入口取决于 profile 装配，不能从 Web 组合推断所有 headless 环境。

| 需求 | 官方 DSH 0.3 / 0.4 | 本插件 |
|---|---|---|
| 声明与更新服务器 | Cordis patch、纯配置 bundle、`plugin_manager` 和 profile HMR | 监听[七层文件](layers.zh.md)，按原名、归一名和服务身份去重；`dsh-mcp` 管理文件 |
| 可视化与维护 | Web / Desktop 组合含 `dsh-mcp-manager`，官方管理器提供状态、探测、重启与账号授权 | 独立 `projectMcp` 服务与[管理页](settings-ui.zh.md)，只写受管 YAML；不接管官方列表、账号或状态 |
| 协议与恢复 | `dsh-mcp-client` 支持 stdio、Streamable HTTP、重连、instructions 和共享资源工具 | Eager 经隔离 `McpClientHost` 复用官方客户端；Lazy 只做工具调用，不提供资源、instructions 或后台重连。不支持独立旧式 SSE 端点 |
| 减少工具定义 | `toolLoading: on-demand` 先连接并列工具，提示词给目录，Agent 用 `mcp__<server>__load_tools` 加载工具 | `mode: lazy` 到该会话首次 `mcp_search` 才建连，再用 `mcp_describe` / `mcp_call`。两者不互转 |
| 认证与超时 | 官方提供凭据模板、OAuth 授权及启动和关闭预算 | 仅按[配置格式](format.zh.md)传字段；`${VAR}` 是环境插值，不是 `${credential:REF}`。不要依赖 `expandTemplates`、OAuth、`startupTimeoutMs`、`closeTimeoutMs`、`toolLoading` 或 `catalogDescriptionMaxLength` 透传 |
| 项目边界 | 提供作用域及工具限制；未见按仓库自动发现这三种文件的逻辑 | 从 `session.header.cwd` 定位项目，发现 `.dsh/mcp.yml`、`.dsh/mcp.json` 和只读 `.mcp.json`，按会话过滤，可选[工作区信任](trust.zh.md)和逐工具规则，估算上下文占用 |

## 从旧版升级或切换管理器

1. 核对宿主与版本线：DSH `0.4` 线（`^0.4.0-rc.1`）请使用 **v0.15.1** 起的版本（`@wldxiaobai` 作用域下的首个发布版）；DSH `0.3` 线（`^0.3.0-rc.1`）请留在 `support/0.3` 分支的 **v0.14.x**；DSH `0.2.2-rc.1` 起的 `0.2` 线请使用 `support/0.2` 分支与 **v0.13.x**（如 `v0.13.1`）。不要用版本豁免跨线混装，也不要单独选 UI bundle。
2. 继续用本插件无需转换 MCP 文件。主页和设置侧栏各保留一个入口；旧 `settingsTab` 不再生效，不会自动改写其它开关，也不保证清除旧键。若以前只开了标签页，请到「设置 → 通用 → MCP 管理页入口」恢复任一侧栏。
3. 与官方 `dsh-mcp-manager` 共存或切换时，先备份文件、记录作用域与认证方式，**先停旧行，再启新行**。本插件读取官方 `mcpManager.list()` 并在 `mcp-manager/status` 通知时检查名称变化；官方占名时，项目行自动加前缀改名，插件全局行跳过。七层服务身份去重不跨管理器，改名不防止同一服务启动两次。停用本插件的高优先级行后检查低层是否重新生效，尤其是 JSON `enabled:false` 不占名。
4. 转到官方时，只迁移适合整个 profile 的服务，重新配置凭据与权限，不要把项目限定的命令直接全局化。反向迁移时手动映射命令或地址；`dsh-mcp import` 只认 `mcpServers`，不是 Cordis patch 导入器。需要 OAuth 的服务宜留在官方。不要把密钥提交到仓库；加载不熟悉的仓库前先启用 `allowlist`（默认 `inherit` 不拦截）。
5. 用 `dsh-mcp status` 查看本插件诊断，再在目标会话验证工具调用，并从另一工作区确认隔离；状态摘要不是连通性测试。回退时先停新行，再恢复备份和原管理器。只关 UI 不会停止装载。
