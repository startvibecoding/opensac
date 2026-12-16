// Cross-platform native single-directory chooser for the Core host.
//
// The browser cannot obtain a real absolute host path from a web file input, so
// the Core opens the platform's own chooser as a child process:
//   - macOS: osascript + JXA NSOpenPanel (with an Edit menu so text fields paste)
//   - Linux: zenity, falling back to kdialog
//   - Windows: PowerShell FolderBrowserDialog (STA, hidden console)
//
// A cancelled dialog resolves to null. Missing tooling is a typed error so the
// WebUI can fall back to the in-app directory browser.

import { runtime as nodeRuntime } from "./runtime.ts";

const DIALOG_TITLE = "Select Workspace Directory";

const MAC_PANEL = `
ObjC.import('AppKit');
function run(argv) {
  var app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
  var mainMenu = $.NSMenu.alloc.init;
  mainMenu.addItem($.NSMenuItem.alloc.init);
  var editMenu = $.NSMenu.alloc.initWithTitle('Edit');
  var editItem = $.NSMenuItem.alloc.init;
  editItem.submenu = editMenu;
  mainMenu.addItem(editItem);
  editMenu.addItemWithTitleActionKeyEquivalent('Undo', 'undo:', 'z');
  editMenu.addItemWithTitleActionKeyEquivalent('Redo', 'redo:', 'Z');
  editMenu.addItemWithTitleActionKeyEquivalent('Cut', 'cut:', 'x');
  editMenu.addItemWithTitleActionKeyEquivalent('Copy', 'copy:', 'c');
  editMenu.addItemWithTitleActionKeyEquivalent('Paste', 'paste:', 'v');
  editMenu.addItemWithTitleActionKeyEquivalent('Select All', 'selectAll:', 'a');
  app.mainMenu = mainMenu;
  var panel = $.NSOpenPanel.openPanel;
  panel.canChooseFiles = false;
  panel.canChooseDirectories = true;
  panel.canCreateDirectories = true;
  panel.allowsMultipleSelection = false;
  panel.message = argv[0];
  $.NSOperationQueue.mainQueue.addOperationWithBlock(function() {
    app.activateIgnoringOtherApps(true);
  });
  if (panel.runModal !== $.NSModalResponseOK) return '';
  var urls = panel.URLs;
  if (urls.count < 1) return '';
  return ObjC.unwrap(urls.objectAtIndex(0).path);
}`;

const WINDOWS_DIALOG = `
Add-Type -AssemblyName System.Windows.Forms;
[System.Windows.Forms.Application]::EnableVisualStyles();
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog;
$dialog.Description = '${DIALOG_TITLE}';
$dialog.ShowNewFolderButton = $true;
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.Write($dialog.SelectedPath);
}
`;

export interface NativePickerCommandResult {
  stdout: string;
}

/** Runs one native helper command; injectable for deterministic tests. */
export type NativePickerRunner = (
  command: string,
  args: string[],
  signal: AbortSignal,
) => Promise<NativePickerCommandResult>;

export interface NativeDirectoryPickerInternals {
  platform?: string;
  run?: NativePickerRunner;
}

class NativePickerCommandError extends Error {
  readonly code: string | number | undefined;

  constructor(
    message: string,
    code: string | number | undefined,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "NativePickerCommandError";
    this.code = code;
  }
}

async function runNativeCommand(
  command: string,
  args: string[],
  signal: AbortSignal,
): Promise<NativePickerCommandResult> {
  let output: {
    success: boolean;
    code: number;
    signal: string | null;
    stdout: Uint8Array;
    stderr: Uint8Array;
  };
  try {
    output = await new nodeRuntime.Command(command, {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal,
      windowsHide: true,
    }).output();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    throw new NativePickerCommandError(
      `${command} failed to start: ${error instanceof Error ? error.message : String(error)}`,
      typeof code === "string" || typeof code === "number" ? code : -1,
      { cause: error },
    );
  }
  const decoder = new TextDecoder();
  const stdout = decoder.decode(output.stdout);
  const stderr = decoder.decode(output.stderr);
  if (!output.success) {
    const missing = output.code === -1;
    const detail = stderr.trim();
    throw new NativePickerCommandError(
      `${command} exited with code ${output.code}${detail === "" ? "" : `: ${detail.slice(0, 300)}`}`,
      missing ? "ENOENT" : output.code,
    );
  }
  return { stdout };
}

function outputPath(stdout: string): string | null {
  const value = stdout.replace(/[\r\n]+$/, "");
  return value === "" ? null : value;
}

function errorCode(error: unknown): string | number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number"
    ? code
    : undefined;
}

function isMissingCommand(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

/**
 * Opens the platform directory chooser and returns the chosen absolute path,
 * or null when the user cancels.
 */
export async function pickNativeDirectory(
  signal: AbortSignal,
  internals: NativeDirectoryPickerInternals = {},
): Promise<string | null> {
  const platform = internals.platform ?? nodeRuntime.build.os;
  const run = internals.run ?? runNativeCommand;

  if (platform === "darwin") {
    const result = await run(
      "osascript",
      ["-l", "JavaScript", "-e", MAC_PANEL, DIALOG_TITLE],
      signal,
    );
    return outputPath(result.stdout);
  }

  if (platform === "windows") {
    for (const shell of ["powershell.exe", "pwsh"]) {
      try {
        const result = await run(
          shell,
          ["-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_DIALOG],
          signal,
        );
        return outputPath(result.stdout);
      } catch (error) {
        if (signal.aborted) throw error;
        if (!isMissingCommand(error)) throw error;
      }
    }
    throw new Error(
      "no supported native directory picker found on Windows (powershell.exe or pwsh is required)",
    );
  }

  if (platform === "linux") {
    try {
      const result = await run(
        "zenity",
        ["--file-selection", "--directory", `--title=${DIALOG_TITLE}`],
        signal,
      );
      return outputPath(result.stdout);
    } catch (error) {
      if (signal.aborted) throw error;
      const code = errorCode(error);
      // zenity uses exit code 1 for "cancel"; missing zenity is ENOENT.
      if (code === 1) return null;
      if (!isMissingCommand(error)) throw error;
    }
    try {
      const result = await run(
        "kdialog",
        ["--getexistingdirectory", ".", "--title", DIALOG_TITLE],
        signal,
      );
      return outputPath(result.stdout);
    } catch (error) {
      if (signal.aborted) throw error;
      const code = errorCode(error);
      if (code === 1) return null;
      if (isMissingCommand(error)) {
        throw new Error(
          "no supported native directory picker found on Linux (install zenity or kdialog)",
        );
      }
      throw error;
    }
  }

  throw new Error(`native directory picker is unsupported on ${platform}`);
}
