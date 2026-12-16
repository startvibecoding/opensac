// Tests for the WebUI workspace picker Core projection.

import { assertEquals, assertRejects } from "../compat/assert.ts";
import { join } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { defaultSettings } from "../config/settings.ts";
import { createProductionCoreExtensionHandler } from "./runtime_host.ts";
import { test } from "#testing";

test("manage.workspace.browse lists subdirectories and rejects non-directories", async () => {
  const root = nodeRuntime.makeTempDirSync({
    prefix: "opensac-workspace-browse-",
  });
  nodeRuntime.mkdirSync(join(root, "alpha"));
  nodeRuntime.mkdirSync(join(root, "beta"));
  nodeRuntime.mkdirSync(join(root, ".hidden"));
  nodeRuntime.writeTextFileSync(join(root, "file.txt"), "x");
  try {
    const handler = createProductionCoreExtensionHandler(defaultSettings());
    const signal = new AbortController().signal;
    const result = (await handler(
      "manage.workspace.browse",
      { path: root },
      signal,
    )) as {
      path: string;
      name: string;
      parent: string | null;
      directories: Array<{ name: string; path: string }>;
    };
    const realRoot = nodeRuntime.realPathSync(root);
    assertEquals(result.path, realRoot);
    assertEquals(
      result.directories.map((entry) => entry.name),
      ["alpha", "beta"],
    );
    assertEquals(result.parent, nodeRuntime.realPathSync(join(root, "..")));
    await assertRejects(
      () =>
        handler(
          "manage.workspace.browse",
          { path: join(root, "file.txt") },
          signal,
        ),
      /not a directory/,
    );
    await assertRejects(
      () =>
        handler(
          "manage.workspace.browse",
          { path: join(root, "missing") },
          signal,
        ),
      /not found/,
    );
  } finally {
    nodeRuntime.removeSync(root, { recursive: true });
  }
});
