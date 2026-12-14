import { runtime } from "../src/platform/runtime.ts";
import { assertEquals, assert } from "../src/compat/assert.ts";
import { join } from "../src/compat/path.ts";
import {
  devCheckoutKey,
  devChildEnvironment,
  prepareDevStateDir,
  resolveDevStateDir,
} from "./dev.ts";
import { test } from "#testing";

test("the dev profile lives in a checkout-specific state directory", () => {
  const env = (values: Record<string, string>) => ({
    get: (key: string) => values[key],
  });
  const explicit = resolveDevStateDir(
    "/repo/a",
    env({ OPENSAC_DEV_DIR: "/tmp/dev-x" }),
  );
  assertEquals(explicit, "/tmp/dev-x");
  const underHome = resolveDevStateDir(
    "/repo/a",
    env({ HOME: "/home/tester" }),
  );
  assert(underHome.includes("opensac-dev"));
  assert(underHome.endsWith(devCheckoutKey("/repo/a")));
  const other = resolveDevStateDir("/repo/b", env({ HOME: "/home/tester" }));
  assert(underHome !== other);
  assertEquals(devCheckoutKey("/repo/a"), devCheckoutKey(join("/repo", "a")));
});

test("preparing a dev profile seeds providers but isolates core and sessions", async () => {
  const root = await runtime.makeTempDir({ prefix: "opensac-dev-test-" });
  try {
    const userConfig = join(root, "user");
    const devDir = join(root, "dev");
    await runtime.mkdir(userConfig, { recursive: true });
    await runtime.writeTextFile(
      join(userConfig, "settings.json"),
      JSON.stringify({
        defaultProvider: "demo",
        providers: { demo: { api: "openai-chat", apiKey: "test-key" } },
        sessionDir: "/real/sessions",
        core: { host: "0.0.0.0", port: 27183, auth: true, passwords: ["x"] },
      }),
    );
    await runtime.writeTextFile(
      join(userConfig, "env.json"),
      JSON.stringify({ vars: { DEMO_API_KEY: "secret" } }),
    );

    await prepareDevStateDir(devDir, userConfig);
    const settings = JSON.parse(
      await runtime.readTextFile(join(devDir, "settings.json")),
    ) as Record<string, unknown>;
    assertEquals(settings.defaultProvider, "demo");
    assertEquals(
      (settings.providers as Record<string, Record<string, unknown>>).demo
        .apiKey,
      "test-key",
    );
    assertEquals(settings.sessionDir, undefined);
    assertEquals(settings.core, {
      host: "127.0.0.1",
      port: 0,
      auth: false,
      passwords: [],
    });
    const env = JSON.parse(
      await runtime.readTextFile(join(devDir, "env.json")),
    ) as { vars?: Record<string, string> };
    assertEquals(env.vars?.DEMO_API_KEY, "secret");

    // Existing dev settings win over a later change in the user profile.
    await prepareDevStateDir(devDir, userConfig);
    const again = JSON.parse(
      await runtime.readTextFile(join(devDir, "settings.json")),
    ) as Record<string, unknown>;
    assertEquals(again.defaultProvider, "demo");
  } finally {
    await runtime.remove(root, { recursive: true });
  }
});

test("dev child environment strips parent Core identity pins", () => {
  const env = devChildEnvironment("/tmp/dev-state", {
    PATH: "/bin",
    OPENSAC_BUILD_VERSION: "9.9.9",
    OPENSAC_VCS_REVISION: "abc",
    OPENSAC_VCS_MODIFIED: "true",
    OPENSAC_CORE_VERSION: "9.9.9",
    OPENSAC_CORE_PROTOCOL_VERSION: "7",
    OPENSAC_CORE_PID: "1234",
    MOTHX_DIR: "/legacy",
    OPENSAC_DIR: "/real",
  });
  assertEquals(env.OPENSAC_DIR, "/tmp/dev-state");
  assertEquals(env.PATH, "/bin");
  for (const key of [
    "OPENSAC_BUILD_VERSION",
    "OPENSAC_VCS_REVISION",
    "OPENSAC_VCS_MODIFIED",
    "OPENSAC_CORE_VERSION",
    "OPENSAC_CORE_PROTOCOL_VERSION",
    "OPENSAC_CORE_PID",
    "MOTHX_DIR",
  ]) {
    assertEquals(env[key], undefined, key);
  }
});
