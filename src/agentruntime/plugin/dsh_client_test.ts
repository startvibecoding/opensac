// Tests for DSH WebUI client-half inspection.

import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "../../compat/assert.ts";
import { join } from "../../compat/path.ts";
import { runtime as nodeRuntime } from "../../platform/runtime.ts";
import {
  DSH_CLIENT_MAX_BUNDLE_BYTES,
  inspectDshClientPackage,
  readDshClientBundle,
} from "./dsh_client.ts";
import { readPackage } from "./discovery.ts";
import { test } from "#testing";

function writeClientPackage(options: {
  name?: string;
  client?: unknown;
  exports?: unknown;
  bundle?: string;
}): string {
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-dsh-client-" });
  nodeRuntime.writeTextFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: options.name ?? "@acme/dsh-client-demo",
        version: "1.0.0",
        type: "module",
        exports: options.exports ?? {
          ".": "./index.mjs",
          "./client": { default: "./client.js" },
        },
        dsh: {
          client: options.client ?? {
            platform: "web",
            inject: ["@deepseek-ai/dsh-client-ui-settings"],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  nodeRuntime.writeTextFileSync(
    join(dir, "index.mjs"),
    "export const name = 'dsh-client-demo';\nexport function apply() {}\n",
  );
  if (options.bundle !== undefined) {
    nodeRuntime.writeTextFileSync(join(dir, "client.js"), options.bundle);
  }
  return dir;
}

test("a dsh.client package resolves its in-package lazy-CJS bundle", () => {
  const dir = writeClientPackage({
    bundle:
      'window.__ModuleLoader__.load({ id: "@acme/dsh-client-demo", factory: (require) => ({}) });\n',
  });
  try {
    const parsed = JSON.parse(
      nodeRuntime.readTextFileSync(join(dir, "package.json")),
    );
    const inspection = inspectDshClientPackage(dir, parsed);
    assert(inspection !== undefined, "dsh.client must be inspected");
    assertEquals(inspection.declared, true);
    assertEquals(inspection.platform, "web");
    assertEquals(inspection.packageName, "@acme/dsh-client-demo");
    assertEquals(inspection.available, true);
    assertEquals(inspection.inject, ["@deepseek-ai/dsh-client-ui-settings"]);
    assertEquals(inspection.entry, "client.js");
    const bundle = readDshClientBundle(dir, inspection);
    assertStringIncludes(bundle.code, "__ModuleLoader__");
    assertEquals(bundle.bytes, bundle.code.length);

    const discovered = readPackage(dir, "global");
    assert(discovered !== undefined);
    assertEquals(discovered.dshClient?.available, true);
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("dsh.client diagnostics reject escaping, missing, and non-web bundles", () => {
  const missing = writeClientPackage({});
  try {
    const parsed = JSON.parse(
      nodeRuntime.readTextFileSync(join(missing, "package.json")),
    );
    const inspection = inspectDshClientPackage(missing, parsed);
    assertEquals(inspection?.available, false);
    assertStringIncludes(inspection?.reason ?? "", "does not exist");
    assert(inspection !== undefined);
    assertEquals(readBundleThrows(missing, inspection), true);
  } finally {
    nodeRuntime.removeSync(missing, { recursive: true });
  }

  const escape = writeClientPackage({
    exports: { ".": "./index.mjs", "./client": "../outside.js" },
    bundle: "window.__ModuleLoader__.load({});",
  });
  try {
    const parsed = JSON.parse(
      nodeRuntime.readTextFileSync(join(escape, "package.json")),
    );
    const inspection = inspectDshClientPackage(escape, parsed);
    assertEquals(inspection?.available, false);
    assertStringIncludes(inspection?.reason ?? "", "package-relative");
  } finally {
    nodeRuntime.removeSync(escape, { recursive: true });
  }

  const native = writeClientPackage({
    client: { platform: "node" },
    bundle: "window.__ModuleLoader__.load({});",
  });
  try {
    const parsed = JSON.parse(
      nodeRuntime.readTextFileSync(join(native, "package.json")),
    );
    const inspection = inspectDshClientPackage(native, parsed);
    assertEquals(inspection?.available, false);
    assertStringIncludes(inspection?.reason ?? "", 'only "web"');
  } finally {
    nodeRuntime.removeSync(native, { recursive: true });
  }

  const noExport = writeClientPackage({
    exports: { ".": "./index.mjs" },
    bundle: "window.__ModuleLoader__.load({});",
  });
  try {
    const parsed = JSON.parse(
      nodeRuntime.readTextFileSync(join(noExport, "package.json")),
    );
    const inspection = inspectDshClientPackage(noExport, parsed);
    assertEquals(inspection?.available, false);
    assertStringIncludes(inspection?.reason ?? "", 'exports no "./client"');
  } finally {
    nodeRuntime.removeSync(noExport, { recursive: true });
  }

  const oversized = writeClientPackage({
    bundle: "x".repeat(DSH_CLIENT_MAX_BUNDLE_BYTES + 1),
  });
  try {
    const parsed = JSON.parse(
      nodeRuntime.readTextFileSync(join(oversized, "package.json")),
    );
    const inspection = inspectDshClientPackage(oversized, parsed);
    assertEquals(inspection?.available, false);
    assertStringIncludes(inspection?.reason ?? "", "byte limit");
  } finally {
    nodeRuntime.removeSync(oversized, { recursive: true });
  }
});

test("a package without dsh.client is not treated as a WebUI client package", () => {
  const dir = nodeRuntime.makeTempDirSync({ prefix: "opensac-no-client-" });
  try {
    const parsed = { name: "plain", exports: { ".": "./index.js" } };
    assertEquals(inspectDshClientPackage(dir, parsed), undefined);
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

function readBundleThrows(
  dir: string,
  inspection: NonNullable<ReturnType<typeof inspectDshClientPackage>>,
): boolean {
  try {
    readDshClientBundle(dir, inspection);
    return false;
  } catch {
    return true;
  }
}
