// (`createRootCommand`, `createACPCommand`,
// `registerRootFlags`, `registerACPFlags`, and the root action dispatch).
//
// The command tree is thin: it maps flags into `CLIOptions` and calls
// the shared runtime/doctor/Core/MCP entry points. The entry modes are ACP
// (`opensac acp`), the shared Core host (`opensac core`), the interactive TUI
// (the root action), and CLI print mode (`-P`); serve, channel, and A2A modes
// are not part of this product.
//
// `command_parser.ts` invokes an option `action` with a single parsed-options
// argument (`{ camelCaseFlag: value }`), so every action below reads from that
// object rather than treating the value as a positional parameter.

import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { Command } from "./command_parser.ts";
import {
  type CLIOptions,
  defaultCLIOptions,
  resolveACPTimeout,
} from "./options.ts";
import { runACPCore, type RunOptions } from "../acp/run.ts";
import { isStartupError } from "../acp/support.ts";
import { executeDoctorCommand } from "./doctor.ts";
import {
  type CoreListOutcome,
  type CorePairOutcome,
  type CoreRestartOutcome,
  type CoreStartOutcome,
  type CoreStatusOutcome,
  type CoreStopOutcome,
  launchCoreCommand,
  listCoreCommand,
  pairCoreCommand,
  restartCoreCommand,
  runCoreCommand,
  statusCoreCommand,
  stopCoreCommand,
} from "./core.ts";
import { executeKnowledgeMCPCommand } from "./knowledge_mcp.ts";
import {
  executePluginCommand,
  executePluginSearchCommand,
  type PluginAction,
} from "./plugin.ts";
import { executeWebCommand } from "./web.ts";
import {
  defaultStatsOptions,
  executeStatsCommand,
  type StatsCommandOptions,
} from "./stats.ts";
import { executeSpeedtestCommand } from "./speedtest.ts";
import { enterCoreHostEnvironment } from "../core/process_guard.ts";
import { current as currentVersion } from "../version/version.ts";

type ParsedFlags = Record<string, unknown>;

type OptionAction = (flags: ParsedFlags) => void | Promise<void>;

/** Stores a string flag value into `target[key]` when present. */
function stringSetter(
  target: Record<string, unknown>,
  key: string,
  flagName: string,
): OptionAction {
  return (flags) => {
    const value = flags[flagName];
    if (typeof value === "string") target[key] = value;
  };
}

/** Sets a boolean target when the parsed flag is true. */
function boolSetter(
  target: Record<string, unknown>,
  key: string,
  flagName = key,
): OptionAction {
  return (flags) => {
    if (flags[flagName] === true) target[key] = true;
  };
}

/** Maps resolved CLI flags into the ACP RunOptions contract. */
export function acpRunOptions(flags: CLIOptions, version: string): RunOptions {
  return {
    version,
    provider: flags.provider,
    model: flags.model,
    mode: flags.mode,
    thinking: flags.thinking,
    sandbox: flags.sandbox,
    verbose: flags.verbose,
    debug: flags.debug,
    multiAgent: flags.multiAgent,
    delegate: flags.delegate,
    workflows: flags.workflows,
    webSearch: flags.webSearch,
    browser: flags.browser,
    artifact: flags.artifact,
    standalone: flags.acpStandalone,
    permissionTimeoutMs: resolveACPTimeout(
      flags.acpPermissionTimeout,
      "OPENSAC_ACP_PERMISSION_TIMEOUT",
    ),
    questionTimeoutMs: resolveACPTimeout(
      flags.acpQuestionTimeout,
      "OPENSAC_ACP_QUESTION_TIMEOUT",
    ),
  };
}

/** Adds the shared provider flags to a command. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sharedProviderFlags(cmd: any, flags: CLIOptions): any {
  return cmd
    .option("-p, --provider <name>", "Provider name", {
      action: stringSetter(
        flags as unknown as Record<string, unknown>,
        "provider",
        "provider",
      ),
    })
    .option("-m, --model <id>", "Model ID", {
      action: stringSetter(
        flags as unknown as Record<string, unknown>,
        "model",
        "model",
      ),
    })
    .option("-M, --mode <mode>", "Mode (plan, agent, yolo, os)", {
      action: stringSetter(
        flags as unknown as Record<string, unknown>,
        "mode",
        "mode",
      ),
    })
    .option(
      "-t, --thinking <level>",
      "Thinking level (off, minimal, low, medium, high, xhigh, max)",
      {
        action: stringSetter(
          flags as unknown as Record<string, unknown>,
          "thinking",
          "thinking",
        ),
      },
    );
}

/** Adds the shared execution capability flags. */
function sharedExecutionFlags(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cmd: any,
  flags: CLIOptions,
  webSearchDescription: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): any {
  const target = flags as unknown as Record<string, unknown>;
  return cmd
    .option("--sandbox", "Enable sandbox for tool execution", {
      action: boolSetter(target, "sandbox"),
    })
    .option("-v, --verbose", "Verbose output", {
      action: boolSetter(target, "verbose"),
    })
    .option("--debug", "Enable debug mode", {
      action: boolSetter(target, "debug"),
    })
    .option("--multi-agent", "Enable multi-agent capability", {
      action: boolSetter(target, "multiAgent", "multiAgent"),
    })
    .option("--delegate", "Enable task delegation (multi-agent)", {
      action: boolSetter(target, "delegate"),
    })
    .option("--workflows", "Enable workflow execution", {
      action: boolSetter(target, "workflows"),
    })
    .option("--web-search", webSearchDescription, {
      action: boolSetter(target, "webSearch", "webSearch"),
    })
    .option("--browser", "Enable browser automation tools", {
      action: boolSetter(target, "browser"),
    })
    .option("--artifact", "Enable artifact creation/publishing", {
      action: boolSetter(target, "artifact"),
    });
}

/** Builds the `acp` subcommand. */
export function createACPCommand(version: string): Command {
  const flags = defaultCLIOptions();
  const cmd = sharedProviderFlags(new Command(), flags);
  sharedExecutionFlags(
    cmd,
    flags,
    "Enable configured web search provider for this ACP run",
  );
  cmd
    .description("Run the Agent Client Protocol stdio server")
    .noExit()
    .option(
      "--permission-timeout <duration>",
      "Approval decision timeout (Go duration, e.g. 30m; default 5m)",
      {
        action: stringSetter(
          flags as unknown as Record<string, unknown>,
          "acpPermissionTimeout",
          "permissionTimeout",
        ),
      },
    )
    .option(
      "--question-timeout <duration>",
      "Question decision timeout (Go duration, e.g. 30m; default 5m)",
      {
        action: stringSetter(
          flags as unknown as Record<string, unknown>,
          "acpQuestionTimeout",
          "questionTimeout",
        ),
      },
    )
    .option(
      "--standalone",
      "Run against an isolated private Core instead of the shared Core",
      {
        action: boolSetter(
          flags as unknown as Record<string, unknown>,
          "acpStandalone",
          "standalone",
        ),
      },
    )
    .action(async () => {
      try {
        await runACPCore(acpRunOptions(flags, version));
      } catch (error) {
        if (isStartupError(error)) nodeRuntime.exit(1);
        throw error;
      }
    });
  return cmd;
}

/** Flags forwarded from the `core pair` action to its runner. */
export interface CorePairRunOptions {
  /** Candidate client password verified against the running Core. */
  password?: string;
}

/** Injectable Core lifecycle entry points, mainly for dispatch tests. */
export interface CoreCommandRunners {
  /** Runs the long-lived Core host and returns its lifecycle exit code. */
  start?: (version: string) => Promise<number>;
  /** Stops a running Core and reports the outcome. */
  stop?: (
    version: string,
    options?: { force?: boolean },
  ) => Promise<CoreStopOutcome>;
  /** Reports the registered Core state without starting anything. */
  status?: (version: string) => Promise<CoreStatusOutcome>;
  /** Starts (or reuses) the shared Core as a background process. */
  launch?: (version: string) => Promise<CoreStartOutcome>;
  /** Stops the running Core and starts a replacement. */
  restart?: (
    version: string,
    options?: { force?: boolean },
  ) => Promise<CoreRestartOutcome>;
  /** Verifies that a client can pair with the running Core. */
  pair?: (
    version: string,
    options: CorePairRunOptions,
  ) => Promise<CorePairOutcome>;
  /** Lists clients connected to the running Core. */
  list?: (version: string) => Promise<CoreListOutcome>;
}

/** Builds the shared Core lifecycle subcommand. */
export function createCoreCommand(
  version = currentVersion(),
  runners: CoreCommandRunners = {},
): Command {
  // Resolve the launcher pin here, then pass it as the CLI's explicit version.
  // Programmatic callers still control `CoreCommandOptions.version`, while a
  // child launched by a client keeps the identity that client expects.
  const coreVersion = nodeRuntime.env.get("OPENSAC_CORE_VERSION") ?? version;
  const protocolPin = nodeRuntime.env.get("OPENSAC_CORE_PROTOCOL_VERSION");
  const protocolVersion =
    protocolPin === undefined ? undefined : Number(protocolPin);
  const start =
    runners.start ??
    (async () => {
      // The Core host claims this process: inherited launcher pins and the
      // parent Core marker must not leak into tool commands it will spawn.
      enterCoreHostEnvironment();
      return await runCoreCommand({
        version: coreVersion,
        ...(protocolVersion === undefined ? {} : { protocolVersion }),
      });
    });
  const stop =
    runners.stop ??
    ((_version, options) =>
      stopCoreCommand({
        version: coreVersion,
        ...(options?.force === true ? { force: true } : {}),
      }));
  const status =
    runners.status ?? (() => statusCoreCommand({ version: coreVersion }));
  const launch =
    runners.launch ?? (() => launchCoreCommand({ version: coreVersion }));
  const restart =
    runners.restart ??
    ((_version, options) =>
      restartCoreCommand({
        version: coreVersion,
        ...(options?.force === true ? { force: true } : {}),
      }));
  const pair =
    runners.pair ??
    ((_v: string, options: CorePairRunOptions) =>
      pairCoreCommand({
        version: coreVersion,
        ...(options.password === undefined
          ? {}
          : { password: options.password }),
      }));
  const list =
    runners.list ?? (() => listCoreCommand({ version: coreVersion }));
  const command = new Command()
    .description(
      "Run the shared OpenSAC Core host in the foreground (manage it with status, start, restart, stop, pair)",
    )
    .noExit();
  // Register the bare action before the subcommands: `opensac core` runs the
  // host while `opensac core stop` dispatches to `stop`.
  command.action(async () => {
    const exitCode = await start(version);
    if (exitCode !== 0) nodeRuntime.exit(exitCode);
  });
  command.command("status", createCoreStatusCommand(status, version));
  command.command("start", createCoreStartCommand(launch, version));
  command.command("stop", createCoreStopCommand(stop, version));
  command.command("restart", createCoreRestartCommand(restart, version));
  command.command("pair", createCorePairCommand(pair, version));
  command.command("list", createCoreListCommand(list, version));
  return command as unknown as Command;
}

/** Builds the `core status` lifecycle subcommand. */
function createCoreStatusCommand(
  status: (version: string) => Promise<CoreStatusOutcome>,
  version: string,
): Command {
  return new Command()
    .description("Show whether the shared OpenSAC Core is running")
    .noExit()
    .option("--json", "Print one machine-readable JSON status")
    .action((flags: ParsedFlags) =>
      runAndPrint(async () => {
        const outcome = await status(version);
        console.log(formatCoreStatus(outcome, flags.json === true));
        return outcome.running ? 0 : 1;
      }, "opensac core status"),
    ) as unknown as Command;
}

/** Builds the `core start` lifecycle subcommand. */
function createCoreStartCommand(
  launch: (version: string) => Promise<CoreStartOutcome>,
  version: string,
): Command {
  return new Command()
    .description("Start the shared OpenSAC Core in the background")
    .noExit()
    .option("--json", "Print one machine-readable JSON result")
    .action((flags: ParsedFlags) =>
      runAndPrint(async () => {
        console.log(
          formatCoreStart(await launch(version), flags.json === true),
        );
        return 0;
      }, "opensac core start"),
    ) as unknown as Command;
}

/** Builds the `core restart` lifecycle subcommand. */
function createCoreRestartCommand(
  restart: (
    version: string,
    options?: { force?: boolean },
  ) => Promise<CoreRestartOutcome>,
  version: string,
): Command {
  return new Command()
    .description("Restart the shared OpenSAC Core")
    .noExit()
    .option("--json", "Print one machine-readable JSON result")
    .option(
      "--force",
      "Restart even when the running Core has active runs (cancels them)",
    )
    .action((flags: ParsedFlags) =>
      runAndPrint(async () => {
        console.log(
          formatCoreRestart(
            await restart(
              version,
              flags.force === true ? { force: true } : undefined,
            ),
            flags.json === true,
          ),
        );
        return 0;
      }, "opensac core restart"),
    ) as unknown as Command;
}

/** Builds the `core pair` lifecycle subcommand. */
function createCorePairCommand(
  pair: (
    version: string,
    options: CorePairRunOptions,
  ) => Promise<CorePairOutcome>,
  version: string,
): Command {
  return new Command()
    .description(
      "Verify and print the connection details a client needs to pair with the shared OpenSAC Core",
    )
    .noExit()
    .option(
      "--password <password>",
      "Candidate client password verified against the running Core (stored passwords are never printed)",
    )
    .option("--json", "Print one machine-readable JSON result")
    .action((flags: ParsedFlags) =>
      runAndPrint(async () => {
        const password =
          typeof flags.password === "string" ? flags.password : undefined;
        const outcome = await pair(version, {
          ...(password === undefined ? {} : { password }),
        });
        console.log(formatCorePair(outcome, flags.json === true));
        return 0;
      }, "opensac core pair"),
    ) as unknown as Command;
}

/** Builds the `core list` lifecycle subcommand. */
function createCoreListCommand(
  list: (version: string) => Promise<CoreListOutcome>,
  version: string,
): Command {
  return new Command()
    .description("List clients currently connected to the shared OpenSAC Core")
    .noExit()
    .option("--json", "Print one machine-readable JSON result")
    .action((flags: ParsedFlags) =>
      runAndPrint(async () => {
        console.log(formatCoreList(await list(version), flags.json === true));
        return 0;
      }, "opensac core list"),
    ) as unknown as Command;
}

/** Runs one lifecycle action, reporting failures without a stack trace. */
async function runAndPrint(
  operation: () => Promise<number>,
  label: string,
): Promise<void> {
  try {
    const exitCode = await operation();
    if (exitCode !== 0) nodeRuntime.exit(exitCode);
  } catch (error) {
    console.error(
      `${label} failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    nodeRuntime.exit(1);
  }
}

/** Formats `opensac core status` for humans or machines. */
export function formatCoreStatus(
  outcome: CoreStatusOutcome,
  json: boolean,
): string {
  if (json) return JSON.stringify(outcome);
  const lines = outcome.running
    ? [`OpenSAC Core is running at ${outcome.url} (PID ${outcome.pid ?? "?"}).`]
    : ["OpenSAC Core is not running."];
  if (outcome.version !== undefined && outcome.protocolVersion !== undefined) {
    lines.push(
      `  Version:  ${outcome.version} (protocol ${outcome.protocolVersion})`,
    );
  }
  if (outcome.running && outcome.startedAt !== undefined) {
    const uptime =
      outcome.uptimeMs === undefined
        ? ""
        : ` (up ${formatUptime(outcome.uptimeMs)})`;
    lines.push(
      `  Started:  ${new Date(outcome.startedAt).toISOString()}${uptime}`,
    );
  }
  lines.push(`  Auth:     ${outcome.auth ? "enabled" : "disabled"}`);
  if (outcome.reason !== undefined) {
    lines.push(`  Reason:   ${outcome.reason}`);
  }
  return lines.join("\n");
}

/** Formats `opensac core start` for humans or machines. */
export function formatCoreStart(
  outcome: CoreStartOutcome,
  json: boolean,
): string {
  if (json) return JSON.stringify(outcome);
  const verb =
    outcome.status === "started"
      ? "OpenSAC Core started"
      : "OpenSAC Core is already running";
  return `${verb} at ${outcome.url} (PID ${outcome.pid}).`;
}

/** Formats `opensac core restart` for humans or machines. */
export function formatCoreRestart(
  outcome: CoreRestartOutcome,
  json: boolean,
): string {
  if (json) return JSON.stringify(outcome);
  return [
    formatCoreStop(outcome.stopped),
    formatCoreStart(outcome.started, false),
  ].join("\n");
}

/** Formats `opensac core pair` for humans or machines. */
export function formatCorePair(
  outcome: CorePairOutcome,
  json: boolean,
): string {
  if (json) return JSON.stringify(outcome);
  const auth = !outcome.auth
    ? "disabled (unauthenticated local clients)"
    : outcome.verified
      ? "enabled (candidate password accepted)"
      : "enabled (configured client password accepted)";
  return [
    `Paired with the running OpenSAC Core at ${outcome.url} (PID ${outcome.pid}).`,
    `  Version:  ${outcome.version} (protocol ${outcome.protocolVersion})`,
    `  Auth:     ${auth}`,
  ].join("\n");
}

/** Formats `opensac core list` for humans or machines. */
export function formatCoreList(
  outcome: CoreListOutcome,
  json: boolean,
): string {
  if (json) return JSON.stringify(outcome);
  if (outcome.clients.length === 0) {
    return `OpenSAC Core at ${outcome.url} (PID ${outcome.pid}) has no connected clients.`;
  }
  const lines = [
    `OpenSAC Core at ${outcome.url} (PID ${outcome.pid}) has ${outcome.clients.length} connected client(s):`,
  ];
  for (const client of outcome.clients) {
    const remote =
      client.remoteAddress === undefined ? "" : ` from ${client.remoteAddress}`;
    const subs =
      client.subscriptions.length === 0
        ? "no subscriptions"
        : client.subscriptions
            .map((sub) => `${sub.sessionId}/${sub.runId}`)
            .join(", ");
    lines.push(
      `  ${client.clientId}${remote} since ${new Date(
        client.connectedAt,
      ).toISOString()} (${subs})`,
    );
  }
  return lines.join("\n");
}

/** Formats the shared `core stop` result for humans. */
function formatCoreStop(outcome: CoreStopOutcome): string {
  if (outcome.status === "absent") return "No running OpenSAC Core.";
  if (!outcome.exited) {
    return "OpenSAC Core shutdown requested; it is still exiting.";
  }
  return outcome.signalled
    ? "OpenSAC Core stopped (SIGTERM fallback for an older Core build)."
    : "OpenSAC Core stopped.";
}

/** Renders an uptime like `2d 3h 4m 5s` from a millisecond duration. */
function formatUptime(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

/** Builds the `core stop` lifecycle subcommand. */
function createCoreStopCommand(
  stop: (
    version: string,
    options?: { force?: boolean },
  ) => Promise<CoreStopOutcome>,
  version = currentVersion(),
): Command {
  return new Command()
    .description("Stop the running shared OpenSAC Core")
    .noExit()
    .option(
      "--force",
      "Stop even when the running Core has active runs (cancels them)",
    )
    .action((flags: ParsedFlags) =>
      runAndPrint(async () => {
        console.log(
          formatCoreStop(
            await stop(
              version,
              flags.force === true ? { force: true } : undefined,
            ),
          ),
        );
        return 0;
      }, "opensac core stop"),
    ) as unknown as Command;
}

/** Builds the `doctor` subcommand. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createDoctorCommand(version: string): any {
  return new Command()
    .description("Check environment, configuration, and provider status")
    .noExit()
    .option("--json", "Print one machine-readable JSON diagnosis")
    .action((options: Record<string, unknown>) => {
      executeDoctorCommand({
        json: options.json === true,
        version,
      });
    });
}

/** Builds the `knowledge-mcp` parent with its `serve` subcommand. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createKnowledgeMCPCommand(): any {
  const knowledgeBases: string[] = [];
  let sessionDir = "";
  const serve = new Command()
    .description("Serve configured knowledge bases over MCP stdio")
    .noExit()
    .option(
      "--knowledge-base <id:string>",
      "Knowledge base ID enabled for this MCP server (repeatable)",
      {
        collect: true,
        action: (flags: ParsedFlags) => {
          const value = flags["knowledgeBase"];
          if (typeof value === "string") knowledgeBases.push(value);
          else if (Array.isArray(value)) {
            for (const item of value) {
              if (typeof item === "string") knowledgeBases.push(item);
            }
          }
        },
      },
    )
    .option(
      "--session-dir <path>",
      "Session storage directory (defaults to settings.json)",
      {
        action: (flags: ParsedFlags) => {
          const value = flags["sessionDir"];
          if (typeof value === "string") sessionDir = value;
        },
      },
    )
    .action(async () => {
      await executeKnowledgeMCPCommand({ knowledgeBases, sessionDir });
    }) as unknown as Command;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (new Command() as any)
    .description("Expose managed knowledge bases as MCP tools")
    .noExit()
    .command("serve", serve);
}

/** Builds the `stats` subcommand. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createStatsCommand(): any {
  const opts: StatsCommandOptions = defaultStatsOptions();
  return new Command()
    .description("Show usage statistics")
    .noExit()
    .option("--addr <addr>", "Listen address for the stats web server", {
      action: (flags: ParsedFlags) => {
        if (typeof flags["addr"] === "string") opts.addr = flags["addr"];
      },
    })
    .option("--db <path>", "Path to sessions.db", {
      action: (flags: ParsedFlags) => {
        if (typeof flags["db"] === "string") opts.dbPath = flags["db"];
      },
    })
    .option("--cli", "Print stats in the terminal instead of the web server", {
      action: (flags: ParsedFlags) => {
        if (flags["cli"] === true) opts.cli = true;
      },
    })
    .option(
      "--no-browser-open",
      "Do not open the stats dashboard in a browser",
      {
        action: (flags: ParsedFlags) => {
          if (flags["noBrowserOpen"] === true) opts.noBrowserOpen = true;
        },
      },
    )
    .action(async () => {
      await executeStatsCommand(opts);
    });
}

/** Builds the `plugin` parent with its `install`/`list`/`remove` subcommands. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createPluginCommand(): any {
  const plugin = (new Command() as any)
    .description("Manage out-of-repo plugins (install, search, list, remove)")
    .noExit();
  // The parser invokes an action with (flags, ...positionals), so each
  // subcommand declares one optional positional and reads it from the action
  // arguments (the same shape the root prompt uses).
  const sub = (
    action: PluginAction,
    describe: string,
    withArgument: boolean,
  ): any => {
    const command = new Command().description(describe).noExit();
    if (withArgument) command.arguments("[value]");
    command.option("--json", "Print one machine-readable JSON document", {
      action: (flags: ParsedFlags) => {
        if (flags["json"] === true) jsonOf.add(action);
      },
    });
    command.action((...args: unknown[]) => {
      const positional = args.find((value) => typeof value === "string");
      const result = executePluginCommand({
        action,
        argument: typeof positional === "string" ? positional : undefined,
        json: jsonOf.has(action),
      });
      if (result.exitCode !== 0) nodeRuntime.exit(result.exitCode);
    });
    return command;
  };
  const jsonOf = new Set<PluginAction>();
  plugin
    .command(
      "install",
      sub(
        "install",
        "Install a plugin from a local package directory or an npm spec",
        true,
      ),
    )
    .command(
      "list",
      sub("list", "List discovered plugins and their trust state", false),
    )
    .command(
      "search",
      (() => {
        const search = new Command()
          .description("Search the read-only dshmarket catalog")
          .noExit()
          .arguments("[query...]")
          .option("--category <id>", "Filter by dshmarket category id")
          .option("--limit <n:integer>", "Maximum entries to print")
          .option("--refresh", "Ignore the in-memory catalog cache")
          .option("--json", "Print one machine-readable JSON document");
        search.action(async (flags: ParsedFlags, ...positionals: unknown[]) => {
          const query = positionals
            .filter((value): value is string => typeof value === "string")
            .join(" ");
          const result = await executePluginSearchCommand({
            argument: query,
            ...(typeof flags["category"] === "string"
              ? { category: flags["category"] }
              : {}),
            ...(typeof flags["limit"] === "number"
              ? { limit: flags["limit"] }
              : {}),
            refresh: flags["refresh"] === true,
            json: flags["json"] === true,
          });
          if (result.exitCode !== 0) nodeRuntime.exit(result.exitCode);
        });
        return search;
      })(),
    )
    .command(
      "remove",
      sub("remove", "Remove an installed plugin and revoke its trust", true),
    );
  return plugin;
}

/** Builds the `web` subcommand: the Core host plus the WebUI on one origin. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createWebCommand(): any {
  const flags: { stateDir?: string; noBuild: boolean; workDir?: string } = {
    noBuild: false,
  };
  return new Command()
    .description("Serve the WebUI and the shared Core host on one origin")
    .noExit()
    .option(
      "--state-dir <path>",
      "Core state root (defaults to settings.json)",
      {
        action: (parsed: ParsedFlags) => {
          if (typeof parsed["stateDir"] === "string") {
            flags.stateDir = parsed["stateDir"] as string;
          }
        },
      },
    )
    .option(
      "--workdir <path>",
      "Working directory new WebUI sessions use (defaults to the current directory)",
      {
        action: (parsed: ParsedFlags) => {
          if (typeof parsed["workdir"] === "string") {
            flags.workDir = parsed["workdir"] as string;
          }
        },
      },
    )
    .option("--no-build", "Do not build the WebUI bundle when it is missing", {
      action: (parsed: ParsedFlags) => {
        if (parsed["noBuild"] === true) flags.noBuild = true;
      },
    })
    .action(async () => {
      const result = await executeWebCommand({
        ...(flags.stateDir === undefined ? {} : { stateDir: flags.stateDir }),
        ...(flags.workDir === undefined ? {} : { workDir: flags.workDir }),
        noBuild: flags.noBuild,
      });
      if (result.exitCode !== 0 && result.error !== undefined) {
        console.error(`error: ${result.error}`);
      }
      if (result.exitCode !== 0) nodeRuntime.exit(result.exitCode);
    });
}

/** Builds the `speedtest` subcommand. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createSpeedtestCommand(): any {
  const flags = {
    provider: "",
    model: "",
    prompt: "",
    maxTokens: 256,
    timeoutMs: 0,
    concurrency: 1,
    runs: 3,
    thinking: "off",
  };
  const str =
    (key: string, flag: string): OptionAction =>
    (f: ParsedFlags) => {
      if (typeof f[flag] === "string") {
        (flags as Record<string, unknown>)[key] = f[flag];
      }
    };
  const num =
    (key: string, flag: string): OptionAction =>
    (f: ParsedFlags) => {
      if (typeof f[flag] === "number") {
        (flags as Record<string, unknown>)[key] = f[flag];
      }
    };
  return new Command()
    .description(
      "Benchmark configured providers and models (streaming tokens/s)",
    )
    .noExit()
    .option("-p, --provider <name>", "Only test models from one provider", {
      action: str("provider", "provider"),
    })
    .option("-m, --model <id>", "Only test one model ID", {
      action: str("model", "model"),
    })
    .option("--prompt <text>", "Text prompt used for every test", {
      action: str("prompt", "prompt"),
    })
    .option("--max-tokens <n:integer>", "Maximum output tokens per request", {
      action: num("maxTokens", "maxTokens"),
    })
    .option(
      "--timeout <duration>",
      "Per-model timeout (Go duration, e.g. 2m)",
      {
        action: (f: ParsedFlags) => {
          const value = f["timeout"];
          if (typeof value === "string") {
            flags.timeoutMs = parseSpeedtestDurationMs(value);
          }
        },
      },
    )
    .option(
      "--concurrency <n:integer>",
      "Number of models tested in parallel",
      { action: num("concurrency", "concurrency") },
    )
    .option("--runs <n:integer>", "Number of runs per model", {
      action: num("runs", "runs"),
    })
    .option(
      "-t, --thinking <level>",
      "Thinking level (off, minimal, low, medium, high, xhigh, max)",
      { action: str("thinking", "thinking") },
    )
    .action(async () => {
      await executeSpeedtestCommand(flags);
    });
}

/** Parses the Go duration subset accepted by --timeout into milliseconds. */
function parseSpeedtestDurationMs(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value.trim());
  if (match === null) return 0;
  const amount = Number(match[1]);
  switch (match[2]) {
    case "ms":
      return amount;
    case "s":
      return amount * 1000;
    case "m":
      return amount * 60_000;
    case "h":
      return amount * 3_600_000;
    default:
      return 0;
  }
}

/** Builds the complete root command tree. */
export function createRootCommand(version = currentVersion()): Command {
  const flags = defaultCLIOptions();
  const root = new Command()
    .name("opensac")
    .version(version)
    .description("AI coding assistant")
    .noExit();

  const target = flags as unknown as Record<string, unknown>;
  // Root execution/session flags (TUI/print actions are #37).
  root
    .option("-c, --continue", "Continue most recent session", {
      action: boolSetter(target, "continueSession", "continue"),
    })
    .option("-r, --resume <id>", "Resume session by ID or path", {
      action: stringSetter(target, "resume", "resume"),
    })
    .option("--session <file>", "Use specific session file or ID", {
      action: stringSetter(target, "session", "session"),
    })
    .option("--expert <bundle>", "Bind an expert bundle to this session", {
      action: stringSetter(target, "expert", "expert"),
    })
    .option("-P, --print", "Print response and exit (non-interactive)", {
      action: boolSetter(target, "print", "print"),
    })
    .option("--json", "Stream print-mode output as NDJSON (requires -P)", {
      action: boolSetter(target, "json"),
    })
    .option("--cron", "Enable scheduled task management (cron tool)", {
      action: boolSetter(target, "cron"),
    });
  sharedProviderFlags(root, flags);
  sharedExecutionFlags(
    root,
    flags,
    "Enable configured web search provider for this run",
  );

  root.arguments("[prompt...]").action(async (...args: unknown[]) => {
    // The parser passes (options, ...positionals) to the action; the last
    // positional here is the flags object, preceding entries are the prompt
    // words.
    const values = args.filter((a) => typeof a === "string") as string[];
    const prompt = values.join(" ");
    if (flags.print) {
      const { runPrintAction } = await import("./root_print.ts");
      const { loadSettings } = await import("../config/mod.ts");
      const result = await runPrintAction(
        {
          prompt,
          provider: flags.provider,
          model: flags.model,
          mode: flags.mode,
          thinking: flags.thinking,
          workDir: nodeRuntime.cwd(),
          json: flags.json,
          multiAgent: flags.multiAgent,
          delegate: flags.delegate,
          workflows: flags.workflows,
          // The same resume flags the TUI honours: `opensac -p -c "..."` must
          // continue this directory's session rather than a throwaway one.
          continueSession: flags.continueSession,
          resume: flags.resume,
          session: flags.session,
        },
        { settings: loadSettings() },
      );
      nodeRuntime.exit(result.exitCode);
    }
    const { runInteractiveAction } = await import("./root_tui.ts");
    const { loadSettings } = await import("../config/mod.ts");
    try {
      await runInteractiveAction(
        {
          provider: flags.provider,
          model: flags.model,
          mode: flags.mode,
          thinking: flags.thinking,
          workDir: nodeRuntime.cwd(),
          multiAgent: flags.multiAgent,
          delegate: flags.delegate,
          workflows: flags.workflows,
          // Session selection is a Runtime resume, not a display hint: the
          // TUI opens the persisted session and reprints its conversation.
          continueSession: flags.continueSession,
          resume: flags.resume,
          session: flags.session,
        },
        loadSettings(),
      );
    } catch (error) {
      // Startup errors (provider/config/session) surface as a clean message,
      // not an unhandled rejection.
      console.error(`error: ${(error as Error).message}`);
      nodeRuntime.exit(1);
    }
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anyRoot = root as any;
  anyRoot
    .command("acp", createACPCommand(version))
    .command("core", createCoreCommand(version))
    .command("doctor", createDoctorCommand(version))
    .command("knowledge-mcp", createKnowledgeMCPCommand())
    .command("plugin", createPluginCommand())
    .command("web", createWebCommand())
    .command("stats", createStatsCommand())
    .command("speedtest", createSpeedtestCommand());

  return root;
}
