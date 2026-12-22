/**
 * dsh-project-mcp-manager —— MCP 行运行时状态读取（工具计数与预算）。
 */
export const TOOL_BUDGET_WARN_ENV = "DSH_MCP_TOOL_BUDGET_WARN";
export const DEFAULT_TOOL_BUDGET_COUNT = 200;
export const DEFAULT_TOOL_BUDGET_BYTES = 256 * 1024;

/** `DSH_MCP_TOOL_BUDGET_WARN`：`工具数` 或 `工具数,字节数`；缺省 200 / 256KiB。 */
export function parseToolBudgetWarn(raw: string | undefined = process.env[TOOL_BUDGET_WARN_ENV]): { maxTools: number; maxBytes: number } {
  if (raw === undefined || raw.trim() === "") return { maxTools: DEFAULT_TOOL_BUDGET_COUNT, maxBytes: DEFAULT_TOOL_BUDGET_BYTES };
  const [countPart, bytesPart] = raw.split(",");
  const maxTools = Number.parseInt(countPart.trim(), 10);
  const maxBytes = bytesPart === undefined || bytesPart.trim() === "" ? DEFAULT_TOOL_BUDGET_BYTES : Number.parseInt(bytesPart.trim(), 10);
  return {
    maxTools: Number.isFinite(maxTools) && maxTools > 0 ? maxTools : DEFAULT_TOOL_BUDGET_COUNT,
    maxBytes: Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_TOOL_BUDGET_BYTES
  };
}

/** 工具层 schema 的 id 口径：官方 `ToolSchema` 只有 `name`；假 ctx 可能只有 `id`。deny 展开与预算统计共用。 */
export function schemaToolId(schema: any): string {
  if (typeof schema?.name === "string") return schema.name;
  if (typeof schema?.id === "string") return schema.id;
  return "";
}

/** 统计某 serverName 当前在全局工具层注册的工具数（前缀 mcp__<serverName>__）。 */
export function mcpToolCount(ctx: any, serverName: string): number {
  return mcpToolBudgetStats(ctx, serverName).tools;
}

/** A host tool observation that distinguishes "zero tools" from "cannot observe". */
export interface ToolFaceObservation {
  definitions: any[];
  observable: boolean;
  reason: "unavailable" | "code-mode" | null;
}

const RUN_CODE_TOOL_NAME = "run_code";

/**
 * Read the host tool face across 0.2 (`schemas`) and 0.3 (`getAll`).
 * In 0.3, `getAll()` lists the selected root's entries: a PTC root exposes only
 * the program entry, and an unloaded root throws. Neither means the mounted MCP
 * server lost its tools, so callers that drive health or budgets must branch on
 * `observable` instead of treating the list as authoritative.
 */
export function observeToolFace(ctx: any): ToolFaceObservation {
  const toolsLayer = ctx?.tools;
  if (toolsLayer === undefined) return { definitions: [], observable: false, reason: "unavailable" };
  try {
    if (typeof toolsLayer.getAll === "function") {
      const list = toolsLayer.getAll();
      if (!Array.isArray(list)) return { definitions: [], observable: false, reason: "unavailable" };
      if (list.some((definition) => definition?.name === RUN_CODE_TOOL_NAME)) {
        return { definitions: [], observable: false, reason: "code-mode" };
      }
      return { definitions: list, observable: true, reason: null };
    }
    if (typeof toolsLayer.schemas === "function") {
      const list = toolsLayer.schemas();
      if (!Array.isArray(list)) return { definitions: [], observable: false, reason: "unavailable" };
      return { definitions: list, observable: true, reason: null };
    }
  } catch {
    return { definitions: [], observable: false, reason: "unavailable" };
  }
  return { definitions: [], observable: false, reason: "unavailable" };
}

/** Read tool definitions for callers that only need the entries and tolerate an unobservable root. */
export function listedToolDefinitions(ctx: any): any[] {
  return observeToolFace(ctx).definitions;
}

/** 某生效名下已注册工具的数量与描述/schema 字节（只读，不裁剪）。 */
export function mcpToolBudgetStats(ctx: any, serverName: string): { tools: number; bytes: number; observable: boolean } {
  const prefix = `mcp__${serverName}__`;
  const face = observeToolFace(ctx);
  const schemas = face.definitions;
  let tools = 0;
  let bytes = 0;
  for (const schema of schemas) {
    const id = schemaToolId(schema);
    if (!id.startsWith(prefix)) continue;
    tools += 1;
    const desc = typeof schema?.description === "string" ? schema.description : "";
    const payload = schema?.parameters ?? schema?.inputSchema ?? schema;
    let extra = 0;
    try {
      extra = Buffer.byteLength(JSON.stringify(payload), "utf8");
    } catch {
      extra = 0;
    }
    bytes += Buffer.byteLength(id, "utf8") + Buffer.byteLength(desc, "utf8") + extra;
  }
  return { tools, bytes, observable: face.observable };
}
