import { runtime } from "../platform/runtime.ts";
import { assertEquals, assertStringIncludes } from "../compat/assert.ts";
import {
  CORE_PID_ENV,
  CORE_TOOL_DROP_ENV_KEYS,
} from "../core/process_guard.ts";
import { createNoneSandbox } from "../sandbox/none.ts";
import { BashTool } from "./mod.ts";
import { createRegistry } from "./tool.ts";
import { createJobManager } from "./jobmanager.ts";
import { test } from "#testing";

function withEnv(
  values: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, runtime.env.get(key));
    if (value === undefined) runtime.env.delete(key);
    else runtime.env.set(key, value);
  }
  return fn().finally(() => {
    for (const [key, value] of saved) {
      if (value === undefined) runtime.env.delete(key);
      else runtime.env.set(key, value);
    }
  });
}

test("bash tool children inherit the host Core marker but not launcher pins", async () => {
  await withEnv(
    {
      OPENSAC_BUILD_VERSION: "9.9.9-parent",
      OPENSAC_VCS_REVISION: "parent-rev",
      OPENSAC_VCS_MODIFIED: "true",
      OPENSAC_CORE_VERSION: "9.9.9-parent",
      OPENSAC_CORE_PROTOCOL_VERSION: "99",
      [CORE_PID_ENV]: "123456",
    },
    async () => {
      // NoneSandbox is the default execution sandbox; it inherits the full
      // parent environment, so this exercises the real dropEnv path.
      const tool = new BashTool(
        createRegistry("/tmp", createNoneSandbox()),
        createJobManager(),
      );
      assertEquals(CORE_TOOL_DROP_ENV_KEYS.includes(CORE_PID_ENV), true);
      const result = await tool.execute(
        {},
        {
          command:
            'printf \'%s|%s|%s|%s|%s|%s\' "$OPENSAC_BUILD_VERSION" "$OPENSAC_VCS_REVISION" "$OPENSAC_VCS_MODIFIED" "$OPENSAC_CORE_VERSION" "$OPENSAC_CORE_PROTOCOL_VERSION" "$OPENSAC_CORE_PID"',
        },
      );
      assertStringIncludes(result.text, `[stdout]\n|||||${runtime.pid}`);
      assertStringIncludes(result.text, "[exit_code]\n0");
    },
  );
});
