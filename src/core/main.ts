import { runtime } from "../platform/runtime.ts";
import { runCoreCommand } from "../cli/core.ts";
import { enterCoreHostEnvironment } from "./process_guard.ts";
import { current as currentVersion } from "../version/version.ts";

if (import.meta.main) {
  const testPortValue = runtime.env.get("OPENSAC_TEST_FIXED_PORT");
  const testPort = Number(testPortValue ?? "0");
  const versionPin = runtime.env.get("OPENSAC_CORE_VERSION");
  const protocolPin = runtime.env.get("OPENSAC_CORE_PROTOCOL_VERSION");
  const version = versionPin ?? currentVersion();
  const protocolVersion =
    protocolPin === undefined ? undefined : Number(protocolPin);
  enterCoreHostEnvironment();
  const config =
    testPortValue !== undefined && Number.isInteger(testPort) && testPort >= 0
      ? {
          host: "127.0.0.1",
          port: testPort,
          auth: false,
          passwords: [],
        }
      : undefined;
  await runCoreCommand({
    version,
    ...(protocolVersion === undefined ? {} : { protocolVersion }),
    ...(config === undefined ? {} : { config }),
  });
}
