import { runtime } from "../platform/runtime.ts";
import { assertEquals, assertThrows } from "../compat/assert.ts";
import {
  CORE_PID_ENV,
  assertIsolatedTestStateDir,
  isAncestorProcess,
  isHostingCorePid,
} from "./process_guard.ts";
import { test } from "#testing";

function withEnv(
  values: Record<string, string | undefined>,
  fn: () => void,
): void {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, runtime.env.get(key));
    if (value === undefined) runtime.env.delete(key);
    else runtime.env.set(key, value);
  }
  try {
    fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) runtime.env.delete(key);
      else runtime.env.set(key, value);
    }
  }
}

test("a descendant of the marked Core cannot be mistaken for an unrelated process", async () => {
  withEnv({ [CORE_PID_ENV]: "4242" }, () => {
    assertEquals(isHostingCorePid(4242), true);
    assertEquals(isHostingCorePid(4243), false);
  });
  assertEquals(await isAncestorProcess(4242), false);
});

test("the hosting Core environment marker is honoured", async () => {
  withEnv({ [CORE_PID_ENV]: String(runtime.pid) }, async () => {
    assertEquals(isHostingCorePid(runtime.pid), true);
    assertEquals(await isAncestorProcess(runtime.pid), true);
  });
});

test("a same-PID registration is not treated as a strict ancestor", async () => {
  withEnv({ [CORE_PID_ENV]: undefined }, async () => {
    assertEquals(await isAncestorProcess(runtime.pid), false);
  });
});

test("the parent chain identifies an ancestor process", async () => {
  withEnv({ [CORE_PID_ENV]: undefined }, async () => {
    const target = runtime.ppid;
    if (target > 1) {
      assertEquals(await isAncestorProcess(target), true);
    }
    assertEquals(
      await isAncestorProcess(900_001, (pid) =>
        pid === runtime.ppid ? 900_001 : undefined,
      ),
      true,
    );
    assertEquals(await isAncestorProcess(900_002, () => undefined), false);
  });
});

test("the test preload guard rejects the developer's real config directory", () => {
  const real = "/tmp/opensac-real-config-for-guard-test";
  withEnv({ OPENSAC_TEST_REAL_CONFIG_DIR: real }, () => {
    assertThrows(
      () => assertIsolatedTestStateDir(real),
      Error,
      "developer's real OpenSAC config",
    );
    assertIsolatedTestStateDir("/tmp/opensac-other-test-dir");
  });
  withEnv({ OPENSAC_TEST_REAL_CONFIG_DIR: undefined }, () => {
    assertIsolatedTestStateDir(real);
  });
});
