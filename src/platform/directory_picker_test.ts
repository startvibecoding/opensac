// Tests for the cross-platform native directory chooser command adapter.

import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "../compat/assert.ts";
import { pickNativeDirectory } from "./directory_picker.ts";
import { test } from "#testing";

function errorWithCode(code: string | number): Error {
  return Object.assign(new Error(`exit ${String(code)}`), { code });
}

test("macOS uses osascript JXA and maps empty output to cancel", async () => {
  const calls: string[][] = [];
  const signal = new AbortController().signal;
  const chosen = await pickNativeDirectory(signal, {
    platform: "darwin",
    run: async (command, args) => {
      calls.push([command, ...args]);
      return { stdout: "/Users/me/project\n" };
    },
  });
  assertEquals(chosen, "/Users/me/project");
  assertEquals(calls[0]?.[0], "osascript");
  assertEquals(calls[0]?.slice(1, 4), ["-l", "JavaScript", "-e"]);
  const cancelled = await pickNativeDirectory(signal, {
    platform: "darwin",
    run: async () => ({ stdout: "\n" }),
  });
  assertEquals(cancelled, null);
});

test("Linux uses zenity, treats exit 1 as cancel, and falls back to kdialog", async () => {
  const signal = new AbortController().signal;
  const calls: string[] = [];
  const chosen = await pickNativeDirectory(signal, {
    platform: "linux",
    run: async (command, args) => {
      calls.push(`${command} ${args.join(" ")}`);
      return { stdout: "/home/me/repo\n" };
    },
  });
  assertEquals(chosen, "/home/me/repo");
  assertCallsInclude(calls, "zenity --file-selection --directory");

  const cancelled = await pickNativeDirectory(signal, {
    platform: "linux",
    run: async () => {
      throw errorWithCode(1);
    },
  });
  assertEquals(cancelled, null);

  const kdialogCalls: string[] = [];
  const fallback = await pickNativeDirectory(signal, {
    platform: "linux",
    run: async (command) => {
      kdialogCalls.push(command);
      if (command === "zenity") throw errorWithCode("ENOENT");
      return { stdout: "/fallback\n" };
    },
  });
  assertEquals(fallback, "/fallback");
  assertEquals(kdialogCalls, ["zenity", "kdialog"]);

  await assertRejects(
    () =>
      pickNativeDirectory(signal, {
        platform: "linux",
        run: async (command) => {
          if (command === "zenity") throw errorWithCode("ENOENT");
          throw errorWithCode("ENOENT");
        },
      }),
    /install zenity or kdialog/,
  );
});

test("Windows uses PowerShell and falls back to pwsh", async () => {
  const signal = new AbortController().signal;
  const calls: string[] = [];
  const chosen = await pickNativeDirectory(signal, {
    platform: "windows",
    run: async (command, args) => {
      calls.push(`${command} ${args.join(" ")}`);
      return { stdout: "C:\\Users\\me\\project\r\n" };
    },
  });
  assertEquals(chosen, "C:\\Users\\me\\project");
  assertEquals(calls[0]?.startsWith("powershell.exe "), true);
  assertStringIncludes(calls[0] ?? "", "-STA");

  const fallback = await pickNativeDirectory(signal, {
    platform: "windows",
    run: async (command) => {
      if (command === "powershell.exe") throw errorWithCode("ENOENT");
      return { stdout: "D:\\work" };
    },
  });
  assertEquals(fallback, "D:\\work");
});

test("an unsupported platform reports a typed error", async () => {
  await assertRejects(
    () =>
      pickNativeDirectory(new AbortController().signal, {
        platform: "freebsd",
        run: async () => ({ stdout: "" }),
      }),
    /unsupported on freebsd/,
  );
});

function assertCallsInclude(calls: string[], needle: string): void {
  assertEquals(
    calls.some((call) => call.includes(needle)),
    true,
    `expected a call containing ${JSON.stringify(needle)} in ${JSON.stringify(calls)}`,
  );
}
// Local assertion helper kept at the end so the test reads top-down.
