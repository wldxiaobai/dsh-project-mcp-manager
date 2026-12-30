#!/usr/bin/env node
/**
 * Check that this branch's dependencies and package versions stay on one DSH
 * major.minor line. Runtime behavior is covered by tests; this CI-only check
 * guards the version boundary between DSH support lines.
 *
 * Usage: node .github/scripts/check-dsh-compat.mjs <major.minor>
 */
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";

const expectedLine = process.argv[2];
if (!/^\d+\.\d+$/.test(expectedLine ?? "")) {
  console.error("usage: node .github/scripts/check-dsh-compat.mjs <major.minor>");
  process.exit(2);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const readJson = async (relative) => JSON.parse(await readFile(join(repoRoot, relative), "utf8"));
const root = await readJson("package.json");
const ui = await readJson("packages/ui/package.json");
const lockDocuments = parseAllDocuments(await readFile(join(repoRoot, "pnpm-lock.yaml"), "utf8"));
for (const document of lockDocuments) {
  if (document.errors.length > 0) throw document.errors[0];
}
const lock = { importers: {}, packages: {}, snapshots: {} };
for (const document of lockDocuments) {
  const value = document.toJS() ?? {};
  for (const [importer, sections] of Object.entries(value.importers ?? {})) {
    lock.importers[importer] = { ...lock.importers[importer], ...sections };
  }
  Object.assign(lock.packages, value.packages ?? {});
  Object.assign(lock.snapshots, value.snapshots ?? {});
}

const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
};

function versionLines(spec) {
  const lines = [];
  for (const token of String(spec).split(/[^0-9A-Za-z.-]+/)) {
    const parts = token.split(".");
    if (parts.length >= 3 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1]) && /^\d+(?:-|$)/.test(parts[2])) {
      lines.push(`${parts[0]}.${parts[1]}`);
    }
  }
  return lines;
}

function checkLine(spec, label) {
  if (typeof spec !== "string") {
    failures.push(`${label}: expected a version range, got ${JSON.stringify(spec)}`);
    return;
  }
  const lines = versionLines(spec);
  if (lines.length === 0) {
    failures.push(`${label}: no version found in ${JSON.stringify(spec)}`);
    return;
  }
  const outside = [...new Set(lines)].filter((line) => line !== expectedLine);
  if (outside.length > 0) {
    failures.push(`${label}: ${spec} also targets DSH ${outside.join(", ")} (expected ${expectedLine}.x only)`);
  }
}

function exactVersion(spec) {
  return typeof spec === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(spec);
}

function versionOf(spec) {
  const head = String(spec).split("(")[0];
  return exactVersion(head) ? head : undefined;
}

function lineOfVersion(version) {
  return /^(\d+\.\d+)\./.exec(version ?? "")?.[1];
}

function packageKey(key) {
  if (typeof key !== "string" || !key.startsWith("@deepseek-ai/dsh-")) return undefined;
  const at = key.indexOf("@", 1);
  if (at < 0) return undefined;
  return { name: key.slice(0, at), version: key.slice(at + 1).split("(")[0] };
}

for (const [label, manifest] of [["package.json", root], ["packages/ui/package.json", ui]]) {
  checkLine(manifest.engines?.dsh, `${label} engines.dsh`);
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
      if (name.startsWith("@deepseek-ai/dsh-")) checkLine(spec, `${label} ${field}.${name}`);
    }
  }
}

check(root.version === ui.version, `root ${root.version} and UI ${ui.version} must match`);
check(root.dependencies?.[ui.name] === `workspace:${root.version}`, `${ui.name} must be the exact workspace peer at ${root.version}`);
check(ui.peerDependencies?.[root.name] === root.version, `${root.name} peer must be exact at ${root.version}`);
check(exactVersion(root.dependencies?.["@deepseek-ai/dsh-subprocess"]), "@deepseek-ai/dsh-subprocess must be pinned to an exact version");
check(root.dependencies?.["@deepseek-ai/dsh-mcp-client"] !== undefined, "@deepseek-ai/dsh-mcp-client must be a direct dependency");

const importers = lock.importers;
for (const [importer, sections] of Object.entries(importers)) {
  for (const [section, entries] of Object.entries(sections ?? {})) {
    if (typeof entries !== "object" || entries === null) continue;
    for (const [name, info] of Object.entries(entries)) {
      if (!name.startsWith("@deepseek-ai/dsh-")) continue;
      const resolved = versionOf(info?.version);
      if (resolved === undefined) {
        failures.push(`lockfile ${importer} ${section}.${name}: cannot read resolved version ${JSON.stringify(info?.version)}`);
      } else if (lineOfVersion(resolved) !== expectedLine) {
        failures.push(`lockfile ${importer} ${section}.${name}: resolved ${resolved} is not on DSH ${expectedLine}.x`);
      }
    }
  }
}

for (const section of ["packages", "snapshots"]) {
  for (const key of Object.keys(lock[section] ?? {})) {
    const entry = packageKey(key);
    if (entry === undefined) continue;
    if (lineOfVersion(entry.version) !== expectedLine) {
      failures.push(`lockfile ${section}.${key}: package is not on DSH ${expectedLine}.x`);
    }
  }
}

const resolvedClient = versionOf(importers["."]?.dependencies?.["@deepseek-ai/dsh-mcp-client"]?.version);
const clientPackage = resolvedClient === undefined ? undefined : lock.packages?.[`@deepseek-ai/dsh-mcp-client@${resolvedClient}`];
const subprocessPeer = clientPackage?.peerDependencies?.["@deepseek-ai/dsh-subprocess"];
if (subprocessPeer !== undefined) {
  check(
    subprocessPeer === root.dependencies?.["@deepseek-ai/dsh-subprocess"],
    `@deepseek-ai/dsh-subprocess ${root.dependencies?.["@deepseek-ai/dsh-subprocess"]} must match the official client peer ${subprocessPeer}`,
  );
}
const clientVersion = importers["."]?.dependencies?.["@deepseek-ai/dsh-mcp-client"]?.version;
const clientSnapshot = clientVersion === undefined ? undefined : lock.snapshots?.[`@deepseek-ai/dsh-mcp-client@${clientVersion}`];
const mcpSdkVersion = clientSnapshot?.dependencies?.["@modelcontextprotocol/client"];
check(
  mcpSdkVersion !== undefined && mcpSdkVersion === root.dependencies?.["@modelcontextprotocol/client"],
  `@modelcontextprotocol/client ${root.dependencies?.["@modelcontextprotocol/client"]} must match the official client dependency ${mcpSdkVersion ?? "(missing)"}`,
);

if (failures.length > 0) {
  console.error(`DSH ${expectedLine}.x compatibility check failed:`);
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(`PASS  dependency declarations, lockfile, and package versions stay on DSH ${expectedLine}.x`);
