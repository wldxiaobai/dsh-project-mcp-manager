/**
 * dsh-project-mcp-manager —— 独立项目级 MCP 自动加载插件（宿主半区，无 UI）。
 *
 * 用法：在项目根创建 <projectRoot>/.dsh/mcp.yml（原生受管块，格式与
 * profile cordis.patch.yml 一致）或 .dsh/mcp.json（JSON 方言），在该项目
 * 开启 dsh 会话时自动装载其中的 MCP 服务器（经 @deepseek-ai/dsh-mcp-client），
 * 文件改动经 watch 热重载。
 *
 * 装载模型见 README 与 docs/guide/layers.md；查询面见 docs/guide/service.md；
 * 运行时行为见 registry.ts 的类注释。
 */
import { Context } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import { McpClientHost } from "@deepseek-ai/dsh-mcp-client";
import { hostServerNames } from "./host-names.js";
import { PROFILE_ENV } from "./dsh-paths.js";
import { ProjectMcpRegistry, profileNameFromConfigPath } from "./registry.js";
import { bindProjectMcpService, PROJECT_MCP_SERVICE } from "./service.js";
import { resolveProjectTrustMode, type ProjectTrustMode } from "./trust.js";

export { bindProjectMcpService, PROJECT_MCP_SERVICE, PROJECT_MCP_UPDATED_EVENT, type ProjectMcpService } from "./service.js";
export type { FiberPhaseView, McpAddDraft, McpServerRuntimeView, McpWriteTarget, ProjectFileState, ProjectServerPhase, ProjectServerState, ProjectTrustState } from "./registry.js";
export type { McpLoadingMode, McpScopeInfo, McpServerView, McpTransport, ReconnectConfig, ToolFilter } from "./model.js";
export { projectKeyOf, serviceIdentityKeyOf } from "./model.js";
export type { PatchRow } from "./mcp-file.js";
export type { McpRowSource } from "./json-file.js";
export type { ContextCostLevel, McpContextCost, McpResultCost, McpResultServerCost, McpServerContextCost } from "./context-cost.js";
export {
  CODE_MODE_TOOL_NAME,
  CONTEXT_COST_ALERT_TOKENS,
  CONTEXT_COST_WARN_TOKENS,
  contextCostLevel,
  contextCostSignature,
  estimateContentTokens,
  estimateMessageTokens,
  estimateSchemaTokens,
  isCodeModeTools,
  mcpContextCost,
  mcpResultCost,
  mcpServerOfTool,
  resultCostSignature
} from "./context-cost.js";

export const name = "dsh-project-mcp-manager";
/** agents 为硬依赖：宿主启动早期插件行先于 agents 服务装载时，等待其就绪后再 apply，
 *  保证构造时的 liveAgents 补扫能看到已恢复/已存在的会话。 */
export const inject = ["tools", "agents"];

/** 显式指定 profile 名的环境变量（实现在 dsh-paths.ts，registry 的校验共用）。 */
export { PROFILE_ENV } from "./dsh-paths.js";
/** 覆盖项目层信任模式的环境变量（headless/CI；优先于插件 Config）。 */
export { PROJECT_TRUST_ENV } from "./trust.js";
export type { ProjectTrustMode } from "./trust.js";

/**
 * 插件配置（宿主 Loader 按此校验 bundle 行的 `config`）。
 *
 * `projectTrust` 缺省 `inherit`：与旧行为一致，总是读取项目层三个文件。
 * `allowlist` 时只读取 `$DSH_HOME/mcp-trust.json` 里记录的 workspace；未信任的
 * workspace 连配置文件都不读——`stdio` 行是可执行代码载体，这一步必须在读取前
 * 挡住，而不是读取后再决定装不装。环境变量 `DSH_MCP_PROJECT_TRUST` 优先于此值。
 */
export const Config = Schema.object({
  projectTrust: Schema.union(["inherit", "allowlist"]).default("inherit")
});

export interface PluginConfig {
  projectTrust?: ProjectTrustMode;
}

export function apply(ctx: Context, config: PluginConfig = {}) {
  // 本插件为自有子实例构造独立的隔离宿主：既不与 Desktop/Web 的官方
  // McpServerManager 争抢根级 `mcpClientHost` 服务，又能把 `tools.register`
  // 纳入本插件的工具目录追踪（PTC / 未选根下仍能完整展开跨工作区 deny）。
  const registry = new ProjectMcpRegistry(ctx as any, {
    createMcpHost: (hostCtx) => new McpClientHost(hostCtx as any),
    projectTrust: resolveProjectTrustMode(config.projectTrust),
    globalNames: async () => hostServerNames(ctx),
    /** 当前 profile 名：`DSH_MCP_PROFILE` 优先；否则从 loader 根 include 的
     *  config.path（`<dshHome>/profiles/<name>/cordis.yml`）解析，再退回
     *  `ctx.baseUrl`（同目录）。解析不出返回 undefined → 不读 profile 用户层。 */
    liveWatchMs: 2000,
    activeProfile: async () => {
      const override = process.env[PROFILE_ENV];
      if (typeof override === "string" && override !== "") return override;
      try {
        const loader = typeof ctx.get === "function" ? ctx.get("loader") as any : (ctx as any).loader;
        if (loader !== undefined && typeof loader.entries === "function") {
          for (const entry of loader.entries()) {
            const resolved = profileNameFromConfigPath(entry?.config?.path ?? entry?.options?.config?.path);
            if (resolved !== undefined) return resolved;
          }
        }
      } catch {
        // 落到 baseUrl 兜底
      }
      return profileNameFromConfigPath((ctx as any).baseUrl);
    }
  });

  // 官方 mcpManager 状态事件很频繁，仅在名称集合真正变化时触发重对账。
  let previousHostNames = JSON.stringify(hostServerNames(ctx));
  (ctx as any).on("mcp-manager/status", () => {
    const current = JSON.stringify(hostServerNames(ctx));
    if (current === previousHostNames) return;
    previousHostNames = current;
    void registry.reconcileNow().catch(() => ctx.logger.warn("官方 MCP 名称变化后重新对账失败"));
  }, { global: true });

  // 查询面经 cordis 服务暴露；registry 的装载/清理由其自身在构造时经
  // ctx.on / ctx.effect 注册，provide 同时钉住引用（fiber 卸载时注销服务）。
  ctx.provide(PROJECT_MCP_SERVICE, bindProjectMcpService(registry));
}
