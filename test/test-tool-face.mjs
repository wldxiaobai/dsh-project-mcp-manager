import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectMcpRegistry, projectMcpFile } from "../lib/registry.js";
import { mcpToolBudgetStats, observeToolFace } from "../lib/status.js";
import { writeManagedRows } from "../lib/mcp-file.js";
import { fakeAgent, fakeCtx, rmRetry, stdioRow } from "./helpers/registry-harness.mjs";

const definition = {
  name: "mcp__alpha__read",
  description: "Read one MCP resource",
  parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  output: { schema: { type: "object" }, render: () => [] },
  execute: async () => ({})
};

const healthy = observeToolFace({ tools: { getAll: () => [definition] } });
assert.equal(healthy.observable, true, "a real 0.3 ToolDefinition list is observable");
assert.equal(healthy.reason, null);
const stats = mcpToolBudgetStats({ tools: { getAll: () => [definition] } }, "alpha");
assert.equal(stats.tools, 1, "the real ToolDefinition shape is counted");
assert.ok(stats.bytes > definition.name.length, "budget bytes include description and parameters");
assert.equal(stats.observable, true);

const missingRoot = observeToolFace({ tools: { getAll: () => { throw new Error("ToolRegistryUnavailableError: root is unloaded"); } } });
assert.deepEqual(missingRoot, { definitions: [], observable: false, reason: "unavailable" },
  "an unloaded 0.3 root is not mistaken for zero MCP tools");
assert.deepEqual(mcpToolBudgetStats({ tools: { getAll: () => { throw new Error("unloaded"); } } }, "alpha"),
  { tools: 0, bytes: 0, observable: false });

const ptc = observeToolFace({ tools: { getAll: () => [{ ...definition, name: "run_code" }] } });
assert.deepEqual(ptc, { definitions: [], observable: false, reason: "code-mode" },
  "a PTC root exposes only the program entry, not the MCP tool list");

const noLayer = observeToolFace({});
assert.equal(noLayer.observable, false, "a missing tools service is unobservable, not zero");

// Health must not remount a working Eager row when the 0.3 tool root is
// unobservable (unloaded registry or PTC program-only view).
const dir = await mkdtemp(join(tmpdir(), "dsh-mcp-tool-face-"));
const proj = join(dir, "proj");
try {
  await mkdir(proj, { recursive: true });
  await writeManagedRows(projectMcpFile(proj), [stdioRow("alpha")], { createIfMissing: true });
  const ctx = fakeCtx();
  const registry = new ProjectMcpRegistry(ctx, {
    globalNames: async () => [],
    userLayerPaths: { mcpYml: join(dir, "home", ".dsh", "mcp.yml"), mcpJson: join(dir, "home", ".dsh", "mcp.json"), profilesDir: join(dir, "home", ".dsh", "profiles") },
    healthRemountBackoffMs: 0
  });
  ctx.agentsList.push(fakeAgent("session-tool-face", proj));
  await registry.reconcileNow();
  const effective = ctx.mounts[0].serverName;
  ctx.schemas.push({ name: "mcp__" + effective + "__read" });
  await registry.reconcileNow();
  const mounts = ctx.mounts.length;
  ctx.tools.getAll = () => { throw new Error("ToolRegistryUnavailableError: root is unloaded"); };
  await registry.reconcileNow();
  await registry.reconcileNow();
  await registry.reconcileNow();
  assert.equal(ctx.mounts.length, mounts, "an unobservable root must not remount a working MCP");
  assert.equal(ctx.disposals.length, 0, "an unobservable root must not dispose a working MCP");
  const view = (await registry.snapshot()).flatMap((file) => file.servers ?? []).find((row) => row.serverName === "alpha");
  assert.equal(view?.fiberPhase, "active", "the working row remains visible and active");
  for (const disposer of ctx.disposers) {
    const cleanup = disposer();
    if (typeof cleanup === "function") cleanup();
  }
} finally {
  await rmRetry(dir);
}

// The 0.3 connection status handle is root-independent. When the root view is
// unavailable, its connected toolCount still proves the mount is healthy.
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-mcp-status-count-"));
  const proj = join(dir, "proj");
  try {
    await mkdir(proj, { recursive: true });
    await writeManagedRows(projectMcpFile(proj), [stdioRow("statusful")], { createIfMissing: true });
    const ctx = fakeCtx();
    ctx.mcpHost.mount = (config) => ({
      config,
      ready: Promise.resolve({ current: () => ({ state: "connected", toolCount: 2 }) }),
      dispose: async () => { ctx.disposals.push(config.serverName); }
    });
    ctx.tools.getAll = () => { throw new Error("ToolRegistryUnavailableError: root is unloaded"); };
    const registry = new ProjectMcpRegistry(ctx, {
      globalNames: async () => [],
      userLayerPaths: { mcpYml: join(dir, "home", ".dsh", "mcp.yml"), mcpJson: join(dir, "home", ".dsh", "mcp.json"), profilesDir: join(dir, "home", ".dsh", "profiles") },
      healthRemountBackoffMs: 0
    });
    ctx.agentsList.push(fakeAgent("session-status-count", proj));
    await registry.reconcileNow();
    await registry.reconcileNow();
    await registry.reconcileNow();
    assert.equal(ctx.disposals.length, 0, "status toolCount keeps a healthy mount across an unavailable root");
    const view = (await registry.snapshot()).flatMap((file) => file.servers ?? []).find((row) => row.serverName === "statusful");
    assert.equal(view?.toolCount, 2, "snapshot uses the root-independent status count");
    assert.equal(view?.fiberPhase, "active");
    for (const disposer of ctx.disposers) {
      const cleanup = disposer();
      if (typeof cleanup === "function") cleanup();
    }
  } finally {
    await rmRetry(dir);
  }
}

console.log("ALL TOOL FACE TESTS PASSED (0.3 ToolDefinition, missing root, PTC view, health)");
