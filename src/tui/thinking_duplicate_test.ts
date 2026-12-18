// Regression test: an active thinking block must render its text exactly once.
// ThinkDelta was previously written both into the transcript-store streaming
// row and into the activity timeline, producing two identical lines.

import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "../compat/assert.ts";
import { runtime } from "../platform/runtime.ts";
import { App } from "./app.tsx";
import { AppController } from "./app_controller.ts";
import {
  EVENT_THINK_DELTA,
  EVENT_TURN_END,
  EVENT_TURN_START,
} from "../agent/events.ts";
import React from "react";
import { render } from "ink";

import { Translator } from "./i18n.ts";
import { displayWidth } from "./formatters.ts";
import { stripANSI } from "./renderutil.ts";
import { TUISession } from "./tui_session.ts";
import { createFakeTUIService } from "./service.ts";
import { test } from "#testing";

function makeController(): AppController {
  const translator = new Translator("en");
  return new AppController(translator, {
    onMessage: () => {},
    scheduleRender: () => {},
    deliverQuestion: () => {},
  });
}

function capture(controller: AppController, width = 100): string {
  const frames: string[] = [];
  const stdout = {
    columns: width,
    rows: 40,
    write: (s: string) => {
      frames.push(s);
      return true;
    },
    on: () => {},
    off: () => {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
  const instance = render(React.createElement(App, { controller, width }), {
    stdout,
  });
  instance.unmount();
  return frames.join("\n");
}

test("active think block appears once, not twice", () => {
  const c = makeController();
  c.handleAgentEvent({ type: EVENT_TURN_START });
  c.handleAgentEvent({
    type: EVENT_THINK_DELTA,
    thinkDelta: "let me reason about this carefully",
  } as unknown as Parameters<AppController["handleAgentEvent"]>[0]);

  const frame = capture(c);
  const occurrences =
    frame.split("let me reason about this carefully").length - 1;
  assertEquals(occurrences, 1, `rendered ${occurrences} times:\n${frame}`);
});

test("multiple think deltas accumulate into one line", () => {
  const c = makeController();
  c.handleAgentEvent({ type: EVENT_TURN_START });
  const ev = (delta: string) =>
    ({ type: EVENT_THINK_DELTA, thinkDelta: delta }) as unknown as Parameters<
      AppController["handleAgentEvent"]
    >[0];
  c.handleAgentEvent(ev("part one "));
  c.handleAgentEvent(ev("part two"));

  const frame = capture(c);
  assertEquals(frame.includes("part one part two"), true);
  assertEquals(frame.split("part one").length - 1, 1);
});

test("compact thinking row never exceeds the terminal width", () => {
  const width = 60;
  const translator = new Translator("zh");
  const controller = new AppController(translator, {
    onMessage: () => {},
    scheduleRender: () => {},
    deliverQuestion: () => {},
  });
  controller.handleAgentEvent({ type: EVENT_TURN_START });
  controller.handleAgentEvent({
    type: EVENT_THINK_DELTA,
    thinkDelta: "思考“——…”.repeat(20)".repeat(20),
  } as unknown as Parameters<AppController["handleAgentEvent"]>[0]);

  const frame = capture(controller, width);
  const line = frame
    .split("\n")
    .map((entry) => stripANSI(entry))
    .find((entry) => entry.includes("思考"));
  assertEquals(line !== undefined, true, frame);
  // Conservative width counts CJK-ambiguous punctuation as wide, matching a
  // CJK terminal. Exceeding the offered width makes Ink erase one line too
  // few and leaves a copy of the live row behind on every repaint.
  const cells = displayWidth(line ?? "", true);
  assertEquals(
    cells <= width - 3,
    true,
    `line is ${cells} cells wide: ${line}`,
  );
});

test("thinking preview collapses embedded newlines onto one line", () => {
  const c = makeController();
  c.handleAgentEvent({ type: EVENT_TURN_START });
  c.handleAgentEvent({
    type: EVENT_THINK_DELTA,
    thinkDelta: "first line\nsecond line\tthird",
  } as unknown as Parameters<AppController["handleAgentEvent"]>[0]);

  const frame = capture(c);
  const line = stripANSI(
    frame.split("\n").find((entry) => entry.includes("Thinking")) ?? "",
  );
  assertEquals(line.includes("first line second line third"), true, frame);
  assertEquals(line.includes("first line\nsecond line"), false);
});

test("committed thinking row is collapsed to one line by default", () => {
  const c = makeController();
  c.handleAgentEvent({ type: EVENT_TURN_START });
  c.handleAgentEvent({
    type: EVENT_THINK_DELTA,
    thinkDelta: "first line\nsecond line\nthird line",
  } as unknown as Parameters<AppController["handleAgentEvent"]>[0]);
  c.handleAgentEvent({ type: EVENT_TURN_END } as unknown as Parameters<
    AppController["handleAgentEvent"]
  >[0]);

  const frame = capture(c, 80);
  const plain = stripANSI(frame);
  const thinkRow = plain.split("\n").find((line) => line.includes("[think]"));
  assert(thinkRow !== undefined, frame);
  // The committed row is a single preview line with a hidden-line count, not
  // the full multi-line reasoning dump.
  assertStringIncludes(thinkRow, "first line");
  assertStringIncludes(thinkRow, "2 more lines");
  assertEquals(
    plain.split("\n").filter((line) => line.includes("[think]")).length,
    1,
    frame,
  );
  assertEquals(plain.includes("first line\nsecond line"), false, frame);
});

test("full thinking stays available in the scrollable Ctrl+O modal", () => {
  const tr = new Translator("en");
  const controller = new AppController(tr, {
    onMessage: () => {},
    scheduleRender: () => {},
  });
  const ev = (extra: Record<string, unknown>) =>
    extra as unknown as Parameters<AppController["handleAgentEvent"]>[0];
  controller.handleAgentEvent(ev({ type: EVENT_TURN_START }));
  controller.handleAgentEvent(
    ev({
      type: EVENT_THINK_DELTA,
      thinkDelta: "full first line\nfull second line",
    }),
  );
  controller.handleAgentEvent(ev({ type: EVENT_TURN_END }));

  const session = new TUISession(
    {
      provider: "openai",
      model: "",
      mode: "yolo",
      thinking: "",
      workDir: runtime.cwd(),
      version: "test",
    },
    createFakeTUIService(),
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (session as any).controller = controller;
  session.openToolModal();

  const view = stripANSI(session.toolModalView());
  assertStringIncludes(view, "full first line");
  assertStringIncludes(view, "full second line");
  // The modal is scrollable; a scroll operation keeps a valid window.
  session.scrollToolModal(1);
  assert(session.toolModalView().length > 0);
});
