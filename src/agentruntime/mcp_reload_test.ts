// Focused tests for the Runtime-owned MCP hot-reload path: configured servers
// reconnect in place and their tools are replaced; a failed optional reload
// keeps the previous working configuration connected.

import { runtime } from "../platform/runtime.ts";
import { assertEquals } from "../compat/assert.ts";
import { join } from "../compat/path.ts";
import { createNoneSandbox } from "../sandbox/mod.ts";
import { createRegistry } from "../tools/tool.ts";
import { SessionRuntime } from "./session_runtime.ts";
import { testWithIsolatedConfig as test } from "../test_helpers.ts";

const isWindows = runtime.build.os === "windows";

function writeFixture(dir: string): string {
  const command = join(dir, "mcp-reload-fixture");
  runtime.writeTextFileSync(
    command,
    String.raw`#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  method=$(printf '%s\n' "$line" | sed -n 's/.*"method":"\([^"]*\)".*/\1/p')
  case "$method" in
    initialize)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2025-11-25"}}\n' "$id"
      ;;
    tools/list)
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"echo","description":"echo","inputSchema":{"type":"object"}}]}}\n' "$id"
      ;;
    resources/list|prompts/list)
      printf '{"jsonrpc":"2.0","id":%s,"result":{}}\n' "$id"
      ;;
  esac
done
`,
  );
  runtime.chmodSync(command, 0o755);
  return command;
}

function writeMcpConfig(workDir: string, servers: unknown[]): void {
  runtime.mkdirSync(join(workDir, ".opensac"), { recursive: true });
  runtime.writeTextFileSync(
    join(workDir, ".opensac", "mcp.json"),
    JSON.stringify({ mcpServers: servers }),
  );
}

test("reloadConfiguredMCP replaces tools and keeps old tools on optional failure", async () => {
  if (isWindows) return;
  const workDir = runtime.makeTempDirSync({ prefix: "opensac-mcp-reload-" });
  try {
    const command = writeFixture(workDir);
    writeMcpConfig(workDir, [{ name: "fixture", type: "stdio", command }]);
    const registry = createRegistry(workDir, createNoneSandbox());
    const runtimeHost = new SessionRuntime({ id: "s", workDir, registry });
    const errors: string[] = [];
    await runtimeHost.reloadConfiguredMCP(undefined, {
      servers: [],
      optional: true,
      onError: (err) => errors.push(String(err)),
    });
    assertEquals(errors, []);
    const toolName = registry
      .all()
      .map((tool) => tool.name())
      .find((name) => name.startsWith("mcp_fixture_echo"));
    assertEquals(toolName !== undefined, true);
    assertEquals(runtimeHost.mcpClients.length, 1);

    // A failing optional reload keeps the previous working client and tool.
    writeMcpConfig(workDir, [
      {
        name: "fixture",
        type: "stdio",
        command: "definitely-missing-mcp-command",
      },
    ]);
    await runtimeHost.reloadConfiguredMCP(undefined, {
      servers: [],
      optional: true,
      onError: (err) => errors.push(String(err)),
    });
    assertEquals(errors.length > 0, true);
    assertEquals(registry.get(toolName!) !== undefined, true);
    assertEquals(runtimeHost.mcpClients.length, 1);

    // Removing the server drops its tools and releases the client.
    writeMcpConfig(workDir, []);
    await runtimeHost.reloadConfiguredMCP(undefined, {
      servers: [],
      optional: true,
      onError: (err) => errors.push(String(err)),
    });
    assertEquals(registry.get(toolName!), undefined);
    assertEquals(runtimeHost.mcpClients.length, 0);
    runtimeHost.close();
  } finally {
    runtime.removeSync(workDir, { recursive: true });
  }
});
