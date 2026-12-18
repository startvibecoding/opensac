// Focused shell tests: raw stdin → editor/backspace/submit and a split paste.
// Ink input requires a TTY, so the shell is mounted over a fake stdin/stdout.

import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "../compat/assert.ts";
import React from "react";
import { EventEmitter } from "node:events";
import { render } from "ink";
import { TuiShell } from "./tui_shell.tsx";
import { AppController } from "./app_controller.ts";
import { EVENT_TEXT_DELTA, EVENT_TURN_START } from "../agent/events.ts";
import { InputState } from "./input_state.ts";
import { Translator } from "./i18n.ts";
import type { TUISession } from "./tui_session.ts";
import { test } from "#testing";

class FakeStdin extends EventEmitter {
  isTTY = true;
  #chunks: string[] = [];
  setEncoding(): this {
    return this;
  }
  setRawMode(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
  read(): string | null {
    return this.#chunks.shift() ?? null;
  }
  push(data: string): void {
    this.#chunks.push(data);
    this.emit("readable");
  }
}

class FakeStdout {
  columns = 100;
  rows = 40;
  isTTY = true;
  output = "";
  write(s: string | Uint8Array): boolean {
    this.output += typeof s === "string" ? s : new TextDecoder().decode(s);
    return true;
  }
  on(): this {
    return this;
  }
  off(): this {
    return this;
  }
  once(): this {
    return this;
  }
  addListener(): this {
    return this;
  }
  removeListener(): this {
    return this;
  }
  emit(): boolean {
    return false;
  }
  listenerCount(): number {
    return 0;
  }
  setEncoding(): this {
    return this;
  }
  end(): void {}
  hasColors(): boolean {
    return false;
  }
  getColorDepth(): number {
    return 1;
  }
}

interface Harness {
  stdin: FakeStdin;
  input: InputState;
  controller: AppController;
  submitted: string[];
  actions: string[];
  output: () => string;
  unmount: () => void;
}

function mount(busy = false, spin?: number): Harness {
  const translator = new Translator("en");
  const controller = new AppController(translator, {
    onMessage: () => {},
    scheduleRender: () => {},
  });
  const input = new InputState({ width: 98, translator });
  const submitted: string[] = [];
  const actions: string[] = [];
  const session = {
    controller,
    input,
    translator,
    header: { version: "t", providerName: "p", modelName: "m", cwd: "/w" },
    busy,
    mode: "yolo",
    toolModalOpen: false,
    esmPanelOpen: false,
    answerApproval: () => {},
    answerQuestion: () => {},
    cancelRun: () => {},
    takeOverApprovalReview: () => void actions.push("take-over"),
    handleEscape: () => void actions.push("escape"),
    cycleMode: () => void actions.push("cycle-mode"),
    openToolModal: () => void actions.push("tool-details"),
    openESMPanel: () => void actions.push("esm-panel"),
    toggleCompactMode: () => void actions.push("compact-toggle"),
    describeMultiAgent: () => void actions.push("multi-agent-status"),
    previewLastPastedImage: () => void actions.push("paste-image"),
  } as unknown as TUISession;

  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const instance = render(
    React.createElement(TuiShell, {
      session,
      controller,
      version: 0,
      width: 100,
      ...(spin === undefined ? {} : { spin }),
      onSubmit: (t: string) => submitted.push(t),
      onExit: () => {},
    }),
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  return {
    stdin,
    input,
    controller,
    submitted,
    actions,
    output: () => stdout.output,
    unmount: () => instance.unmount(),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test({
  name: "shell types, backspaces, and submits",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const h = mount();
    await sleep(60);
    h.stdin.push("hello");
    await sleep(20);
    assertEquals(h.input.value, "hello");
    h.stdin.push("\x7f");
    await sleep(20);
    assertEquals(h.input.value, "hell");
    h.stdin.push("\r");
    await sleep(60);
    assertEquals(h.submitted, ["hell"]);
    assertEquals(h.input.value, "");
    h.unmount();
  },
});

test({
  name: "shell routes shortcut keys",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const h = mount();
    await sleep(60);
    h.stdin.push("\x0f"); // ctrl+o
    h.stdin.push("\x05"); // ctrl+e
    h.stdin.push("\x07"); // ctrl+g
    await sleep(30);
    assertEquals(h.actions, ["tool-details", "esm-panel", "compact-toggle"]);
    h.stdin.push("\t"); // tab → cycle mode (empty input)
    await sleep(30);
    assert(h.actions.includes("cycle-mode"));
    h.unmount();
  },
});

test({
  name: "shell routes F2 take-over only for a background review and keeps the draft",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const h = mount();
    await sleep(60);
    h.input.insertText("draft");
    // No background review: F2 is not a take-over.
    h.stdin.push("\x1bOQ");
    await sleep(30);
    assertEquals(h.actions, []);
    assertEquals(h.input.value, "draft");

    h.controller.noteApprovalReview({
      requestId: "ap-review",
      sessionId: "session-1",
      runId: "run-1",
      toolName: "bash",
      state: "reviewing",
    });
    h.stdin.push("\x1b[12~");
    await sleep(30);
    assertEquals(h.actions, ["take-over"]);
    assertEquals(h.input.value, "draft");
    h.unmount();
  },
});

test({
  name: "shell folds a bracket-pasted payload",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const h = mount();
    await sleep(60);
    const payload = Array.from({ length: 9 }, (_, i) => `line${i}`).join("\n");
    h.stdin.push(`\x1b[200~${payload}\x1b[201~`);
    await sleep(60);
    assertEquals(h.input.value, "[paste #1 +9 lines]");
    h.stdin.push("\r");
    await sleep(60);
    assertEquals(h.submitted, [payload]);
    h.unmount();
  },
});

test({
  name: "shell coalesces a split multi-line paste across chunks",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const h = mount();
    await sleep(60);
    // A terminal may split one paste at an arbitrary byte boundary; the first
    // chunk ends mid-line and must not be inserted before the rest arrives.
    h.stdin.push("line0");
    await sleep(2);
    h.stdin.push("\nline1\nline2\nline3\nline4\nline5");
    await sleep(180);
    assertEquals(h.input.value, "[paste #1 +6 lines]");
    h.stdin.push("\r");
    await sleep(60);
    assertEquals(h.submitted, ["line0\nline1\nline2\nline3\nline4\nline5"]);
    h.unmount();
  },
});

test({
  name: "shell keeps newlines in a small multi-line paste without submitting",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const h = mount();
    await sleep(60);
    h.stdin.push("first\nsecond");
    await sleep(150);
    assertEquals(h.input.value, "first\nsecond");
    assertEquals(h.submitted, []);
    h.unmount();
  },
});

test({
  name: "shell submits a human Enter and does not swallow following typing",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const h = mount();
    await sleep(60);
    h.stdin.push("hello");
    await sleep(40);
    h.stdin.push("\r");
    h.stdin.push("x");
    await sleep(80);
    assertEquals(h.submitted, ["hello"]);
    assertEquals(h.input.value, "x");
    h.unmount();
  },
});

test({
  name: "ESM panel is exclusive and closes while output continues",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const translator = new Translator("en");
    const controller = new AppController(translator, {
      onMessage: () => {},
      scheduleRender: () => {},
    });
    controller.handleAgentEvent({ type: EVENT_TURN_START });
    controller.handleAgentEvent({
      type: EVENT_TEXT_DELTA,
      textDelta: "LIVE-TRANSCRIPT",
    });
    const input = new InputState({ width: 98, translator });
    const state = { esmOpen: true };
    const session = {
      controller,
      input,
      translator,
      header: { version: "t", providerName: "p", modelName: "m", cwd: "/w" },
      busy: false,
      mode: "yolo",
      toolModalOpen: false,
      planModalOpen: false,
      get esmPanelOpen() {
        return state.esmOpen;
      },
      esmPanelView: () => "ESM-PANEL-CONTENT",
      closeESMPanel: () => {
        state.esmOpen = false;
      },
      answerApproval: () => {},
      answerQuestion: () => {},
      cancelRun: () => {},
    } as unknown as TUISession;

    const stdin = new FakeStdin();
    const stdout = new FakeStdout();
    const instance = render(
      React.createElement(TuiShell, {
        session,
        controller,
        version: 0,
        width: 100,
        onSubmit: () => {},
        onExit: () => {},
      }),
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    await sleep(40);
    assert(stdout.output.includes("ESM-PANEL-CONTENT"), stdout.output);
    assert(!stdout.output.includes("LIVE-TRANSCRIPT"), stdout.output);

    const closeStart = stdout.output.length;
    stdin.push("\x05"); // ctrl+e
    await sleep(40);
    assertEquals(state.esmOpen, false);
    const closed = stdout.output.slice(closeStart);
    assert(closed.includes("LIVE-TRANSCRIPT"), closed);
    instance.unmount();
  },
});

test({
  name: "busy footer animates the rotating dots spinner",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const h = mount(true);
    await sleep(60);
    assert(/[⠋⠙⠹⠸⠴⠦⠧⠇⠏] working/.test(h.output()), h.output());
    h.unmount();
  },
});

test({
  name: "a host-driven spinner does not start a second animation timer",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const h = mount(true, 0);
    await sleep(280);
    assert(h.output().includes("⠋"), h.output());
    assert(!h.output().includes("⠙"), "the shell must not self-tick");
    h.unmount();
  },
});

test({
  name: "busy footer shows the live output speed once text streams",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const h = mount(true);
    await sleep(60);
    h.controller.handleAgentEvent({ type: EVENT_TURN_START });
    h.controller.handleAgentEvent({
      type: EVENT_TEXT_DELTA,
      textDelta: "streaming output words here ",
    });
    // The meter only states a rate once the stream has run long enough.
    await sleep(700);
    assertStringIncludes(h.output(), "tok/s");
    h.unmount();
  },
});

test({
  name: "open panel freezes animation and hides the editor",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const translator = new Translator("en");
    const controller = new AppController(translator, {
      onMessage: () => {},
      scheduleRender: () => {},
    });
    const input = new InputState({ width: 98, translator });
    input.insertText("SHOULD-NOT-RENDER");
    const session = {
      controller,
      input,
      translator,
      header: { version: "t", providerName: "p", modelName: "m", cwd: "/w" },
      busy: true,
      mode: "yolo",
      toolModalOpen: true,
      planModalOpen: false,
      esmPanelOpen: false,
      skillHubPanelOpen: false,
      skillMgrPanelOpen: false,
      mcpMgrPanelOpen: false,
      pluginMgrPanelOpen: false,
      dialogOpen: false,
      toolModalView: (spinner: string) => `MODAL-${spinner}`,
      answerApproval: () => {},
      answerQuestion: () => {},
      cancelRun: () => {},
    } as unknown as TUISession;
    const stdin = new FakeStdin();
    const stdout = new FakeStdout();
    const props = (spin: number) =>
      React.createElement(TuiShell, {
        session,
        controller,
        version: 0,
        width: 100,
        spin,
        onSubmit: () => {},
        onExit: () => {},
      });
    const instance = render(props(0), {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    await sleep(60);
    assert(stdout.output.includes("MODAL-"), stdout.output);
    assert(
      !stdout.output.includes("SHOULD-NOT-RENDER"),
      "an open framed panel owns the keyboard and hides the editor",
    );
    stdin.push("x");
    await sleep(20);
    assertEquals(
      input.value,
      "SHOULD-NOT-RENDER",
      "typing while a framed panel is open must not mutate the hidden draft",
    );
    const beforeTick = stdout.output.length;
    instance.rerender(props(1));
    await sleep(80);
    assertEquals(
      stdout.output.length,
      beforeTick,
      "a spinner tick with an unchanged modal frame must not rewrite the panel",
    );
    instance.unmount();
  },
});
