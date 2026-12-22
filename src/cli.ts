#!/usr/bin/env node
/**
 * dsh-mcp —— Claude Code 风格的 MCP 命令行管理入口。
 *
 * 子命令：add / list / get / remove / status / import，均支持 `--scope project|user`
 * （默认 project，与 CC 一致）。写操作只落在本插件的原生受管文件（project:
 * `<root>/.dsh/mcp.yml`，user: `~/.dsh/mcp.yml`）；`.mcp.json` 是遗留只读层，list/get
 * 会展示它，remove 遇到只读层的名字时给出指引而不是改文件。
 * status 只读各层文件与 `.mcp-diag.json` 摘要；import 只接受 `{"mcpServers":{...}}`。
 * 二者都不连接运行中的宿主。
 *
 * 不连接运行中的 dsh 宿主：纯静态读写配置文件，宿主经 watcher 热重载自动收敛。
 * 零新依赖（argv 手写解析）。`runCli(argv, io, deps)` 导出供测试注入。
 *
 * @module
 */
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { extractManagedRows, readPatchFile, updateManagedRows, withPatchLock, type PatchRow } from "./mcp-file.js";
import { byCodeUnit, inputFromPatchRow, mcpServerInputSchema, parseCliTransport, patchRowToView, rowNameOf, toPatchRow, type McpServerInput } from "./model.js";
import { CC_PROJECT_FILE, FOREIGN_MCP_FORMAT_HINT, IGNORE_MCP_JSON_ENV, JSON_MCP_FILE, mcpJsonLayerEnabled, parseJsonServersValue, readDshJsonFile, readMcpJsonFile, type JsonReadResult, type McpRowSource, type SourcedRow } from "./json-file.js";
import { MCP_YML_FILE, DIAG_FILE, dshHomeFor, legacyProjectDiagFile, profileMcpJsonFile, profileMcpYmlFile, projectDiagFile, projectTrustFile, userLayerPathsIn } from "./dsh-paths.js";
import { readJsonServers, toJsonEntry, updateJsonServers } from "./json-write.js";
import { mergeSourcedRows, parseDiagDocument, projectDshJsonFile, projectLayerConfigPaths, projectMcpFile, projectMcpJsonFile, untrustedDiagMessage, type DiagDocument, type DiagSummary, type IdentityShadow } from "./registry.js";
import { PROJECT_TRUST_ENV, parseProjectTrustMode, readTrustFile, setTrustedIn, trustSignature, trustedRoots, updateTrustFile } from "./trust.js";
import { findProjectRoot } from "./project-root.js";

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

export interface CliDeps {
  /** 用户主目录（测试注入）：给出时用户层固定为 `<home>/.dsh`，忽略 `$DSH_HOME`。 */
  home?: string;
  /** 项目根解析（默认向上找 .git，测试注入）。 */
  resolveProjectRoot?: (cwd: string) => Promise<string>;
  /** `import --from -` 的 stdin（测试注入；缺省读 `process.stdin`）。 */
  readStdin?: () => Promise<string>;
}

/** 用户层根目录：`deps.home` 注入优先，否则 `$DSH_HOME`，再否则 `~/.dsh`。 */
function dshHomeOf(deps: CliDeps): string {
  return dshHomeFor(deps.home);
}

interface ParsedArgs {
  positional: string[];
  /** 未显式给出时为 undefined：list 展示全部层；add/remove/get 缺省按 project。 */
  scope?: "project" | "user" | "profile";
  /** 写入格式：缺省时取 DSH_MCP_CLI_FORMAT，再缺省 yml。 */
  format?: "yml" | "json";
  /** --scope profile 的目标 profile 名。 */
  profile?: string;
  transport: "stdio" | "http";
  env: Record<string, string>;
  headers: Record<string, string>;
  cwd?: string;
  help: boolean;
  /** import 输入：文件路径或 `-`（stdin）。 */
  from?: string;
  dryRun: boolean;
  overwrite: boolean;
}

/** 短名 → 长名；其余以 - 开头的 token 一律按位置参数（服务器命令行）处理。 */
const FLAG_ALIASES: Record<string, string> = { "-s": "--scope", "-t": "--transport", "-e": "--env", "-H": "--header", "-c": "--cwd", "-f": "--format", "-p": "--profile", "-h": "--help" };
/** 需要取下一个 token 作值的选项名（长名形式）。 */
const VALUE_OPTIONS = new Set(["--scope", "--transport", "--env", "--header", "--cwd", "--format", "--profile", "--from"]);
/** CLI 写入格式的默认值开关：`yml`（默认）或 `json`；`--format` 优先。 */
export const CLI_FORMAT_ENV = "DSH_MCP_CLI_FORMAT";

const HELP = `dsh-mcp —— 项目/用户/profile 级 MCP 服务器管理（原生 yml 或 DSH JSON）

用法：
  dsh-mcp add <name> <command> [args...] [-e KEY=VALUE ...] [-c <cwd>] [--scope project|user|profile] [--format yml|json]
  dsh-mcp add --transport http <name> <url> [-H "Key: value" ...] [--scope project|user|profile] [--format yml|json]
  dsh-mcp list [--scope project|user]
  dsh-mcp get <name>
  dsh-mcp remove <name> [--scope project|user|profile] [--format yml|json]
  dsh-mcp status [--scope project|user|profile] [--profile <name>]
  dsh-mcp import --from <file|-> [--scope project|user|profile] [--format yml|json] [--dry-run] [--overwrite] [--profile <name>]
  dsh-mcp trust [dir]        # 把工作区写入信任表（projectTrust=allowlist 时才装载项目层）
  dsh-mcp untrust [dir]      # 从信任表移除
  dsh-mcp trusted            # 列出已信任的工作区与信任表路径

写入位置：
  project（缺省）  <项目根>/.dsh/mcp.yml（--format json → <项目根>/.dsh/mcp.json）
  user             ~/.dsh/mcp.yml（--format json → ~/.dsh/mcp.json）
  profile          ~/.dsh/profiles/<name>/mcp.yml（须配 --profile <name>；--format json → mcp.json）
  --format 缺省取 \${${CLI_FORMAT_ENV}}（yml|json），未设时按 yml；两者都不写时以 yml 为准。
  JSON 文件由本 CLI 独占：写入保留其他顶层键，但不保留注释与排版。

读取与优先序（逐行先到先得，同名/同服务只装载高优先层一条）：
  .dsh/mcp.yml > .dsh/mcp.json > .mcp.json（遗留只读） > profile yml > profile json > ~/.dsh/mcp.yml > ~/.dsh/mcp.json
  用户层为全局装载（宿主级一条连接，所有项目可见）；项目层按会话隔离。

其他：
  -c 缺省：project 为 "."（相对项目根）；user/profile 为空（继承宿主 cwd）。
  值里的 \${VAR} 原样写入，装载时由插件从宿主环境展开（支持串内插值，凭据不落盘）。
  sse 为 MCP SSE 端点传输，不受支持（后端只支持 stdio 与 streamable-http；把 type 改为 http，或删除 type 只留 url）。
  list/get 展示全部来源层（含遗留只读层），不显示任何密钥值。
  status 读取各层文件与诊断摘要（不连接运行中的宿主）。
  trust/untrust/trusted 读写 \${DSH_HOME}/mcp-trust.json，不改配置文件、不连接宿主。
    是否启用信任门由插件 Config 的 projectTrust 或环境变量 \${DSH_MCP_PROJECT_TRUST}
    （inherit|allowlist）决定，缺省 inherit。untrust 在项目层配置文件仍在时写入工作区级诊断
    （只检查文件是否存在，不读内容）；目录本来就不在表里则不写盘。
  trust 的目标目录按项目根规则解析（向上找最近的 .git，找不到就用该目录）。
  status --scope project|user|profile 同时过滤层列表与诊断文件（project 打项目诊断，user/profile 打全局诊断）。
  --scope profile 只列 profile 层；再配 --profile <name> 则只打该名。--scope user 仍列全部用户层（含所有 profile 文件）。
  import 只接受 {"mcpServers":{...}}（不接受 VS Code servers / 单条对象 / 数组）；同名默认跳过，--overwrite 才覆盖；--dry-run 预演影子冲突且不写盘。`

function fail(io: CliIo, message: string): number {
  io.err(`错误：${message}`);
  return 1;
}

function parseKv(raw: string, separator: string, kind: string): [string, string] | string {
  const index = raw.indexOf(separator);
  if (index <= 0) return `${kind} 需写成 KEY${separator}VALUE：${raw}`;
  return [raw.slice(0, index), raw.slice(index + 1)];
}

/** 以 - 开头且非裸 "-" 的词元才按选项看待。 */
function isOptionLike(token: string): boolean {
  return token.startsWith("-") && token !== "-";
}

/** KEY=VALUE / Key: value 型选项落库；返回错误文案或 undefined（成功）。 */
function applyKvOption(target: Record<string, string>, value: string, separator: string, kind: string, trim: boolean): string | undefined {
  const kv = parseKv(value, separator, kind);
  if (typeof kv === "string") return kv;
  const key = trim ? kv[0].trim() : kv[0];
  const val = trim ? kv[1].trim() : kv[1];
  target[key] = val;
  return undefined;
}

/** 取值选项的取值→校验→落库分发（错误文案保持逐字不变）。 */
function applyOption(parsed: ParsedArgs, name: string, value: string): string | undefined {
  switch (name) {
    case "--scope":
      if (value === "project" || value === "user" || value === "profile") {
        parsed.scope = value;
        return undefined;
      }
      if (value === "local") return "本插件没有 local 作用域（CC 默认写 local）。请用 --scope user，或把条目放进 .mcp.json 交由只读兼容层装载";
      return `--scope 只支持 project|user|profile，收到：${value}`;
    case "--format":
      if (value === "yml" || value === "json") {
        parsed.format = value;
        return undefined;
      }
      return `--format 只支持 yml|json，收到：${value}`;
    case "--profile":
      if (value === "") return "--profile 需要 profile 名";
      parsed.profile = value;
      return undefined;
    case "--from":
      if (value === "") return "--from 需要文件路径或 -（stdin）";
      parsed.from = value;
      return undefined;
    case "--transport": {
      const parsedTransport = parseCliTransport(value);
      if ("error" in parsedTransport) return parsedTransport.error;
      parsed.transport = parsedTransport.transport;
      return undefined;
    }
    case "--env":
      return applyKvOption(parsed.env, value, "=", "env", false);
    case "--header":
      return applyKvOption(parsed.headers, value, ":", "header", true);
    default:
      parsed.cwd = value;
      return undefined;
  }
}

function applyBareFlag(parsed: ParsedArgs, name: string): boolean {
  if (name === "--help") {
    parsed.help = true;
    return true;
  }
  if (name === "--dry-run") {
    parsed.dryRun = true;
    return true;
  }
  if (name === "--overwrite") {
    parsed.overwrite = true;
    return true;
  }
  return false;
}

/**
 * 手搓 argv 解析（零依赖）：`--` 之后全按位置参数；未知「选项」视为服务器命令行
 * token 透传（刻意策略：宁可透传也不误伤 spawn 参数）。
 */
export function parseArgs(argv: string[]): ParsedArgs | { error: string } {
  const parsed: ParsedArgs = { positional: [], transport: "stdio", env: {}, headers: {}, help: false, dryRun: false, overwrite: false };
  let cursor = 0;
  let noMoreFlags = false;
  while (cursor < argv.length) {
    const token = argv[cursor++];
    if (noMoreFlags || !isOptionLike(token)) {
      parsed.positional.push(token);
      continue;
    }
    const name = FLAG_ALIASES[token] ?? token;
    if (name === "--") {
      noMoreFlags = true;
      continue;
    }
    if (applyBareFlag(parsed, name)) continue;
    if (!VALUE_OPTIONS.has(name)) {
      parsed.positional.push(token);
      continue;
    }
    const value = argv[cursor++];
    if (value === undefined) return { error: `缺少 ${token} 的值` };
    const error = applyOption(parsed, name, value);
    if (error !== undefined) return { error };
  }
  return parsed;
}

const SOURCE_LABEL: Record<McpRowSource, string> = {
  "dsh-project": "project (.dsh/mcp.yml)",
  "dsh-project-json": "project (.dsh/mcp.json)",
  "cc-project": `project (${CC_PROJECT_FILE}, read-only)`,
  "dsh-profile-user-yml": "profile (mcp.yml)",
  "dsh-profile-user": "profile (mcp.json)",
  "dsh-user-yml": "user (~/.dsh/mcp.yml)",
  "dsh-user": "user (~/.dsh/mcp.json)"
};

interface LayerRows {
  source: McpRowSource;
  path: string;
  rows: { name: string; row: PatchRow }[];
  note?: string;
  /** 覆盖 SOURCE_LABEL 的展示名（profile 层需要带 profile 名）。 */
  label?: string;
}

function makeLayer(source: McpRowSource, path: string, rows: LayerRows["rows"], note?: string, label?: string): LayerRows {
  return {
    source,
    path,
    rows,
    ...(note === undefined ? {} : { note }),
    ...(label === undefined ? {} : { label })
  };
}

/** 层的展示名：profile 层用带名 label，其余走固定表。 */
function sourceLabel(layer: LayerRows): string {
  return layer.label ?? SOURCE_LABEL[layer.source];
}

async function resolveProjectRootFor(deps: CliDeps): Promise<string> {
  const finder = deps.resolveProjectRoot ?? ((p: string) => findProjectRoot(p));
  return finder(process.cwd());
}

/** 读一个原生受管 yml 层：ENOENT 视为空层，其余错误转成 note（不抛）。 */
async function readNativeLayer(path: string, source: McpRowSource, label?: string): Promise<LayerRows> {
  const rows: { name: string; row: PatchRow }[] = [];
  let note: string | undefined;
  try {
    for (const row of extractManagedRows(await readPatchFile(path))) {
      const name = rowNameOf(row);
      if (name !== undefined) rows.push({ name, row });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("ENOENT")) note = `读取失败：${message}`;
  }
  return makeLayer(source, path, rows, note, label);
}

/** JSON 层（DSH 方言与遗留只读层同用）的错误注记：文件级优先，坏条目次之，两者皆无则 undefined。 */
function layerNote(result: { fileError?: string; entryErrors: string[]; formatHint?: string }): string | undefined {
  if (result.fileError !== undefined) return `读取失败：${result.fileError}`;
  const parts = [
    ...(result.entryErrors.length > 0 ? [`坏条目：${result.entryErrors.join("；")}`] : []),
    ...(result.formatHint === undefined ? [] : [result.formatHint])
  ];
  return parts.length === 0 ? undefined : parts.join("；");
}

/** 读一个 DSH 自有 JSON 层（缺文件=空层）。 */
async function readJsonLayer(path: string, source: McpRowSource, cwdPolicy: "project" | "host", projectRoot: string, label?: string): Promise<LayerRows> {
  const result: JsonReadResult = await readDshJsonFile(path, { source, cwdPolicy, projectRoot });
  return makeLayer(source, path, result.rows.map((r) => ({ name: r.rawName, row: r.row })), layerNote(result), label);
}

/** 枚举 `<dshHome>/profiles/<name>/mcp.yml|mcp.json`：每个存在的 profile 各两层（yml 在前）。 */
async function collectProfileLayers(profilesDir: string): Promise<LayerRows[]> {
  let names: string[] = [];
  try {
    names = (await readdir(profilesDir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
  const out: LayerRows[] = [];
  // profile 名按码元序排（byCodeUnit）：与 Array#sort 默认等价，比较器显式化声明口径。
  names.sort(byCodeUnit);
  for (const name of names) {
    const ymlPath = profileMcpYmlFile(profilesDir, name);
    const yml = await readNativeLayer(ymlPath, "dsh-profile-user-yml", `profile (${name})`);
    if (yml.rows.length > 0 || yml.note !== undefined) out.push(yml);
    const path = profileMcpJsonFile(profilesDir, name);
    const layer = await readJsonLayer(path, "dsh-profile-user", "host", "", `profile (${name})`);
    if (layer.rows.length === 0 && layer.note === undefined) continue;
    out.push(layer);
  }
  return out;
}

async function collectLayers(deps: CliDeps): Promise<LayerRows[]> {
  const projectRoot = await resolveProjectRootFor(deps);
  const userPaths = userLayerPathsIn(dshHomeOf(deps));
  const layers: LayerRows[] = [];
  // 1) 项目原生 yml；2) 项目 .dsh/mcp.json（DSH 自有 JSON 方言）
  layers.push(
    await readNativeLayer(projectMcpFile(projectRoot), "dsh-project"),
    await readJsonLayer(projectDshJsonFile(projectRoot), "dsh-project-json", "project", projectRoot)
  );
  // 3) 项目 .mcp.json（遗留只读层；DSH_MCP_IGNORE_MCP_JSON=1 关闭后整层不出现）
  if (mcpJsonLayerEnabled()) {
    const ccPath = projectMcpJsonFile(projectRoot);
    const cc = await readMcpJsonFile(ccPath, projectRoot);
    layers.push(makeLayer("cc-project", ccPath, cc.rows.map((r) => ({ name: r.rawName, row: r.row })), layerNote(cc)));
  }
  // 4) profile 用户层（每个已存在的 profile 各一层）；5) 用户 <dshHome>/mcp.yml；6) 用户 <dshHome>/mcp.json
  // 单次 push：实参自左向右求值，层序（即影子优先序）与分开写完全一致。
  layers.push(
    ...await collectProfileLayers(userPaths.profilesDir),
    await readNativeLayer(userPaths.mcpYml, "dsh-user-yml"),
    await readJsonLayer(userPaths.mcpJson, "dsh-user", "host", "")
  );
  return layers;
}

function toolFilterHint(view: ReturnType<typeof patchRowToView>): string {
  if (view?.tools === undefined) return "";
  const parts: string[] = [];
  if (view.tools.allow !== undefined) parts.push(`allow=${view.tools.allow.join(",")}`);
  if (view.tools.deny !== undefined) parts.push(`deny=${view.tools.deny.join(",")}`);
  return parts.length === 0 ? "" : `; tools ${parts.join(" ")}`;
}

function describeTarget(row: PatchRow): string {
  const view = patchRowToView(row);
  if (view === undefined) return "(无效行)";
  const config = row.config ?? {};
  const tools = toolFilterHint(view);
  if (typeof config.url === "string") return `${config.url} (streamable-http)${tools}`;
  const args = Array.isArray(config.args) ? config.args.map(String).join(" ") : "";
  const command = typeof config.command === "string" ? config.command : "?";
  return (args === "" ? command : `${command} ${args}`) + " (stdio)" + tools;
}

function isProjectSource(source: McpRowSource): boolean {
  return source === "dsh-project" || source === "dsh-project-json" || source === "cc-project";
}

/** 装载器 mergeSourcedRows 的同一口径：哪些行真正生效、哪些被身份/归一名去重剔除。 */
interface ShadowView {
  /** 将进入装载集合的行对象（按引用；disabled 占名行不在其中）。 */
  effective: Set<PatchRow>;
  /** 被归一名/身份键去重剔除的行：原名 → 剔除明细（同名的先到先得走 seen，不在此列）。 */
  identityLosses: Map<string, IdentityShadow>;
  /** 被任一项目自身行遮蔽的用户层行原名（--scope user 单独展示时的兜底标注）。 */
  shadowedUser: Set<string>;
}

function shadowViewOf(layers: LayerRows[]): ShadowView {
  const merged = mergeSourcedRows(layers.map((layer) => layer.rows.map(({ name, row }): SourcedRow => ({
    rawName: name,
    row,
    source: layer.source,
    disabled: row.disabled === true
  }))));
  const identityLosses = new Map<string, IdentityShadow>();
  for (const shadow of merged.shadowedIdentity) {
    if (!identityLosses.has(shadow.name)) identityLosses.set(shadow.name, shadow);
  }
  return {
    effective: new Set(merged.rows.map((item) => item.row)),
    identityLosses,
    shadowedUser: new Set(merged.shadowedUser)
  };
}

/** 身份去重注记（与注册表告警同措辞），提示行未装载的原因与解法。 */
function identityShadowNote(shadow: IdentityShadow): string {
  return `与 "${shadow.winner}" 同一服务（${shadow.reason === "normname" ? "归一化名称" : "命令与参数"}相同），去重不装载`;
}

/** seen 存的是胜者层的展示名（不是 source 枚举）：profile 胜者要带 profile 名。 */
function printLayerRows(layer: LayerRows, seen: Map<string, string>, view: ShadowView, io: CliIo): number {
  if (layer.note !== undefined) io.out(`${layer.path}: ${layer.note}`);
  let count = 0;
  for (const { name, row } of layer.rows) {
    count++;
    const winner = seen.get(name);
    if (winner === undefined) seen.set(name, sourceLabel(layer));
    const disabled = row.disabled === true ? ", disabled" : "";
    let shadow = sourceLabel(layer);
    if (winner !== undefined) shadow = `（已被 ${winner} 遮蔽）`;
    else if (row.disabled !== true && !view.effective.has(row)) {
      const loss = view.identityLosses.get(name);
      if (loss !== undefined) shadow = `（${identityShadowNote(loss)}）`;
      else if (view.shadowedUser.has(name)) shadow = "（已被项目自身配置遮蔽）";
    }
    io.out(`  ${name}: ${describeTarget(row)} -- ${shadow}${disabled}`);
  }
  return count;
}

/** 写入格式：`--format` > `DSH_MCP_CLI_FORMAT` > yml。非法环境变量值即报错。 */
function resolveFormat(parsed: ParsedArgs): { format: "yml" | "json" } | { error: string } {
  if (parsed.format !== undefined) return { format: parsed.format };
  const raw = process.env[CLI_FORMAT_ENV];
  if (raw === undefined || raw === "") return { format: "yml" };
  if (raw === "yml" || raw === "json") return { format: raw };
  return { error: `${CLI_FORMAT_ENV} 只支持 yml|json，收到：${raw}` };
}

/** 一个可写目标：文件路径 + 方言（yml 受管块 / json 独占）。 */
interface WriteTarget {
  path: string;
  format: "yml" | "json";
  /** 展示用作用域名（错误信息里用）。 */
  scope: "project" | "user" | "profile";
}

/** profile 名 → 配置文件路径；未指定时列出可用 profile 供报错。 */
async function resolveProfileTarget(parsed: ParsedArgs, deps: CliDeps): Promise<WriteTarget | { error: string }> {
  const { profilesDir } = userLayerPathsIn(dshHomeOf(deps));
  let available: string[] = [];
  try {
    available = (await readdir(profilesDir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    available = [];
  }
  const name = parsed.profile;
  if (name === undefined) {
    const list = available.length === 0 ? "（未发现任何 profile）" : available.join("、");
    return { error: `--scope profile 需要 --profile <name>；可用：${list}` };
  }
  if (!available.includes(name)) {
    const list = available.length === 0 ? "（未发现任何 profile）" : available.join("、");
    return { error: `profile "${name}" 不存在于 ${profilesDir}；可用：${list}` };
  }
  const format = parsed.format ?? "yml";
  if (format === "yml") return { path: profileMcpYmlFile(profilesDir, name), format: "yml", scope: "profile" };
  return { path: profileMcpJsonFile(profilesDir, name), format: "json", scope: "profile" };
}

/** 一个作用域目录（`<root>/.dsh` 或 `<dshHome>`）下的方言文件路径。 */
function targetIn(dir: string, format: "yml" | "json", scope: WriteTarget["scope"]): WriteTarget {
  return { path: join(dir, format === "json" ? JSON_MCP_FILE : MCP_YML_FILE), format, scope };
}

async function resolveWriteTarget(parsed: ParsedArgs, deps: CliDeps): Promise<WriteTarget | { error: string }> {
  const resolved = resolveFormat(parsed);
  if ("error" in resolved) return resolved;
  if (parsed.scope === "profile") return resolveProfileTarget({ ...parsed, format: resolved.format }, deps);
  if (parsed.scope === "user") return targetIn(dshHomeOf(deps), resolved.format, "user");
  return targetIn(join(await resolveProjectRootFor(deps), ".dsh"), resolved.format, "project");
}

/** 目标文件里已有的服务器名（按方言读；文件缺失/空 → 空集合）。 */
async function existingNames(target: WriteTarget): Promise<string[] | { error: string }> {
  if (target.format === "json") {
    try {
      return Object.keys(await readJsonServers(target.path));
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
  try {
    return extractManagedRows(await readPatchFile(target.path)).map((row) => rowNameOf(row)).filter((name): name is string => name !== undefined);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("ENOENT")) return [];
    return { error: `现有配置不可用：${message}` };
  }
}

function parseAddInput(parsed: ParsedArgs, rest: string[]): { name: string; input: McpServerInput } | { error: string } {
  const [name, target, ...args] = rest;
  if (name === undefined || target === undefined) return { error: "用法：dsh-mcp add <name> <command|url> [args...]" };
  let raw: unknown;
  if (parsed.transport === "stdio") {
    // 全局作用域（user/profile）缺省 cwd 空串 = 继承宿主 cwd；
    // project scope 缺省 "." = 项目根。同一用户层不应被 CLI 行绑死在某个项目根。
    const globalScope = parsed.scope === "user" || parsed.scope === "profile";
    raw = { serverName: name, transport: "stdio", command: target, args, env: parsed.env, cwd: parsed.cwd ?? (globalScope ? "" : ".") };
  } else {
    if (args.length > 0) return { error: "http 传输只接受一个 URL 参数" };
    raw = { serverName: name, transport: "streamable-http", url: target, headers: parsed.headers };
  }
  const validated = mcpServerInputSchema.safeParse(raw);
  if (!validated.success) {
    const first = validated.error.issues[0];
    const detail = first === undefined ? "）" : `（${first.path.join(".")}：${first.message}）`;
    return { error: `配置无效${detail}` };
  }
  return { name, input: validated.data as McpServerInput };
}

async function writeAddedServer(targetFile: WriteTarget, name: string, serverInput: McpServerInput): Promise<string | undefined> {
  if (targetFile.format === "json") await mkdir(dirname(targetFile.path), { recursive: true });
  try {
    if (targetFile.format === "json") {
      // 锁内读-改-写：并发 add 不会互相覆盖。
      await updateJsonServers(targetFile.path, (servers) => {
        if (servers[name] !== undefined) throw new Error(`"${name}" 已存在于 ${targetFile.path}`);
        servers[name] = toJsonEntry(serverInput);
      });
    } else {
      // 锁内读-改-写：并发 add 不丢行；判重放进 mutate 里按锁内最新内容判定。
      await updateManagedRows(targetFile.path, (rows) => {
        if (rows.some((row) => rowNameOf(row) === name)) throw new Error(`"${name}" 已存在于 ${targetFile.path}`);
        return [...rows, toPatchRow(serverInput)];
      }, { createIfMissing: true });
    }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function cmdAdd(parsed: ParsedArgs, rest: string[], io: CliIo, deps: CliDeps): Promise<number> {
  const parsedInput = parseAddInput(parsed, rest);
  if ("error" in parsedInput) return fail(io, parsedInput.error);
  const { name, input: serverInput } = parsedInput;
  const targetFile = await resolveWriteTarget(parsed, deps);
  if ("error" in targetFile) return fail(io, targetFile.error);
  const names = await existingNames(targetFile);
  if (!Array.isArray(names)) return fail(io, names.error);
  if (names.includes(name)) {
    const profileFlag = parsed.profile === undefined ? "" : ` --profile ${parsed.profile}`;
    return fail(io, `"${name}" 已存在于 ${targetFile.path}；先 dsh-mcp remove ${name} --scope ${targetFile.scope}${profileFlag}`);
  }
  const writeError = await writeAddedServer(targetFile, name, serverInput);
  if (writeError !== undefined) return fail(io, writeError);
  io.out(`已添加 ${parsed.transport === "stdio" ? "stdio" : "http"} 服务器 "${name}" → ${targetFile.path}`);
  io.out("运行中的 dsh 会话会经文件监听自动收敛（宿主未运行时下次启动生效）。");
  await warnAddShadowed(name, targetFile, io, deps);
  return 0;
}

/**
 * 写入成功后按装载器口径复核：新行是否会被更高优先层遮蔽（同名或同服务），
 * 以及同一作用域的另一方言文件里是否也有条目（"双真相"提示）。
 * 只提示不失败——文件已经写成功了。
 */
async function warnAddShadowed(name: string, target: WriteTarget, io: CliIo, deps: CliDeps): Promise<void> {
  const layers = await collectLayers(deps);
  const hit = layers.find((layer) => isSameLayerFile(layer.path, target.path))?.rows.find((row) => row.name === name);
  if (hit !== undefined) {
    const view = shadowViewOf(layers);
    if (!view.effective.has(hit.row)) {
      const loss = view.identityLosses.get(name);
      if (loss !== undefined) io.out(`注意：该行不会装载——${identityShadowNote(loss)}；确属不同服务器请改名或调整命令与参数。`);
      else {
        const winner = layers.find((layer) => !isSameLayerFile(layer.path, target.path) && layer.rows.some((row) => row.name === name));
        const where = winner === undefined ? "更高优先层" : sourceLabel(winner);
        io.out(`注意：该行不会装载——已被 ${where} 的同名定义遮蔽。`);
      }
    }
  }
  // 同作用域另一方言：两份文件同时有内容时，改错文件是常见事故（设计提案自述的「双真相」）。
  const other = target.format === "json"
    ? { path: join(dirname(target.path), MCP_YML_FILE), label: "yml" }
    : { path: join(dirname(target.path), JSON_MCP_FILE), label: "json" };
  const otherRows = layers.find((layer) => isSameLayerFile(layer.path, other.path))?.rows.length ?? 0;
  if (otherRows > 0) io.out(`提示：同作用域的 ${other.path} 还有 ${otherRows} 条服务器定义（本次写入 ${target.path}）。`);
}

/** 层文件路径比较（Windows 大小写不敏感）。 */
function isSameLayerFile(left: string, right: string): boolean {
  const norm = (path: string) => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));
  return norm(left) === norm(right);
}

async function cmdList(parsed: ParsedArgs, io: CliIo, deps: CliDeps): Promise<number> {
  const allLayers = await collectLayers(deps);
  const view = shadowViewOf(allLayers);
  const layers = parsed.scope === undefined
    ? allLayers
    : allLayers.filter((layer) => isProjectSource(layer.source) === (parsed.scope === "project"));
  const seen = new Map<string, string>();
  let total = 0;
  for (const layer of layers) total += printLayerRows(layer, seen, view, io);
  if (total === 0 && layers.every((layer) => layer.note === undefined)) io.out("未配置 MCP 服务器（dsh-mcp add 添加）。");
  return 0;
}

function commandLineOf(config: Record<string, unknown>): string {
  const command = typeof config.command === "string" ? config.command : "";
  const args = Array.isArray(config.args) ? config.args.map(String).join(" ") : "";
  return `Command:  ${command} ${args}`.trimEnd();
}

function kvLine(label: string, keys: string[] | undefined): string | undefined {
  if (keys === undefined || keys.length === 0) return undefined;
  const formatted = keys.map((key) => `${key}=<configured>`).join(" ");
  return `${label}${formatted}`;
}

function printServerDetails(hit: { name: string; row: PatchRow; layer: LayerRows }, io: CliIo): void {
  io.out(`Name:     ${hit.name}`);
  io.out(`Source:   ${sourceLabel(hit.layer)}`);
  io.out(`File:     ${hit.layer.path}`);
  const config = hit.row.config ?? {};
  io.out(`Transport: ${config.transport === "streamable-http" ? "http (streamable-http)" : "stdio"}`);
  if (typeof config.url === "string") io.out(`URL:      ${config.url}`);
  else {
    io.out(commandLineOf(config));
    if (typeof config.cwd === "string") io.out(`CWD:      ${config.cwd}`);
  }
  const view = patchRowToView(hit.row);
  const env = kvLine("Env:      ", view?.envKeys);
  if (env !== undefined) io.out(env);
  const headers = kvLine("Headers:  ", view?.headerKeys);
  if (headers !== undefined) io.out(headers);
  if (view?.tools?.allow !== undefined) io.out(`Allow:    ${view.tools.allow.join(", ")}`);
  if (view?.tools?.deny !== undefined) io.out(`Deny:     ${view.tools.deny.join(", ")}`);
  if (hit.row.disabled === true) io.out("注意：     该行被标记 disabled，不会装载。");
}

/** 未命中提示：已查层由 collectLayers 的实际结果拼出（六层，不是写死的三层）。 */
function getMissMessage(name: string, layers: LayerRows[]): string {
  const offNotes: string[] = [];
  if (!mcpJsonLayerEnabled()) offNotes.push(`${CC_PROJECT_FILE} 层已停用（${IGNORE_MCP_JSON_ENV}=1）`);
  const tail = offNotes.length > 0 ? "；" + offNotes.join("；") : "";
  return `未找到服务器 "${name}"（已查 ${layers.map((layer) => layer.path).join("、")}${tail}）`;
}

async function cmdGet(rest: string[], io: CliIo, deps: CliDeps): Promise<number> {
  const name = rest[0];
  if (name === undefined) return fail(io, "用法：dsh-mcp get <name>");
  const layers = await collectLayers(deps);
  const found = layers.flatMap((layer) => layer.rows.filter((r) => r.name === name).map((r) => ({ ...r, layer })));
  if (found.length === 0) return fail(io, getMissMessage(name, layers));
  printServerDetails(found[0], io);
  // 与装载器同口径：详情展示的是文件里的定义，但该定义未必是生效的那条。
  const top = found[0];
  if (top.row.disabled !== true) {
    const view = shadowViewOf(layers);
    if (!view.effective.has(top.row)) {
      const loss = view.identityLosses.get(top.name);
      if (loss !== undefined) io.out(`注意：     该行未实际装载——${identityShadowNote(loss)}；确属不同服务器请改名或调整命令与参数。`);
      else if (view.shadowedUser.has(top.name)) io.out("注意：     该行未实际装载——已被项目自身配置的同名/同服务定义遮蔽。");
    }
  }
  for (const loser of found.slice(1)) io.out(`注意：     ${sourceLabel(loser.layer)} 中的同名 "${name}" 被上面来源遮蔽。`);
  return 0;
}

/** remove 的候选目标：显式 --format 只查一个文件；否则按优先序查 yml 再查 json。 */
async function removeTargets(parsed: ParsedArgs, deps: CliDeps): Promise<WriteTarget[] | { error: string }> {
  if (parsed.scope === "profile") {
    if (parsed.format !== undefined) {
      const target = await resolveProfileTarget(parsed, deps);
      return "error" in target ? target : [target];
    }
    const yml = await resolveProfileTarget({ ...parsed, format: "yml" }, deps);
    if ("error" in yml) return yml;
    const json = await resolveProfileTarget({ ...parsed, format: "json" }, deps);
    if ("error" in json) return json;
    return [yml, json];
  }
  const scope = parsed.scope ?? "project";
  const dir = parsed.scope === "user" ? dshHomeOf(deps) : join(await resolveProjectRootFor(deps), ".dsh");
  const yml = targetIn(dir, "yml", scope);
  const json = targetIn(dir, "json", scope);
  if (parsed.format === "yml") return [yml];
  if (parsed.format === "json") return [json];
  return [yml, json];
}

/** remove 的单个目标处理结果：`removed` 已删、`absent` 该文件没有这行、`{ error }` 需上报。 */
type RemoveOutcome = "removed" | "absent" | { error: string };

/** 在一个目标文件里删掉 name；不拥有该 name 时返回 `absent` 让调用方继续找下一个目标。 */
async function removeFromTarget(target: WriteTarget, name: string, io: CliIo): Promise<RemoveOutcome> {
  const names = await existingNames(target);
  if (!Array.isArray(names)) return { error: names.error };
  if (!names.includes(name)) return "absent";
  try {
    if (target.format === "json") {
      await updateJsonServers(target.path, (servers) => {
        delete servers[name];
      });
    } else {
      // 锁内读-改-写：与并发 add 串行，不会把对方刚写的行覆盖掉。
      await updateManagedRows(target.path, (rows) => rows.filter((row) => rowNameOf(row) !== name));
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  io.out(`已移除 "${name}"（${target.path}）。`);
  return "removed";
}

async function cmdRemove(parsed: ParsedArgs, rest: string[], io: CliIo, deps: CliDeps): Promise<number> {
  const name = rest[0];
  if (name === undefined) return fail(io, "用法：dsh-mcp remove <name> [--scope project|user|profile]");
  const targets = await removeTargets(parsed, deps);
  if ("error" in targets) return fail(io, targets.error);
  for (let index = 0; index < targets.length; index++) {
    const outcome = await removeFromTarget(targets[index], name, io);
    if (outcome === "removed") {
      // 「首个命中即删」语义保留，但必须说清后果：另一方言里的同名行原本被
      // 遮蔽，删掉高优先层之后它会接管生效——静默顶替是最难查的一类事故。
      await warnRemoveTakeover(name, targets.slice(index + 1), io);
      return 0;
    }
    if (outcome !== "absent") return fail(io, outcome.error);
  }
  const readOnlyHit = await findReadOnlyLayerHit(name, deps);
  if (readOnlyHit !== undefined) return fail(io, `"${name}" 只在只读兼容层 ${readOnlyHit.path} 中；本 CLI 不改写 CC 格式文件，请直接编辑该文件`);
  return fail(io, `"${name}" 不在 ${targets.map((target) => target.path).join("、")} 中`);
}

/** 删除成功后，检查剩余候选目标里是否还有同名行会接管生效（只提示不失败）。 */
async function warnRemoveTakeover(name: string, remaining: WriteTarget[], io: CliIo): Promise<void> {
  for (const other of remaining) {
    const names = await existingNames(other);
    if (Array.isArray(names) && names.includes(name)) {
      io.out(`注意：${other.path} 中还有同名 "${name}"，删除后将由该定义接管生效。`);
    }
  }
}

async function findReadOnlyLayerHit(name: string, deps: CliDeps): Promise<LayerRows | undefined> {
  const layers = await collectLayers(deps);
  return layers.find((layer) => layer.source === "cc-project" && layer.rows.some((r) => r.name === name));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sourceOfWriteTarget(target: WriteTarget): McpRowSource {
  if (target.scope === "profile") return target.format === "json" ? "dsh-profile-user" : "dsh-profile-user-yml";
  if (target.scope === "user") return target.format === "json" ? "dsh-user" : "dsh-user-yml";
  return target.format === "json" ? "dsh-project-json" : "dsh-project";
}

function jsonEntryFromRow(row: PatchRow): Record<string, unknown> {
  const entry = toJsonEntry(inputFromPatchRow(row));
  if (row.disabled === true) entry.disabled = true;
  return entry;
}

function parseImportDocument(raw: unknown): { mcpServers: unknown } | { error: string } {
  if (Array.isArray(raw)) return { error: "import 只接受 {\"mcpServers\": {...}}，不接受数组" };
  if (!isPlainRecord(raw)) return { error: "import 顶层必须是 JSON 对象" };
  if (!("mcpServers" in raw)) {
    const servers = raw.servers;
    if (isPlainRecord(servers) && !Array.isArray(servers)) {
      return { error: "import 不接受 VS Code 的 servers 方言；请改成 {\"mcpServers\": {...}}" };
    }
    if (Array.isArray(servers) || ("version" in raw && servers !== undefined)) return { error: FOREIGN_MCP_FORMAT_HINT };
    return { error: "import 需要顶层 mcpServers 对象（不接受单条条目或数组）" };
  }
  return { mcpServers: raw.mcpServers };
}

async function readStdinAll(deps: CliDeps): Promise<string> {
  if (deps.readStdin !== undefined) return deps.readStdin();
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readImportText(from: string, deps: CliDeps): Promise<string | { error: string }> {
  if (from === "-") {
    try {
      const text = await readStdinAll(deps);
      if (text.trim() === "") return { error: "stdin 为空" };
      return text;
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
  const path = resolve(from);
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { error: typeof code === "string" && code !== "" ? `无法读取 ${path}（${code}）` : `无法读取 ${path}` };
  }
}

function formatNameList(names: string[]): string {
  const sorted = [...names];
  sorted.sort(byCodeUnit);
  return sorted.join("、");
}

function mergeLayerRows(existing: { name: string; row: PatchRow }[], incoming: { name: string; row: PatchRow }[], overwrite: boolean): { name: string; row: PatchRow }[] {
  const byName = new Map(existing.map((item) => [item.name, item]));
  for (const item of incoming) {
    if (overwrite || !byName.has(item.name)) byName.set(item.name, item);
  }
  return [...byName.values()];
}

interface ImportPlan {
  written: { name: string; row: PatchRow }[];
  added: string[];
  skipped: string[];
  overwritten: string[];
}

/** 按锁内（或 dry-run 快照）已有名字决定 skip / overwrite / add。 */
function planImport(incoming: { name: string; row: PatchRow }[], existing: Set<string>, overwrite: boolean): ImportPlan {
  const written: { name: string; row: PatchRow }[] = [];
  const added: string[] = [];
  const skipped: string[] = [];
  const overwritten: string[] = [];
  for (const item of incoming) {
    if (existing.has(item.name)) {
      if (overwrite) {
        overwritten.push(item.name);
        written.push(item);
      } else skipped.push(item.name);
    } else {
      added.push(item.name);
      written.push(item);
    }
  }
  return { written, added, skipped, overwritten };
}

function printImportReport(target: WriteTarget, plan: ImportPlan, dryRun: boolean, io: CliIo): void {
  io.out(`${dryRun ? "预演导入" : "导入"} → ${target.path}${dryRun ? "（不写入）" : ""}`);
  if (plan.added.length > 0) io.out(`  ${dryRun ? "将添加" : "已添加"}：${formatNameList(plan.added)}`);
  if (plan.overwritten.length > 0) io.out(`  ${dryRun ? "将覆盖" : "已覆盖"}：${formatNameList(plan.overwritten)}`);
  if (plan.skipped.length > 0) io.out(`  跳过（已存在，加 --overwrite 覆盖）：${formatNameList(plan.skipped)}`);
  if (plan.added.length === 0 && plan.skipped.length === 0 && plan.overwritten.length === 0) io.out("  没有可写入的行");
}

async function writeImportedRows(target: WriteTarget, incoming: { name: string; row: PatchRow }[], overwrite: boolean): Promise<ImportPlan> {
  let plan: ImportPlan = { written: [], added: [], skipped: [], overwritten: [] };
  if (incoming.length === 0) return plan;
  if (target.format === "json") {
    await mkdir(dirname(target.path), { recursive: true });
    await updateJsonServers(target.path, (servers) => {
      plan = planImport(incoming, new Set(Object.keys(servers)), overwrite);
      for (const item of plan.written) servers[item.name] = jsonEntryFromRow(item.row);
    });
    return plan;
  }
  await updateManagedRows(target.path, (rows) => {
    const existing = new Set(rows.map((row) => rowNameOf(row)).filter((name): name is string => name !== undefined));
    plan = planImport(incoming, existing, overwrite);
    const next = [...rows];
    for (const item of plan.written) {
      const index = next.findIndex((row) => rowNameOf(row) === item.name);
      if (index >= 0) next[index] = item.row;
      else next.push(item.row);
    }
    return next;
  }, { createIfMissing: true });
  return plan;
}

/** 把导入行套进目标层（文件尚不在 collectLayers 结果里时按优先序插入）。 */
function layersWithImportedTarget(
  layers: LayerRows[],
  target: WriteTarget,
  incoming: { name: string; row: PatchRow }[],
  overwrite: boolean
): LayerRows[] {
  const next = layers.map((layer) => ({ ...layer, rows: [...layer.rows] }));
  const idx = next.findIndex((layer) => isSameLayerFile(layer.path, target.path));
  if (idx >= 0) {
    next[idx] = { ...next[idx], rows: mergeLayerRows(next[idx].rows, incoming, overwrite) };
    return next;
  }
  const layer = makeLayer(sourceOfWriteTarget(target), target.path, incoming);
  const userYml = next.findIndex((item) => item.source === "dsh-user-yml");
  next.splice(userYml === -1 ? next.length : userYml, 0, layer);
  return next;
}

function importShadowMessage(name: string, layer: LayerRows, layers: LayerRows[], view: ShadowView): string {
  const loss = view.identityLosses.get(name);
  if (loss !== undefined) return `注意：${name} 不会装载——${identityShadowNote(loss)}；确属不同服务器请改名或调整命令与参数。`;
  if (view.shadowedUser.has(name)) return `注意：${name} 不会装载——已被项目自身配置遮蔽。`;
  const winner = layers.find((other) => !isSameLayerFile(other.path, layer.path) && other.rows.some((item) => item.name === name));
  const where = winner === undefined ? "更高优先层" : sourceLabel(winner);
  return `注意：${name} 不会装载——已被 ${where} 的同名定义遮蔽。`;
}

function printImportShadowPreview(incoming: { name: string; row: PatchRow }[], layers: LayerRows[], io: CliIo): void {
  const view = shadowViewOf(layers);
  const names = new Set(incoming.map((item) => item.name));
  for (const layer of layers) {
    for (const { name, row } of layer.rows) {
      if (!names.has(name) || row.disabled === true) continue;
      if (view.effective.has(row)) continue;
      io.out(importShadowMessage(name, layer, layers, view));
    }
  }
}

function parseImportJsonText(text: string): { value: unknown } | { error: string } {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { error: "JSON 解析失败" };
  }
}

async function importDryRun(
  parsed: ParsedArgs,
  target: WriteTarget,
  incoming: { name: string; row: PatchRow }[],
  entryErrors: string[],
  io: CliIo,
  deps: CliDeps
): Promise<number> {
  const existing = await existingNames(target);
  if (!Array.isArray(existing)) return fail(io, existing.error);
  const plan = planImport(incoming, new Set(existing), parsed.overwrite);
  printImportReport(target, plan, true, io);
  const previewLayers = layersWithImportedTarget(await collectLayers(deps), target, plan.written, parsed.overwrite);
  printImportShadowPreview(plan.written, previewLayers, io);
  return entryErrors.length > 0 ? 1 : 0;
}

async function importWrite(
  parsed: ParsedArgs,
  target: WriteTarget,
  incoming: { name: string; row: PatchRow }[],
  entryErrors: string[],
  io: CliIo,
  deps: CliDeps
): Promise<number> {
  let plan: ImportPlan;
  try {
    plan = await writeImportedRows(target, incoming, parsed.overwrite);
  } catch (error) {
    return fail(io, error instanceof Error ? error.message : String(error));
  }
  printImportReport(target, plan, false, io);
  printImportShadowPreview(plan.written, await collectLayers(deps), io);
  if (plan.written.length > 0) io.out("运行中的 dsh 会话会经文件监听自动收敛（宿主未运行时下次启动生效）。");
  return entryErrors.length > 0 ? 1 : 0;
}

async function cmdImport(parsed: ParsedArgs, rest: string[], io: CliIo, deps: CliDeps): Promise<number> {
  if (rest.length > 0) return fail(io, "import 不接受位置参数（用法：dsh-mcp import --from <file|-> …）");
  if (parsed.from === undefined) return fail(io, "用法：dsh-mcp import --from <file|-> [--scope project|user|profile] [--format yml|json] [--dry-run] [--overwrite]");
  const target = await resolveWriteTarget(parsed, deps);
  if ("error" in target) return fail(io, target.error);
  const text = await readImportText(parsed.from, deps);
  if (typeof text !== "string") return fail(io, text.error);
  const parsedJson = parseImportJsonText(text);
  if ("error" in parsedJson) return fail(io, parsedJson.error);
  const document = parseImportDocument(parsedJson.value);
  if ("error" in document) return fail(io, document.error);
  const source = sourceOfWriteTarget(target);
  const { rows, entryErrors } = parseJsonServersValue(document.mcpServers, {
    source,
    cwdPolicy: "project",
    projectRoot: target.scope === "project" ? "." : ""
  });
  for (const note of entryErrors) io.err(`错误：${note}`);
  if (rows.length === 0 && entryErrors.length === 0) return fail(io, "没有可导入的服务器");
  if (rows.length === 0) return 1;
  const incoming = rows.map((item) => ({ name: item.rawName, row: item.row }));
  if (parsed.dryRun) return importDryRun(parsed, target, incoming, entryErrors, io, deps);
  return importWrite(parsed, target, incoming, entryErrors, io, deps);
}

function formatSkippedByReason(skipped: Record<string, number>): string {
  const parts = Object.entries(skipped).map(([reason, count]) => `${reason}:${count}`);
  parts.sort(byCodeUnit);
  return parts.join("，");
}

async function readJsonFile(path: string): Promise<{ missing: true } | { parseError: true } | { value: unknown }> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return { missing: true };
  }
  try {
    return { value: JSON.parse(raw) };
  } catch {
    return { parseError: true };
  }
}

function printDiagSummary(summary: DiagSummary, io: CliIo): void {
  const skipped = formatSkippedByReason(summary.skippedByReason);
  const projects = summary.projects === undefined ? "" : `，项目 ${summary.projects}`;
  const skipPart = skipped === "" ? "" : `，跳过 ${skipped}`;
  io.out(`  行 ${summary.rows}，已装载 ${summary.mounted}${projects}${skipPart}`);
  if (summary.untrusted === true) {
    io.out("  已拦截：工作区未受信任（projectTrust=allowlist），项目层配置未读取。运行 dsh-mcp trust 信任该工作区");
  }
  for (const item of summary.unhealthy) io.out(`  不健康：${item.name} (${item.reason})`);
  // 只读兼容：仅旧版诊断文件（按需挂载时代的宽限卸载）会带 idle；当前实现不再产生。
  for (const name of summary.idle ?? []) io.out(`  未装载（无会话）：${name}`);
  if (summary.toolBudget === undefined) return;
  for (const item of summary.toolBudget) {
    io.out(`  工具预算：${item.name} ${item.tools} 个工具 / ${item.bytes} 字节`);
  }
}

function printDiagForeignEvents(events: DiagDocument["events"], io: CliIo): void {
  for (const event of events) {
    if (event.kind === "foreign-format" && typeof event.message === "string") {
      io.out(`  ${event.message}`);
      return;
    }
    if (typeof event.foreignFormat === "string") {
      io.out(`  ${event.foreignFormat}`);
      return;
    }
  }
}

async function printDiagStatus(path: string, io: CliIo): Promise<boolean> {
  const loaded = await readJsonFile(path);
  if ("missing" in loaded) return false;
  if ("parseError" in loaded) {
    io.out(`诊断 ${path}：无法解析`);
    return true;
  }
  const doc: DiagDocument = parseDiagDocument(loaded.value);
  io.out(doc.project === undefined ? `诊断 ${path}` : `诊断 ${path}（${doc.project}）`);
  if (doc.summary !== undefined) printDiagSummary(doc.summary, io);
  printDiagForeignEvents(doc.events, io);
  return true;
}

function formatLayerStatusLine(layer: LayerRows): string {
  const names = layer.rows.map((row) => row.name);
  const namesPart = names.length === 0 ? "" : `  [${names.join(", ")}]`;
  const notePart = layer.note === undefined ? "" : `  ${layer.note}`;
  return `${sourceLabel(layer)}  ${layer.rows.length} 行${namesPart}${notePart}`;
}

function layersForStatusScope(layers: LayerRows[], scope: string | undefined, profile: string | undefined): LayerRows[] {
  if (scope === undefined) return layers;
  if (scope === "project") return layers.filter((layer) => isProjectSource(layer.source));
  if (scope === "profile") {
    const profileLayers = layers.filter((layer) => layer.source === "dsh-profile-user" || layer.source === "dsh-profile-user-yml");
    if (profile === undefined || profile === "") return profileLayers;
    const needle = `/profiles/${profile}/`.replaceAll("\\", "/");
    return profileLayers.filter((layer) => {
      const path = layer.path.replaceAll("\\", "/");
      return path.includes(needle) || layer.label === `profile (${profile})`;
    });
  }
  return layers.filter((layer) => !isProjectSource(layer.source));
}

async function cmdStatus(parsed: ParsedArgs, io: CliIo, deps: CliDeps): Promise<number> {
  const allLayers = await collectLayers(deps);
  const layers = layersForStatusScope(allLayers, parsed.scope, parsed.profile);
  let listed = 0;
  for (const layer of layers) {
    io.out(formatLayerStatusLine(layer));
    listed += layer.rows.length;
    if (layer.note !== undefined) listed += 1;
  }
  const projectRoot = await resolveProjectRootFor(deps);
  const printedProject = parsed.scope === "user" || parsed.scope === "profile"
    ? false
    : await printDiagStatus(projectDiagFile(dshHomeOf(deps), projectRoot), io);
  const printedGlobal = parsed.scope === "project"
    ? false
    : await printDiagStatus(join(dshHomeOf(deps), DIAG_FILE), io);
  if (parsed.scope !== "user" && parsed.scope !== "profile") {
    const trustFile = projectTrustFile(dshHomeOf(deps));
    let trusted = 0;
    try {
      trusted = trustedRoots(await readTrustFile(trustFile)).length;
    } catch {
      // 信任表损坏：只省略计数，不影响其它层的状态输出。
      io.err(`信任表无法解析：${trustFile}`);
    }
    const envMode = parseProjectTrustMode(process.env[PROJECT_TRUST_ENV]);
    const modeNote = envMode === undefined
      ? `未由 ${PROJECT_TRUST_ENV} 指定（宿主按插件 Config 决定，缺省 inherit）`
      : `${envMode}（来自 ${PROJECT_TRUST_ENV}）`;
    io.out(`项目信任表：${trustFile}（${trusted} 个项目；${modeNote}）`);
  }
  if (listed === 0 && !printedProject && !printedGlobal) {
    io.out("未配置 MCP 服务器；尚无运行时诊断（宿主未运行或零配置）。");
  }
  return 0;
}

/**
 * 信任命令的目标工作区：显式目录（相对当前 cwd）或 cwd，按宿主同一套项目根规则
 * 解析（向上找最近的 `.git`，找不到就用目录本身）。
 */
async function resolveTrustTarget(rest: string[], deps: CliDeps): Promise<string> {
  const raw = rest[0];
  const start = raw === undefined || raw === "" ? process.cwd() : resolve(raw);
  const finder = deps.resolveProjectRoot ?? ((path: string) => findProjectRoot(path));
  return finder(start);
}

/** 配置文件在不在：ENOENT / ENOTDIR 才算没有。其它 stat 错误按「可能还在」处理，避免误删诊断。 */
async function configPathPresent(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    return true;
  }
}

async function projectLayerPresent(projectRoot: string, dshHome: string): Promise<boolean> {
  const paths = projectLayerConfigPaths(projectRoot, userLayerPathsIn(dshHome), mcpJsonLayerEnabled());
  for (const path of paths) {
    if (await configPathPresent(path)) return true;
  }
  return false;
}

/** 锁内改一份项目诊断。`unchanged` 不写盘。解析失败的旧文件按空文档重写。 */
async function withDiagFile(path: string, mutate: (doc: DiagDocument) => DiagDocument | "unchanged"): Promise<void> {
  await withPatchLock(path, async () => {
    const tmp = path + `.tmp-${process.pid}`;
    try {
      let doc: DiagDocument = { events: [] };
      try {
        doc = parseDiagDocument(JSON.parse(await readFile(path, "utf8")));
      } catch {
        doc = { events: [] };
      }
      const next = mutate(doc);
      if (next === "unchanged") return;
      const payload = {
        ...(next.project === undefined || next.project === "" ? {} : { project: next.project }),
        ...(next.summary === undefined ? {} : { summary: next.summary }),
        events: next.events
      };
      await mkdir(dirname(path), { recursive: true });
      await writeFile(tmp, JSON.stringify(payload, null, 2), "utf8");
      await rename(tmp, path);
    } catch {
      await rm(tmp, { force: true }).catch(() => {});
      throw new Error("写入诊断文件失败");
    }
  });
}

/**
 * 宿主没在跑时，status 只能看见磁盘上的诊断。trust / untrust 自己把工作区级
 * 摘要对齐：取消信任且文件仍在则标 `untrusted`（不读内容）；信任则去掉这个标记。
 * 没有项目层文件时删掉诊断，保持零配置不留痕。
 */
async function alignTrustDiag(dshHome: string, projectRoot: string, trusted: boolean): Promise<void> {
  const path = projectDiagFile(dshHome, projectRoot);
  const legacy = legacyProjectDiagFile(projectRoot);
  if (!trusted) {
    if (!(await projectLayerPresent(projectRoot, dshHome))) {
      await rm(path, { force: true }).catch(() => {});
      await rm(legacy, { force: true }).catch(() => {});
      return;
    }
    const summary: DiagSummary = {
      at: new Date().toISOString(),
      rows: 0,
      mounted: 0,
      skippedByReason: {},
      unhealthy: [],
      untrusted: true
    };
    await withDiagFile(path, (doc) => {
      const events = doc.events.at(-1)?.kind === "untrusted"
        ? doc.events
        : [...doc.events, { ts: new Date().toISOString(), kind: "untrusted", message: untrustedDiagMessage(projectRoot) }];
      return {
        project: projectRoot,
        summary,
        events: events.length > 30 ? events.slice(-30) : events
      };
    });
    await rm(legacy, { force: true }).catch(() => {});
    return;
  }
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
  await withDiagFile(path, (doc) => {
    if (doc.summary?.untrusted !== true) return "unchanged";
    const summary = { ...doc.summary };
    delete summary.untrusted;
    return { ...doc, project: doc.project ?? projectRoot, summary };
  });
}

async function applyTrustCommand(rest: string[], io: CliIo, deps: CliDeps, trusted: boolean): Promise<number> {
  try {
    const root = await resolveTrustTarget(rest, deps);
    const home = dshHomeOf(deps);
    const file = projectTrustFile(home);
    let absent = false;
    await updateTrustFile(file, (doc) => {
      const next = setTrustedIn(doc, root, trusted);
      // untrust 一个本来就不在表里的目录不写盘，避免每次误触都刷新 mtime。
      if (!trusted && trustSignature(next) === trustSignature(doc)) {
        absent = true;
        return null;
      }
      return next;
    });
    if (absent) {
      io.out(`未在信任表中：${root}`);
      io.out(`信任表：${file}`);
      return 0;
    }
    try {
      await alignTrustDiag(home, root, trusted);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fail(io, `信任表已更新，但诊断写入失败：${message}`);
    }
    io.out(`${trusted ? "已信任" : "已取消信任"} ${root}`);
    io.out(`信任表：${file}`);
    return 0;
  } catch (error) {
    return fail(io, error instanceof Error ? error.message : String(error));
  }
}

async function cmdTrust(rest: string[], io: CliIo, deps: CliDeps): Promise<number> {
  return applyTrustCommand(rest, io, deps, true);
}

async function cmdUntrust(rest: string[], io: CliIo, deps: CliDeps): Promise<number> {
  return applyTrustCommand(rest, io, deps, false);
}

async function cmdTrusted(io: CliIo, deps: CliDeps): Promise<number> {
  try {
    const file = projectTrustFile(dshHomeOf(deps));
    const roots = trustedRoots(await readTrustFile(file));
    const envMode = parseProjectTrustMode(process.env[PROJECT_TRUST_ENV]);
    io.out(envMode === undefined
      ? `信任模式：未由 ${PROJECT_TRUST_ENV} 指定（宿主按插件 Config 决定，缺省 inherit）`
      : `信任模式：${envMode}（来自 ${PROJECT_TRUST_ENV}）`);
    io.out(`信任表：${file}（${roots.length} 个项目）`);
    if (roots.length === 0) io.out("（空；projectTrust=allowlist 时所有项目层配置都不会装载）");
    for (const root of roots) io.out(root);
    return 0;
  } catch (error) {
    return fail(io, error instanceof Error ? error.message : String(error));
  }
}

export async function runCli(argv: string[], io: CliIo, deps: CliDeps = {}): Promise<number> {
  const parsed = parseArgs(argv);
  if ("error" in parsed) return fail(io, parsed.error);
  const [command, ...rest] = parsed.positional;
  if (parsed.help || command === undefined || command === "help") {
    io.out(HELP);
    return command === undefined && !parsed.help ? fail(io, "缺少子命令（add|list|get|remove|status|import|trust|untrust|trusted）") : 0;
  }
  switch (command) {
    case "add":
      return cmdAdd(parsed, rest, io, deps);
    case "list":
      return cmdList(parsed, io, deps);
    case "get":
      return cmdGet(rest, io, deps);
    case "remove":
      return cmdRemove(parsed, rest, io, deps);
    case "status":
      return cmdStatus(parsed, io, deps);
    case "import":
      return cmdImport(parsed, rest, io, deps);
    case "trust":
      return cmdTrust(rest, io, deps);
    case "untrust":
      return cmdUntrust(rest, io, deps);
    case "trusted":
      return cmdTrusted(io, deps);
    default:
      return fail(io, `未知子命令：${command}（支持 add|list|get|remove|status|import|trust|untrust|trusted，dsh-mcp --help 查看用法）`);
  }
}

// 直接执行入口（node lib/cli.js … 或 npm bin shim）
const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  const code = await runCli(process.argv.slice(2), {
    out: (line) => process.stdout.write(line + "\n"),
    err: (line) => process.stderr.write(line + "\n")
  });
  process.exitCode = code;
}
