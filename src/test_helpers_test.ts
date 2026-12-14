import { runtime } from "./platform/runtime.ts";
import { assertEquals } from "./compat/assert.ts";
import { join } from "./compat/path.ts";
import { withIsolatedConfig } from "./test_helpers.ts";
import { test } from "#testing";

test("isolated config restores the caller's config directory", async () => {
  const previous = runtime.env.get("OPENSAC_DIR");
  let observed: string | undefined;

  await withIsolatedConfig(() => {
    observed = runtime.env.get("OPENSAC_DIR");
    assertEquals(observed !== undefined, true);
    assertEquals(observed === previous, false);
  });

  assertEquals(runtime.env.get("OPENSAC_DIR"), previous);
  assertEquals(observed !== undefined, true);
});

test("the test preload isolates config and seeds an ephemeral core port", () => {
  const configDir = runtime.env.get("OPENSAC_DIR") ?? "";
  const real = runtime.env.get("OPENSAC_TEST_REAL_CONFIG_DIR") ?? "";
  assertEquals(configDir !== "", true);
  assertEquals(real !== "", true);
  assertEquals(configDir !== real, true);
  const settings = JSON.parse(
    runtime.readTextFileSync(join(configDir, "settings.json")),
  ) as { core?: { port?: number; host?: string } };
  assertEquals(settings.core?.port, 0);
  assertEquals(settings.core?.host, "127.0.0.1");
});
