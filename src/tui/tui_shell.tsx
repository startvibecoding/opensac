// Interactive TUI shell: renders the transcript/editor/panels and translates
// raw terminal input into editor edits and app actions.
//
// The shell is a projection: it owns no session, agent, tool, or persistence
// state. Keyboard handling goes through `splitInputChunk` (ours, so Backspace
// and Delete stay distinct — Ink's `useInput` collapses both onto the DEL
// byte) and forwards key events to {@link InputState}; results are dispatched
// to the session.

import { runtime } from "../platform/runtime.ts";
import React, { useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Box, Text, useApp, useStdin } from "ink";
import { App } from "./app.tsx";
import type { AppController } from "./app_controller.ts";
import type { TUISession } from "./tui_session.ts";
import type { InputState } from "./input_state.ts";
import {
  coalesceSplitPaste,
  type KeyEvent,
  queuedInputNeedsPasteWindow,
  splitInputChunk,
  SPLIT_PASTE_BURST_GAP_MS,
} from "./keys.ts";
import { formatCachePercent, formatTokens } from "./formatters.ts";
import { formatTokenSpeed } from "./token_speed.ts";
import { SPINNER_INTERVAL_MS, spinnerFrame } from "./spinner.ts";

export interface TuiShellProps {
  session: TUISession;
  controller: AppController;
  /** Forces a rerender after store mutations from outside React. */
  version: number;
  width: number;
  /**
   * Externally driven spinner frame. When supplied, the shell's host owns the
   * single repaint clock for streaming updates and this component does not
   * schedule its own animation timer (two clocks made the managed region —
   * including the input box — flash between frames).
   */
  spin?: number;
  onSubmit: (text: string) => void;
  onExit: () => void;
}

/** Normal input batching window (~60fps). */
const INPUT_IDLE_MS = 16;
/** Extended idle window held only while queued events look like a split paste. */
const SPLIT_PASTE_IDLE_MS = 120;

interface TimedKeyEvent {
  event: KeyEvent;
  arrived: number;
}

export function TuiShell({
  session,
  controller,
  version,
  width,
  spin,
  onSubmit,
  onExit,
}: TuiShellProps): ReactElement {
  const { exit } = useApp();
  const { setRawMode, internal_eventEmitter } = useStdin();
  const input: InputState = session.input;
  const [, forceRender] = useState(0);
  // Rotating-dots spinner tick; the host normally owns this clock. The local
  // state is the standalone fallback for tests and embedders that mount the
  // shell without a host refresh loop.
  const [localSpin, setLocalSpin] = useState(0);
  const externalSpin = spin !== undefined;
  const frame = spin ?? localSpin;

  const queueRef = useRef<TimedKeyEvent[]>([]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduledTargetRef = useRef(0);
  const lastInputEventAtRef = useRef(0);
  const lastTickLateRef = useRef(0);
  const handlersRef = useRef({ session, controller, exit, onExit, onSubmit });

  handlersRef.current = { session, controller, exit, onExit, onSubmit };

  // Standalone fallback: advance the spinner while a run is active only when
  // the host is not already driving the frame. A host-driven shell keeps one
  // repaint clock for the spinner and streamed store mutations, avoiding the
  // interleaved erase/repaint frames that flickered the input area.
  useEffect(() => {
    if (externalSpin || !session.busy) return;
    const id = setInterval(
      () => setLocalSpin((n) => n + 1),
      SPINNER_INTERVAL_MS,
    );
    return () => clearInterval(id);
  }, [session.busy, externalSpin]);

  useEffect(() => {
    const onSignal = () => {
      const current = handlersRef.current;
      if (current.session.busy) {
        current.session.cancelRun();
      } else {
        current.exit();
        current.onExit();
      }
    };
    // `runtime.addSignalListener("SIGINT")` throws on Windows, where the shim has
    // no POSIX signal delivery to hook. In raw mode Ctrl+C arrives as the bare
    // 0x03 byte on stdin instead (Ink's own exit-on-Ctrl+C watch for the same
    // byte), so parse the emitted chunks and run the same handler. Signal
    // listening stays the primary path everywhere that supports it.
    let listening = false;
    try {
      runtime.addSignalListener("SIGINT", onSignal);
      listening = true;
    } catch {
      // Signal listeners are unsupported on this host (e.g. Windows).
    }
    const decoder = new TextDecoder();
    const onInputChunk = (chunk: unknown): void => {
      const text =
        chunk instanceof Uint8Array
          ? decoder.decode(chunk)
          : String(chunk ?? "");
      if (text === "\x03") onSignal();
    };
    const emitter = internal_eventEmitter;
    if (!listening && emitter !== undefined) {
      emitter.on("input", onInputChunk);
    }
    return () => {
      if (listening) runtime.removeSignalListener("SIGINT", onSignal);
      emitter?.off("input", onInputChunk);
    };
  }, [internal_eventEmitter]);

  useEffect(() => {
    setRawMode(true);
    return () => setRawMode(false);
  }, [setRawMode]);

  useEffect(() => {
    const cancelTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
    const isCompleteMultilinePaste = (item: TimedKeyEvent): boolean =>
      item.event.type === "text" &&
      item.event.paste &&
      /[\r\n]/.test(item.event.text);
    const flush = () => {
      cancelTimer();
      const batch = queueRef.current;
      queueRef.current = [];
      if (batch.length === 0) return;
      const events = batch.map((item) => item.event);
      const arrived = batch.map((item) => item.arrived);
      // A stalled update loop distorts arrival timestamps, so this batch can
      // no longer be told apart from a paste burst. Submit instead of folding.
      const timingReliable =
        lastTickLateRef.current <= SPLIT_PASTE_BURST_GAP_MS;
      lastTickLateRef.current = 0;
      const current = handlersRef.current;
      // A complete bracketed paste is whole on its own; never merge it with
      // keys that follow in the same batch (for example a quick Enter).
      const completePaste = batch.some(isCompleteMultilinePaste);
      if (timingReliable && !completePaste) {
        const coalesced = coalesceSplitPaste(events, arrived);
        if (coalesced !== null) {
          current.session.input.insertPaste(coalesced);
          forceRender((n) => n + 1);
          return;
        }
      }
      for (const ev of events) {
        processEvent(ev, current.session, current.controller, current);
      }
      forceRender((n) => n + 1);
    };
    const schedule = () => {
      cancelTimer();
      const queue = queueRef.current;
      if (queue.length === 0) return;
      const events = queue.map((item) => item.event);
      const arrived = queue.map((item) => item.arrived);
      const delay = queuedInputNeedsPasteWindow(events, arrived)
        ? SPLIT_PASTE_IDLE_MS
        : INPUT_IDLE_MS;
      const target = queue[queue.length - 1].arrived + delay;
      scheduledTargetRef.current = target;
      timerRef.current = setTimeout(
        () => {
          timerRef.current = null;
          const late = Date.now() - scheduledTargetRef.current;
          if (late > lastTickLateRef.current) {
            lastTickLateRef.current = late;
          }
          flush();
        },
        Math.max(0, target - Date.now()),
      );
    };
    const enqueue = (event: KeyEvent, arrived: number) => {
      queueRef.current.push({ event, arrived });
      lastInputEventAtRef.current = arrived;
      schedule();
    };
    const onInput = (chunk: string) => {
      const events = splitInputChunk(chunk);
      if (events.length === 0) return;
      for (const ev of events) {
        const now = Date.now();
        if (ev.type === "text" || ev.name === "newline") {
          enqueue(ev, now);
          continue;
        }
        if (ev.type === "key" && ev.name === "enter") {
          const lastEventAt = lastInputEventAtRef.current;
          // Defer Enter only while it still belongs to the same machine-speed
          // burst (a real split paste). A human Enter submits immediately so
          // the keys that follow cannot be swallowed as a pasted newline.
          const deferEnter =
            !handlersRef.current.session.input.suggestionsVisible &&
            (queueRef.current.length > 0 ||
              (lastEventAt !== 0 &&
                now - lastEventAt <= SPLIT_PASTE_BURST_GAP_MS));
          if (deferEnter) {
            enqueue(ev, now);
            continue;
          }
          flush();
          processEvent(
            ev,
            handlersRef.current.session,
            handlersRef.current.controller,
            handlersRef.current,
          );
          forceRender((n) => n + 1);
          continue;
        }
        // Special keys apply immediately; flush pending text first so their
        // relative order is preserved (type, then Backspace/arrow).
        flush();
        processEvent(
          ev,
          handlersRef.current.session,
          handlersRef.current.controller,
          handlersRef.current,
        );
        forceRender((n) => n + 1);
      }
    };
    internal_eventEmitter.on("input", onInput);
    return () => {
      internal_eventEmitter.off("input", onInput);
      cancelTimer();
    };
  }, [internal_eventEmitter]);

  // Include `version` so React re-renders when the store changes externally.
  void version;
  const overlayOpen =
    session.toolModalOpen ||
    session.planModalOpen ||
    session.esmPanelOpen ||
    session.skillHubPanelOpen ||
    session.skillMgrPanelOpen ||
    session.mcpMgrPanelOpen ||
    session.pluginMgrPanelOpen ||
    session.dialogOpen;
  // A framed panel owns the managed region and the keyboard. Animation is
  // frozen while one is open: the host repaint clock still batches streamed
  // content updates, but an unchanged modal frame produces identical output
  // and Ink skips the erase/rewrite instead of flashing the whole panel every
  // spinner tick.
  const spinFrame = spinnerFrame(overlayOpen ? 0 : frame);

  return (
    <Box flexDirection="column">
      {
        React.createElement(App, {
          controller,
          header: session.header,
          width,
          compactMode: session.compactMode,
          overlayOpen,
        }) as ReactElement
      }
      {session.toolModalOpen && (
        <Panel text={session.toolModalView(spinFrame)} />
      )}
      {session.planModalOpen && <Panel text={session.planModalView()} />}
      {session.esmPanelOpen && <Panel text={session.esmPanelView()} />}
      {session.skillHubPanelOpen && (
        <Panel text={session.skillHubPanelView()} />
      )}
      {session.skillMgrPanelOpen && (
        <Panel text={session.skillMgrPanelView()} />
      )}
      {session.mcpMgrPanelOpen && <Panel text={session.mcpMgrPanelView()} />}
      {session.pluginMgrPanelOpen && (
        <Panel text={session.pluginMgrPanelView()} />
      )}
      {session.dialogOpen && <Panel text={session.dialogView(width)} />}
      {!overlayOpen && <Text>{input.editor.view()}</Text>}
      {!overlayOpen && input.suggest.visible && (
        <Text>{input.suggest.view()}</Text>
      )}
      {!overlayOpen && controller.reviewingApprovals.length > 0 && (
        <Text color="yellow">
          {session.translator.text(
            "approval.reviewing",
            controller.reviewingApprovals[0].toolName,
          )}
        </Text>
      )}
      <Text dimColor>
        {session.busy
          ? overlayOpen
            ? session.translator.text("shell.busy")
            : `${spinnerFrame(frame)} ${session.translator.text("shell.busy")}${tokenSpeedSuffix(
                controller,
              )}`
          : session.translator.text("shell.hint")}
      </Text>
      <Text dimColor>
        {`${session.header.providerName}/${session.header.modelName} · mode: ${session.mode}${
          session.sessionTitle === undefined || session.sessionTitle === ""
            ? ""
            : ` · ${session.sessionTitle}`
        }${statusSuffix(controller)}`}
      </Text>
    </Box>
  );
}

/**
 * A framed panel string (tool modal, plan modal, ESM panel, dialog).
 *
 * The panels render as one pre-framed block, and every panel byte comes from
 * the session's cached content. Memoizing on the string keeps an unchanged
 * frame out of Ink's layout and output diff entirely, which matters while the
 * spinner tick re-renders the whole shell.
 */
const Panel = React.memo(function Panel({
  text,
}: {
  text: string;
}): ReactElement {
  return (
    <Box flexDirection="column">
      <Text>{text}</Text>
    </Box>
  );
});

/**
 * Footer status suffix: context usage and cache hit line (mothx builtin footer
 * right column). Empty until the first turn reports provider usage.
 */
function statusSuffix(controller: AppController): string {
  const usage = controller.contextUsage;
  if (usage === undefined) return "";
  const parts: string[] = [];
  if (usage.contextWindow > 0) {
    parts.push(
      usage.percent !== undefined
        ? `${usage.percent.toFixed(1)}%/${formatTokens(usage.contextWindow)}`
        : `?/${formatTokens(usage.contextWindow)}`,
    );
  }
  const cache = formatCachePercent({
    totalInputTokens: usage.totalTokens,
    totalCacheRead: usage.cacheRead,
    totalCacheWrite: usage.cacheWrite,
  });
  if (cache !== "") parts.push(cache);
  return parts.length > 0 ? ` · ${parts.join(" | ")}` : "";
}

/**
 * Live output-speed suffix for the busy line. Recomputed on the spinner tick,
 * so the number tracks the last couple of seconds of streamed output.
 */
function tokenSpeedSuffix(controller: AppController): string {
  const speed = formatTokenSpeed(controller.tokenSpeed);
  return speed === "" ? "" : ` · ${speed}`;
}

interface ShellHandlers {
  session: TUISession;
  controller: AppController;
  exit: () => void;
  onExit: () => void;
  onSubmit: (text: string) => void;
}

/** Applies one parsed key event to the session. */
function processEvent(
  ev: KeyEvent,
  session: TUISession,
  controller: AppController,
  h: ShellHandlers,
): void {
  // An open dialog owns the keyboard first.
  if (session.dialogOpen) {
    session.handleDialogKey(ev);
    return;
  }
  // The framed /skillhub popup owns the keyboard the same way.
  if (session.skillHubPanelOpen) {
    session.handleSkillHubKey(ev);
    return;
  }
  // The framed /skillmgr popup owns the keyboard the same way.
  if (session.skillMgrPanelOpen) {
    session.handleSkillMgrKey(ev);
    return;
  }
  // The framed /mcpmgr popup owns the keyboard the same way.
  if (session.mcpMgrPanelOpen) {
    session.handleMcpMgrKey(ev);
    return;
  }
  // The framed /plugin manager popup owns the keyboard the same way.
  if (session.pluginMgrPanelOpen) {
    session.handlePluginMgrKey(ev);
    return;
  }
  // Approval panel: y/n plus Enter/Escape.
  if (controller.shownApproval) {
    if (ev.type === "text") {
      const t = ev.text.trim().toLowerCase();
      if (t === "y" || t === "1") session.answerApproval(true);
      else if (t === "n" || t === "0") session.answerApproval(false);
    } else if (ev.name === "enter") {
      session.answerApproval(true);
    } else if (ev.name === "escape") {
      session.cancelRun();
    }
    return;
  }
  // Question panel: numbered options or free text.
  if (controller.shownQuestion) {
    const options = controller.shownQuestion.options ?? [];
    if (ev.type === "text") {
      const idx = Number.parseInt(ev.text.trim(), 10);
      if (!Number.isNaN(idx) && idx >= 1 && idx <= options.length) {
        session.answerQuestion(options[idx - 1]);
      } else {
        session.answerQuestion(ev.text);
      }
    } else if (ev.name === "enter") {
      session.answerQuestion("");
    } else if (ev.name === "escape") {
      session.cancelRun();
    }
    return;
  }
  // Modal overlays consume their navigation keys first. Text keys that are not
  // modal shortcuts are dropped too: an open panel hides the editor and owns
  // the keyboard, so stray typing must not mutate an invisible draft.
  if (session.toolModalOpen) {
    if (handleToolModalKey(ev, session)) return;
    if (ev.type === "text") return;
  }
  if (session.planModalOpen) {
    if (handlePlanModalKey(ev, session)) return;
    if (ev.type === "text") return;
  }
  if (session.esmPanelOpen) {
    if (handleESMPanelKey(ev, session)) return;
    if (ev.type === "text") return;
  }

  if (
    ev.type === "key" &&
    ev.name === "f2" &&
    controller.reviewingApprovals.length > 0 &&
    !session.toolModalOpen &&
    !session.planModalOpen &&
    !session.esmPanelOpen
  ) {
    session.takeOverApprovalReview();
    return;
  }

  if (ev.type === "text") {
    if (ev.paste) session.input.insertPaste(ev.text);
    else session.input.insertText(ev.text);
    return;
  }

  const action = session.input.handleKey(ev.name, ev.alt);
  switch (action.kind) {
    case "submit": {
      const value = session.input.takeSubmission();
      if (value === null || session.busy) return;
      h.onSubmit(value);
      return;
    }
    case "escape":
      session.handleEscape();
      return;
    case "cancel-or-exit":
      if (session.busy) session.cancelRun();
      else {
        h.exit();
        h.onExit();
      }
      return;
    case "cycle-mode":
      session.cycleMode();
      return;
    case "tool-details":
      session.openToolModal();
      return;
    case "plan-details":
      session.openPlanModal();
      return;
    case "esm-panel":
      session.openESMPanel();
      return;
    case "compact-toggle":
      session.toggleCompactMode();
      return;
    case "multi-agent-status":
      session.describeMultiAgent();
      return;
    case "paste-image":
      session.previewLastPastedImage();
      return;
    default:
      return;
  }
}

function handleToolModalKey(ev: KeyEvent, session: TUISession): boolean {
  if (ev.type === "text") {
    if (ev.text.trim() === "q") {
      session.closeToolModal();
      return true;
    }
    return false;
  }
  switch (ev.name) {
    case "escape":
    case "ctrl+o":
      session.closeToolModal();
      return true;
    case "up":
      session.scrollToolModal(-1);
      return true;
    case "down":
      session.scrollToolModal(1);
      return true;
    case "left":
      session.switchToolModalTarget(-1);
      return true;
    case "right":
      session.switchToolModalTarget(1);
      return true;
    case "pageup":
      session.scrollToolModal(-session.toolModalPageSize());
      return true;
    case "pagedown":
      session.scrollToolModal(session.toolModalPageSize());
      return true;
    default:
      return false;
  }
}

/** Keys consumed by the Ctrl+T plan modal. */
function handlePlanModalKey(ev: KeyEvent, session: TUISession): boolean {
  if (ev.type === "text") {
    if (ev.text.trim() === "q") {
      session.closePlanModal();
      return true;
    }
    return false;
  }
  switch (ev.name) {
    case "escape":
    case "ctrl+t":
      session.closePlanModal();
      return true;
    case "up":
      session.scrollPlanModal(-1);
      return true;
    case "down":
      session.scrollPlanModal(1);
      return true;
    case "pageup":
      session.scrollPlanModal(-session.planModalPageSize());
      return true;
    case "pagedown":
      session.scrollPlanModal(session.planModalPageSize());
      return true;
    default:
      return false;
  }
}

function handleESMPanelKey(ev: KeyEvent, session: TUISession): boolean {
  if (ev.type === "text") return false;
  switch (ev.name) {
    case "escape":
    case "ctrl+e":
      session.closeESMPanel();
      return true;
    case "up":
      session.scrollESMPanel(-1);
      return true;
    case "down":
      session.scrollESMPanel(1);
      return true;
    case "pageup":
      session.scrollESMPanel(-10);
      return true;
    case "pagedown":
      session.scrollESMPanel(10);
      return true;
    default:
      return false;
  }
}

/** Re-exported for tests that drive the shell without a TTY. */
export { splitInputChunk };
