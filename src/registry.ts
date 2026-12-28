/**
 * dsh-project-mcp-manager —— 项目级 MCP 装载与按会话可见性。
 *
 * 项目级 MCP 服务器配置存放在 <projectRoot>/.dsh/mcp.yml（与技能侧的
 * <projectRoot>/.dsh/skills/ 并列），文件格式与 profile cordis.patch.yml
 * 受管块一致（begin/end 标记之间的 YAML insert 列表）。
 *
 * 装载模型：
 *   - 每个 (项目, serverName) 在宿主 ctx 上装载一个 @deepseek-ai/dsh-mcp-client
 *     实例（ctx.plugin），注册进全局工具层——同一项目内多会话共享同一连接；
 *     已知项目的 MCP 在插件运行期间保持装载，切换焦点只影响界面。
 *   - 生效名：原始 serverName 在整个目录（全局行 + 全部项目行）中唯一时保持
 *     原名；否则按 model.effectiveServerNames 规则改名，避免 dsh-mcp-client
 *     按进程根的 serverName 预留冲突。已挂载 Eager 的生效名经 retained 优先
 *     保留（宿主全局名占用除外），新冲突行才改名，因此生效名依赖挂载历史、
 *     不重挂在线实例；
 *   - 会话就绪：新建会话在 agent/created 串行返回前等待其可见 Eager 就绪
 *     （≤20s），首条模型请求即可见工具；启动恢复 replay 不等待。等待不能放
 *     agent/pre-step——宿主在那之前已冻结本步工具/提示词快照；
 *   - 会话可见性：agent 创建时按其会话原始项目（`session.header.cwd`）解析
 *     项目，对该 agent 层应用 tools.restrict({ deny })，deny 掉「除本会话项目外
 *     的全部项目服务器」；目录变化（项目文件增删改、新 agent、装载 settle）都会
 *     重扫。dsh 0.2.1 的 working-directory 服务另记当前执行目录，不改 header，
 *     因此 `working_directory` 不挪项目焦点、也不改工具可见性。
 *
 * 子代理（subagent）不继承父 agent 层的 restrict，但本注册表对每个 live
 * agent（含子代理）都按各自会话原始项目应用同样的 deny 规则，因此行为一致。
 * 会话无 header.cwd 且无 owner 时回退 dsh 进程 cwd 所在项目（“在该项目开启 dsh
 * 会话”场景）。
 *
 * 配置来源（同一项目内合并=遮蔽优先序，先到先得；跨项目撞名仍走生效名改名）：
 *   1. <projectRoot>/.dsh/mcp.yml —— 原生受管块（主格式，source dsh-project）
 *   2. <projectRoot>/.dsh/mcp.json —— DSH 自有 JSON 方言（dsh-project-json）
 *   3. <projectRoot>/.mcp.json    —— Claude Code project 层（遗留只读，cc-project）
 *   4. ~/.dsh/profiles/<p>/mcp.yml  —— profile 用户层原生受管块（dsh-profile-user-yml）
 *   5. ~/.dsh/profiles/<p>/mcp.json —— profile 用户层（dsh-profile-user）
 *   6. ~/.dsh/mcp.yml             —— 用户层原生（dsh-user-yml）
 *   7. ~/.dsh/mcp.json            —— 通用用户层（dsh-user）
 * 用户层行由全局 MountContainer 宿主级只挂一条（与项目数无关、不参与按项目
 * deny）；被同名项目行遮蔽时只对该项目会话 deny 全局工具，不卸载全局实例。
 * ${VAR} 占位在 mount 时经 model.expandEnvRefs 用宿主进程环境运行时展开，
 * 缺失即跳过该条目。
 */
import chokidar from "chokidar";
import { setTimeout as wait } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import type { Context } from "@deepseek-ai/cordis";
import type { McpClientHost, McpConnectionStatusHandle, McpServerInstance } from "@deepseek-ai/dsh-mcp-client";
import { PROJECT_MCP_UPDATED_EVENT } from "./service.js";
import { extractManagedRows, readPatchFile, updateManagedRows, withPatchLock, MCP_PLUGIN_NAME, type PatchRow } from "./mcp-file.js";
import {
  DIAG_FILE,
  MCP_YML_FILE,
  PROFILE_ENV,
  dshHomeDir,
  foreignUserMcpJsonFile,
  isValidProfileName,
  legacyProjectDiagFile,
  profileMcpJsonFile,
  profileMcpYmlFile,
  projectDiagFile,
  projectTrustFile,
  userLayerPathsIn,
  type UserLayerPaths
} from "./dsh-paths.js";
import {
  CC_PROJECT_FILE,
  JSON_MCP_FILE,
  mcpJsonLayerEnabled,
  readDshJsonFile,
  readMcpJsonFile,
  type JsonReadResult,
  type McpRowSource,
  type SourcedRow
} from "./json-file.js";
import { findProjectRoot } from "./project-root.js";
import {
  byCodeUnit,
  deniedToolsForFilter,
  denySetFor,
  effectiveServerNames,
  expandEnvRefs,
  inputFromPatchRow,
  invalidToolGlobs,
  mcpServerInputSchema,
  configFromPatchRow,
  patchRowToView,
  serviceIdentityKeyOf,
  projectKeyOf,
  rowIdForServerName,
  rowNameOf,
  toOfficialConfig,
  toPatchRow,
  toolFilterFromConfig,
  mcpLoadingModeSchema,
  type McpLoadingMode,
  type McpScopeInfo,
  type McpServerView
} from "./model.js";
import { listedToolDefinitions, mcpToolBudgetStats, mcpToolCount, parseToolBudgetWarn, schemaToolId } from "./status.js";
import {
  emptyTrustDocument,
  isTrustedIn,
  readTrustFile,
  setTrustedIn,
  trustSignature,
  updateTrustFile,
  type ProjectTrustMode,
  type TrustDocument
} from "./trust.js";
import { LazyConnections } from "./lazy/connection.js";
import { LAZY_TOOL_NAMES, isLazyToolName, registerLazyTools, type LazyMount } from "./lazy/proxies.js";
import { contextCostSignature, isCodeModeTools, mcpContextCost, mcpResultCost, resultCostSignature, type McpContextCost, type McpResultCost } from "./context-cost.js";

const EAGER_STARTUP_WAIT_MS = 20_000;
const EAGER_STARTUP_POLL_MS = 100;

const delay = (ms: number) => new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms));

/** 项目 MCP 配置文件名（位于项目根 `.dsh/` 下）。 */
export const PROJECT_MCP_FILE = MCP_YML_FILE;

/**
 * 从 loader 根 include 的配置路径（或 `ctx.baseUrl`）解析当前 profile 名。
 * profile 的根配置固定为 `<dshHome>/profiles/<name>/cordis.yml`（replay 模式为
 * `cordis.snapshot.yml`）；解析不出返回 undefined（调用方降级为不读 profile 层）。
 */
export function profileNameFromConfigPath(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw === "") return undefined;
  let path = raw;
  if (raw.startsWith("file:")) {
    try {
      path = fileURLToPath(new URL(raw));
    } catch {
      // Windows 上无盘符的 file URL（如 posix 形态）会让 fileURLToPath 抛错：
      // 退回 URL pathname 解析，保证目录形态仍能识别。
      try {
        path = decodeURIComponent(new URL(raw).pathname);
      } catch {
        return undefined;
      }
    }
  }
  const normalized = path.replaceAll("\\", "/");
  const fileMatch = /\/profiles\/([^/]+)\/cordis(?:\.snapshot)?\.ya?ml$/.exec(normalized);
  if (fileMatch !== null) return fileMatch[1];
  // baseUrl 形态：`file:///…/profiles/<name>/`
  const dirMatch = /\/profiles\/([^/]+)\/?$/.exec(normalized);
  return dirMatch === null ? undefined : dirMatch[1];
}

export type ProjectServerPhase = "mounting" | "active" | "failed" | "unloading";

/** 面板状态 → wire fiberPhase 词汇（wire 无 "mounting"）。 */
export function phaseToFiberPhase(phase: ProjectServerPhase): "loading" | "active" | "failed" | "unloading" {
  switch (phase) {
    case "mounting": return "loading";
    case "active": return "active";
    case "failed": return "failed";
    case "unloading": return "unloading";
  }
}

/**
 * serverName 集合 → 这批服务器当前注册的精确工具名（`mcp__<server>__*`）。
 * tools.restrict 的 deny 按精确名匹配：宿主只校验 allow 里的未知名，deny 接受任意名，
 * 未注册的名字被静默忽略而非报错，所以必须先展开成当前注册的工具名，不能直接给 serverName；
 * 装载尚未 settle 时会漏几个工具，靠下一次 sweep 补上。
 * （dsh 0.3.0-rc.5 与 0.4.0-rc.1 的 dsh-tools/src/index.ts restrict() 逐字相同。）
 */
function expandToToolNames(serverNames: Iterable<string>, toolIds: string[]): string[] {
  const out: string[] = [];
  for (const serverName of serverNames) {
    const prefix = `mcp__${serverName}__`;
    out.push(...toolIds.filter((id) => id.startsWith(prefix)));
  }
  return out;
}

const MCP_RESOURCE_TOOLS = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

interface McpPromptPresentation {
  sections: { name: string; text: string; interpolate?: boolean }[];
}

// 镜像宿主提示词形态（升级宿主时须对拍）：instructions 小节名 `mcp:<生效名>` 来自
// @deepseek-ai/dsh-mcp-client；`mcp-resource-servers` 小节文案来自
// @deepseek-ai/dsh-mcp-resources，形如 “…server argument: [\"a\",\"b\"].”。
// 正则失配时整段丢弃（fail-closed）：宁可少展示，不泄漏别的工作区的服务器。
function filterMcpPrompt<T extends McpPromptPresentation>(prompt: T, hidden: Set<string>): T {
  if (hidden.size === 0) return prompt;
  const sections = prompt.sections.flatMap((section) => {
    if (section.name.startsWith("mcp:") && hidden.has(section.name.split(":")[1])) return [];
    if (section.name !== "mcp-resource-servers") return [section];

    // The host resource section ends with a JSON array of effective server names.
    const match = /^(.*: )(\[.*\])\.$/s.exec(section.text);
    if (match === null) return [];
    let names: string[];
    try {
      names = JSON.parse(match[2]);
      if (!Array.isArray(names) || names.some((name) => typeof name !== "string")) return [];
    } catch {
      return [];
    }
    const visible = names.filter((name) => !hidden.has(name));
    if (visible.length === 0) return [];
    return [{ ...section, text: match[1] + JSON.stringify(visible) + "." }];
  });
  return { ...prompt, sections };
}

/** fail-closed 兜底期间的模型告知：成因简述 + 恢复路径。不含原始错误文本，避免泄漏别的工作区的工具名。 */
function protectionNoticeText(attempts: number, retryLimit: number): string {
  const recovery = attempts <= retryLimit
    ? "A background retry restores precise visibility automatically within seconds."
    : "Automatic retries are exhausted. Ask the user to edit any MCP configuration file or open a new session to trigger a refresh.";
  return [
    "## MCP protection state",
    "",
    "Applying this session's MCP tool-visibility filter failed (the host rejected the restriction, e.g. a registry conflict), so all mcp__* tools are temporarily denied for this session to prevent cross-workspace access. Lazy proxies (mcp_search / mcp_describe / mcp_call), if present, keep their own per-session checks.",
    recovery,
    "Do not call mcp__* tools while this notice is present, and tell the user about this state if MCP tools are needed."
  ].join("\n");
}

/** 一个已装载（或装载中）的 MCP 服务器的运行时状态。 */
export interface ProjectServerState {
  /** 项目根；全局层行为空串（scope="global"）。 */
  projectRoot: string;
  /** 作用域：项目层按项目装载 + 会话隔离；全局层宿主级只挂一条、对所有会话可见。 */
  scope?: "project" | "global";
  rawName: string;
  effectiveName: string;
  row: PatchRow;
  /** 行来源（遮蔽优先序见模块注释）；旧调用方可缺省。 */
  source?: McpRowSource;
  /** Eager 挂载实例；Lazy 行由 lazy 持有连接。 */
  instance?: McpServerInstance;
  /** 不依赖当前工具根的连接状态。 */
  status?: McpConnectionStatusHandle;
  lazy?: LazyConnections;
  phase: ProjectServerPhase;
  error?: string;
}

export type FiberPhaseView = "loading" | "active" | "failed" | "unloading" | "pending" | null;

/** snapshot / serverView 的行级脱敏 view（随 `projectMcp` 查询面按语义化版本演进）。 */
export interface McpServerRuntimeView extends McpServerView {
  source?: McpRowSource;
  fiberPhase: FiberPhaseView;
  skipReason: string | null;
  toolCount: number;
}

/** 一个项目的文件级状态（snapshot() 用）。 */
export interface ProjectFileState {
  project: string;
  path: string;
  ok: boolean;
  error: string | null;
  servers: McpServerRuntimeView[];
  /** 分区作用域：workspace=项目层文件，global=用户层文件。缺省 workspace。 */
  kind?: "workspace" | "global";
  /** 该分区的配置来源方言。 */
  source?: McpRowSource;
}

/**
 * workspace 信任状态（`projectMcp.trustState()` 的返回值）。
 * `inherit` 模式下 `required` 为 false 且 `trusted` 恒为 true。
 */
export interface ProjectTrustState {
  mode: ProjectTrustMode;
  /** 是否处于 `allowlist` 模式（只有这时 `trusted` 才有意义）。 */
  required: boolean;
  trusted: boolean;
  /** 信任表路径（`<dshHome>/mcp-trust.json`），展示与排查用。 */
  store: string;
}

export interface ProjectMcpRegistryOptions {
  /** 全局（profile patch）已装载 mcp-client 行的 serverName，用于生效名冲突判定。 */
  globalNames: () => Promise<string[]>;
  /** 当前运行的 profile 名（决定读哪个 `profiles/<name>/mcp.json`）；解析不出返回 undefined。 */
  activeProfile?: () => Promise<string | undefined>;
  /** 用户层路径注入点（测试用）；缺省 `<dshHome>/mcp.yml`、`<dshHome>/mcp.json`、`<dshHome>/profiles`
   *  （dshHome = `$DSH_HOME` 或 `<home>/.dsh`，见 dsh-paths.dshHomeDir）。 */
  userLayerPaths?: Partial<UserLayerPaths>;
  /** 时钟（测试注入）；缺省 `Date.now`。 */
  now?: () => number;
  /** 健康重挂退避毫秒；缺省 `HEALTH_REMOUNT_BACKOFF_MS`。 */
  healthRemountBackoffMs?: number;
  /** 健康重挂次数上限；缺省 `HEALTH_REMOUNT_LIMIT`。 */
  healthRemountLimit?: number;
  /** fail-closed 兜底的链外重试退避（测试注入）；缺省 `FALLBACK_RETRY_DELAYS_MS`。 */
  fallbackRetryDelaysMs?: number[];
  /** 配置文件指纹（测试注入）；缺省 `fs.stat`。返回 `null` 视为缺失。 */
  statFile?: (path: string) => Promise<{ mtimeMs: number; size: number } | null>;
  /** 工具预算告警阈值（测试注入）；缺省读 `DSH_MCP_TOOL_BUDGET_WARN`。 */
  toolBudget?: { maxTools: number; maxBytes: number };
  /** 打开配置文件的宿主动作（配套 UI 的「打开配置文件」按钮）；缺省时该按钮不可用。 */
  openPath?: (path: string) => void | Promise<void>;
  /**
   * 在线会话目录的补扫间隔（毫秒）。`agent/created` 若被作用域过滤掉，
   * 靠它在运行中发现新工作区。`0` 或未设置则不启定时器（测试缺省关闭）。
   */
  liveWatchMs?: number;
  /**
   * 项目层信任模式（`index.ts` 已把 `DSH_MCP_PROJECT_TRUST` 与插件 Config 合成为
   * 一个值）。`inherit` 缺省：与旧行为一致，总是读取项目文件；`allowlist`：只读
   * `$DSH_HOME/mcp-trust.json` 里记录的 workspace，其余连文件都不读。
   */
  projectTrust?: ProjectTrustMode;
  /** 测试或嵌入时可直接提供宿主。 */
  mcpHost?: ManagedMcpHost;
  /** 由 registry 在其隔离后的 mountContext 上构造 McpClientHost（含 tools 注册追踪与 mcpClientHost 隔离）。 */
  createMcpHost?: (hostCtx: Context) => ManagedMcpHost;
}

type ManagedMcpHost = Pick<McpClientHost, "validate" | "mount">;

interface ProjectEntry {
  projectRoot: string;
  servers: Map<string, ProjectServerState>; // rawName → state
}

/** 装载容器：项目层（按项目）与全局层（宿主级一条）共用同一套对账/装载逻辑。 */
interface MountContainer {
  scope: "project" | "global";
  /** 作用域键（projectKey 或 GLOBAL_SCOPE_KEY），用于 skipReasons 与生效名映射。 */
  key: string;
  /** 项目根；全局层为空串。 */
  projectRoot: string;
  servers: Map<string, ProjectServerState>;
  /** 该 state 是否仍是当前容器的装载（异步回调里防止旧 fiber 回写）。 */
  isCurrent: (state: ProjectServerState) => boolean;
  /** 生效名解析：项目层查生效名表；全局层保持原名。 */
  effectiveNameOf: (rawName: string) => string | undefined;
  /** 该容器的诊断落点。 */
  diag: (event: Record<string, unknown>) => Promise<void>;
  /** 日志前缀（含作用域描述）。 */
  label: string;
}

/** 变更计划（纯函数，供测试）。 */
export interface DesiredProjectRow {
  rawName: string;
  row: PatchRow;
  source?: McpRowSource;
}

/** 装载行的健康巡检记录（按 containerKey+rawName 存活，跨 fiber 世代）。 */
interface MountHealth {
  everHadTools: boolean;
  remountCount: number;
  nextRemountAt: number;
  givenUp: boolean;
}

/** 单次 scanProject 缓存的分文件目录，供 snapshot / serverView 内存拼装。 */
interface ProjectScanFiles {
  projectRoot: string;
  skipYmlPartition: boolean;
  ymlPath: string;
  ymlRows: PatchRow[];
  ymlError: string | null;
  ymlOk: boolean;
  ymlMissing: boolean;
  skipJsonPartition: boolean;
  jsonPath: string;
  json: JsonReadResult;
  ccEnabled: boolean;
  ccPath: string;
  cc: JsonReadResult;
}

export interface ProjectChangePlan {
  toUnmount: string[];
  toMount: DesiredProjectRow[];
}

/** 行配置的规范化序列化（键排序），用于判断行是否实质变化。`tools` 只影响 restrict，不拆连接。 */
function canonicalConfig(config: Record<string, unknown> | undefined): string {
  const body = config === undefined ? null : Object.fromEntries(Object.entries(config).filter(([key]) => key !== "tools"));
  return JSON.stringify(body, (key, value) => {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const keys = Object.keys(value);
      keys.sort(byCodeUnit);
      return keys.reduce((acc: Record<string, unknown>, k) => {
        acc[k] = (value as Record<string, unknown>)[k];
        return acc;
      }, {});
    }
    return value;
  });
}

/** 行的原始 serverName（受管行 id 或 config.serverName）；实现在 model.ts，CLI 与装载同口径。 */
export { rowNameOf } from "./model.js";

/** 拷贝 Map 值：巡检会在迭代中 unmount/mount，不能直接遍历 live iterator。 */
function snapshotValues<V>(map: Map<unknown, V>): V[] {
  const out: V[] = [];
  for (const value of map.values()) out.push(value);
  return out;
}

/**
 * 计算一个项目应当执行的装载变更（纯函数）：
 *   toUnmount —— 已装载但已不存在 / 生效名变化 / 配置变化的 rawName；
 *   toMount   —— 尚未装载或需要按新行/新生效名重新装载的条目。
 */
export function planProjectChanges(
  current: { rawName: string; effectiveName: string; row: PatchRow }[],
  desired: DesiredProjectRow[],
  effective: Map<string, string>,
  projectKey: string
): ProjectChangePlan {
  const toUnmount: string[] = [];
  const toMount: DesiredProjectRow[] = [];
  const desiredByName = new Map(desired.map((item) => [item.rawName, item]));
  for (const state of current) {
    const want = desiredByName.get(state.rawName);
    if (want === undefined) {
      toUnmount.push(state.rawName);
      continue;
    }
    const eff = effective.get(projectKey + "\u0000" + state.rawName);
    if (eff !== state.effectiveName || canonicalConfig(state.row.config) !== canonicalConfig(want.row.config)) {
      toUnmount.push(state.rawName);
    }
  }
  const currentByName = new Map(current.map((state) => [state.rawName, state]));
  for (const item of desired) {
    const state = currentByName.get(item.rawName);
    if (state === undefined) {
      toMount.push(item);
      continue;
    }
    const eff = effective.get(projectKey + "\u0000" + item.rawName);
    if (eff !== state.effectiveName || canonicalConfig(state.row.config) !== canonicalConfig(item.row.config)) {
      toMount.push(item);
    }
  }
  return { toUnmount, toMount };
}

/** 项目根下原生受管块文件路径。 */
export function projectMcpFile(projectRoot: string): string {
  return join(projectRoot, ".dsh", PROJECT_MCP_FILE);
}

/** 项目根下 DSH 自有 JSON 配置文件路径（`<root>/.dsh/mcp.json`）。 */
export function projectDshJsonFile(projectRoot: string): string {
  return join(projectRoot, ".dsh", JSON_MCP_FILE);
}

/** 项目根下 CC project scope 兼容文件路径（只读）。 */
export function projectMcpJsonFile(projectRoot: string): string {
  return join(projectRoot, CC_PROJECT_FILE);
}

/**
 * 会作为项目层读取的配置路径。与用户层同一文件的路径不算（家目录本身是工作区时
 * `<home>/.dsh/mcp.yml` 就是用户层）。`includeMcpJson` 为 false 时不含 `.mcp.json`
 * （`DSH_MCP_IGNORE_MCP_JSON=1`）。只列路径，不 stat、不读内容。
 */
export function projectLayerConfigPaths(
  projectRoot: string,
  userPaths: { mcpYml: string; mcpJson: string },
  includeMcpJson: boolean
): string[] {
  const paths: string[] = [];
  const ymlPath = projectMcpFile(projectRoot);
  const jsonPath = projectDshJsonFile(projectRoot);
  if (!isSameFilePath(ymlPath, userPaths.mcpYml)) paths.push(ymlPath);
  if (!isSameFilePath(jsonPath, userPaths.mcpJson)) paths.push(jsonPath);
  if (includeMcpJson) paths.push(projectMcpJsonFile(projectRoot));
  return paths;
}

/**
 * 会话的原始项目目录。dsh 0.2.1 起 header.cwd 在会话创建后不变；
 * 当前执行目录在 working-directory 投影里，不从这里读。
 */
function cwdOfSessionRecord(value: any): string | undefined {
  const cwd = value?.header?.cwd ?? value?.session?.header?.cwd ?? value?.cwd;
  return typeof cwd === "string" && cwd !== "" ? cwd : undefined;
}

/** 会话列表当前选中项的 cwd。id 只在这份列表的 byId 里解析，不另查正在恢复的会话。 */
function cwdOfListedSession(current: unknown, listed: any): string | undefined {
  if (typeof current === "string") {
    if (current === "") return undefined;
    return cwdOfSessionRecord(listed?.byId?.[current]);
  }
  return cwdOfSessionRecord(current);
}

function normalizePathKey(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 两个文件路径是否指向同一文件（Windows 大小写不敏感）。 */
function isSameFilePath(left: string, right: string): boolean {
  return normalizePathKey(left) === normalizePathKey(right);
}

/**
 * 项目 watcher 允许打开的路径：项目根、`.dsh`，以及三个配置文件。
 * chokidar 5 调用 `ignored` 前会把路径收成正斜杠，比对必须再走 `normalizePathKey`。
 */
export function projectConfigWatchKeys(roots: readonly string[]): Set<string> {
  const keys = new Set<string>();
  for (const root of roots) {
    keys.add(normalizePathKey(root));
    keys.add(normalizePathKey(join(root, ".dsh")));
    keys.add(normalizePathKey(projectMcpFile(root)));
    keys.add(normalizePathKey(projectDshJsonFile(root)));
    keys.add(normalizePathKey(projectMcpJsonFile(root)));
  }
  return keys;
}

const SOURCE_RANK: Record<McpRowSource, number> = {
  "dsh-project": 0,
  "dsh-project-json": 1,
  "cc-project": 2,
  "dsh-profile-user-yml": 3,
  "dsh-profile-user": 4,
  "dsh-user-yml": 5,
  "dsh-user": 6
};
/** 项目层来源（按项目装载、按会话隔离）与用户层来源（宿主级全局装载）的分界。 */
const PROJECT_LAYER_MAX_RANK = 2;

/** 该来源是否属于项目层；source 缺省（旧调用方）按项目层处理。 */
function isProjectLayerSource(source: McpRowSource | undefined): boolean {
  return source === undefined || SOURCE_RANK[source] <= PROJECT_LAYER_MAX_RANK;
}

/** 全局（用户层）装载的作用域键：参与 skipReasons 与日志归因。 */
export const GLOBAL_SCOPE_KEY = "\u0000global";
/** 连续重挂次数上限：工具恢复后清零；达到后写 `give-up` 诊断并停止。 */
export const HEALTH_REMOUNT_LIMIT = 3;
/** 0 工具去抖与两次重挂之间的缺省退避（毫秒）。测试可经 options 注入 0。 */
export const HEALTH_REMOUNT_BACKOFF_MS = 5_000;
/** fail-closed 兜底的链外重试退避；用尽后保留保护通知，等手动触发恢复。 */
export const FALLBACK_RETRY_DELAYS_MS = [500, 2_000, 5_000];

/** 服务身份键。口径在 `serviceIdentityKeyOf`，设置页用同一函数，避免异名同命令只在装载器折叠。 */
function serviceIdentityKey(item: SourcedRow): string | undefined {
  const config = configFromPatchRow(item.row);
  return config === undefined ? undefined : serviceIdentityKeyOf(config);
}

/** 归一名键：小写并去掉非字母数字后同名视为同一服务（unityMCP 与 unity-mcp 是一个
 * 服务器的两种写法，真实事故对）；归一后为空串的原始名不注册该键。 */
function normalizedNameKey(rawName: string): string | undefined {
  const norm = rawName.toLowerCase().replace(/[^a-z0-9]/g, "");
  return norm === "" ? undefined : norm;
}

/** 被身份/归一名去重剔除的行：loser 原名、winner 原名、命中维度、两侧来源。
 *  来源字段用于归因过滤：纯用户层之间的冲突不该记到每个项目的诊断里。 */
export interface IdentityShadow {
  name: string;
  winner: string;
  reason: "identity" | "normname";
  /** 被剔除方（loser）的来源层。 */
  source: McpRowSource;
  /** 胜出方（winner）的来源层。 */
  winnerSource: McpRowSource;
}

/** 用户层之间被同名/同服务遮蔽的行（全局层内部冲突，按全局归因）。 */
export interface GlobalShadow {
  name: string;
  winner: string;
  source: McpRowSource;
  winnerSource: McpRowSource;
}

/** 影子键的条件 get：键为 undefined 直接不查，免调用点三元。 */
function getIfDefined<V>(map: Map<string, V>, key: string | undefined): V | undefined {
  return key === undefined ? undefined : map.get(key);
}

function pushUnique(list: string[], name: string): void {
  if (!list.includes(name)) list.push(name);
}

/** 跨层遮蔽诊断的四个收集桶。 */
interface ShadowBuckets {
  shadowedOwnCc: string[];
  shadowedUser: string[];
  shadowedGlobal: GlobalShadow[];
  shadowedIdentity: IdentityShadow[];
}

/**
 * 被遮蔽行归因：
 *  - 项目 cc 行被任一 DSH 项目行遮蔽 → shadowedOwnCc；
 *  - 用户层行被项目层行遮蔽 → shadowedUser（项目侧压制的候选）；
 *  - 用户层行被另一条用户层行遮蔽 → shadowedGlobal（全局层内部冲突，此前零可见性）。
 */
function classifyShadow(item: SourcedRow, winner: SourcedRow, buckets: ShadowBuckets): void {
  if (item.source === "cc-project" && SOURCE_RANK[winner.source] < SOURCE_RANK["cc-project"]) {
    pushUnique(buckets.shadowedOwnCc, item.rawName);
    return;
  }
  if (SOURCE_RANK[item.source] <= PROJECT_LAYER_MAX_RANK) return;
  if (SOURCE_RANK[winner.source] <= PROJECT_LAYER_MAX_RANK) {
    pushUnique(buckets.shadowedUser, item.rawName);
    return;
  }
  if (!buckets.shadowedGlobal.some((shadow) => shadow.name === item.rawName)) {
    buckets.shadowedGlobal.push({ name: item.rawName, winner: winner.rawName, source: item.source, winnerSource: winner.source });
  }
}

/** 剔除集签名：排序后逐条 name\0winner\0reason\0source\0winnerSource 拼接，供「集合变了才告警」比较。 */
function identityShadowSignature(shadows: IdentityShadow[]): string {
  const entries = shadows.map((shadow) => [shadow.name, shadow.winner, shadow.reason, shadow.source, shadow.winnerSource].join("\u0000"));
  entries.sort(byCodeUnit);
  return entries.join("\u0001");
}

/** 全局层内部遮蔽集签名（同上，供全局告警门控）。 */
function globalShadowSignature(shadows: GlobalShadow[]): string {
  const entries = shadows.map((shadow) => [shadow.name, shadow.winner, shadow.source, shadow.winnerSource].join("\u0000"));
  entries.sort(byCodeUnit);
  return entries.join("\u0001");
}

/**
 * scan 诊断载荷（纯函数，自 scanProject 抽出以降认知复杂度）：「干净且无配置」
 * 返回 null——零配置项目不留痕。判定与载荷字段与原内联大 || 条件、条件展开逐一
 * 等价：异常、或有项目自身行、或有遮蔽/坏条目事件才写。
 */
function buildScanDiag(input: {
  yml: { ok: boolean; error: string | null };
  projectJson: JsonReadResult;
  cc: JsonReadResult;
  ownRows: Array<{ rawName: string }>;
  shadowedOwnCc: string[];
  suppressed: Set<string>;
  identityShadows: IdentityShadow[];
  shadowChanged: boolean
}): Record<string, unknown> | null {
  const { yml, projectJson, cc, ownRows, shadowedOwnCc, suppressed, identityShadows, shadowChanged } = input;
  const worthRecording = !yml.ok
    || ownRows.length > 0
    || projectJson.fileError !== undefined
    || projectJson.entryErrors.length > 0
    || projectJson.formatHint !== undefined
    || cc.fileError !== undefined
    || cc.entryErrors.length > 0
    || shadowedOwnCc.length > 0
    || suppressed.size > 0
    || (identityShadows.length > 0 && shadowChanged);
  if (!worthRecording) return null;
  const payload: Record<string, unknown> = {
    kind: "scan",
    ok: yml.ok && projectJson.fileError === undefined && cc.fileError === undefined,
    error: [yml.error, projectJson.fileError, cc.fileError].filter(Boolean).join(" ; ") || null,
    rows: ownRows.map((row) => row.rawName)
  };
  if (shadowedOwnCc.length > 0) payload.shadowedByYml = shadowedOwnCc;
  if (suppressed.size > 0) payload.shadowedByProject = [...suppressed];
  if (identityShadows.length > 0) payload.shadowedIdentity = identityShadows;
  if (projectJson.entryErrors.length > 0) payload.dshJsonEntryErrors = projectJson.entryErrors;
  if (projectJson.formatHint !== undefined) payload.foreignFormat = projectJson.formatHint;
  if (cc.entryErrors.length > 0) payload.ccEntryErrors = cc.entryErrors;
  return payload;
}

/** 连续对账不重复追加同一条未信任事件；中间插入过其它事件后再被拦住时仍记一条。 */
function isRepeatUntrustedEvent(events: Record<string, unknown>[], event: Record<string, unknown>): boolean {
  if (event.kind !== "untrusted") return false;
  return events.at(-1)?.kind === "untrusted";
}

export function untrustedDiagMessage(projectRoot: string): string {
  return `工作区未受信任（projectTrust=allowlist），未读取项目层 MCP 配置。信任后自动重载：dsh-mcp trust "${projectRoot}"`;
}

function jsonIssueNotes(result: JsonReadResult): string[] {
  return [...result.entryErrors, ...(result.formatHint === undefined ? [] : [result.formatHint])];
}

/** 单行三键先到先得：命中已有影子键则归因剔除，否则注册进影子表（disabled 占名行也注册）。 */
function mergeOneRow(item: SourcedRow, byName: Map<string, SourcedRow>, byNorm: Map<string, SourcedRow>, byIdentity: Map<string, SourcedRow>, buckets: ShadowBuckets): void {
  const winner = byName.get(item.rawName);
  if (winner !== undefined) {
    classifyShadow(item, winner, buckets);
    return;
  }
  const normKey = normalizedNameKey(item.rawName);
  const idKey = serviceIdentityKey(item);
  const normWinner = getIfDefined(byNorm, normKey);
  const idWinner = getIfDefined(byIdentity, idKey);
  const dupWinner = normWinner ?? idWinner;
  if (dupWinner !== undefined) {
    const reason: IdentityShadow["reason"] = normWinner !== undefined ? "normname" : "identity";
    buckets.shadowedIdentity.push({ name: item.rawName, winner: dupWinner.rawName, reason, source: item.source, winnerSource: dupWinner.source });
    classifyShadow(item, dupWinner, buckets);
    return;
  }
  byName.set(item.rawName, item);
  if (normKey !== undefined) byNorm.set(normKey, item);
  if (idKey !== undefined) byIdentity.set(idKey, item);
}

/** fiberPhase 展示推导：未装载时 disabled 占名→null、否则 pending；已装载且本分区拥有该实例才给生命周期枚举。 */
function fiberPhaseFor(state: ProjectServerState | undefined, row: PatchRow, owned: boolean): FiberPhaseView {
  if (state === undefined) return row.disabled === true ? null : "pending";
  return owned ? phaseToFiberPhase(state.phase) : null;
}

/**
 * 跳过原因：无装载实例且非 disabled 占名行时照常返回；`give-up` 在实例仍
 * 挂着（已停止自愈）时也要暴露，否则 status / 快照会把它显示成健康装载。
 */
function skipReasonFor(skipReasons: Map<string, string>, key: string, rawName: string, state: ProjectServerState | undefined, row: PatchRow): string | undefined {
  const marked = skipReasons.get(key + "\u0000" + rawName);
  if (marked === "give-up") return marked;
  if (state !== undefined || row.disabled === true) return undefined;
  return marked;
}

/**
 * 多来源行按优先序合并（数组顺序=优先序，先到先得；后到重复行为被遮蔽）。
 * 三把遮蔽键同时先到先得：精确原名、归一名（normalizedNameKey）、服务身份
 * （serviceIdentityKey）。disabled 占名行照样注册三键——给低层行提供
 * 「占名退出」手段，但本身不进 rows。
 * shadowedOwnCc：被项目 yml 遮蔽的项目 .mcp.json 行；shadowedUser：被任一项目
 * 自身行遮蔽的用户层行（含身份/归一名命中）；shadowedGlobal：被另一条用户层行
 * 遮蔽的用户层行；shadowedIdentity：被归一名或身份键去重剔除的行明细（带两侧
 * 来源，供归因过滤）。纯函数，供测试。
 */
export function mergeSourcedRows(candidates: SourcedRow[][]): {
  rows: DesiredProjectRow[];
  shadowedOwnCc: string[];
  shadowedUser: string[];
  shadowedGlobal: GlobalShadow[];
  shadowedIdentity: IdentityShadow[];
} {
  const byName = new Map<string, SourcedRow>();
  const byNorm = new Map<string, SourcedRow>();
  const byIdentity = new Map<string, SourcedRow>();
  const buckets: ShadowBuckets = { shadowedOwnCc: [], shadowedUser: [], shadowedGlobal: [], shadowedIdentity: [] };
  for (const list of candidates) {
    for (const item of list) mergeOneRow(item, byName, byNorm, byIdentity, buckets);
  }
  return {
    rows: [...byName.values()]
      .filter((item) => item.disabled !== true)
      .map((item) => ({ rawName: item.rawName, row: item.row, source: item.source })),
    shadowedOwnCc: buckets.shadowedOwnCc,
    shadowedUser: buckets.shadowedUser,
    shadowedGlobal: buckets.shadowedGlobal,
    shadowedIdentity: buckets.shadowedIdentity
  };
}

export interface DiagUnhealthy {
  name: string;
  reason: string;
}

/** 对账结束后写入诊断文件的摘要段（`.mcp-diag.json` 的 `summary`）。 */
export interface DiagSummary {
  at: string;
  projects?: number;
  rows: number;
  mounted: number;
  skippedByReason: Record<string, number>;
  unhealthy: DiagUnhealthy[];
  /**
   * 工作区级拦截：`allowlist` 下该工作区未受信任，且磁盘上存在项目层配置文件。
   * 这些文件没有被读取，所以这里不按服务器名计数；`rows` 为 0。
   */
  untrusted?: boolean;
  /**
   * 只读兼容：仅旧版诊断文件（按需挂载时代的宽限卸载）可能带这一项，当前实现
   * 不再产生；`dsh-mcp status` 仍会为旧文件打印。不要新增写入方。
   */
  idle?: string[];
  toolBudget?: { name: string; tools: number; bytes: number }[];
}

export interface DiagDocument {
  summary?: DiagSummary;
  events: Record<string, unknown>[];
  /** 项目诊断才有：这份文件对应的项目根。全局诊断不写。 */
  project?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSkippedByReason(raw: unknown): Record<string, number> {
  const skippedByReason: Record<string, number> = {};
  if (!isRecord(raw)) return skippedByReason;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number") skippedByReason[key] = value;
  }
  return skippedByReason;
}

function parseUnhealthyList(raw: unknown): DiagUnhealthy[] {
  if (!Array.isArray(raw)) return [];
  const unhealthy: DiagUnhealthy[] = [];
  for (const item of raw) {
    if (isRecord(item) && typeof item.name === "string" && typeof item.reason === "string") {
      unhealthy.push({ name: item.name, reason: item.reason });
    }
  }
  return unhealthy;
}

/** 只服务旧版诊断文件：当前摘要不再写 `idle`，读到就原样带出给 `status`。 */
function parseIdleNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const idle: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") idle.push(item);
  }
  return idle;
}

function parseToolBudgetHits(raw: unknown): { name: string; tools: number; bytes: number }[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((item): item is { name: string; tools: number; bytes: number } =>
    isRecord(item) && typeof item.name === "string" && typeof item.tools === "number" && typeof item.bytes === "number");
}

/** 兼容旧版纯数组诊断文件：数组 → `{ events }`；对象取 `summary` + `events`。 */
export function parseDiagDocument(raw: unknown): DiagDocument {
  if (Array.isArray(raw)) return { events: raw.filter(isRecord) };
  if (!isRecord(raw)) return { events: [] };
  const events = Array.isArray(raw.events) ? raw.events.filter(isRecord) : [];
  const summary = parseDiagSummary(raw.summary);
  const project = typeof raw.project === "string" && raw.project !== "" ? raw.project : undefined;
  return {
    events,
    ...(summary === undefined ? {} : { summary }),
    ...(project === undefined ? {} : { project })
  };
}

function parseDiagSummary(raw: unknown): DiagSummary | undefined {
  if (!isRecord(raw) || typeof raw.at !== "string" || typeof raw.rows !== "number" || typeof raw.mounted !== "number") return undefined;
  const idle = parseIdleNames(raw.idle);
  const toolBudget = parseToolBudgetHits(raw.toolBudget);
  return {
    at: raw.at,
    ...(typeof raw.projects === "number" ? { projects: raw.projects } : {}),
    rows: raw.rows,
    mounted: raw.mounted,
    skippedByReason: parseSkippedByReason(raw.skippedByReason),
    unhealthy: parseUnhealthyList(raw.unhealthy),
    ...(raw.untrusted === true ? { untrusted: true } : {}),
    ...(idle.length > 0 ? { idle } : {}),
    ...(toolBudget === undefined ? {} : { toolBudget })
  };
}

/** 添加对话框的三个写入位置。项目层的 projectRoot 是当前工作区，其余为空串。 */
export interface McpWriteTarget {
  id: "project" | "user" | "profile";
  source: "dsh-project" | "dsh-user-yml" | "dsh-profile-user-yml";
  projectRoot: string;
  path: string;
}

/** 添加对话框收集的字段。cwd 由写入位置决定：项目层 "."，用户层与 profile 层空串。 */
export interface McpAddDraft {
  serverName: string;
  mode?: McpLoadingMode;
  transport: "stdio" | "streamable-http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

function stringMapOrUndefined(map: Record<string, string> | undefined): Record<string, string> | undefined {
  if (map === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(map)) {
    if (typeof value !== "string") continue;
    const name = key.trim();
    if (name === "") continue;
    out[name] = value;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/** 表单草稿 → schema 入参。缺字段留空，交给 mcpServerInputSchema 报出具体哪一项。 */
function inputFromAddDraft(source: McpRowSource, draft: McpAddDraft): unknown {
  const serverName = typeof draft.serverName === "string" ? draft.serverName.trim() : draft.serverName;
  if (draft.transport === "stdio") {
    const args = Array.isArray(draft.args) ? draft.args.map((item) => item.trim()).filter((item) => item !== "") : [];
    const env = stringMapOrUndefined(draft.env);
    return {
      serverName,
      transport: "stdio",
      mode: draft.mode,
      command: typeof draft.command === "string" ? draft.command.trim() : "",
      args,
      ...(env === undefined ? {} : { env }),
      cwd: source === "dsh-project" ? "." : ""
    };
  }
  if (draft.transport === "streamable-http") {
    const headers = stringMapOrUndefined(draft.headers);
    return {
      serverName,
      transport: "streamable-http",
      mode: draft.mode,
      url: typeof draft.url === "string" ? draft.url.trim() : "",
      ...(headers === undefined ? {} : { headers })
    };
  }
  return { serverName, transport: draft.transport };
}

/**
 * 项目级 MCP 注册表：文件监听、装载/卸载、按会话 deny 重扫、状态快照。
 */
export class ProjectMcpRegistry {
  private readonly ctx: any;
  private readonly providers: ProjectMcpRegistryOptions;
  private readonly mcpHost: ManagedMcpHost;

  /** projectKey → 项目条目（含已装载服务器）。 */
  private readonly projects = new Map<string, ProjectEntry>();
  /** 全局（用户层）已装载服务器：rawName → state，宿主级只挂一条。 */
  private readonly globalServers = new Map<string, ProjectServerState>();
  /** projectKey → 被该项目自身行遮蔽的全局行原名（按会话 deny 用）。 */
  private readonly suppressedGlobals = new Map<string, Set<string>>();
  /** projectKey → 最近一次生效名目录（key = projectKey + "\0" + rawName）。 */
  private effective = new Map<string, string>();
  /** agent id → 其会话项目 key（undefined 表示无项目）。 */
  private readonly agentProjects = new Map<string, string | undefined>();
  private applyingRestrictions = false;
  /** agent id → 当前 restrict 的 disposer。 */
  private readonly restrictions = new Map<string, () => void>();
  /** 处于 fail-closed 兜底的会话：agent id → 成因与链外重试状态。成功 sweep 或释放 agent 时清除。 */
  private readonly restrictionFallbacks = new Map<string, { cause: string; attempts: number; timer?: ReturnType<typeof setTimeout> }>();

  private watcher?: ReturnType<typeof chokidar.watch>;
  private watchedFiles: string[] = [];
  /** 用户层 watcher 当前盯的精确文件路径集合。 */
  private userWatcher?: ReturnType<typeof chokidar.watch>;
  private userWatchedPaths: string[] = [];
  /** 装载被跳过的行（key\0rawName → 原因）；快照按独立 skipReason 字段展示，fiberPhase 保持枚举。 */
  private readonly skipReasons = new Map<string, string>();
  /** 最近一次用户层读取结果（reconcile 与 snapshot 共享；首轮 reconcile 前为空）。 */
  private userLayer: {
    mcpYml: string;
    mcpJson: string;
    profileYml: string | null;
    profileJson: string | null;
    ymlRows: SourcedRow[];
    ymlError: string | null;
    jsonRows: SourcedRow[];
    jsonError: string | null;
    profileYmlRows: SourcedRow[];
    profileYmlError: string | null;
    profileRows: SourcedRow[];
    profileError: string | null;
  } = {
    mcpYml: "",
    mcpJson: "",
    profileYml: null,
    profileJson: null,
    ymlRows: [],
    ymlError: null,
    jsonRows: [],
    jsonError: null,
    profileYmlRows: [],
    profileYmlError: null,
    profileRows: [],
    profileError: null
  };
  /** 当前 profile 名（activeProfile provider 的最近一次解析结果）。 */
  private activeProfileName: string | undefined;
  private reconcileCount = 0;
  /**
   * `reconcileAll` 正在执行。fiber 若在这期间 settle，收尾那一次 `emitUpdated`
   * 已经能读到新 phase，不必再发。对账结束后才 settle 的，要另发一次，否则
   * 设置页会停在「正在启动」，直到关掉重开。
   */
  private reconciling = false;
  /** identity 去重告警/诊断的变更门控：projectKey → 上次对账的剔除集签名。 */
  private readonly identityShadowSigs = new Map<string, string>();
  /**
   * 告警变更门控：门控键 → 上次告警的签名。签名不变就沉默——否则任何文件事件
   * 都会让每类告警重刷一遍（规模 = 对账次数 × 项目数 × 坏条目数）。
   * 键前缀区分关注点：`entries\0<path|projectKey>`、`blocked\0global`、`gshadow\0global`。
   */
  private readonly warnGates = new Map<string, string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private chain: Promise<void> = Promise.resolve();
  private disposed = false;
  /** 项目层信任模式（构造时已解析）。`inherit` 时信任门恒开。 */
  private readonly projectTrustMode: ProjectTrustMode;
  /** 本轮对账读到的信任表；`allowlist` 模式下 scanProject 用它判定。 */
  private trustDoc: TrustDocument = emptyTrustDocument();
  /** 未信任 workspace 的告警去重（projectKey）；信任后重新计。 */
  private readonly untrustedWarned = new Set<string>();
  /**
   * 未信任且磁盘上存在项目层配置文件的工作区（projectKey → root）。
   * 只记「有文件」，不记文件内容；对账跳过重读时仍用它刷新工作区级诊断。
   */
  private readonly untrustedDiagRoots = new Map<string, string>();
  /**
   * 本轮受信任扫描写出了 scan 诊断（解析失败等）的项目键。
   * 没有 projects 条目时，用它决定是改写摘要，还是删掉遗留的 `summary.untrusted`。
   */
  private readonly scanDiagWritten = new Set<string>();
  /** 配置文件读取次数（scan / 用户层；测试用指纹跳过断言）。 */
  private configReadCount = 0;
  /** 上一轮对账入口的配置文件指纹；全同则跳过重读。 */
  private lastFingerprintSig = "";
  /** watcher 文件事件代数：agent/巡检触发的对账可跳过重读，文件事件必须重读。 */
  private configEpoch = 0;
  private lastFingerprintEpoch = -1;
  /** 上一轮 scanProject 的期望行（指纹未变时复用；摘要 rows 也按这份目录计）。 */
  private lastScanDesired = new Map<string, { projectRoot: string; rows: DesiredProjectRow[] }>();
  /**
   * 上一轮扫描的分文件目录（snapshot / serverView 的内存拼装；含被遮蔽行与
   * entryErrors）。与 lastScanDesired 同生命周期，随 prunePerProjectState 剪。
   */
  private readonly lastScanFiles = new Map<string, ProjectScanFiles>();
  /** 上一轮用户层合并后的全局期望行（摘要按目录计，不按当前装载 Map）。 */
  private lastGlobalDesired: DesiredProjectRow[] = [];
  private globalCatalogScanned = false;
  /** 装载行的健康巡检内存（unmount 会删掉 ProjectServerState，不能只挂在 state 上）。 */
  private readonly healthByMount = new Map<string, MountHealth>();
  /** 作用域键 → 超预算的生效名（写入 diag summary；每轮重算）。 */
  private readonly toolBudgetHits = new Map<string, { name: string; tools: number; bytes: number }[]>();
  /** session id → 该会话 cwd 解析出的项目根。session/created 先于 agent 入列时也要能装载。 */
  private readonly sessionRoots = new Map<string, string>();
  /** 当前工作区仅用于管理页展示和写入目标。 */
  private foregroundKey: string | undefined;
  /** 已解析过的 cwd / 项目根 → projectKey。session/event 上同步切焦点，不等再次走盘。 */
  private readonly cwdKey = new Map<string, string>();
  /** projectKey → 解析时的项目根。焦点可以落在还没有配置文件的工作区上。 */
  private readonly projectRoots = new Map<string, string>();
  /** 上一轮对账结束时的在线目录签名；补扫发现变化才再对账。 */
  private liveWatchSig = "";
  private liveWatchTimer: ReturnType<typeof setInterval> | undefined;
  /**
   * 用户已经用消息选定工作区。冷启动那一轮校正之后也不再改写。
   */
  private userChoseFocus = false;
  /** 冷启动校正已经做过，或用户已经点开工作区。之后不再用宿主可见会话改写焦点。 */
  private hostFocusSealed = false;
  /** 构造时已经在线的 agent。它们随后的 agent/created 是冷启动重放，不改焦点。 */
  private readonly startupAgentIds = new Set<string>();
  /** 生效名 → 尚未结束的 fiber.dispose。同名重挂必须等它落地，避免预留被晚到的 dispose 清掉。 */
  private readonly nameRelease = new Map<string, Promise<void>>();
  private disposeLazyTools?: () => void;
  private readonly mountContext: any;
  // PTC 根只暴露 run_code，未选根时 getAll() 还会抛错；隔离、预算与管理工具列表不能只依赖模型入口。
  private readonly registrations = new Set<any>();
  private readonly catalogue = { tools: { getAll: () => {
    const definitions = new Map<string, any>();
    for (const tool of listedToolDefinitions(this.ctx)) definitions.set(schemaToolId(tool), tool);
    for (const tool of this.registrations) definitions.set(schemaToolId(tool), tool);
    return [...definitions.values()];
  } } };
  private readonly closedLazySessions = new WeakSet<object>();
  /** 上一次推送的 MCP 上下文占用签名（工具定义 + 调用结果）；只在真正变化时补发。 */
  private lastContextUsageSignature = "";
  /** 最近一次用户消息所在会话 id（仅顶层会话）；无参占用查询优先选它，而不是枚举最后一个。 */
  private activeSessionId?: string;
  /** 会话对象 → 该 seq 时算好的结果占用；只在日志长度变化后重算。 */
  private readonly resultCostCache = new WeakMap<object, { seq: number; cost: McpResultCost }>();

  constructor(ctx: any, providers: ProjectMcpRegistryOptions) {
    this.ctx = ctx;
    this.mountContext = typeof ctx?.isolate === "function" ? ctx.isolate("tools") : ctx;
    if (this.mountContext !== ctx) {
      // 只给本插件的 MCP 子实例提供注册入口，不替换宿主服务。先记目录，再转发：
      // register 同步触发 tools/change，此时其他工作区必须已能展开 deny。
      this.mountContext.provide("tools", {
        register: (definition: any) => {
          this.registrations.add(definition);
          try {
            const unregister = ctx.tools.register(definition);
            return () => {
              this.registrations.delete(definition);
              unregister();
            };
          } catch (error) {
            this.registrations.delete(definition);
            throw error;
          }
        }
      });
    }
    this.providers = providers;
    // 隔离 mcpClientHost：避免在 Desktop/Web 下与官方 McpServerManager 冲突，
    // 同时保留 mountContext 对 tools.register 的完整追踪。
    if (providers.mcpHost !== undefined) {
      this.mcpHost = providers.mcpHost;
    } else if (typeof providers.createMcpHost === "function") {
      const hostCtx = typeof this.mountContext?.isolate === "function"
        ? this.mountContext.isolate("mcpClientHost")
        : this.mountContext;
      this.mcpHost = providers.createMcpHost(hostCtx);
    } else {
      this.mcpHost = this.ctx?.mcpHost;
    }
    if (this.mcpHost === undefined) throw new Error("ProjectMcpRegistry requires an McpClientHost");
    this.projectTrustMode = providers.projectTrust ?? "inherit";

    // dsh 0.2 的 agent/created 带 source（startup|resume|clear|compact），覆盖原 session-start 的补扫。
    // global：事件经会话作用域 carrier 派发，非 global 的监听可能被过滤掉，运行中新开的工作区就永远不会对账。
    for (const agent of this.liveAgents()) {
      const id = agent?.id;
      if (typeof id === "string" && id !== "") this.startupAgentIds.add(id);
    }

    const watchOpts = { global: true };
    ctx.on("agent/created", (payload: any) => {
      const agent = payload?.agent ?? payload;
      if (agent?.session === undefined && agent?.id === undefined) return;
      const id = typeof agent?.id === "string" ? agent.id : undefined;
      const replay = id !== undefined && this.startupAgentIds.delete(id);
      // DSH waits for agent/created. Apply isolation before returning, while
      // mount replacement and diagnostics continue on the reconciliation queue.
      if (!replay) this.hostFocusSealed = true;
      const ready = this.prepareAgent(agent, !replay).catch((error) => {
        this.ctx.logger.warn(`会话 MCP 隔离准备失败：${error instanceof Error ? error.message : String(error)}`);
      });
      this.schedule(async () => {
        await ready;
        await this.reconcileAll();
      });
      // 宿主在 agent/pre-step 之前就已冻结本步的工具与提示词快照，在那里等待
      // 无法让首条请求看到等待期间挂载的工具。等待放在这里：新建会话的首条模型
      // 请求即可见其 Eager 工具；启动恢复（replay）不等待，避免拖慢冷启动。
      if (replay) return ready;
      return ready.then(() => this.waitForVisibleEager(agent, payload?.signal));
    }, watchOpts);
    ctx.on("agent/disposed", (payload: any) => {
      const agent = payload?.agent ?? payload;
      if (agent === undefined) return;
      this.releaseAgent(agent);
      // Session-backed agents may be replaced while their session stays open.
      if (this.sessionIdOf(agent.session) === undefined && typeof agent.id === "string") {
        this.releaseLazySession(agent.id);
      }
      this.schedule(async () => {
        await this.reconcileAll();
      });
    }, watchOpts);
    ctx.on("session/created", (session: any) => {
      this.schedule(async () => {
        await this.rememberSession(session);
        this.hostFocusSealed = true;
        await this.reconcileAll();
      });
    }, watchOpts);
    ctx.on("session/disposed", (session: any) => {
      const id = this.sessionIdOf(session);
      if (id !== undefined) {
        this.sessionRoots.delete(id);
        this.closedLazySessions.add(session);
        this.releaseLazySession(id);
        if (this.activeSessionId === id) this.activeSessionId = undefined;
      }
      this.schedule(async () => {
        await this.reconcileAll();
      });
    }, watchOpts);
    // 切回一个已经在线的会话不会再发 agent/created。只有用户消息才挪焦点：
    // 上一个工作区里模型还在跑的 tool/result、assistant/message 不能把焦点抢回去，
    // 否则刚进入的工作区会整段会话都装不上 MCP，直到那段后台任务结束。
    ctx.on("session/event", (session: any, event: any) => {
      if (event?.type !== "user/message") return;
      this.onSessionActivity(session, event);
    }, watchOpts);
    // 工具目录 / 上下文窗口在请求头变化时更新；工具结果在写入 surface 时更新，
    // 压缩/裁剪改写结果时同样更新。变没变再按签名判一次，避免每一步都惊动页面。
    ctx.on("session/event", (_session: any, event: any) => {
      const type = event?.type;
      // 压缩把旧结果替换成摘要时事件类型是 user/message（surfaceOp.replace）；
      // 只按 tool/result 监听会漏掉这次结果集缩小，标签要等下一次请求才更新。
      const replacing = event?.surfaceOp?.op === "replace";
      if (type !== "request/header" && type !== "request/context"
        && type !== "tool/result" && type !== "compaction/summary" && type !== "compaction/prune"
        && !replacing) return;
      this.emitContextUsageIfChanged();
    }, watchOpts);
    ctx.on("tools/change", () => this.sweepRestrictions(), watchOpts);
    ctx.on("system-prompt/assemble", async (
      _assembly: McpPromptPresentation,
      context: { scope?: { id?: string } },
      next: () => Promise<McpPromptPresentation>
    ) => {
      const hidden = this.hiddenServersFor(this.projectOf(context.scope));
      const filtered = filterMcpPrompt(await next(), hidden);
      const scopeId = context.scope?.id;
      const fallback = scopeId === undefined ? undefined : this.restrictionFallbacks.get(scopeId);
      if (fallback === undefined) return filtered;
      // 兜底期间告知模型成因与恢复路径；不含原始错误文本（可能带别的工作区的工具名）。
      return { ...filtered, sections: [...filtered.sections, { name: "mcp-protection-notice", text: protectionNoticeText(fallback.attempts, this.fallbackRetryDelays().length) }] };
    }, watchOpts);
    ctx.on("tools/pre-execute", (
      exec: { name: string; arguments?: { server?: string }; agent?: { id?: string } },
      next: () => Promise<unknown>
    ) => {
      const server = exec.arguments?.server;
      if (MCP_RESOURCE_TOOLS.has(exec.name) && typeof server === "string"
          && this.hiddenServersFor(this.projectOf(exec.agent)).has(server)) {
        return Promise.resolve({ kind: "deny", reason: "MCP resource server is unavailable in this session" });
      }
      return next();
    }, watchOpts);
    this.armLiveWatch();

    // 插件热更重载时已存在的会话也要覆盖。
    this.schedule(async () => {
      if (!this.hostFocusSealed) await this.alignForegroundToHost();
      this.hostFocusSealed = true;
      await this.reconcileAll();
    });

    ctx.effect(() => () => this.disposeRuntime(), "dsh-project-mcp-manager: project mcp registry");
  }

  private disposeRuntime(): void {
    this.disposed = true;
    // Map 迭代允许删除当前键：直接遍历即可逐个清掉定时器与状态，无需数组快照。
    for (const id of this.restrictionFallbacks.keys()) this.clearRestrictionFallback(id);
    if (this.timer !== undefined) clearTimeout(this.timer);
    if (this.liveWatchTimer !== undefined) clearInterval(this.liveWatchTimer);
    if (this.watcher !== undefined) void this.watcher.close().catch(() => {});
    if (this.userWatcher !== undefined) void this.userWatcher.close().catch(() => {});
    this.disposeRestrictions();
    this.disposeLazyTools?.();
    this.disposeMountedInstances();
    this.suppressedGlobals.clear();
  }

  private disposeRestrictions(): void {
    for (const disposer of this.restrictions.values()) {
      try {
        disposer();
      } catch {
        // agent 已销毁时 disposer 可能已失效
      }
    }
    this.restrictions.clear();
  }

  private disposeServerInstances(servers: Map<string, ProjectServerState>): void {
    for (const state of servers.values()) {
      void state.lazy?.dispose();
      try {
        state.instance?.dispose();
      } catch {
        // fiber 随插件 ctx 一并销毁
      }
    }
  }

  private disposeMountedInstances(): void {
    for (const entry of this.projects.values()) this.disposeServerInstances(entry.servers);
    this.projects.clear();
    this.disposeServerInstances(this.globalServers);
    this.globalServers.clear();
  }

  // ── 串行化与调度 ─────────────────────────────────────────────────────

  private enqueue<T>(work: () => T | Promise<T>): Promise<T> {
    const run = this.chain.then(work, work);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * 后台入队（fire-and-forget）：所有不 await 的入队都走这里。`enqueue` 的链尾
   * （`this.chain = run.then(...)`）本就替 `run` 挂了 rejection 处理器，所以丢弃
   * 返回值不会炸进程；但那样失败就完全不可见。这里保留返回值并记一条 warn，
   * 让「对账/巡检没跑成」这类问题留得下痕迹。
   * 与 `enqueueDiag` 的分工：诊断落盘是最佳努力，失败只静默（见 enqueueDiag）。
   */
  private schedule(work: () => Promise<void>): void {
    void this.enqueue(work).catch((error) => {
      this.ctx.logger.warn(`项目 MCP 后台任务失败：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  private kick() {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.schedule(async () => {
        await this.reconcileAll();
      });
    }, 150);
    // 不挡住进程退出：短进程在 150ms 内结束时，已 kick 的对账会被丢掉（有意）。
    this.timer.unref();
  }

  /**
   * 变更门控告警：签名与上次相同则不 emit；空签名表示「该 scope 无异常」，清掉门控
   * （下次再出现同样的问题仍会告警一次）。
   */
  private warnGated(key: string, signature: string, emit: () => void): void {
    const previous = this.warnGates.get(key);
    if (signature === "") this.warnGates.delete(key);
    else this.warnGates.set(key, signature);
    if (signature !== previous) emit();
  }

  private liveAgents(): any[] {
    try {
      const list = this.ctx.agents?.list?.();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  /** 运行中补扫在线目录。测试不传 `liveWatchMs`，避免定时器改写对账次数。 */
  private armLiveWatch(): void {
    const interval = this.providers.liveWatchMs;
    if (interval === undefined || interval <= 0) return;
    this.liveWatchTimer = setInterval(() => {
      if (this.disposed) return;
      this.schedule(async () => {
        const signature = await this.liveDirectorySignature();
        if (signature === this.liveWatchSig) return;
        await this.reconcileAll();
      });
    }, interval);
    this.liveWatchTimer.unref?.();
  }

  private sessionIdOf(session: any): string | undefined {
    const id = session?.id ?? session?.header?.id;
    return typeof id === "string" && id !== "" ? id : undefined;
  }

  private releaseLazySession(id: string): void {
    for (const state of this.globalServers.values()) state.lazy?.release(id);
    for (const project of this.projects.values()) {
      for (const state of project.servers.values()) state.lazy?.release(id);
    }
  }

  private async rememberSession(session: any, focus = true): Promise<void> {
    const id = this.sessionIdOf(session);
    const cwd = session?.header?.cwd;
    if (id === undefined || typeof cwd !== "string" || cwd === "") return;
    try {
      const root = await findProjectRoot(cwd);
      this.sessionRoots.set(id, root);
      const key = this.rememberCwdKey(cwd, root);
      if (focus) this.foregroundKey = key;
    } catch {
      // 目录不可解析：不占挂载集
    }
  }

  private async waitForVisibleEager(agent: { id?: string }, signal?: AbortSignal): Promise<void> {
    const deadline = performance.now() + EAGER_STARTUP_WAIT_MS;
    while (!this.disposed && this.liveAgents().includes(agent) && this.hasPendingVisibleEager(this.projectOf(agent))) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      // 有意的串行轮询（Sonar typescript:S9382）：等待必须逐步推进，不能并行化。
      await wait(Math.min(remaining, EAGER_STARTUP_POLL_MS), undefined, { signal });
    }
    signal?.throwIfAborted();
  }

  private hasPendingVisibleEager(project: string | undefined): boolean {
    if (!this.globalCatalogScanned) return true;
    const suppressed = project === undefined ? undefined : this.suppressedGlobals.get(project);
    const shared = this.lastGlobalDesired.filter(({ rawName }) => !suppressed?.has(rawName));
    if (this.hasPendingEager(GLOBAL_SCOPE_KEY, shared, this.globalServers)) return true;
    if (project === undefined) return false;
    const local = this.lastScanDesired.get(project);
    return local === undefined || this.hasPendingEager(project, local.rows, this.projects.get(project)?.servers);
  }

  private hasPendingEager(
    key: string,
    rows: readonly DesiredProjectRow[],
    mounted?: ReadonlyMap<string, ProjectServerState>
  ): boolean {
    return rows.some(({ rawName, row }) => {
      if (row.disabled === true || row.config?.mode === "lazy") return false;
      const state = mounted?.get(rawName);
      if (state === undefined) return !this.skipReasons.has(key + "\0" + rawName);
      return state.phase === "mounting" || state.phase === "unloading" || state.lazy !== undefined;
    });
  }

  private async prepareAgent(agent: any, focus: boolean): Promise<void> {
    await this.rememberAgent(agent, focus);
    if (typeof agent.id !== "string" || !this.liveAgents().includes(agent)) return;
    if (!this.agentProjects.has(agent.id)) {
      const project = await this.resolveProject(agent);
      if (!this.liveAgents().includes(agent)) return;
      if (project !== undefined) this.agentProjects.set(agent.id, project);
    }
    this.sweepRestrictions([agent]);
    if (focus) this.emitUpdated();
  }

  private async rememberAgent(agent: any, focus = false): Promise<void> {
    if (agent?.id === undefined) return;
    const cwd = agent?.session?.header?.cwd;
    if (typeof cwd !== "string" || cwd === "") return;
    try {
      const root = await findProjectRoot(cwd);
      const key = this.rememberCwdKey(cwd, root);
      this.agentProjects.set(agent.id, key);
      if (focus) this.foregroundKey = key;
    } catch {
      // 留给 resolveProject 的进程 cwd 兜底
    }
  }

  /** 记下 cwd 与项目根对应的 projectKey，供 session/event 同步切焦点。 */
  private rememberCwdKey(cwd: string, root: string): string {
    const key = projectKeyOf(root);
    this.projectRoots.set(key, root);
    this.cwdKey.set(projectKeyOf(resolve(cwd)), key);
    this.cwdKey.set(key, key);
    return key;
  }

  /**
   * 添加对话框要写到的工作区。有焦点时用焦点；还没有焦点、但只见过一个工作区时用那一个
   * （热重载后、下一条用户消息到来前）。多个工作区又没有焦点时不猜测。
   */
  focusedProjectRoot(): string | undefined {
    if (this.foregroundKey !== undefined) {
      return this.projectRoots.get(this.foregroundKey) ?? this.projects.get(this.foregroundKey)?.projectRoot;
    }
    if (this.projectRoots.size === 1) return [...this.projectRoots.values()][0];
    return undefined;
  }

  /** 用户消息更新管理页焦点。首次见到的目录还需要发现配置。 */
  private onSessionActivity(session: any, event?: any): void {
    const activeChanged = this.recordActiveSession(session, this.sessionIdOf(session), event);
    const cwd = session?.header?.cwd;
    if (typeof cwd !== "string" || cwd === "") {
      if (activeChanged) this.emitContextUsageIfChanged();
      return;
    }
    this.userChoseFocus = true;
    this.hostFocusSealed = true;
    const cached = this.cwdKey.get(projectKeyOf(resolve(cwd)));
    if (cached === undefined) {
      this.schedule(async () => {
        await this.rememberSession(session, true);
        await this.reconcileAll();
      });
      return;
    }
    if (cached === this.foregroundKey) {
      // 同一工作区里切到另一个会话：焦点键没变，但占用标签要改读新活动会话。
      if (activeChanged) this.emitContextUsageIfChanged();
      return;
    }
    this.foregroundKey = cached;
    this.emitUpdated();
  }

  /**
   * 记录最近的顶层活动会话，供无参占用查询优先选用。只有真正的用户回合才挪：
   * 子代理的活动、以及压缩注入的 surface-replace（同样是 user/message）都不能
   * 把选择从真实会话上抢走。返回活动会话是否真的变了。
   */
  private recordActiveSession(session: any, id: string | undefined, event?: any): boolean {
    if (id === undefined) return false;
    if (event?.surfaceOp?.op === "replace") return false;
    const header = session?.header;
    if (header?.origin === "subagent") return false;
    if (typeof header?.delegationDepth === "number" && header.delegationDepth > 0) return false;
    if (this.activeSessionId === id) return false;
    this.activeSessionId = id;
    return true;
  }

  /** 0.3 McpClientHost instance disposal; retains the per-name release ordering. */
  private releaseInstance(state: ProjectServerState): void {
    const name = state.effectiveName;
    const previous = this.nameRelease.get(name) ?? Promise.resolve();
    const current = previous.then(async () => {
      try {
        await state.lazy?.dispose();
        await state.instance?.dispose();
      } catch {
        // fiber 已随上下文销毁
      }
    }).finally(() => {
      if (this.nameRelease.get(name) === current) this.nameRelease.delete(name);
    });
    this.nameRelease.set(name, current);
  }

  /** 等到这个生效名上没有未完成的 dispose。等待期间新挂上的也要等完。 */
  private async waitForNameRelease(effectiveName: string): Promise<void> {
    let pending = this.nameRelease.get(effectiveName);
    while (pending !== undefined) {
      const current = pending;
      await current;
      const next = this.nameRelease.get(effectiveName);
      pending = next === current ? undefined : next;
    }
  }

  /**
   * 冷启动用的可见工作区。只读会话列表上的当前选中项。
   * `sessions.current()` 在恢复过程中指向正在恢复的会话，不能拿来校正焦点。
   */
  private hostVisibleCwd(): string | undefined {
    const listed = this.hostSessionList();
    return cwdOfListedSession(listed?.current, listed);
  }

  private hostSessionList(): any {
    try {
      const sessions = typeof this.ctx.get === "function" ? this.ctx.get("sessions") : this.ctx.sessions;
      return typeof sessions?.list === "function" ? sessions.list() : sessions?.list;
    } catch {
      return undefined;
    }
  }

  private liveSessionCwds(): string[] {
    const listed = this.hostSessionList();
    if (!Array.isArray(listed)) return [];
    return listed.map(cwdOfSessionRecord).filter((cwd): cwd is string => cwd !== undefined);
  }

  /** 多个会话同时恢复时，可见工作区不一定是最后一条 agent/created。只在冷启动那一轮调用。 */
  private async alignForegroundToHost(): Promise<void> {
    if (this.userChoseFocus) return;
    if (this.liveAgents().length < 2) return;
    const cwd = this.hostVisibleCwd();
    if (cwd === undefined) return;
    try {
      const root = await findProjectRoot(cwd);
      this.foregroundKey = this.rememberCwdKey(cwd, root);
    } catch {
      // 当前会话目录不可解析：保持事件顺序决定的焦点
    }
  }

  /** 在线 agent cwd、session/created 记下的根、进程 cwd。排序后比较，发现新工作区。 */
  private async liveDirectorySignature(): Promise<string> {
    const parts = this.liveSessionCwds();
    for (const agent of this.liveAgents()) {
      const cwd = agent?.session?.header?.cwd;
      if (typeof cwd === "string" && cwd !== "") parts.push(cwd);
    }
    for (const root of this.sessionRoots.values()) parts.push(root);
    try {
      parts.push(await findProjectRoot(process.cwd()));
    } catch {
      // 启动目录不可解析
    }
    parts.sort(byCodeUnit);
    return parts.join("\n");
  }

  // ── 项目发现与文件监听 ──────────────────────────────────────────────

  private async knownProjects(): Promise<string[]> {
    const map = new Map<string, string>();
    const directories = new Set([
      ...this.liveAgents().map((agent) => agent?.session?.header?.cwd),
      ...this.liveSessionCwds(),
      ...this.sessionRoots.values()
    ]);
    try {
      directories.add(process.cwd());
    } catch {
      // 启动目录不可解析：忽略
    }
    const roots = await Promise.all([...directories].filter((cwd): cwd is string =>
      typeof cwd === "string" && cwd !== "").map((cwd) => findProjectRoot(cwd).catch(() => undefined)));
    for (const root of roots) {
      if (root !== undefined) map.set(projectKeyOf(root), root);
    }
    for (const [key, entry] of this.projects) map.set(key, entry.projectRoot);
    return [...map.values()];
  }

  private async syncWatcher() {
    const roots = await this.knownProjects();
    const keys = roots.map((root) => projectKeyOf(root));
    keys.sort(byCodeUnit);
    const same = this.watchedFiles.length === keys.length && keys.every((key, index) => key === this.watchedFiles[index]);
    if (same) return;
    const old = this.watcher;
    this.watcher = undefined;
    if (old !== undefined) await this.closeWatcher(old);
    this.watchedFiles = keys;
    if (keys.length === 0 || this.disposed) return;
    // 只放行项目根、`.dsh` 和三个配置文件。chokidar 对每个未忽略的目录和文件
    // 各开一个 fs.watch；Windows 上文件监听也打开父目录句柄，句柄不关则删除
    // 停在 delete-pending（父目录 ENOTEMPTY，原路径重建 EPERM）。
    // depth 用 1：0 看不到 `.dsh` 里的文件；再深就会打开 lib、src 这一层。
    // 三个文件必须在集合里：目录重读只发新增和删除，内容变化靠文件自己的 fs.watch。
    // 不能改成只盯这三个路径。`.dsh` 还不存在时，chokidar 会退回监听项目根，
    // 并且只匹配根下名叫 mcp.yml 的文件，之后创建的 `.dsh/mcp.yml` 收不到。
    const allow = projectConfigWatchKeys(roots);
    const watcher = chokidar.watch(roots, {
      ignoreInitial: true,
      depth: 1,
      ignored: (candidate: string) => !allow.has(normalizePathKey(candidate))
    });
    // .mcp.json 与 .dsh/mcp.yml、.dsh/mcp.json 平级热重载：都按「已知项目根下的
    // 精确文件」比对，项目树里其它位置的同名文件（嵌套子目录的 .dsh/mcp.yml 等）不误触发。
    const ccFiles = new Set(roots.map((root) => normalizePathKey(projectMcpJsonFile(root))));
    const ymlFiles = new Set(roots.map((root) => normalizePathKey(projectMcpFile(root))));
    const jsonFiles = new Set(roots.map((root) => normalizePathKey(projectDshJsonFile(root))));
    const kick = (path: string) => {
      const key = normalizePathKey(path);
      if (ymlFiles.has(key) || jsonFiles.has(key) || (ccFiles.has(key) && mcpJsonLayerEnabled())) {
        this.configEpoch += 1;
        this.kick();
      }
    };
    watcher.on("add", kick);
    watcher.on("change", kick);
    watcher.on("unlink", kick);
    watcher.on("error", () => {
      // 保持监听；下一次事件仍会触发 reconcile
    });
    this.watcher = watcher;
  }

  // ── 用户层（~/.dsh/mcp.yml、~/.dsh/mcp.json、~/.dsh/profiles/<p>/mcp.json）──

  /** 用户层三个来源文件路径：缺省跟随 dshHome（`$DSH_HOME` 优先），注入项逐键覆盖。 */
  private resolveUserLayerPaths(): UserLayerPaths {
    const defaults = userLayerPathsIn(dshHomeDir());
    const provided = this.providers.userLayerPaths;
    return provided === undefined ? defaults : { ...defaults, ...provided };
  }

  /** 原生受管块文件通用读取（项目 yml 与用户层 yml 共用）。 */
  private async readNativeRows(path: string, source: McpRowSource, hasYmlMounts: boolean): Promise<{ rows: SourcedRow[]; ok: boolean; error: string | null; missing: boolean }> {
    let rows: SourcedRow[] = [];
    let ok = true;
    let error: string | null = null;
    let missing = false;
    try {
      this.noteConfigRead();
      const raw = await readPatchFile(path);
      for (const row of extractManagedRows(raw)) {
        const rawName = rowNameOf(row);
        if (rawName !== undefined) rows.push({ rawName, row, source, disabled: row.disabled === true });
      }
    } catch (catchError) {
      const message = catchError instanceof Error ? catchError.message : String(catchError);
      if (message.includes("ENOENT") && !hasYmlMounts) missing = true;
      else {
        ok = false;
        error = message;
      }
      rows = [];
    }
    return { rows, ok, error, missing };
  }

  /**
   * 读用户层三个来源并刷新缓存：profile JSON（profile 名可解析时）、用户 yml、用户 JSON。
   * 坏条目/文件级错误只告警（无项目归属，不进逐项目 diag）。
   */
  /**
   * 当前 profile 名，并挡下不能安全拼进 profiles 目录的值：`DSH_MCP_PROFILE`
   * 是外部输入，`../../somewhere` 会让 join 读到 profiles 目录之外。
   * 不合法按「解析不出」降级（不读 profile 层），并按门控告警一次。
   */
  private async resolveActiveProfileName(): Promise<string | undefined> {
    if (this.providers.activeProfile === undefined) return undefined;
    // Promise.resolve 包一层：注入的 activeProfile 若同步抛错，裸 .catch 会先 TypeError。
    const resolved = await Promise.resolve(this.providers.activeProfile()).catch(() => undefined);
    if (resolved === undefined) return undefined;
    if (isValidProfileName(resolved)) {
      this.warnGated("profile\u0000name", "", () => {});
      return resolved;
    }
    this.warnGated("profile\u0000name", resolved, () => {
      this.ctx.logger.warn(`profile 名 ${JSON.stringify(resolved)} 不合法（只允许字母数字开头，其后字母数字与 . _ -），已跳过 profile 用户层；请检查 ${PROFILE_ENV} 或宿主 profile 路径`);
    });
    return undefined;
  }

  private async readUserLayer(): Promise<void> {
    const paths = this.resolveUserLayerPaths();
    this.activeProfileName = await this.resolveActiveProfileName();
    const yml = await this.readNativeRows(paths.mcpYml, "dsh-user-yml", false);
    this.noteConfigRead();
    const json = await readDshJsonFile(paths.mcpJson, { source: "dsh-user", cwdPolicy: "host", projectRoot: "" });
    const profileYmlPath = this.activeProfileName === undefined ? null : profileMcpYmlFile(paths.profilesDir, this.activeProfileName);
    const profileJson = this.activeProfileName === undefined ? null : profileMcpJsonFile(paths.profilesDir, this.activeProfileName);
    const profileYml = profileYmlPath === null
      ? { rows: [] as SourcedRow[], ok: true, error: null, missing: true }
      : await this.readNativeRows(profileYmlPath, "dsh-profile-user-yml", false);
    const profile: JsonReadResult = profileJson === null
      ? { rows: [], entryErrors: [] }
      : (this.noteConfigRead(), await readDshJsonFile(profileJson, { source: "dsh-profile-user", cwdPolicy: "host", projectRoot: "" }));
    this.userLayer = {
      mcpYml: paths.mcpYml,
      mcpJson: paths.mcpJson,
      profileYml: profileYmlPath,
      profileJson,
      ymlRows: yml.rows,
      ymlError: yml.error,
      jsonRows: json.rows,
      jsonError: json.fileError ?? null,
      profileYmlRows: profileYml.rows,
      profileYmlError: profileYml.error,
      profileRows: profile.rows,
      profileError: profile.fileError ?? null
    };
    // 告警按「文件 + 问题集合」门控：同一个坏条目不随每次文件事件重刷。
    this.warnFileIssues(paths.mcpYml, `用户层 MCP（${paths.mcpYml}）`, yml.error ?? undefined, []);
    this.warnFileIssues(paths.mcpJson, `用户层 MCP（${paths.mcpJson}）`, json.fileError, jsonIssueNotes(json));
    if (profileYmlPath !== null) this.warnFileIssues(profileYmlPath, `用户层 MCP（${profileYmlPath}）`, profileYml.error ?? undefined, []);
    if (profileJson !== null) this.warnFileIssues(profileJson, `用户层 MCP（${profileJson}）`, profile.fileError, jsonIssueNotes(profile));
    this.warnInvalidToolGlobs(paths.mcpYml, `用户层 MCP（${paths.mcpYml}）`, yml.rows);
    this.warnInvalidToolGlobs(paths.mcpJson, `用户层 MCP（${paths.mcpJson}）`, json.rows);
    if (profileYmlPath !== null) this.warnInvalidToolGlobs(profileYmlPath, `用户层 MCP（${profileYmlPath}）`, profileYml.rows);
    if (profileJson !== null) this.warnInvalidToolGlobs(profileJson, `用户层 MCP（${profileJson}）`, profile.rows);
    if (json.formatHint !== undefined) {
      await this.writeGlobalDiag({ kind: "foreign-format", path: paths.mcpJson, message: json.formatHint });
    }
    const foreignPath = foreignUserMcpJsonFile(dirname(paths.mcpJson));
    if (!isSameFilePath(foreignPath, paths.mcpJson)) {
      this.noteConfigRead();
      const foreign = await readDshJsonFile(foreignPath, { source: "dsh-user", cwdPolicy: "host", projectRoot: "" });
      this.warnFileIssues(foreignPath, `用户层 MCP（${foreignPath}）`, foreign.fileError, jsonIssueNotes(foreign));
      if (foreign.formatHint !== undefined) {
        await this.writeGlobalDiag({ kind: "foreign-format", path: foreignPath, message: foreign.formatHint });
      }
    }
  }

  /**
   * 一个配置文件的文件级错误 + 坏条目告警（门控：集合不变则沉默）。
   * gateKey 只用于门控归属（不出现在文案里），label 是完整的告警前缀。
   */
  private warnFileIssues(gateKey: string, label: string, fileError: string | undefined, entryErrors: string[]): void {
    const notes = [...(fileError === undefined ? [] : [fileError]), ...entryErrors];
    this.warnGated("entries\u0000" + gateKey, notes.join("\u0001"), () => {
      for (const note of notes) this.ctx.logger.warn(`${label}：${note}`);
    });
  }

  /** 非法 glob 仍装载该行，但告警一次：matchToolGlob 会把编译失败当成永不命中。 */
  private warnInvalidToolGlobs(gateKey: string, label: string, rows: ReadonlyArray<{ rawName: string; row: PatchRow }>): void {
    const notes: string[] = [];
    for (const item of rows) {
      for (const pattern of invalidToolGlobs(toolFilterFromConfig(configFromPatchRow(item.row)))) {
        notes.push(`"${item.rawName}": 工具过滤 glob 无效（${pattern}），该模式不会命中任何工具`);
      }
    }
    this.warnGated("globs\u0000" + gateKey, notes.join("\u0001"), () => {
      for (const note of notes) this.ctx.logger.warn(`${label}：${note}`);
    });
  }

  /**
   * 监听用户层具体文件（与项目层的精确路径过滤同构；不监视家目录递归：
   * 探针实测 chokidar v5 盯「父目录已存在的缺失文件」能在创建时补发 add，而盯
   * 不存在的目录则永久瞎——具体文件路径是更稳的监听形态）。
   */
  private async syncUserWatcher(): Promise<void> {
    const paths = this.resolveUserLayerPaths();
    const foreignPath = foreignUserMcpJsonFile(dirname(paths.mcpJson));
    const targets = [
      paths.mcpYml,
      paths.mcpJson,
      ...(this.userLayer.profileYml === null ? [] : [this.userLayer.profileYml]),
      ...(this.userLayer.profileJson === null ? [] : [this.userLayer.profileJson]),
      // allowlist 模式下 CLI 改信任表必须立刻触发对账：宿主可能长时间没有
      // 其它文件事件，等下一次项目变更才生效会让命令行看起来「没作用」。
      ...(this.projectTrustMode === "allowlist" ? [this.trustFilePath()] : []),
      ...(isSameFilePath(foreignPath, paths.mcpJson) ? [] : [foreignPath])
    ];
    // 排序只用于跨轮次相等性比较，须与 locale 无关保持稳定：统一走 byCodeUnit
    // （UTF-16 码元序，与 Array#sort 默认逐字节等价，不经 locale collator），
    // 比较器显式化是静态分析要求，也是本仓的排序口径声明。
    const keys = targets.map((target) => normalizePathKey(target));
    keys.sort(byCodeUnit);
    const same = this.userWatchedPaths.length === keys.length && keys.every((key, index) => key === this.userWatchedPaths[index]);
    if (same) return;
    const old = this.userWatcher;
    this.userWatcher = undefined;
    if (old !== undefined) await this.closeWatcher(old);
    this.userWatchedPaths = keys;
    if (keys.length === 0 || this.disposed) return;
    const watcher = chokidar.watch(targets, {
      ignoreInitial: true,
      depth: 0
    });
    const watched = new Set(keys);
    const onEvent = (path: string) => {
      if (watched.has(normalizePathKey(path))) {
        this.configEpoch += 1;
        this.kick();
      }
    };
    watcher.on("add", onEvent);
    watcher.on("change", onEvent);
    watcher.on("unlink", onEvent);
    watcher.on("error", () => {
      // 保持监听；错误不炸宿主
    });
    this.userWatcher = watcher;
  }

  /** close 卡住时不能堵死对账链：新工作区的装载已经在前面完成。 */
  private async closeWatcher(watcher: { close: () => Promise<void> }): Promise<void> {
    await Promise.race([
      watcher.close().catch(() => {}),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000);
        timer.unref?.();
      })
    ]);
  }

  private noteConfigRead(): void {
    this.configReadCount += 1;
  }

  private nowMs(): number {
    return this.providers.now?.() ?? Date.now();
  }

  private remountBackoffMs(): number {
    return this.providers.healthRemountBackoffMs ?? HEALTH_REMOUNT_BACKOFF_MS;
  }

  private remountLimit(): number {
    return this.providers.healthRemountLimit ?? HEALTH_REMOUNT_LIMIT;
  }

  /**
   * `missing` 只表示路径不存在（ENOENT / ENOTDIR，或注入的 stat 明确返回 null）。
   * EACCES 等其它错误是 `unreadable`：不能当成文件已删除，否则未信任分支会删掉诊断。
   */
  private async statConfigFile(path: string): Promise<{ mtimeMs: number; size: number } | "missing" | "unreadable"> {
    try {
      if (this.providers.statFile !== undefined) {
        const injected = await this.providers.statFile(path);
        if (injected === null) return "missing";
        return injected;
      }
      const info = await stat(path);
      return { mtimeMs: info.mtimeMs, size: info.size };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return "missing";
      return "unreadable";
    }
  }

  /** 已知项目的 3 个配置路径 + 用户层 3 路径（及对方全局文件）的 mtimeMs+size 指纹。 */
  private async configFingerprintSignature(roots: string[], hostGlobalNames: string[]): Promise<{ signature: string; unreadable: boolean }> {
    const paths = new Set<string>();
    for (const root of roots) {
      paths.add(normalizePathKey(projectMcpFile(root)));
      paths.add(normalizePathKey(projectDshJsonFile(root)));
      paths.add(normalizePathKey(projectMcpJsonFile(root)));
    }
    const user = this.resolveUserLayerPaths();
    paths.add(normalizePathKey(user.mcpYml));
    paths.add(normalizePathKey(user.mcpJson));
    // 每次现取 profile 名：缓存的 activeProfileName 在跳过重读时不会刷新，
    // 运行中改 DSH_MCP_PROFILE / 宿主 profile 必须让指纹失配从而重读 profile 层。
    const profileName = await this.resolveActiveProfileName();
    if (profileName !== undefined) {
      paths.add(normalizePathKey(profileMcpYmlFile(user.profilesDir, profileName)));
      paths.add(normalizePathKey(profileMcpJsonFile(user.profilesDir, profileName)));
    }
    paths.add(normalizePathKey(foreignUserMcpJsonFile(dirname(user.mcpJson))));
    const files = [...paths];
    files.sort(byCodeUnit);
    const host = [...hostGlobalNames];
    host.sort(byCodeUnit);
    const parts: string[] = [
      `cc=${mcpJsonLayerEnabled() ? "1" : "0"}`,
      `profile=${profileName ?? ""}`,
      `host=${host.join(",")}`
    ];
    // 纯只读 stat 且每轮对账都跑：并发发起，顺序仍按排序后的 paths（Promise.all 保序）。
    const stats = await Promise.all(files.map((file) => this.statConfigFile(file)));
    let unreadable = false;
    for (let index = 0; index < files.length; index++) {
      const fp = stats[index];
      const file = files[index];
      if (fp === "missing") parts.push(`${file}:missing`);
      else if (fp === "unreadable") {
        unreadable = true;
        parts.push(`${file}:unreadable`);
      } else parts.push(`${file}:${Math.round(fp.mtimeMs)}:${fp.size}`);
    }
    return { signature: parts.join("\n"), unreadable };
  }

  private async shouldSkipConfigReread(roots: string[], hostGlobalNames: string[]): Promise<{ skip: boolean; signature: string }> {
    const finger = await this.configFingerprintSignature(roots, hostGlobalNames);
    const signature = finger.signature;
    // 读不了就不能沿用上一轮期望：权限恢复后要重新打开文件。
    if (finger.unreadable) return { skip: false, signature };
    if (this.lastFingerprintSig === "") return { skip: false, signature };
    if (this.configEpoch !== this.lastFingerprintEpoch) return { skip: false, signature };
    for (const entry of this.projects.values()) {
      const hasYmlMounts = [...entry.servers.values()].some((state) => state.source === "dsh-project" || state.source === undefined);
      if (!hasYmlMounts) continue;
      if (await this.statConfigFile(projectMcpFile(entry.projectRoot)) === "missing") return { skip: false, signature };
    }
    return { skip: signature === this.lastFingerprintSig, signature };
  }

  // ── 核心 reconcile ───────────────────────────────────────────────────

  /**
   * 全量对账：重算项目集合 → 读全部项目文件 → 计算生效名 → 逐项目装载/
   * 卸载 → 重扫各会话 deny。文件事件、新 agent、插件热更都汇到这里。
   * 成功结束时 emit `projectMcp/updated`（无载荷）；中途退出或抛错不发。
   * fiber 若在对账结束后才变为 active/failed，再发一次（见 emitMountSettled）。
   */
  async reconcileAll(): Promise<void> {
    if (this.disposed) return;
    this.reconcileCount++;
    this.reconciling = true;
    try {
      await this.reconcileAllInner();
    } finally {
      this.reconciling = false;
    }
  }

  /** 对账正文。成功才 emit；抛错时调用方清掉 `reconciling`，事件不发。 */
  private async reconcileAllInner(): Promise<void> {
    // 信任表每轮重读：CLI 在宿主运行时改了文件也要生效（签名变化会作废配置指纹）。
    await this.refreshTrust();
    const roots = await this.knownProjects();
    const hostGlobalNames = await this.providers.globalNames().catch(() => []);
    const { skip: skipReread, signature } = await this.shouldSkipConfigReread(roots, hostGlobalNames);
    if (!skipReread) {
      await this.readUserLayer();
    }

    const globalMerged = mergeSourcedRows([this.userLayer.profileYmlRows, this.userLayer.profileRows, this.userLayer.ymlRows, this.userLayer.jsonRows]);
    this.lastGlobalDesired = globalMerged.rows;
    this.globalCatalogScanned = true;
    const hostTaken = new Set(hostGlobalNames);
    const globalMountable = new Set(globalMerged.rows.map((row) => row.rawName).filter((rawName) => !hostTaken.has(rawName)));

    const desiredByProject = await this.collectDesiredProjects(roots, globalMountable, skipReread, signature);
    await this.reportGlobalShadows(globalMerged.shadowedGlobal, globalMerged.shadowedIdentity);

    const catalogProjects = [...desiredByProject.values()].map((entry) => ({
      projectRoot: entry.projectRoot,
      names: entry.rows.map((row) => row.rawName)
    }));
    const globalNames = [...hostGlobalNames, ...globalMerged.rows.map((row) => row.rawName)];
    this.effective = effectiveServerNames(catalogProjects, globalNames, this.mountedEagerNames(desiredByProject));

    await this.refreshAgentProjects();
    await this.clearClosedWorkspaceFocus();
    // Mount and release operations share the host's effective server names.
    await [...desiredByProject].reduce(
      (pending, [key, entry]) => pending.then(() => this.reconcileProject(key, entry)),
      Promise.resolve()
    );
    await this.reconcileGlobals(globalMerged.rows, hostGlobalNames);
    this.prunePerProjectState(new Set(desiredByProject.keys()));
    this.syncLazyProxies();
    await this.remountUnhealthy();
    this.sweepRestrictions();
    this.inspectToolBudgets();
    await this.writeSummaries();
    await this.refreshWatchersAfterReconcile();
    this.emitUpdated();
  }

  private mountedEagerNames(desired: ReadonlyMap<string, { rows: DesiredProjectRow[] }>): Map<string, string> {
    const retained = new Map<string, string>();
    for (const [key, entry] of desired) {
      const mounted = this.projects.get(key)?.servers;
      for (const { rawName, row } of entry.rows) {
        const state = mounted?.get(rawName);
        if (state?.instance === undefined || row.disabled === true || row.config?.mode === "lazy") continue;
        retained.set(key + "\0" + rawName, state.effectiveName);
      }
    }
    return retained;
  }

  /** 项目扫描和缓存提交保持原有顺序；跳过重读时不提交新的指纹。 */
  private async collectDesiredProjects(roots: string[], globalMountable: Set<string>, skipReread: boolean, signature: string): Promise<Map<string, { projectRoot: string; rows: DesiredProjectRow[] }>> {
    const desired = new Map<string, { projectRoot: string; rows: DesiredProjectRow[] }>();
    for (const projectRoot of roots) {
      const key = projectKeyOf(projectRoot);
      const cached = skipReread ? this.lastScanDesired.get(key) : undefined;
      desired.set(key, cached ?? await this.scanProject(projectRoot, globalMountable));
    }
    if (!skipReread) {
      this.lastScanDesired = new Map(desired);
      this.lastFingerprintSig = signature;
      this.lastFingerprintEpoch = this.configEpoch;
    }
    return desired;
  }

  /** 监听失败不影响本轮已完成的装载，也不阻止成功事件。 */
  private async refreshWatchersAfterReconcile(): Promise<void> {
    try {
      this.liveWatchSig = await this.liveDirectorySignature();
    } catch {
      // 签名失败不影响本轮已完成的装载；下次补扫会再比
    }
    try {
      await this.syncWatcher();
      await this.syncUserWatcher();
    } catch (error) {
      this.ctx.logger.warn(`项目 MCP 文件监听更新失败：${error instanceof Error ? error.message : String(error)}（本轮装载不受影响）`);
    }
  }

  /**
   * 快照可能变了：宿主监听后再读 `snapshot()`。无载荷、不带 diff。
   * 对账成功结束发一次；装载 fiber 在对账结束后才 settle 时再发一次。
   * 浏览器 SSE 仍由配套 UI 自建。监听方抛错只记一条 warn，不让对账失败。
   */
  private emitUpdated(): void {
    if (this.disposed) return;
    try {
      (this.ctx as Context).emit(PROJECT_MCP_UPDATED_EVENT);
    } catch (error) {
      this.ctx.logger?.warn?.(`项目 MCP 变更事件投递失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 对账已经结束才把 phase 写成 active/failed 时补一次推送。对账进行中不发，收尾那一次已经覆盖。 */
  private emitMountSettled(): void {
    if (this.disposed || this.reconciling) return;
    this.emitUpdated();
  }

  /** 订阅快照变更（对账结束，以及其后的装载 settle）。返回退订函数。 */
  subscribeUpdated(listener: () => void): () => void {
    const off = (this.ctx as Context).on(PROJECT_MCP_UPDATED_EVENT, listener);
    return () => {
      try {
        off();
      } catch {
        // 宿主 ctx 已销毁时退订可能失败；静默即可。
      }
    };
  }

  /**
   * 单个项目的扫描：读三个项目层来源 → 与用户层行合并 → 记诊断/告警 → 返回该项目
   * 的期望行。项目侧压制集合（suppressedGlobals）在这里落库，只收「本轮真会全局
   * 装载的名字」。
   */
  private async scanProject(projectRoot: string, globalMountable: Set<string>): Promise<{ projectRoot: string; rows: DesiredProjectRow[] }> {
    const key = projectKeyOf(projectRoot);
    // 信任门：未信任的 workspace 连配置文件都不读——stdio 行是可执行代码载体，
    // 读取之后的每一步（解析、展开、spawn）都可能产生副作用。已经装载过的行由
    // reconcileProject 按空期望集卸载；这里只保证不再产生新期望。
    if (this.projectTrustMode === "allowlist" && !isTrustedIn(this.trustDoc, projectRoot)) {
      this.suppressedGlobals.set(key, new Set());
      // 上一次信任时留下的分文件目录必须作废：snapshot 从它拼行视图，残留行会让
      // 管理页显示已经不存在的服务器。
      this.lastScanFiles.delete(key);
      // 只 stat 三个项目层文件在不在，不 readFile：有文件才留工作区级诊断，
      // 没有文件则删掉上一份，保持零配置不留痕。
      await this.noteUntrustedProject(key, projectRoot);
      this.warnUntrustedOnce(key, projectRoot);
      this.scanDiagWritten.delete(key);
      return { projectRoot, rows: [] };
    }
    this.untrustedDiagRoots.delete(key);
    this.scanDiagWritten.delete(key);
    const userPaths = this.resolveUserLayerPaths();
    // 只数 yml 来源的装载实例：用户层行同样落在 entry.servers 里，拿总数
    // 会把「纯用户层挂载」误判成「yml 装载后文件被删」，产生假 ENOENT 诊断。
    const hasYmlMounts = [...(this.projects.get(key)?.servers.values() ?? [])].some((state) => state.source === "dsh-project" || state.source === undefined);
    // 家目录（或 DSH_HOME 所在目录）本身就是已知项目时，<home>/.dsh/mcp.yml|json
    // 与用户层文件是同一份文件：项目层必须跳过，否则同一行会被挂两次
    // （全局一条 + 该项目一条 p<hash>_…）。
    const ymlPath = projectMcpFile(projectRoot);
    const jsonPath = projectDshJsonFile(projectRoot);
    const yml = isSameFilePath(ymlPath, userPaths.mcpYml)
      ? { rows: [], ok: true, error: null, missing: false }
      : await this.readNativeRows(ymlPath, "dsh-project", hasYmlMounts);
    const projectJson: JsonReadResult = isSameFilePath(jsonPath, userPaths.mcpJson)
      ? { rows: [], entryErrors: [] }
      : (this.noteConfigRead(), await readDshJsonFile(jsonPath, { source: "dsh-project-json", cwdPolicy: "project", projectRoot }));
    const cc: JsonReadResult = mcpJsonLayerEnabled()
      ? (this.noteConfigRead(), await readMcpJsonFile(projectMcpJsonFile(projectRoot), projectRoot))
      : { rows: [], entryErrors: [] };
    // 影子优先级：.dsh/mcp.yml > .dsh/mcp.json > .mcp.json > profile yml > profile json > 用户 yml > 用户 json。
    const merged = mergeSourcedRows([yml.rows, projectJson.rows, cc.rows, this.userLayer.profileYmlRows, this.userLayer.profileRows, this.userLayer.ymlRows, this.userLayer.jsonRows]);
    // 归因过滤：纯用户层之间的重复定义与本项目无关（否则零配置项目也会被写
    // 项目诊断、各刷一遍同样的告警），只保留至少一侧是项目层行的条目。
    const identityShadows = merged.shadowedIdentity.filter((shadow) => isProjectLayerSource(shadow.source) || isProjectLayerSource(shadow.winnerSource));
    // 跨来源同服务去重告警：unityMCP 与 unity-mcp 这类「一个服务器两个名字」的
    // 冗余定义，只装载高优先级层一条，被剔除的必须可见，不能静默消失。
    const shadowChanged = this.warnIdentityShadows(key, projectRoot, identityShadows);
    const ownRows = merged.rows.filter((row) => isProjectLayerSource(row.source));
    // 项目侧压制：被本项目自身行遮蔽的全局行，在本会话 deny 掉（全局实例仍只挂一条）。
    // 只收本轮真会全局装载的名字：disabled 占名行与被宿主 patch 拒掉的名字都不会
    // 产生全局实例，deny 它们只会命中项目自己（或宿主 patch）的同名工具。
    const suppressed = new Set(merged.shadowedUser.filter((rawName) => globalMountable.has(rawName)));
    this.suppressedGlobals.set(key, suppressed);
    // 诊断只记有信息量的扫描：异常，或确实解析出了项目自身配置行。干净且无配置的
    // 项目不写任何记录——用户层行落到每个项目不算该项目的事件。
    const diag = buildScanDiag({ yml, projectJson, cc, ownRows, shadowedOwnCc: merged.shadowedOwnCc, suppressed, identityShadows, shadowChanged });
    if (diag !== null) {
      // 没有可装载行时 projects 不会建条目；记下这次 scan，收尾才改写摘要而不是删文件。
      this.scanDiagWritten.add(key);
      await this.writeDiag(projectRoot, diag);
    }
    this.warnFileIssues(key + "\u0000json", `项目 MCP（.dsh/${JSON_MCP_FILE}，${projectRoot}）`, projectJson.fileError, jsonIssueNotes(projectJson));
    this.warnFileIssues(key + "\u0000cc", `项目 MCP（${CC_PROJECT_FILE}，${projectRoot}）`, cc.fileError, jsonIssueNotes(cc));
    this.warnInvalidToolGlobs(key + "\u0000yml", `项目 MCP（.dsh/${MCP_YML_FILE}，${projectRoot}）`, yml.rows);
    this.warnInvalidToolGlobs(key + "\u0000json", `项目 MCP（.dsh/${JSON_MCP_FILE}，${projectRoot}）`, projectJson.rows);
    this.warnInvalidToolGlobs(key + "\u0000cc", `项目 MCP（${CC_PROJECT_FILE}，${projectRoot}）`, cc.rows);
    this.lastScanFiles.set(key, {
      projectRoot,
      skipYmlPartition: isSameFilePath(ymlPath, userPaths.mcpYml),
      ymlPath,
      ymlRows: yml.rows.map((item) => item.row),
      ymlError: yml.error,
      ymlOk: yml.ok,
      ymlMissing: yml.missing,
      skipJsonPartition: isSameFilePath(jsonPath, userPaths.mcpJson),
      jsonPath,
      json: projectJson,
      ccEnabled: mcpJsonLayerEnabled(),
      ccPath: projectMcpJsonFile(projectRoot),
      cc
    });
    // 源级隔离：某个源坏了只清空该源的 rows（读取器已保证），其余源照常进
    // desired。绝不能整项目一票否决——那会把坏文件的代价转嫁给好文件的行。
    // 项目容器只装项目层行；用户层行由全局容器装载（见 reconcileGlobals）。
    return { projectRoot, rows: ownRows };
  }

  /**
   * 项目层同服务剔除的告警 + 变更门控：剔除集与上次一致就沉默——否则任何文件
   * 事件都会让每个已知项目各刷一遍同样的告警（规模 = 对账次数 × 项目数 × 重复
   * 行数）。返回 shadowChanged 供 scan 诊断写入条件（buildScanDiag）使用。
   */
  private warnIdentityShadows(key: string, projectRoot: string, identityShadows: IdentityShadow[]): boolean {
    const shadowSig = identityShadowSignature(identityShadows);
    const prevShadowSig = this.identityShadowSigs.get(key);
    const shadowChanged = shadowSig !== prevShadowSig;
    if (shadowSig === "") this.identityShadowSigs.delete(key);
    else this.identityShadowSigs.set(key, shadowSig);
    if (shadowChanged) {
      for (const shadow of identityShadows) {
        this.ctx.logger.warn(`项目 MCP（${projectRoot}）：跳过重复服务定义 "${shadow.name}"（与 "${shadow.winner}" 为同一服务，${shadow.reason === "normname" ? "归一化名称相同" : "命令与参数相同"}，按层优先级保留高优先级定义）；确属不同服务器请改名或调整命令与参数`);
      }
    }
    return shadowChanged;
  }

  /**
   * 用户层内部遮蔽的全局归因：同名（shadowedGlobal）与同服务/归一名
   * （shadowedIdentity 的两侧都是用户层）都只告警一次并写全局诊断。
   * 此前同名遮蔽零可见性、同服务遮蔽按项目重复归因。
   */
  private async reportGlobalShadows(shadowedGlobal: GlobalShadow[], shadowedIdentity: IdentityShadow[]): Promise<void> {
    const identityGlobal = shadowedIdentity.filter((shadow) => !isProjectLayerSource(shadow.source) && !isProjectLayerSource(shadow.winnerSource));
    const signature = globalShadowSignature(shadowedGlobal) + "\u0002" + identityShadowSignature(identityGlobal);
    let changed = false;
    this.warnGated("gshadow\u0000global", shadowedGlobal.length === 0 && identityGlobal.length === 0 ? "" : signature, () => {
      changed = true;
      for (const shadow of shadowedGlobal) {
        this.ctx.logger.warn(`全局用户层 MCP "${shadow.name}"（${shadow.source}）未装载：同名服务器已由更高优先层 ${shadow.winnerSource} 的 "${shadow.winner}" 占用`);
      }
      for (const shadow of identityGlobal) {
        this.ctx.logger.warn(`全局用户层 MCP：跳过重复服务定义 "${shadow.name}"（${shadow.source}，与 ${shadow.winnerSource} 的 "${shadow.winner}" 为同一服务，${shadow.reason === "normname" ? "归一化名称相同" : "命令与参数相同"}）；确属不同服务器请改名或调整命令与参数`);
      }
    });
    if (changed && (shadowedGlobal.length > 0 || identityGlobal.length > 0)) {
      await this.writeGlobalDiag({
        kind: "shadow",
        ...(shadowedGlobal.length > 0 ? { shadowedByHigherLayer: shadowedGlobal } : {}),
        ...(identityGlobal.length > 0 ? { shadowedIdentity: identityGlobal } : {})
      });
    }
  }

  private pruneKeyed(
    store: { keys(): Iterable<string>; delete(key: string): boolean },
    knownKeys: Set<string>
  ): void {
    for (const key of store.keys()) {
      if (!knownKeys.has(key)) store.delete(key);
    }
  }

  /** 逐项目状态表按本轮已知项目剪枝（projects 的保留是有意为之，见 reconcileProject）。 */
  private prunePerProjectState(knownKeys: Set<string>): void {
    for (const store of [
      this.suppressedGlobals,
      this.identityShadowSigs,
      this.lastScanDesired,
      this.lastScanFiles,
      this.untrustedDiagRoots,
      this.scanDiagWritten
    ]) {
      this.pruneKeyed(store, knownKeys);
    }
    this.pruneWarnGates(knownKeys);
  }

  private isStaleProjectFileGate(gate: string, knownKeys: Set<string>): boolean {
    if (!gate.startsWith("entries\u0000") && !gate.startsWith("globs\u0000")) return false;
    const rest = gate.slice(gate.indexOf("\u0000") + 1);
    const sep = rest.lastIndexOf("\u0000");
    if (sep <= 0) return false;
    const suffix = rest.slice(sep + 1);
    if (suffix !== "yml" && suffix !== "json" && suffix !== "cc") return false;
    return !knownKeys.has(rest.slice(0, sep));
  }

  /**
   * 告警门控按已知项目剪：`entries\0` / `globs\0` 里带项目键的前缀、以及已不在
   * 装载集里的 `budget\0<effectiveName>`。用户层路径门控与 profile 名门控保留。
   */
  private pruneWarnGates(knownKeys: Set<string>): void {
    const liveBudget = new Set<string>();
    for (const entry of this.projects.values()) {
      for (const state of entry.servers.values()) liveBudget.add(state.effectiveName);
    }
    for (const state of this.globalServers.values()) liveBudget.add(state.effectiveName);
    for (const gate of this.warnGates.keys()) {
      if (gate.startsWith("budget\u0000")) {
        if (!liveBudget.has(gate.slice("budget\u0000".length))) this.warnGates.delete(gate);
        continue;
      }
      if (this.isStaleProjectFileGate(gate, knownKeys)) this.warnGates.delete(gate);
    }
  }

  private async reconcileProject(key: string, entry: { projectRoot: string; rows: DesiredProjectRow[] }) {
    let project = this.projects.get(key);
    if (project === undefined) {
      // 只为「确实有行要装载」的项目建条目：否则会话/进程访问过的每个目录都会
      // 永久留在 projects 里（knownProjects 会一直把它带上），零配置项目也就
      // 不该算作已知项目。已有条目保留，用于卸载后仍能在快照里看到该文件。
      if (entry.rows.length === 0) return;
      project = { projectRoot: entry.projectRoot, servers: new Map() };
      this.projects.set(key, project);
      const names = entry.rows.map((row) => row.rawName).join("、");
      this.ctx.logger.info?.(`项目 MCP：开始装载 ${entry.projectRoot}（${names}）`);
    }
    await this.reconcileContainer(this.projectContainer(key, project), entry.rows);
  }

  /** 全局（用户层）对账：与项目数量无关，宿主级只挂一条连接。 */
  private async reconcileGlobals(rows: DesiredProjectRow[], hostGlobalNames: string[]): Promise<void> {
    const taken = new Set(hostGlobalNames);
    const desired: DesiredProjectRow[] = [];
    const blocked = new Set<string>();
    for (const row of rows) {
      if (taken.has(row.rawName)) {
        // 宿主 patch 行已占用同名 serverName：跳过而不是改名，避免与全局 patch 行冲突。
        blocked.add(row.rawName);
        continue;
      }
      desired.push(row);
    }
    // 告警门控：blocked 集合不变就沉默（skipReasons 照写，快照始终能看到原因）。
    const blockedNames = [...blocked];
    blockedNames.sort(byCodeUnit);
    for (const rawName of blockedNames) {
      this.skipReasons.set(GLOBAL_SCOPE_KEY + "\u0000" + rawName, "name-taken");
    }
    this.warnGated("blocked\u0000global", blockedNames.join("\u0000"), () => {
      for (const rawName of blockedNames) {
        this.ctx.logger.warn(`全局用户层 MCP "${rawName}" 未装载：同名服务器已由宿主全局 patch 行（bundle 层或 profile patch 层）占用；请改名或从用户层移除`);
      }
    });
    await this.reconcileContainer(this.globalMountContainer(), desired, blocked, rows);
  }

  private globalMountContainer(): MountContainer {
    return {
      scope: "global",
      key: GLOBAL_SCOPE_KEY,
      projectRoot: "",
      servers: this.globalServers,
      isCurrent: (state) => this.globalServers.get(state.rawName) === state,
      effectiveNameOf: (rawName) => rawName,
      diag: (event) => this.writeGlobalDiag(event),
      label: "全局用户层 MCP"
    };
  }

  private projectContainer(key: string, project: ProjectEntry): MountContainer {
    return {
      scope: "project",
      key,
      projectRoot: project.projectRoot,
      servers: project.servers,
      isCurrent: (state) => this.projects.get(key) === project && project.servers.get(state.rawName) === state,
      effectiveNameOf: (rawName) => this.effective.get(key + "\u0000" + rawName),
      diag: (event) => this.writeDiag(project.projectRoot, event),
      label: `项目 MCP（${project.projectRoot}）`
    };
  }

  /** 装载容器的通用对账（项目层与全局层共用）：算变更计划 → 卸载 → 装载。 */
  private async reconcileContainer(container: MountContainer, desired: DesiredProjectRow[], blocked: Set<string> = new Set(), catalog: DesiredProjectRow[] = desired): Promise<void> {
    const current = [...container.servers.values()].map((state) => ({ rawName: state.rawName, effectiveName: state.effectiveName, row: state.row }));
    // 全局行保持原名：生效名映射就地合成，避免污染项目生效名表。
    const effectiveMap = container.scope === "global"
      ? new Map(desired.map((item) => [GLOBAL_SCOPE_KEY + "\u0000" + item.rawName, item.rawName]))
      : this.effective;
    const plan = planProjectChanges(current, desired, effectiveMap, container.key);
    // 清理死键：从未挂上（被跳过）的行若从文件里删掉，既不在 toMount 也不在
    // toUnmount，其 skipReasons 标记没人再触碰——按配置目录剪掉，不能按本轮
    // 装载集。
    // blocked（撞名被拒）的行保留其标记，供快照展示 skipReason。
    const catalogNames = new Set([...catalog.map((item) => item.rawName), ...blocked]);
    const markPrefix = container.key + "\u0000";
    for (const markKey of this.skipReasons.keys()) {
      if (markKey.startsWith(markPrefix) && !catalogNames.has(markKey.slice(markPrefix.length))) this.skipReasons.delete(markKey);
    }
    // 先卸载（同名重装载必须先释放 serverName 预留），再装载。
    for (const rawName of plan.toUnmount) {
      await this.unmountServer(container, rawName);
      this.skipReasons.delete(container.key + "\u0000" + rawName);
    }
    // 仍挂着的行就地换成本轮 desired（含只改 tools.allow/deny），再 kickSweep 即可，不必拆连接。
    for (const item of desired) {
      const state = container.servers.get(item.rawName);
      if (state === undefined) continue;
      state.row = item.row;
      state.source = item.source;
    }
    for (const item of plan.toMount) {
      const skip = await this.mountServer(container, item);
      const markKey = container.key + "\u0000" + item.rawName;
      if (skip === undefined) this.skipReasons.delete(markKey);
      else this.skipReasons.set(markKey, skip);
    }
  }

  // ── 装载诊断（项目：<dshHome>/mcp-diag/<hash>.json；全局：<dshHome>/.mcp-diag.json）──
  // 不写进用户工作区。调用方只在有异常或有配置行时写入：无配置的干净项目不创建文件。
  // allowlist 下未信任但磁盘上存在项目层文件时例外：不读取内容，只写工作区级
  // `summary.untrusted` 与一条 `untrusted` 事件。
  // 文件形态：`{ project?, summary?, events: [...] }`（旧版纯数组读入后当作 events）。

  private diagHome(): string {
    return dirname(this.resolveUserLayerPaths().mcpYml);
  }

  private async writeDiag(projectRoot: string, event: Record<string, unknown>): Promise<void> {
    await this.writeDiagAt(projectDiagFile(this.diagHome(), projectRoot), event, undefined, projectRoot);
    await this.removeLegacyProjectDiag(projectRoot);
  }

  /** 全局诊断落 dshHome 根（与用户层 mcp.yml 同目录：注入 userLayerPaths 时同样跟随注入值）。 */
  private async writeGlobalDiag(event: Record<string, unknown>): Promise<void> {
    const { mcpYml } = this.resolveUserLayerPaths();
    await this.writeDiagAt(join(dirname(mcpYml), DIAG_FILE), event);
  }

  /** 删掉曾经写进工作区的诊断和它的锁。配置文件不动。 */
  private async removeLegacyProjectDiag(projectRoot: string): Promise<void> {
    const path = legacyProjectDiagFile(projectRoot);
    await rm(path, { force: true }).catch(() => {});
    await rm(path + ".mcp-project.lock", { force: true }).catch(() => {});
  }

  private async writeDiagAt(path: string, event?: Record<string, unknown>, summary?: DiagSummary, projectRoot?: string): Promise<void> {
    try {
      await withPatchLock(path, async () => {
        const tmp = path + `.tmp-${process.pid}`;
        try {
          let doc: DiagDocument = { events: [] };
          try {
            doc = parseDiagDocument(JSON.parse(await readFile(path, "utf8")));
          } catch {
            doc = { events: [] };
          }
          if (event !== undefined && !isRepeatUntrustedEvent(doc.events, event)) {
            doc.events.push({ ts: new Date().toISOString(), ...event });
            if (doc.events.length > 30) doc.events = doc.events.slice(-30);
          }
          if (summary !== undefined) doc.summary = summary;
          const project = projectRoot ?? doc.project;
          const payload = {
            ...(project === undefined || project === "" ? {} : { project }),
            ...(doc.summary === undefined ? {} : { summary: doc.summary }),
            events: doc.events
          };
          await mkdir(dirname(path), { recursive: true });
          await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
          await rename(tmp, path);
        } catch {
          await rm(tmp, { force: true }).catch(() => {});
          throw new Error("写入诊断文件失败");
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.ctx.logger.warn(`写入诊断 ${path} 失败：${message}（本轮 summary 可能未落盘）`);
    }
  }

  /** 跳过标记全部按故障/跳过原因计入摘要；`idle` 已不再产生（见 `DiagSummary.idle`）。 */
  private collectSkipMarks(
    key: string,
    addUnhealthy: (name: string, reason: string) => void
  ): void {
    const prefix = key + "\u0000";
    for (const [mark, reason] of this.skipReasons) {
      if (mark.startsWith(prefix)) addUnhealthy(mark.slice(prefix.length), reason);
    }
  }

  private summarizeScope(key: string, servers: Map<string, ProjectServerState>, catalog: DesiredProjectRow[], at: string, projects?: number): DiagSummary {
    const skippedByReason: Record<string, number> = {};
    const unhealthy: DiagUnhealthy[] = [];
    const seenUnhealthy = new Set<string>();
    const addUnhealthy = (name: string, reason: string) => {
      if (seenUnhealthy.has(name)) return;
      seenUnhealthy.add(name);
      unhealthy.push({ name, reason });
      skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
    };
    let mounted = 0;
    for (const state of servers.values()) {
      const health = this.healthByMount.get(this.healthKey(key, state.rawName));
      if (health?.givenUp === true) {
        addUnhealthy(state.rawName, "give-up");
        continue;
      }
      if (state.phase === "active" || state.phase === "mounting") mounted += 1;
      if (state.phase === "failed") addUnhealthy(state.rawName, state.error ?? "failed");
    }
    this.collectSkipMarks(key, addUnhealthy);
    return {
      at,
      ...(projects === undefined ? {} : { projects }),
      rows: catalog.length,
      mounted,
      skippedByReason,
      unhealthy,
      ...(this.toolBudgetHits.get(key)?.length ? { toolBudget: this.toolBudgetHits.get(key) } : {})
    };
  }

  private async writeSummaries(): Promise<void> {
    const at = new Date().toISOString();
    // 诊断写盘有意逐工作区串行：避免多工作区同时竞争文件锁与原子 rename，并保持告警日志顺序稳定。
    for (const [key, entry] of this.projects) {
      const blocked = this.untrustedDiagRoots.has(key);
      const catalog = blocked ? [] : (this.lastScanDesired.get(key)?.rows ?? []);
      await this.writeProjectDiagSummary(entry.projectRoot, key, entry.servers, catalog, at);
    }
    // 从未装载过的未信任工作区没有 projects 条目，但仍要留下工作区级诊断。
    for (const [key, projectRoot] of this.untrustedDiagRoots) {
      if (this.projects.has(key)) continue;
      await this.writeProjectDiagSummary(projectRoot, key, new Map(), [], at);
    }
    // 信任后或 inherit 下，0 行且从未进 projects 的工作区不在上面两个集合里。
    // 有解析失败就改写成非 untrusted 摘要；否则删掉遗留的 summary.untrusted。
    await this.settleTrustedEmptyDiags(at);
    const globalSummary = this.summarizeScope(GLOBAL_SCOPE_KEY, this.globalServers, this.lastGlobalDesired, at, this.projects.size);
    const userHasContent = this.userLayer.ymlRows.length + this.userLayer.jsonRows.length + this.userLayer.profileRows.length + this.userLayer.profileYmlRows.length > 0
      || this.userLayer.ymlError !== null
      || this.userLayer.jsonError !== null
      || this.userLayer.profileYmlError !== null
      || this.userLayer.profileError !== null;
    const globalPath = join(dirname(this.resolveUserLayerPaths().mcpYml), DIAG_FILE);
    if (globalSummary.rows === 0 && globalSummary.unhealthy.length === 0 && !userHasContent) {
      try {
        await readFile(globalPath);
      } catch {
        return;
      }
    }
    await this.writeDiagAt(globalPath, undefined, globalSummary);
  }

  /**
   * 受信任（或 inherit）且没有 projects 条目的工作区：清掉「已拦截」残留。
   * 本轮 scan 有值得保留的错误时改写摘要；否则只删除仍标着 `untrusted` 的文件。
   */
  private async settleTrustedEmptyDiags(at: string): Promise<void> {
    // 逐工作区串行清理/改写，与 writeSummaries 保持同一锁序语义。
    for (const [key, entry] of this.lastScanDesired) {
      if (this.projects.has(key) || this.untrustedDiagRoots.has(key) || entry.rows.length > 0) continue;
      if (this.scanDiagWritten.has(key)) {
        await this.writeProjectDiagSummary(entry.projectRoot, key, new Map(), [], at);
        continue;
      }
      await this.clearStaleUntrustedDiag(entry.projectRoot);
    }
  }

  /** 当前扫描是干净的 0 行时，删掉上一份「已拦截」摘要。其它摘要不动。 */
  private async clearStaleUntrustedDiag(projectRoot: string): Promise<void> {
    const path = projectDiagFile(this.diagHome(), projectRoot);
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch {
      return;
    }
    try {
      if (parseDiagDocument(JSON.parse(raw)).summary?.untrusted !== true) return;
    } catch {
      return;
    }
    await this.removeProjectDiag(projectRoot);
  }

  /**
   * 刷新一份项目诊断的 summary。未信任拦截不按行计数：`rows` 保持 0，
   * 另标 `untrusted`，并补一条不重复的 `untrusted` 事件。
   */
  private async writeProjectDiagSummary(
    projectRoot: string,
    key: string,
    servers: Map<string, ProjectServerState>,
    catalog: DesiredProjectRow[],
    at: string
  ): Promise<void> {
    const blocked = this.untrustedDiagRoots.has(key);
    const summary = this.summarizeScope(key, servers, catalog, at);
    if (blocked) summary.untrusted = true;
    const path = projectDiagFile(this.diagHome(), projectRoot);
    await this.removeLegacyProjectDiag(projectRoot);
    if (summary.rows === 0 && summary.unhealthy.length === 0 && summary.untrusted !== true) {
      try {
        await readFile(path);
      } catch {
        return;
      }
    }
    await this.writeDiagAt(
      path,
      blocked ? { kind: "untrusted", message: untrustedDiagMessage(projectRoot) } : undefined,
      summary,
      projectRoot
    );
  }

  /** 装载一个期望行；返回跳过原因（有则不建装载实例），undefined = 已发起装载。 */
  private async mountServer(container: MountContainer, item: DesiredProjectRow): Promise<string | undefined> {
    if (this.disposed) return undefined;
    const effectiveName = container.effectiveNameOf(item.rawName);
    if (effectiveName === undefined) return undefined;
    await container.diag({ kind: "attempt", rawName: item.rawName, effectiveName });
    let built: Awaited<ReturnType<ProjectMcpRegistry["buildServerConfig"]>>;
    try {
      built = await this.buildServerConfig(container, item, effectiveName);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await container.diag({ kind: "config-invalid", rawName: item.rawName, error: message });
      this.ctx.logger.warn(`${container.label} "${item.rawName}" 配置无效：${message}`);
      return "config-invalid";
    }
    if ("skip" in built) return built.skip;
    await this.waitForNameRelease(effectiveName);
    if (this.disposed) return undefined;
    if (built.mode === "lazy") {
      container.servers.set(item.rawName, {
        projectRoot: container.projectRoot,
        scope: container.scope,
        rawName: item.rawName,
        effectiveName,
        row: item.row,
        source: item.source,
        phase: "active",
        lazy: new LazyConnections(built.config)
      });
      return undefined;
    }
    let instance: McpServerInstance;
    try {
      instance = this.mcpHost.mount(built.config);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await container.diag({ kind: "plugin-throw", effectiveName, error: message });
      this.ctx.logger.error(`${container.label} "${effectiveName}" 装载失败：${message}`);
      return "plugin-throw";
    }
    this.trackMount(container, item, effectiveName, instance);
    return undefined;
  }

  /**
   * 期望行 → dsh-mcp-client 配置。返回 `{ skip }` 表示已记诊断、不发起装载；
   * 行本身读不出或展开后仍不合法则抛出，由 mountServer 落 config-invalid。
   */
  private async buildServerConfig(container: MountContainer, item: DesiredProjectRow, effectiveName: string) {
    let input = inputFromPatchRow(item.row);
    // ${VAR} 串内插值展开对所有来源统一（CLI 按生态习惯写进原生文件的
    // Bearer ${TOKEN} 也要生效）；值不含 ${NAME} 引用的行行为不变。
    const expanded = expandEnvRefs(input, process.env);
    if (!expanded.ok) {
      await container.diag({ kind: "env-missing", rawName: item.rawName, effectiveName, missingVar: expanded.missingVar });
      this.ctx.logger.warn(`${container.label} "${item.rawName}" 未装载：环境变量 \${${expanded.missingVar}} 未设置`);
      return { skip: "env-missing" } as const;
    }
    input = expanded.input;
    // 展开后的值可能不再合法（占位 `${URL}` 骗过了装载前 schema），补跑一次校验，
    // 让错误在这里以诊断形式落地，而不是留给 ctx.plugin 炸 plugin-throw。
    const revalidated = mcpServerInputSchema.safeParse(input);
    if (!revalidated.success) {
      const note = revalidated.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
      await container.diag({ kind: "env-invalid", rawName: item.rawName, effectiveName, error: note });
      this.ctx.logger.warn(`${container.label} "${item.rawName}" 配置无效：\${VAR} 展开后校验失败（${note}）`);
      return { skip: "env-invalid" } as const;
    }
    input = revalidated.data;
    const configInput = toOfficialConfig({ ...input, serverName: effectiveName });
    if (configInput.transport === "stdio") {
      if (configInput.cwd) {
        // 项目层相对 cwd 以项目根为基准；全局层以宿主工作目录为基准。
        configInput.cwd = resolve(container.projectRoot || process.cwd(), configInput.cwd);
      } else if (container.scope === "project") {
        // 文档语义：项目层空 cwd = 项目根（手写 yml/json 行可整个省略 cwd）；
        // 全局层空 cwd 保持继承宿主工作目录，不改写。
        configInput.cwd = container.projectRoot;
      }
    }
    // 传输字段已展开，校验器异常可能包含明文；只记录行标识。
    try {
      const config = this.mcpHost.validate(configInput, ["mcp", effectiveName]);
      return { config, mode: input.mode } as const;
    } catch {
      throw new Error(`MCP 客户端配置校验失败：${effectiveName}`);
    }
  }

  /** 登记装载中状态，并把 fiber 的 settle 结果回写到状态、诊断与会话过滤。 */
  private trackMount(container: MountContainer, item: DesiredProjectRow, effectiveName: string, instance: McpServerInstance) {
    const state: ProjectServerState = {
      projectRoot: container.projectRoot,
      scope: container.scope,
      rawName: item.rawName,
      effectiveName,
      row: item.row,
      source: item.source,
      instance,
      phase: "mounting"
    };
    container.servers.set(item.rawName, state);
    instance.ready.then(
      (status) => {
        if (!container.isCurrent(state)) return;
        state.status = status;
        state.phase = "active";
        state.error = undefined;
        this.enqueueDiag(container, { kind: "active", effectiveName });
        this.kickSweep();
        this.emitMountSettled();
      },
      (error: unknown) => {
        if (!container.isCurrent(state)) return;
        state.phase = "failed";
        state.error = error instanceof Error ? error.message : String(error);
        this.enqueueDiag(container, { kind: "failed", effectiveName, error: state.error });
        this.ctx.logger.error(`${container.label} "${effectiveName}" 装载失败：${state.error}`);
        this.kickSweep();
        this.emitMountSettled();
      }
    );
  }

  /**
   * 诊断写排回 reconcile 链：fiber settle 的回调不在链上，裸写会与对账的
   * read-modify-write 交叉丢行。诊断是最佳努力——失败静默，不升级成 warn。
   */
  private enqueueDiag(container: MountContainer, event: Record<string, unknown>): void {
    void this.enqueue(async () => {
      await container.diag(event);
    }).catch(() => {});
  }

  private async unmountServer(container: MountContainer, rawName: string, health: "forget" | "generation" = "forget") {
    const mark = this.healthKey(container.key, rawName);
    if (health === "forget") this.healthByMount.delete(mark);
    else {
      const record = this.healthByMount.get(mark);
      if (record !== undefined) {
        record.everHadTools = false;
        record.nextRemountAt = 0;
      }
    }
    const state = container.servers.get(rawName);
    if (state === undefined) return;
    state.phase = "unloading";
    this.releaseInstance(state);
    await this.waitForNameRelease(state.effectiveName);
    container.servers.delete(rawName);
  }

  private healthKey(containerKey: string, rawName: string): string {
    return containerKey + "\u0000" + rawName;
  }

  private healthOf(containerKey: string, rawName: string): MountHealth {
    const key = this.healthKey(containerKey, rawName);
    const existing = this.healthByMount.get(key);
    if (existing !== undefined) return existing;
    const created: MountHealth = { everHadTools: false, remountCount: 0, nextRemountAt: 0, givenUp: false };
    this.healthByMount.set(key, created);
    return created;
  }

  /** Root-independent tool count from the 0.3 status handle; undefined when unavailable. */
  private instanceToolCount(state: ProjectServerState): number | undefined {
    try {
      const status = state.status?.current();
      if (status?.state === "connected" && typeof status.toolCount === "number") return status.toolCount;
    } catch {
      // status handle unavailable; fall back to the tool face
    }
    return undefined;
  }

  private displayToolCount(state: ProjectServerState): number {
    return this.instanceToolCount(state) ?? mcpToolCount(this.toolBudgetContext(), state.effectiveName);
  }

  /** 优先使用追踪到的已注册目录（PTC/未选根下仍可观测），空目录时落回宿主 tools 视图。 */
  private toolBudgetContext(): any {
    return this.registrations.size > 0 ? this.catalogue : this.ctx;
  }

  /**
   * 连接死亡自愈：当前 fiber 世代曾经有过工具、当前 0 工具持续超过退避窗口、未 disabled
   * → unmount 再 mount（新世代清 everHadTools，不抢官方内部重连）。
   * 单次 `mcpToolCount === 0` 边沿不拆连接（同世代 list_changed 清空再填回）。
   * 工具重新出现时清 remountCount / givenUp：give-up 表示连续失败，不是寿命配额。
   * 已重挂过、新世代仍长时间 0 工具则累加失败世代（仍不拆官方首连窗口），满上限 give-up。
   */
  private async remountUnhealthy(): Promise<void> {
    for (const [key, entry] of this.projects) {
      await this.remountUnhealthyIn(this.projectContainer(key, entry));
    }
    await this.remountUnhealthyIn(this.globalMountContainer());
    for (const mark of this.healthByMount.keys()) {
      const sep = mark.lastIndexOf("\u0000");
      const scopeKey = mark.slice(0, sep);
      const rawName = mark.slice(sep + 1);
      const servers = scopeKey === GLOBAL_SCOPE_KEY ? this.globalServers : this.projects.get(scopeKey)?.servers;
      if (!servers?.has(rawName)) this.healthByMount.delete(mark);
    }
  }

  private recoverMountHealth(health: MountHealth, markKey: string): void {
    health.everHadTools = true;
    health.remountCount = 0;
    health.givenUp = false;
    health.nextRemountAt = 0;
    if (this.skipReasons.get(markKey) === "give-up") this.skipReasons.delete(markKey);
  }

  private async remountDeadFiber(container: MountContainer, state: ProjectServerState, health: MountHealth): Promise<void> {
    if (health.remountCount >= this.remountLimit()) {
      await this.markGiveUp(container, state, health);
      return;
    }
    health.remountCount += 1;
    health.nextRemountAt = 0;
    await container.diag({ kind: "remount", rawName: state.rawName, effectiveName: state.effectiveName, attempt: health.remountCount });
    this.ctx.logger.warn(`${container.label} "${state.effectiveName}" 连接巡检：工具数为 0，第 ${health.remountCount} 次重挂`);
    const item: DesiredProjectRow = { rawName: state.rawName, row: state.row, source: state.source };
    await this.unmountServer(container, state.rawName, "generation");
    await this.mountServer(container, item);
  }

  private async noteZeroToolsGeneration(container: MountContainer, state: ProjectServerState, health: MountHealth, now: number): Promise<void> {
    if (health.remountCount <= 0) return;
    health.remountCount += 1;
    health.nextRemountAt = now + this.remountBackoffMs();
    if (health.remountCount >= this.remountLimit()) await this.markGiveUp(container, state, health);
  }

  private async remountUnhealthyIn(container: MountContainer): Promise<void> {
    for (const state of snapshotValues(container.servers)) {
      if (this.disposed || !container.isCurrent(state) || state.row.disabled === true) continue;
      const health = this.healthOf(container.key, state.rawName);
      const instanceCount = this.instanceToolCount(state);
      if (instanceCount !== undefined) {
        if (instanceCount > 0) {
          this.recoverMountHealth(health, container.key + "\u0000" + state.rawName);
          continue;
        }
        await this.maybeRemountZeroTools(container, state, health);
        continue;
      }
      const stats = mcpToolBudgetStats(this.toolBudgetContext(), state.effectiveName);
      if (!stats.observable) continue;
      if (stats.tools > 0) {
        this.recoverMountHealth(health, container.key + "\u0000" + state.rawName);
        continue;
      }
      await this.maybeRemountZeroTools(container, state, health);
    }
  }

  private async maybeRemountZeroTools(container: MountContainer, state: ProjectServerState, health: MountHealth): Promise<void> {
    if (state.phase !== "active" || health.givenUp) return;
    const now = this.nowMs();
    if (health.nextRemountAt === 0) {
      health.nextRemountAt = now + this.remountBackoffMs();
      return;
    }
    if (now < health.nextRemountAt) return;
    if (health.everHadTools) {
      await this.remountDeadFiber(container, state, health);
      return;
    }
    await this.noteZeroToolsGeneration(container, state, health, now);
  }

  private async markGiveUp(container: MountContainer, state: ProjectServerState, health: MountHealth): Promise<void> {
    health.givenUp = true;
    this.skipReasons.set(container.key + "\u0000" + state.rawName, "give-up");
    await container.diag({ kind: "give-up", rawName: state.rawName, effectiveName: state.effectiveName, remountCount: health.remountCount });
    this.ctx.logger.warn(`${container.label} "${state.effectiveName}" 连续重挂 ${health.remountCount} 次后仍无工具，停止自愈`);
  }

  private inspectToolBudgets(): void {
    this.toolBudgetHits.clear();
    const budget = this.providers.toolBudget ?? parseToolBudgetWarn();
    const visit = (scopeKey: string, label: string, servers: Map<string, ProjectServerState>) => {
      const hits: { name: string; tools: number; bytes: number }[] = [];
      for (const state of servers.values()) {
        if (state.phase !== "active") continue;
        const stats = mcpToolBudgetStats(this.toolBudgetContext(), state.effectiveName);
        if (!stats.observable) continue;
        const over = stats.tools > budget.maxTools || stats.bytes > budget.maxBytes;
        if (!over) {
          this.warnGated("budget\u0000" + state.effectiveName, "", () => {});
          continue;
        }
        hits.push({ name: state.effectiveName, tools: stats.tools, bytes: stats.bytes });
        this.warnGated("budget\u0000" + state.effectiveName, `${stats.tools}\u0000${stats.bytes}`, () => {
          this.ctx.logger.warn(`${label} "${state.effectiveName}" 注册了 ${stats.tools} 个工具 / ${stats.bytes} 字节，超过告警阈值 ${budget.maxTools} / ${budget.maxBytes}（只告警不裁剪）`);
        });
      }
      if (hits.length > 0) this.toolBudgetHits.set(scopeKey, hits);
    };
    for (const [key, entry] of this.projects) visit(key, `项目 MCP（${entry.projectRoot}）`, entry.servers);
    visit(GLOBAL_SCOPE_KEY, "全局用户层 MCP", this.globalServers);
  }

  // ── 会话可见性（deny 重扫）────────────────────────────────────────────

  private kickSweep() {
    if (this.disposed) return;
    this.schedule(async () => {
      this.sweepRestrictions();
    });
  }

  private visibleLazyMounts(project: string | undefined): LazyMount[] {
    if (this.disposed) return [];
    const local = project === undefined ? undefined : this.projects.get(project);
    const suppressed = project === undefined ? undefined : this.suppressedGlobals.get(project);
    const states = [...(local?.servers.values() ?? []), ...this.globalServers.values()];
    return states.filter((state): state is LazyMount => state.lazy !== undefined
      && state.phase === "active" && (state.scope !== "global" || suppressed?.has(state.rawName) !== true));
  }

  private syncLazyProxies(): void {
    if (this.disposed) return;
    const lazyRow = ({ row }: DesiredProjectRow) => row.disabled !== true && row.config?.mode === "lazy";
    const configured = this.lastGlobalDesired.some(lazyRow)
      || [...this.lastScanDesired.values()].some((entry) => entry.rows.some(lazyRow));
    if (!configured) {
      this.disposeLazyTools?.();
      this.disposeLazyTools = undefined;
      return;
    }
    if (this.disposeLazyTools !== undefined) return;
    try {
      this.disposeLazyTools = registerLazyTools(this.mountContext, async (agent: any) => {
        // 同一性比较依赖宿主 agents.list() 返回稳定对象：dsh 的 agents.announce()
        // 要求 agent 先入注册表才派发 agent/created，注册表持有同一实例。若宿主
        // 将来改为返回投影/包装对象，这里会 fail-closed（Lazy 工具报「需要活跃会话」）。
        const isLive = () => typeof agent?.id === "string" && this.liveAgents().includes(agent)
          && !this.closedLazySessions.has(agent.session);
        if (!isLive()) throw new Error("An active DSH session is required to use Lazy MCP tools");
        const project = this.agentProjects.get(agent.id) ?? await this.resolveProject(agent);
        return {
          id: this.sessionIdOf(agent.session) ?? agent.id,
          visible: () => isLive() ? this.visibleLazyMounts(project) : []
        };
      });
      this.warnGates.delete("lazy-proxies");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.warnGated("lazy-proxies", message, () => this.ctx.logger.warn(`Lazy MCP 代理注册失败：${message}`));
    }
  }

  private appendLazyProxyDenies(project: string | undefined, toolIds: string[], deny: string[]): void {
    if (this.disposeLazyTools === undefined || this.visibleLazyMounts(project).length > 0) return;
    deny.push(...LAZY_TOOL_NAMES.filter((name) => toolIds.includes(name)));
  }

  private async refreshAgentProjects(): Promise<void> {
    const agents = this.liveAgents();
    await Promise.all(agents.map((agent) => this.rememberAgent(agent)));
    const unresolved = agents.filter((agent) => !this.agentProjects.has(agent.id));
    const projects = await Promise.all(unresolved.map((agent) => this.resolveProject(agent)));
    for (const [index, agent] of unresolved.entries()) {
      const project = projects[index];
      if (project !== undefined) this.agentProjects.set(agent.id, project);
    }
  }

  private async clearClosedWorkspaceFocus(): Promise<void> {
    const focus = this.foregroundKey;
    if (focus === undefined) return;
    if (this.liveAgents().some((agent) => this.agentProjects.get(agent.id) === focus)) return;
    if ([...this.sessionRoots.values()].some((root) => projectKeyOf(root) === focus)) return;
    // 已恢复但尚未创建 agent 的会话也算在线：焦点只影响管理页，别误清。
    const restored = await Promise.all(this.liveSessionCwds().map((cwd) => findProjectRoot(cwd).catch(() => undefined)));
    if (restored.some((root) => root !== undefined && projectKeyOf(root) === focus)) return;
    try {
      if (projectKeyOf(await findProjectRoot(process.cwd())) === focus) return;
    } catch {
      // An unavailable process cwd cannot keep the workspace focused.
    }
    if (this.foregroundKey === focus) this.foregroundKey = undefined;
  }

  private sweepRestrictions(agents = this.liveAgents()): void {
    // 宿主注册工具和应用限制都会同步发 tools/change。
    if (this.disposed || this.applyingRestrictions) return;
    this.applyingRestrictions = true;
    try {
      const groups = this.projectMountGroups();
      const toolIds = this.registeredToolIds();
      for (const agent of agents) {
        const project = this.agentProjects.get(agent.id);
        const deny = expandToToolNames(this.hiddenServersFor(project, groups), toolIds);
        deny.push(...this.toolFilterDeniesForSession(project, toolIds));
        this.appendLazyProxyDenies(project, toolIds, deny);
        this.applyRestriction(agent, deny);
      }
    } finally {
      this.applyingRestrictions = false;
    }
  }

  private projectOf(agent: { id?: string } | undefined): string | undefined {
    return agent?.id === undefined ? undefined : this.agentProjects.get(agent.id);
  }

  private hiddenServersFor(project: string | undefined, groups = this.projectMountGroups()): Set<string> {
    const hidden = new Set(denySetFor(project, groups));
    if (project !== undefined) {
      for (const rawName of this.suppressedGlobals.get(project) ?? []) {
        // Host-owned profile patch names are outside the managed global layer.
        if (this.globalServers.has(rawName)) hidden.add(rawName);
      }
    }
    return hidden;
  }

  /** 本会话可见的服务器上，条目 tools.allow/deny 展开成已注册工具名。 */
  private appendFilterDenies(
    deny: string[],
    servers: Map<string, ProjectServerState>,
    toolIds: string[],
    skip?: (state: ProjectServerState) => boolean
  ): void {
    for (const state of servers.values()) {
      if (skip?.(state) === true) continue;
      deny.push(...deniedToolsForFilter(state.effectiveName, toolFilterFromConfig(state.row.config), toolIds));
    }
  }

  private toolFilterDeniesForSession(sessionProject: string | undefined, toolIds: string[]): string[] {
    const deny: string[] = [];
    const entry = sessionProject === undefined ? undefined : this.projects.get(sessionProject);
    if (entry !== undefined) this.appendFilterDenies(deny, entry.servers, toolIds);
    const suppressed = sessionProject === undefined ? undefined : this.suppressedGlobals.get(sessionProject);
    this.appendFilterDenies(deny, this.globalServers, toolIds, (state) => suppressed?.has(state.rawName) === true);
    return deny;
  }

  /** 装载中的工具可能已注册，卸载中的工具可能尚未注销。两者都参与隔离。 */
  private projectMountGroups(): { projectRoot: string; effectiveNames: string[] }[] {
    const groups: { projectRoot: string; effectiveNames: string[] }[] = [];
    for (const entry of this.projects.values()) {
      const names: string[] = [];
      for (const state of entry.servers.values()) {
        names.push(state.effectiveName);
      }
      if (names.length > 0) groups.push({ projectRoot: entry.projectRoot, effectiveNames: names });
    }
    return groups;
  }

  /** 宿主工具层当前注册的全部工具 id；取不到时按空集（本轮不新增限制，下次 sweep 补）。 */
  private registeredToolIds(): string[] {
    return this.catalogue.tools.getAll().map((schema: any) => schemaToolId(schema)).filter((id: string) => id !== "");
  }

  private applyRestriction(agent: any, deny: string[]) {
    const previous = this.restrictions.get(agent.id);
    if (deny.length === 0) {
      if (previous === undefined) return;
      this.restrictions.delete(agent.id);
      this.disposeRestriction(previous);
      this.clearRestrictionFallback(agent.id);
      return;
    }
    try {
      const disposer = this.agentTools(agent).restrict({ deny });
      if (previous !== undefined) {
        this.restrictions.delete(agent.id);
        this.disposeRestriction(previous);
      }
      this.restrictions.set(agent.id, disposer);
      this.clearRestrictionFallback(agent.id);
    } catch (error) {
      // 宿主拒绝应用限制：保留上一份限制，下一次 sweep 会补上。
      this.ctx.logger.warn(`会话 ${agent.id} 的项目 MCP 过滤暂未应用：${error instanceof Error ? error.message : String(error)}`);
      // 新会话没有「上一份」可保留：fail-open 会让它在下次成功 sweep 前看见全部
      // 工作区的 MCP（对账链卡在慢 dispose 且无 tools/change 时窗口可任意长）。
      // 改为 fail-closed：临时 deny 全部已注册 MCP 工具（精确名），下一次成功 sweep 恢复精确可见性。已处于兜底的会话重试
      // 再失败时同样走这里，续上退避链。兜底自身同步发的 tools/change 由
      // applyingRestrictions 守卫挡住，不会递归。
      if (previous === undefined || this.restrictionFallbacks.has(agent.id)) {
        this.applyFailClosedRestriction(agent, previous, error);
      }
    }
  }

  /** Agent scope 可能未声明 tools 依赖，优先经 ctx.get 取。 */
  private agentTools(agent: any): any {
    if (agent?.ctx === undefined) return undefined;
    return typeof agent.ctx.get === "function" ? agent.ctx.get("tools") : agent.ctx.tools;
  }

  /** 释放旧限制；agent 层已销毁时 disposer 可能失效，吞错。 */
  private disposeRestriction(disposer: () => void): void {
    try {
      disposer();
    } catch {
      // agent 层已销毁
    }
  }

  /** fail-closed 兜底：临时 deny 全部已注册 MCP 工具；兜底也失败只能等下一次 sweep。 */
  private applyFailClosedRestriction(agent: any, previous: (() => void) | undefined, error: unknown): void {
    try {
      const fallback = this.registeredToolIds().filter((id) => id.startsWith("mcp__"));
      if (fallback.length === 0) return;
      const disposer = this.agentTools(agent).restrict({ deny: fallback });
      if (previous !== undefined) this.disposeRestriction(previous);
      this.restrictions.set(agent.id, disposer);
      this.enterRestrictionFallback(agent, error);
    } catch {
      // 兜底也失败只能等下一次 sweep；applyRestriction 的 warn 已留痕。
    }
  }

  private fallbackRetryDelays(): number[] {
    return this.providers.fallbackRetryDelaysMs ?? FALLBACK_RETRY_DELAYS_MS;
  }

  /** 记录兜底状态：升级日志、写全局诊断、链外退避重试。对账链可能正卡在慢 dispose，重试不能排队等它。 */
  private enterRestrictionFallback(agent: any, error: unknown): void {
    const id = agent.id;
    const cause = error instanceof Error ? error.message : String(error);
    const existing = this.restrictionFallbacks.get(id);
    if (existing?.timer !== undefined) clearTimeout(existing.timer);
    const attempts = (existing?.attempts ?? 0) + 1;
    const entry: { cause: string; attempts: number; timer?: ReturnType<typeof setTimeout> } = { cause, attempts };
    this.restrictionFallbacks.set(id, entry);
    this.ctx.logger.warn(`会话 ${id} 的 MCP 工具已临时全部禁用（fail-closed）：${cause}。将自动重试恢复；修改 MCP 配置或新开会话也可触发恢复。`);
    void this.writeGlobalDiag({ type: "restrict-fallback", agent: id, cause, attempts }).catch(() => {});
    const delays = this.fallbackRetryDelays();
    if (attempts > delays.length) return; // 重试用尽：保留保护通知，等手动触发
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (this.disposed || !this.restrictionFallbacks.has(id)) return;
      if (!this.liveAgents().includes(agent)) {
        this.clearRestrictionFallback(id);
        return;
      }
      this.sweepRestrictions([agent]);
    }, delays[attempts - 1]);
    entry.timer.unref?.();
  }

  private clearRestrictionFallback(id: string): void {
    const entry = this.restrictionFallbacks.get(id);
    if (entry === undefined) return;
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    this.restrictionFallbacks.delete(id);
  }

  private releaseAgent(agent: any) {
    this.agentProjects.delete(agent.id);
    this.clearRestrictionFallback(agent.id);
    const previous = this.restrictions.get(agent.id);
    if (previous !== undefined) {
      this.restrictions.delete(agent.id);
      try {
        previous();
      } catch {
        // 已随 agent 销毁
      }
    }
  }

  /**
   * 会话项目 key：会话 cwd 的项目根；子代理无 cwd 时回退 owner 的项目；
   * 只有非子代理可直接回退进程 cwd。断链或循环不能借用宿主项目。
   */
  private async resolveProject(agent: any): Promise<string | undefined> {
    try {
      const seen = new Set<string>();
      let current = agent;
      while (current && !seen.has(current.id)) {
        const header = current.session?.header;
        if (typeof header?.cwd === "string" && header.cwd !== "") {
          return projectKeyOf(await findProjectRoot(header.cwd));
        }
        // 普通 fork、side、rewind 也可能有 parentSession，不据此继承。
        if (header?.origin !== "subagent") {
          return current === agent ? projectKeyOf(await findProjectRoot(process.cwd())) : undefined;
        }
        const parentId = header.parentSession;
        if (typeof parentId !== "string" || !parentId) return undefined;
        seen.add(current.id);
        current = this.liveAgents().find((candidate) => candidate.id === parentId);
      }
    } catch {
      // 归属不可确认时不开放项目工具。
    }
    return undefined;
  }

  // ── 对外查询 ─────────────────────────────────────────────────────────

  /** 立即执行一次全量对账（供外部在写入文件后调用，不等 watcher）。 */
  reconcileNow(): Promise<void> {
    return this.enqueue(async () => {
      await this.reconcileAll();
    });
  }

  /** 已执行的 reconcile 次数（测试用：验证文件事件是否惊动管线）。 */
  get debugReconcileCount(): number {
    return this.reconcileCount;
  }

  /** 配置文件读取次数（测试用：指纹未变时不应再增长）。 */
  get debugConfigReadCount(): number {
    return this.configReadCount;
  }

  /** 健康巡检记录（测试用：断言恢复后 remountCount / givenUp 清零）。 */
  debugHealth(projectRoot: string, rawName: string): { everHadTools: boolean; remountCount: number; nextRemountAt: number; givenUp: boolean } | undefined {
    return this.healthByMount.get(this.healthKey(projectKeyOf(projectRoot), rawName));
  }

  /** 等待某项目某行的装载状态满足 predicate（写入后 reconciliation 用）。 */
  async waitForState(projectRoot: string, rawName: string, predicate: (state: ProjectServerState | undefined) => boolean, timeoutMs = 3000): Promise<boolean> {
    const key = projectKeyOf(projectRoot);
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const state = this.projects.get(key)?.servers.get(rawName);
      if (predicate(state)) return true;
      await delay(200);
    }
    return false;
  }

  /** 全局（用户层）某行的装载状态；未装载返回 undefined。 */
  globalState(rawName: string): ProjectServerState | undefined {
    return this.globalServers.get(rawName);
  }

  // ── 会话级 MCP 上下文占用 ───────────────────────────────────────────────

  /**
   * 某个会话可见的 MCP 工具定义占多少上下文（token 为 DSH token-meter 口径的估算）。
   *
   * 只读内存：取该会话可见的工具 schema 与最近一次请求的上下文窗口，
   * 不读盘、不驱动对账。会话不存在（还没建、已销毁）时返回零值，
   * 调用方用 `sessionId === null` 区分「没有会话」与「有会话但没有 MCP」。
   * 代码模式（PTC）会话返回 `unsupported: "code-mode"`，不按 schema 硬算。
   */
  contextCost(sessionId?: string): McpContextCost {
    const agent = this.contextCostAgent(sessionId);
    if (agent === undefined) return mcpContextCost({ sessionId: sessionId ?? null, schemas: [] });
    const contextWindow = this.contextWindowOf(agent);
    const id = typeof agent.id === "string" && agent.id !== "" ? agent.id : null;
    const window = contextWindow === undefined ? {} : { contextWindow };
    // 代码模式下定义被渲染进系统提示词，按 schema 估算会失真：明确报无法估算。
    const schemas = this.schemasForAgent(agent);
    return mcpContextCost({
      sessionId: id,
      schemas,
      codeMode: this.isCodeModeAgent(agent, schemas),
      knownServers: this.knownEffectiveNames(),
      ...window
    });
  }

  /**
   * 某个会话当前仍保留的 MCP 工具调用结果占多少上下文（token 为 DSH
   * token-meter 口径的逐条消息估算）。
   *
   * 只读内存：读该会话当前的模型可见消息（`session.deriveMessages()`），
   * 不读盘、不驱动对账。被裁剪或压缩掉的结果已不在 surface 上，不计。
   * Eager 结果按 `mcp__<生效名>__` 归属；Lazy 结果按代理参数里的 `server`
   * 归属，`mcp_search` 未指定服务器时归入共享代理组。
   * 代码模式（PTC）会话返回 `unsupported: "code-mode"`，结果嵌在 run_code 内无法归属。
   */
  resultCost(sessionId?: string): McpResultCost {
    const agent = this.contextCostAgent(sessionId);
    if (agent === undefined) return mcpResultCost({ sessionId: sessionId ?? null, messages: [] });
    const session = agent.session;
    const id = typeof agent.id === "string" && agent.id !== "" ? agent.id : null;
    const contextWindow = this.contextWindowOf(agent);
    const window = contextWindow === undefined ? {} : { contextWindow };
    // 代码模式下 MCP 调用嵌在 run_code 内部，surface 上无法归属：明确报无法估算，
    // 也不写进按 seq 缓存的原生结果价里。
    if (this.isCodeModeAgent(agent)) return mcpResultCost({ sessionId: id, messages: [], codeMode: true, ...window });
    const seq = typeof session?.seq === "number" ? session.seq : undefined;
    if (session !== undefined && seq !== undefined) {
      const cached = this.resultCostCache.get(session);
      if (cached !== undefined && cached.seq === seq && cached.cost.sessionId === id) return cached.cost;
    }
    const cost = mcpResultCost({
      sessionId: id,
      messages: this.messagesForAgent(agent),
      knownServers: this.knownEffectiveNames(),
      ...window
    });
    if (session !== undefined && seq !== undefined) this.resultCostCache.set(session, { seq, cost });
    return cost;
  }

  /** 指定会话，或当前活动会话；都找不到时退回焦点工作区里最近的那个会话。 */
  private contextCostAgent(sessionId?: string): any {
    const agents = this.liveAgents();
    const byId = (id: string | undefined): any => id === undefined || id === ""
      ? undefined
      : agents.find((agent: any) => agent?.id === id || agent?.session?.id === id);
    if (sessionId !== undefined && sessionId !== "") return byId(sessionId);
    // 优先宿主当前选中的会话，其次是最近一次顶层用户回合；都拿不到（刚启动、
    // 宿主无会话服务）才退回「焦点工作区里最后一个」，避免枚举顺序冒充活动会话。
    return byId(this.hostCurrentSessionId())
      ?? byId(this.activeSessionId)
      ?? this.focusedCostAgent(agents);
  }

  /** 焦点工作区里最近的会话；还没定焦点时取在线会话里最后一个。 */
  private focusedCostAgent(agents: readonly any[]): any {
    if (this.foregroundKey !== undefined) {
      const focused = agents.filter((agent: any) => this.agentProjects.get(agent?.id) === this.foregroundKey);
      if (focused.length > 0) return focused.at(-1);
    }
    return agents.at(-1);
  }

  /** 宿主当前选中的会话 id（`sessions.list()` 的 current 项）；不可用时 undefined。 */
  private hostCurrentSessionId(): string | undefined {
    try {
      const list = this.hostSessionList();
      if (list === undefined || Array.isArray(list)) return undefined;
      const current = list.current;
      if (typeof current === "string") return current !== "" ? current : undefined;
      const id = current?.id ?? current?.header?.id;
      return typeof id === "string" && id !== "" ? id : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 该会话最近一次请求是否走代码模式（PTC）执行器。`run_code` 是宿主保留名，
   * 请求头或该作用域的当前根含 run_code 即按代码模式处理，包括首次请求之前。
   */
  private isCodeModeAgent(agent: any, schemas?: unknown[]): boolean {
    if (isCodeModeTools(schemas ?? this.schemasForAgent(agent))) return true;
    try {
      const header = agent?.session?.requestHeader?.();
      return isCodeModeTools(header?.tools);
    } catch {
      return false;
    }
  }

  /**
   * 该会话可见的工具 schema。优先用 agent 作用域：那里已经扣掉本插件的 deny
   * 与条目 allow/deny；作用域取不到时退回全局工具层（Eager 可能偏大），
   * 但仍扣除本项目不可见的 Lazy 代理，不按配置数量合成 schema。
   */
  private schemasForAgent(agent: any): unknown[] {
    const read = (registry: any, scope: any): unknown[] | undefined => {
      if (registry === undefined) return undefined;
      if (typeof registry.getAll === "function") {
        const list = registry.getAll(scope);
        return Array.isArray(list) ? list : undefined;
      }
      if (typeof registry.schemas === "function") {
        const list = registry.schemas(scope);
        return Array.isArray(list) ? list : undefined;
      }
      return undefined;
    };
    const scoped = this.agentTools(agent);
    if (scoped !== undefined) {
      try {
        const list = read(scoped, agent);
        if (list !== undefined) return list;
      } catch {
        // 落到全局视图
      }
    }
    try {
      const list = read(this.ctx?.tools, agent) ?? [];
      const project = this.agentProjects.get(agent?.id);
      if (this.visibleLazyMounts(project).length > 0) return list;
      return list.filter((schema) => !isLazyToolName(schemaToolId(schema)));
    } catch {
      return [];
    }
  }

  /**
   * 该会话当前的模型可见消息。`deriveMessages()` 是 Session 的公开读法，
   * 自带缓存、按 surface 顺序返回（压缩/裁剪后的内容已经生效）。
   * 会话对象或读法不可用时返回空数组，不把异常抛给查询方。
   */
  private messagesForAgent(agent: any): readonly unknown[] {
    const session = agent?.session;
    if (session === undefined || typeof session.deriveMessages !== "function") return [];
    try {
      const messages = session.deriveMessages();
      return Array.isArray(messages) ? messages : [];
    } catch {
      return [];
    }
  }

  private contextWindowOf(agent: any): number | undefined {
    try {
      const context = agent?.session?.requestContext?.();
      const window = context?.contextWindow;
      return typeof window === "number" && Number.isFinite(window) && window > 0 ? window : undefined;
    } catch {
      return undefined;
    }
  }

  /** 已装载服务器的生效名：工具名归属按最长前缀匹配，生效名本身可能含 `__`。 */
  private knownEffectiveNames(): string[] {
    const names = new Set<string>();
    for (const entry of this.projects.values()) {
      for (const state of entry.servers.values()) names.add(state.effectiveName);
    }
    for (const state of this.globalServers.values()) names.add(state.effectiveName);
    return [...names];
  }

  /** 定义或结果占用签名变了才补发一次 `projectMcp/updated`，让页面重读抬头标签。 */
  private emitContextUsageIfChanged(): void {
    if (this.disposed) return;
    let signature: string;
    try {
      signature = JSON.stringify([contextCostSignature(this.contextCost()), resultCostSignature(this.resultCost())]);
    } catch {
      return;
    }
    if (signature === this.lastContextUsageSignature) return;
    this.lastContextUsageSignature = signature;
    this.emitUpdated();
  }

  /** 等待全局层某行的装载状态满足 predicate。 */
  async waitForGlobalState(rawName: string, predicate: (state: ProjectServerState | undefined) => boolean, timeoutMs = 3000): Promise<boolean> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (predicate(this.globalServers.get(rawName))) return true;
      await delay(200);
    }
    return false;
  }

  /** 行级 view 的逐层影子优先查找：项目 yml > 项目 .dsh/mcp.json > .mcp.json > profile yml > profile json > 用户 yml > 用户 json > 装载残留态。只读内存目录。 */
  private locateRowFromMemory(projectRoot: string, rawName: string, state?: ProjectServerState): { row?: PatchRow; source?: McpRowSource; path?: string } {
    const key = projectKeyOf(projectRoot);
    const files = this.lastScanFiles.get(key);
    const userPaths = this.resolveUserLayerPaths();
    return this.locateProjectRowFromMemory(files, rawName)
      ?? this.locateUserRowFromMemory(rawName, userPaths)
      ?? (state?.row !== undefined ? { row: state.row, source: state.source } : {});
  }

  private locateProjectRowFromMemory(files: ProjectScanFiles | undefined, rawName: string): { row: PatchRow; source: McpRowSource; path?: string } | undefined {
    if (files !== undefined && !files.skipYmlPartition) {
      const ymlRow = files.ymlRows.find((candidate) => rowNameOf(candidate) === rawName);
      if (ymlRow !== undefined) return { row: ymlRow, source: "dsh-project", path: files.ymlPath };
    }
    if (files !== undefined && !files.skipJsonPartition) {
      const projectJsonRow = files.json.rows.find((candidate) => candidate.rawName === rawName);
      if (projectJsonRow !== undefined) return { row: projectJsonRow.row, source: "dsh-project-json", path: files.jsonPath };
    }
    if (files?.ccEnabled === true) {
      const found = files.cc.rows.find((candidate) => candidate.rawName === rawName);
      if (found !== undefined) return { row: found.row, source: "cc-project", path: files.ccPath };
    }
    return undefined;
  }

  private locateUserRowFromMemory(rawName: string, userPaths: UserLayerPaths): { row: PatchRow; source: McpRowSource; path?: string } | undefined {
    const profileYmlRow = this.userLayer.profileYmlRows.find((candidate) => candidate.rawName === rawName);
    if (profileYmlRow !== undefined) return { row: profileYmlRow.row, source: "dsh-profile-user-yml", path: this.userLayer.profileYml ?? undefined };
    const profileRow = this.userLayer.profileRows.find((candidate) => candidate.rawName === rawName);
    if (profileRow !== undefined) return { row: profileRow.row, source: "dsh-profile-user", path: this.userLayer.profileJson ?? undefined };
    const uy = this.userLayer.ymlRows.find((candidate) => candidate.rawName === rawName);
    if (uy !== undefined) return { row: uy.row, source: "dsh-user-yml", path: userPaths.mcpYml };
    const uj = this.userLayer.jsonRows.find((candidate) => candidate.rawName === rawName);
    if (uj !== undefined) return { row: uj.row, source: "dsh-user", path: userPaths.mcpJson };
    return undefined;
  }

  /** 行级 view；未装载时 phase 按行状态推导。行查找按影子优先序走内存目录。 */
  async serverView(projectRoot: string, rawName: string): Promise<McpServerRuntimeView | undefined> {
    return this.enqueue(() => this.serverViewFromMemory(projectRoot, rawName));
  }

  private serverViewFromMemory(projectRoot: string, rawName: string): McpServerRuntimeView | undefined {
    const key = projectKeyOf(projectRoot);
    const state = this.projects.get(key)?.servers.get(rawName) ?? this.globalServers.get(rawName);
    const located = this.locateRowFromMemory(projectRoot, rawName, state);
    if (located.row === undefined) return undefined;
    const isUserLayerRow = located.source !== undefined && !isProjectLayerSource(located.source);
    const scope: McpScopeInfo = isUserLayerRow
      ? { kind: "global", path: located.path ?? "", label: "user" }
      : { kind: "workspace", path: projectRoot };
    const view = patchRowToView(located.row, scope);
    if (view === undefined) return undefined;
    const globalState = this.globalServers.get(rawName);
    const effectiveName = isUserLayerRow
      ? globalState?.effectiveName ?? rawName
      : this.effective.get(key + "\u0000" + rawName);
    const owned = state?.source === located.source;
    const scopeKey = isUserLayerRow ? GLOBAL_SCOPE_KEY : key;
    return {
      ...view,
      ...(located.source === undefined ? {} : { source: located.source }),
      ...(effectiveName === undefined ? {} : { effectiveServerName: effectiveName }),
      fiberPhase: fiberPhaseFor(state, located.row, owned),
      skipReason: skipReasonFor(this.skipReasons, scopeKey, rawName, state, located.row) ?? null,
      toolCount: owned && state?.phase === "active" ? this.displayToolCount(state) : 0
    };
  }

  /** 内存快照：进 enqueue 与对账互斥，不读盘、不触发对账。要收敛请走 `reload()` / `reconcileNow()`。 */
  async snapshot(): Promise<ProjectFileState[]> {
    return this.enqueue(() => this.buildSnapshotFromMemory());
  }

  // ── 受管 yml 编辑（配套 UI 的写路径；只写原生受管块，JSON 与遗留层只读）──

  /**
   * 一条服务器行对应的原生受管 yml 路径（该作用域的权威写入文件）：
   * 项目层 → `<projectRoot>/.dsh/mcp.yml`；profile 层 → `profiles/<name>/mcp.yml`；
   * 其余用户层 → `~/.dsh/mcp.yml`。文件可以尚不存在（创建语义）。
   */
  private managedYmlPathFor(source: McpRowSource, projectRoot: string): string | undefined {
    if (source === "dsh-project" || source === "dsh-project-json" || source === "cc-project") return projectMcpFile(projectRoot);
    const paths = this.resolveUserLayerPaths();
    if (source === "dsh-profile-user" || source === "dsh-profile-user-yml") {
      if (this.activeProfileName === undefined) return undefined;
      return profileMcpYmlFile(paths.profilesDir, this.activeProfileName);
    }
    if (source === "dsh-user" || source === "dsh-user-yml") return paths.mcpYml;
    return undefined;
  }

  /** 该行的受管 yml 路径；解析不出 profile 名时返回 undefined。遗留 `.mcp.json` 指向同项目的 `.dsh/mcp.yml`。 */
  managedPathFor(source: McpRowSource, projectRoot: string): string | undefined {
    return this.managedYmlPathFor(source, projectRoot);
  }

  /**
   * 返回受管 yml 的绝对路径。文件尚不存在时按空受管块创建，这样资源管理器
   * 才能选中它，而不是打开一个对不上的默认窗口。
   */
  async prepareManagedYml(source: McpRowSource, projectRoot: string): Promise<string> {
    const path = this.managedYmlPathFor(source, projectRoot);
    if (path === undefined) {
      throw new Error("当前解析不出运行中的 profile 名，无法定位 profile 层 mcp.yml");
    }
    try {
      await access(path);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      if (code !== "ENOENT") throw error;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "[]\n", "utf8");
    }
    return resolve(path);
  }

  /** 锁内读-改-写该作用域的受管 yml；写完排一次对账（不等待对账结束）。 */
  private async editManagedYml(
    source: McpRowSource,
    projectRoot: string,
    mutate: (rows: PatchRow[]) => PatchRow[]
  ): Promise<string> {
    const path = this.managedYmlPathFor(source, projectRoot);
    if (path === undefined) {
      throw new Error("当前解析不出运行中的 profile 名，无法定位 profile 层 mcp.yml");
    }
    await updateManagedRows(path, (rows) => mutate(rows), { createIfMissing: true });
    this.configEpoch += 1;
    this.schedule(async () => {
      await this.reconcileAll();
    });
    return path;
  }

  /** 在受管 yml 里找到目标行：优先同名，其次同服务身份（接管 JSON 层时身份一致才算同一条）。 */
  private findManagedRowIndex(rows: PatchRow[], rawName: string, located: { row?: PatchRow }): number {
    const byName = rows.findIndex((row) => rowNameOf(row) === rawName);
    if (byName >= 0) return byName;
    const identity = located.row === undefined ? undefined : serviceIdentityKey({ rawName, row: located.row, source: "dsh-project" });
    if (identity === undefined) return -1;
    return rows.findIndex((row) => {
      const name = rowNameOf(row);
      if (name === undefined) return false;
      return serviceIdentityKey({ rawName: name, row, source: "dsh-project" }) === identity;
    });
  }

  /**
   * 添加对话框能写的受管 yml。项目层只给出当前工作区（没有配置文件也给出）；
   * 用户层始终给出；profile 层仅在解析得出当前 profile 名时给出。
   */
  writeTargets(): McpWriteTarget[] {
    const targets: McpWriteTarget[] = [];
    const project = this.focusedProjectRoot();
    if (project !== undefined) {
      targets.push({ id: "project", source: "dsh-project", projectRoot: project, path: projectMcpFile(project) });
    }
    const user = this.managedYmlPathFor("dsh-user-yml", "");
    if (user !== undefined) targets.push({ id: "user", source: "dsh-user-yml", projectRoot: "", path: user });
    const profile = this.managedYmlPathFor("dsh-profile-user-yml", "");
    if (profile !== undefined) targets.push({ id: "profile", source: "dsh-profile-user-yml", projectRoot: "", path: profile });
    return targets;
  }

  /**
   * 某个 workspace 的信任状态。`inherit` 模式下 `required` 为 false、`trusted`
   * 恒为 true——调用方只需判断 `required && !trusted`。
   */
  trustState(projectRoot: string): ProjectTrustState {
    const required = this.projectTrustMode === "allowlist";
    return {
      mode: this.projectTrustMode,
      required,
      trusted: required ? isTrustedIn(this.trustDoc, projectRoot) : true,
      store: this.trustFilePath()
    };
  }

  /**
   * 信任/取消信任一个当前已发现的工作区：写 `<dshHome>/mcp-trust.json`，作废配置
   * 指纹并立即对账。只接受 `knownProjects()` 里的路径——UI 请求体里的 `projectRoot`
   * 不可信，不能让它把任意目录写进信任表。
   */
  async setProjectTrusted(projectRoot: string, trusted: boolean): Promise<ProjectTrustState> {
    const root = resolve(projectRoot);
    return this.enqueue(async () => {
      const known = await this.knownProjects();
      if (!known.some((item) => projectKeyOf(item) === projectKeyOf(root))) {
        throw new Error("未知的工作区：只接受当前已发现的工作区");
      }
      await this.applyTrust(root, trusted);
      await this.reconcileAll();
      return this.trustState(root);
    });
  }

  private trustFilePath(): string {
    return projectTrustFile(this.diagHome());
  }

  /**
   * 每轮对账重读信任表；信任集变化时作废配置指纹与扫描缓存——否则「刚被 CLI
   * 信任」的 workspace 会沿用上一轮的空期望，继续不装载。
   */
  private async refreshTrust(): Promise<void> {
    if (this.projectTrustMode !== "allowlist") return;
    let next: TrustDocument;
    try {
      next = await readTrustFile(this.trustFilePath());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.warnGated("trust-read", `项目 MCP 信任表读取失败：${message}（本轮按「全部未信任」处理）`, () =>
        this.ctx.logger.warn(`项目 MCP 信任表读取失败：${message}（本轮按「全部未信任」处理）`));
      next = emptyTrustDocument();
    }
    if (trustSignature(next) === trustSignature(this.trustDoc)) return;
    this.trustDoc = next;
    for (const key of this.untrustedWarned) {
      if (next.projects[key] !== undefined) this.untrustedWarned.delete(key);
    }
    this.lastScanDesired.clear();
    this.lastScanFiles.clear();
    this.lastFingerprintSig = "";
    this.configEpoch += 1;
  }

  /**
   * 调用方需持有 enqueue 链：锁内读-改-写信任表、更新内存、作废缓存（对账由调用方触发）。
   * 读取失败直接拒绝，不用内存副本覆盖整表。
   */
  private async applyTrust(projectRoot: string, trusted: boolean): Promise<void> {
    const next = await updateTrustFile(this.trustFilePath(), (current) => {
      const updated = setTrustedIn(current, projectRoot, trusted);
      if (!trusted && trustSignature(updated) === trustSignature(current)) return null;
      return updated;
    });
    this.trustDoc = next;
    const key = projectKeyOf(projectRoot);
    if (trusted) this.untrustedWarned.delete(key);
    // 不在这里删诊断：下一轮 scan 若仍有项目层文件，要写成「未信任所以没读」；
    // 文件已经不在时再由 noteUntrustedProject 删掉陈旧诊断。
    this.lastScanDesired.delete(key);
    this.lastFingerprintSig = "";
    this.configEpoch += 1;
  }

  /** 未信任的 workspace 只告警一次（每个对账轮次不重复刷）。 */
  private warnUntrustedOnce(key: string, projectRoot: string): void {
    if (this.untrustedWarned.has(key)) return;
    this.untrustedWarned.add(key);
    this.ctx.logger.warn(`项目 MCP（${projectRoot}）：workspace 未受信任，跳过其 MCP 配置（projectTrust=allowlist）。信任后自动重载：dsh-mcp trust "${projectRoot}"，或在 MCP 管理页点「信任此工作区」`);
  }

  /**
   * 未信任工作区的诊断门：只 stat 项目层三个文件（与指纹同一条只读路径），
   * 不 readFile。有文件则记入 untrustedDiagRoots，等对账结束写工作区级诊断；
   * 没有文件则清掉标记和陈旧诊断，保持零配置不留痕。
   */
  private async noteUntrustedProject(key: string, projectRoot: string): Promise<void> {
    if (await this.projectLayerConfigPresent(projectRoot)) {
      this.untrustedDiagRoots.set(key, projectRoot);
      return;
    }
    this.untrustedDiagRoots.delete(key);
    await this.removeProjectDiag(projectRoot);
  }

  /** 该工作区是否有「本会作为项目层读取」的配置文件。同路径的用户层文件不算。读失败不算缺失。 */
  private async projectLayerConfigPresent(projectRoot: string): Promise<boolean> {
    const candidates = projectLayerConfigPaths(projectRoot, this.resolveUserLayerPaths(), mcpJsonLayerEnabled());
    for (const path of candidates) {
      if (await this.statConfigFile(path) !== "missing") return true;
    }
    return false;
  }

  /** 删掉该工作区的项目诊断。没有项目层文件的未信任工作区用它保持不留痕。 */
  private async removeProjectDiag(projectRoot: string): Promise<void> {
    await rm(projectDiagFile(this.diagHome(), projectRoot), { force: true }).catch(() => {});
    await this.removeLegacyProjectDiag(projectRoot);
  }

  /**
   * 表单确认后追加一条受管 yml 行（没有文件就创建）。同名已存在则拒绝，不改文件。
   * 项目层添加成功之后才信任该工作区：校验失败或重名拒绝都不能提前打开信任门。
   */
  async addServer(source: McpRowSource, projectRoot: string, draft: McpAddDraft): Promise<string> {
    return this.enqueue(async () => {
      this.assertWritableTarget(source, projectRoot, "add");
      const validated = mcpServerInputSchema.safeParse(inputFromAddDraft(source, draft));
      if (!validated.success) {
        const first = validated.error.issues[0];
        const detail = first === undefined ? "" : `（${first.path.join(".")}：${first.message}）`;
        throw new Error(`配置无效${detail}`);
      }
      const name = validated.data.serverName;
      const written = await this.editManagedYml(source, projectRoot, (rows) => {
        if (rows.some((row) => rowNameOf(row) === name)) {
          throw new Error(`"${name}" 已经写在这份 mcp.yml 里`);
        }
        return [...rows, toPatchRow(validated.data)];
      });
      // 在管理页明确添加一行，本身就是对该 workspace 的信任决定：否则写完仍是
      // 「添加成功但服务器不见了」。写盘成功之后再信任，失败的表单不会打开信任门。
      // editManagedYml 排进队的对账要等本次入队结束，因此会看到这份信任。
      if (this.projectTrustMode === "allowlist" && this.writeSlot(source) === "project" && !isTrustedIn(this.trustDoc, projectRoot)) {
        await this.applyTrust(projectRoot, true);
      }
      return written;
    });
  }

  /** 七层来源落到哪一个写入位置。项目层三条都写工作区 mcp.yml，profile 两条写 profile mcp.yml。 */
  private writeSlot(source: McpRowSource): McpWriteTarget["id"] | undefined {
    if (source === "dsh-project" || source === "dsh-project-json" || source === "cc-project") return "project";
    if (source === "dsh-profile-user" || source === "dsh-profile-user-yml") return "profile";
    if (source === "dsh-user" || source === "dsh-user-yml") return "user";
    return undefined;
  }

  /** 只接受当前 writeTargets() 里的位置，避免把行写到一个已经不是焦点的工作区。 */
  private assertWritableTarget(source: McpRowSource, projectRoot: string, notice: "add" | "edit" = "edit"): void {
    const slot = this.writeSlot(source);
    const ok = slot !== undefined && this.writeTargets().some((target) => {
      if (target.id !== slot) return false;
      if (slot !== "project") return true;
      return projectRoot.trim() !== "" && projectKeyOf(target.projectRoot) === projectKeyOf(projectRoot);
    });
    if (ok) return;
    if (notice === "edit" && slot === "project") throw new Error("这个工作区当前不能改");
    throw new Error("这个写入位置当前不可用，请重新打开添加窗口");
  }

  /** 内存目录里某一层的同名行。不跨层回退：调用方要改的是这一张卡，不是更高优先级的另一条。 */
  private locateRowBySource(projectRoot: string, rawName: string, source: McpRowSource): PatchRow | undefined {
    return this.layeredRows(projectRoot).find((row) => row.source === source && row.rawName === rawName)?.row;
  }

  /** 写操作要改的那一行。来源不在可写位置，或这一层没有这个名字，都在改文件之前拒绝。 */
  private requireSourceRow(source: McpRowSource, projectRoot: string, rawName: string): PatchRow {
    this.assertWritableTarget(source, projectRoot);
    const row = this.locateRowBySource(projectRoot, rawName, source);
    if (row === undefined) throw new Error(`找不到服务器 "${rawName}"（可能刚被移除；请刷新后重试）`);
    return row;
  }

  /** 项目扫描目录加用户层四份文件。供按来源查找，以及判断受管 yml 下面是否还有同名或同身份行。 */
  private layeredRows(projectRoot: string): SourcedRow[] {
    const files = this.lastScanFiles.get(projectKeyOf(projectRoot));
    const out: SourcedRow[] = [];
    const pushPatch = (rows: PatchRow[], source: McpRowSource) => {
      for (const row of rows) {
        const rawName = rowNameOf(row);
        if (rawName === undefined) continue;
        out.push({ rawName, row, source, ...(row.disabled === true ? { disabled: true } : {}) });
      }
    };
    if (files !== undefined && !files.skipYmlPartition) pushPatch(files.ymlRows, "dsh-project");
    if (files !== undefined && !files.skipJsonPartition) out.push(...files.json.rows);
    if (files?.ccEnabled === true) out.push(...files.cc.rows);
    out.push(...this.userLayer.profileYmlRows, ...this.userLayer.profileRows, ...this.userLayer.ymlRows, ...this.userLayer.jsonRows);
    return out;
  }

  /**
   * 受管 yml 删除后，更低层是否还会把同名或同一服务装回来。
   * 优先序数字更大的才是低层；profile 高于用户层，不能因为 profile 有同名就在用户文件里留占位。
   */
  private managedLayerOf(source: McpRowSource): McpRowSource | undefined {
    const slot = this.writeSlot(source);
    if (slot === "project") return "dsh-project";
    if (slot === "profile") return "dsh-profile-user-yml";
    if (slot === "user") return "dsh-user-yml";
    return undefined;
  }

  private lowerLayerCovers(writeSource: McpRowSource, projectRoot: string, rawName: string, row: PatchRow): boolean {
    const layer = this.managedLayerOf(writeSource);
    if (layer === undefined) return false;
    const floor = SOURCE_RANK[layer];
    const identity = serviceIdentityKey({ rawName, row, source: layer });
    const norm = normalizedNameKey(rawName);
    for (const candidate of this.layeredRows(projectRoot)) {
      if (SOURCE_RANK[candidate.source] <= floor) continue;
      if (candidate.rawName === rawName) return true;
      if (norm !== undefined && normalizedNameKey(candidate.rawName) === norm) return true;
      if (identity !== undefined && serviceIdentityKey(candidate) === identity) return true;
    }
    return false;
  }

  private disabledTakeover(rawName: string, row: PatchRow): PatchRow {
    return {
      id: row.id ?? rowIdForServerName(rawName),
      name: MCP_PLUGIN_NAME,
      disabled: true,
      ...(row.config === undefined ? {} : { config: row.config })
    };
  }

  /** 启用/停用：yml 行就地翻 disabled；其它来源在受管 yml 里落一条同身份行（启用=完整拷贝，停用=disabled 占位）。 */
  async setServerEnabled(source: McpRowSource, projectRoot: string, rawName: string, enabled: boolean): Promise<string> {
    return this.enqueue(async () => {
      const row = this.requireSourceRow(source, projectRoot, rawName);
      const located = { row };
      return this.editManagedYml(source, projectRoot, (rows) => {
        const index = this.findManagedRowIndex(rows, rawName, located);
        if (index >= 0) {
          const next = [...rows];
          const row = { ...next[index] };
          if (enabled) delete row.disabled;
          else row.disabled = true;
          next[index] = row;
          return next;
        }
        if (enabled) {
          const copy: PatchRow = { ...row };
          delete copy.disabled;
          return [...rows, copy];
        }
        return [...rows, this.disabledTakeover(rawName, row)];
      });
    });
  }

  /**
   * 删除：受管 yml 是这条服务的唯一来源时摘掉该行。
   * 低层还有同名或同一服务身份时留下 disabled 占位，避免摘掉占位后下层再次启动。
   * 其它来源第一次删除则在受管 yml 里落一条占位，不改原文件。
   */
  async removeServer(source: McpRowSource, projectRoot: string, rawName: string): Promise<string> {
    return this.enqueue(async () => {
      const row = this.requireSourceRow(source, projectRoot, rawName);
      const located = { row };
      return this.editManagedYml(source, projectRoot, (rows) => {
        const index = this.findManagedRowIndex(rows, rawName, located);
        if (index >= 0 && !this.lowerLayerCovers(source, projectRoot, rawName, rows[index]!)) {
          const next = [...rows];
          next.splice(index, 1);
          return next;
        }
        if (index >= 0) {
          const next = [...rows];
          next[index] = { ...next[index], disabled: true };
          return next;
        }
        return [...rows, this.disabledTakeover(rawName, row)];
      });
    });
  }

  async setLoadingMode(source: McpRowSource, projectRoot: string, rawName: string, mode: McpLoadingMode): Promise<string> {
    mcpLoadingModeSchema.parse(mode);
    return this.enqueue(async () => {
      const row = this.requireSourceRow(source, projectRoot, rawName);
      return this.editManagedYml(source, projectRoot, (rows) => {
        const index = this.findManagedRowIndex(rows, rawName, { row });
        const base = index < 0 ? row : rows[index]!;
        // A hand-written disabled placeholder can hold only an id. Do not turn it
        // into a mode-only config or resurrect a lower-priority server implicitly.
        const updated = { ...base, config: { ...base.config, mode } };
        try {
          inputFromPatchRow(updated);
        } catch {
          throw new Error(`服务器 "${rawName}" 缺少有效连接配置，不能切换加载模式`);
        }
        if (index < 0) return [...rows, updated];
        const next = [...rows];
        next[index] = updated;
        return next;
      });
    });
  }

  /** 单个工具的可见开关：写入该作用域受管 yml 行的 tools.allow/deny（deny 优先；全开时删除 tools 键）。 */
  async setToolEnabled(source: McpRowSource, projectRoot: string, rawName: string, tool: string, enabled: boolean): Promise<string> {
    if (tool === "" || tool.includes("*") || tool.includes("?") || tool.includes("[")) {
      throw new Error(`工具名 ${JSON.stringify(tool)} 不是精确的已注册名（含 glob 字符），不能作为单项开关`);
    }
    return this.enqueue(async () => {
      const row = this.requireSourceRow(source, projectRoot, rawName);
      const located = { row };
      return this.editManagedYml(source, projectRoot, (rows) => {
        const index = this.findManagedRowIndex(rows, rawName, located);
        const base: PatchRow = index >= 0 ? { ...rows[index] } : { ...row };
        if (index < 0) delete base.disabled;
        const config = { ...configFromPatchRow(base) };
        const filter = toolFilterFromConfig(config);
        const allow = new Set(filter?.allow ?? []);
        const deny = new Set(filter?.deny ?? []);
        if (enabled) {
          deny.delete(tool);
          if (filter?.allow !== undefined) allow.add(tool);
        } else {
          deny.add(tool);
        }
        if (allow.size === 0 && deny.size === 0) delete config.tools;
        else config.tools = { ...(allow.size > 0 || filter?.allow !== undefined ? { allow: [...allow] } : {}), ...(deny.size > 0 ? { deny: [...deny] } : {}) };
        base.config = config;
        if (index >= 0) {
          const next = [...rows];
          next[index] = base;
          return next;
        }
        return [...rows, base];
      });
    });
  }

  /** 一台服务器当前已注册的工具名（短名）与逐项可见性；未装载/无工具时返回空列表。 */
  toolStates(projectRoot: string, rawName: string): { name: string; enabled: boolean }[] {
    const key = projectKeyOf(projectRoot);
    const state = this.projects.get(key)?.servers.get(rawName) ?? this.globalServers.get(rawName);
    if (state?.phase !== "active") return [];
    const prefix = `mcp__${state.effectiveName}__`;
    const ids = this.registeredToolIds().filter((id) => id.startsWith(prefix));
    const filter = toolFilterFromConfig(configFromPatchRow(state.row));
    const denied = new Set(deniedToolsForFilter(state.effectiveName, filter, ids));
    return ids.map((id) => ({ name: id.slice(prefix.length), enabled: !denied.has(id) }));
  }

  /** 打开该作用域的受管 yml（经注入的 openPath；未注入时报错由 UI 呈现）。 */
  async openConfigFile(source: McpRowSource, projectRoot: string): Promise<string> {
    const path = this.managedYmlPathFor(source, projectRoot);
    if (path === undefined) {
      throw new Error("当前解析不出运行中的 profile 名，无法定位 profile 层 mcp.yml");
    }
    const opener = this.providers.openPath;
    if (opener === undefined) throw new Error("宿主未提供打开文件的能力（openPath 未注入）");
    await opener(path);
    return path;
  }

  private pushYmlSnapshot(
    out: ProjectFileState[],
    key: string,
    entry: ProjectEntry,
    files: ProjectScanFiles | undefined,
    userPaths: UserLayerPaths
  ): void {
    const ymlPath = files?.ymlPath ?? projectMcpFile(entry.projectRoot);
    const skipYmlPartition = files?.skipYmlPartition === true || isSameFilePath(ymlPath, userPaths.mcpYml);
    const ymlLive = [...entry.servers.values()].some((state) => state.source === "dsh-project" || state.source === undefined);
    const skipMissingYml = files?.ymlMissing === true && !ymlLive;
    if (skipYmlPartition || skipMissingYml) return;
    const ymlOk = files?.ymlOk ?? true;
    out.push({
      project: entry.projectRoot,
      path: ymlPath,
      ok: ymlOk,
      error: files?.ymlError ?? null,
      source: "dsh-project",
      servers: ymlOk ? this.partitionServers(entry, key, files?.ymlRows ?? [], "dsh-project") : []
    });
  }

  private pushJsonLayerSnapshot(
    out: ProjectFileState[],
    key: string,
    entry: ProjectEntry,
    source: "dsh-project-json" | "cc-project",
    path: string,
    result: JsonReadResult,
    skip: boolean
  ): void {
    if (skip) return;
    const live = [...entry.servers.values()].some((state) => state.source === source);
    if (result.rows.length === 0 && result.fileError === undefined && result.entryErrors.length === 0 && !live) return;
    const file: ProjectFileState = {
      project: entry.projectRoot,
      path,
      ok: result.fileError === undefined,
      error: result.fileError ?? null,
      source,
      servers: this.partitionServers(entry, key, result.rows.map((r) => r.row), source)
    };
    if (result.entryErrors.length > 0) (file as any).entryErrors = result.entryErrors;
    out.push(file);
  }

  private pushGlobalSnapshot(out: ProjectFileState[], path: string, source: McpRowSource, rows: SourcedRow[], error: string | null): void {
    if (path === "" || (rows.length === 0 && error === null)) return;
    out.push({
      project: dirname(path),
      path,
      kind: "global",
      source,
      ok: error === null,
      error,
      servers: rows
        .map((r) => {
          const view = patchRowToView(r.row, { kind: "global", path, label: "user" });
          if (view === undefined) return undefined;
          const state = this.globalServers.get(r.rawName);
          const owned = state?.source === source;
          return {
            ...view,
            source,
            effectiveServerName: state?.effectiveName ?? r.rawName,
            fiberPhase: fiberPhaseFor(state, r.row, owned),
            skipReason: skipReasonFor(this.skipReasons, GLOBAL_SCOPE_KEY, r.rawName, state, r.row) ?? null,
            toolCount: owned && state?.phase === "active" ? this.displayToolCount(state) : 0
          };
        })
        .filter((v): v is NonNullable<typeof v> => v !== undefined)
    });
  }

  private buildSnapshotFromMemory(): ProjectFileState[] {
    const out: ProjectFileState[] = [];
    const userPaths = this.resolveUserLayerPaths();
    for (const [key, entry] of this.projects) {
      const files = this.lastScanFiles.get(key);
      this.pushYmlSnapshot(out, key, entry, files, userPaths);
      const jsonPath = files?.jsonPath ?? projectDshJsonFile(entry.projectRoot);
      this.pushJsonLayerSnapshot(
        out,
        key,
        entry,
        "dsh-project-json",
        jsonPath,
        files?.json ?? { rows: [], entryErrors: [] },
        files?.skipJsonPartition === true || isSameFilePath(jsonPath, userPaths.mcpJson)
      );
      if (files?.ccEnabled !== false && mcpJsonLayerEnabled()) {
        this.pushJsonLayerSnapshot(
          out,
          key,
          entry,
          "cc-project",
          files?.ccPath ?? projectMcpJsonFile(entry.projectRoot),
          files?.cc ?? { rows: [], entryErrors: [] },
          false
        );
      }
    }
    this.pushGlobalSnapshot(out, this.userLayer.profileYml ?? "", "dsh-profile-user-yml", this.userLayer.profileYmlRows, this.userLayer.profileYmlError);
    this.pushGlobalSnapshot(out, this.userLayer.profileJson ?? "", "dsh-profile-user", this.userLayer.profileRows, this.userLayer.profileError);
    this.pushGlobalSnapshot(out, this.userLayer.mcpYml, "dsh-user-yml", this.userLayer.ymlRows, this.userLayer.ymlError);
    this.pushGlobalSnapshot(out, this.userLayer.mcpJson, "dsh-user", this.userLayer.jsonRows, this.userLayer.jsonError);
    return out;
  }

  /** 一个来源分区的服务器 view 列表；state 只认同来源装载实例（异来源=被遮蔽）。 */
  private partitionServers(entry: ProjectEntry, key: string, rows: PatchRow[], source: McpRowSource): McpServerRuntimeView[] {
    const out: McpServerRuntimeView[] = [];
    for (const row of rows) {
      const rawName = rowNameOf(row);
      if (rawName === undefined) continue;
      const view = patchRowToView(row, { kind: "workspace", path: entry.projectRoot });
      if (view === undefined) continue;
      const state = entry.servers.get(rawName);
      const owned = state?.source === source;
      const effectiveName = this.effective.get(key + "\u0000" + rawName);
      out.push({
        ...view,
        source,
        ...(effectiveName === undefined ? {} : { effectiveServerName: effectiveName }),
        fiberPhase: fiberPhaseFor(state, row, owned),
        skipReason: skipReasonFor(this.skipReasons, key, rawName, state, row) ?? null, // env-missing / env-invalid / config-invalid / plugin-throw / name-taken / give-up
        toolCount: owned && state?.phase === "active" ? this.displayToolCount(state) : 0
      });
    }
    return out;
  }
}
