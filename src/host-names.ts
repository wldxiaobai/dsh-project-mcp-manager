import { MCP_PLUGIN_NAME } from "./mcp-file.js";
import { byCodeUnit } from "./model.js";

/**
 * 宿主全局已占用的 MCP 服务器名：官方可选 `mcpManager` 管理的配置/注册/清理中名称，
 * 加上静态 Cordis patch 里未禁用的 `dsh-mcp-client` 行。
 */
export function hostServerNames(ctx: any): string[] {
  const names = new Set<string>();
  const add = (name: unknown) => {
    if (typeof name === "string" && name !== "") names.add(name);
  };
  try {
    const manager = typeof ctx?.get === "function" ? ctx.get("mcpManager") : ctx?.mcpManager;
    for (const entry of manager?.list?.() ?? []) add(entry?.name);
  } catch {
    // 宿主未提供官方 mcpManager 时忽略
  }
  try {
    const loader = typeof ctx?.get === "function" ? ctx.get("loader") : ctx?.loader;
    for (const entry of loader?.entries?.() ?? []) {
      const patches = entry?.config?.patches ?? entry?.options?.config?.patches;
      if (!Array.isArray(patches)) continue;
      for (const patch of patches) {
        if (!Array.isArray(patch?.insert)) continue;
        for (const row of patch.insert) {
          if (row?.name === MCP_PLUGIN_NAME && row.disabled !== true) add(row.config?.serverName);
        }
      }
    }
  } catch {
    // 宿主无 loader 或只读读取异常时忽略
  }
  return [...names].sort(byCodeUnit);
}
