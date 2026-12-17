// (v0.1.5).
//
// High-level browser automation operations wrapping the CDP client: navigation,
// interaction, accessibility snapshots, screenshots, cookies, and waits.
//
// Deviations from Go: `context.Context` maps to `AbortSignal`; Go's
// `waitCtx.Err()` timeouts map to `withTimeout` derived signals; `[]byte`
// maps to `Uint8Array`; `encoding/base64` maps to `atob`/`btoa` helpers;
// `log/slog` logging is dropped.

import { CdpClient, CdpError, type CdpMessage } from "./cdp.ts";
import {
  formatRoleLocator,
  lookupExpression,
  parseElementTarget,
  targetNeedsObject,
  validRoleLocatorRole,
  type ElementTarget,
  type SnapshotRef,
} from "./target.ts";
import { extractHostPort, listTargets } from "./chrome.ts";
import {
  type ClickOptions,
  type Cookie,
  DEFAULT_HTML_MAX_BYTES,
  type HTMLOptions,
  type NavigationOptions,
  type ScreenshotOptions,
  type SnapshotOptions,
} from "./protocol.ts";

/** Target represents a browser target (page, background_page, etc.). */
export interface Target {
  id: string;
  title: string;
  url: string;
  type: string;
  webSocketDebuggerUrl: string;
}

interface RuntimeEvalResult {
  result?: { value?: unknown; type?: string };
  exceptionDetails?: {
    text?: string;
    exception?: { description?: string };
  };
}

interface AxValue {
  type?: string;
  value?: unknown;
}

interface AxProperty {
  name: string;
  value: AxValue;
}

interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  description?: AxValue;
  value?: AxValue;
  properties?: AxProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
}

/** interactiveRoles is the single source of truth for interactive AX roles. */
const interactiveRoles = new Set([
  "button",
  "link",
  "textbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "menuitem",
  "switch",
  "tab",
  "slider",
  "spinbutton",
  "searchbox",
]);

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function withTimeout(
  parent: AbortSignal | undefined,
  ms: number,
): { signal: AbortSignal; cancel: () => void; timedOut: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  const onParent = () => controller.abort();
  if (parent) {
    if (parent.aborted) controller.abort();
    else parent.addEventListener("abort", onParent, { once: true });
  }
  return {
    signal: controller.signal,
    cancel: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", onParent);
    },
    timedOut: () => timedOut,
  };
}

function base64Decode(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Browser represents a connected browser instance. */
export class Browser {
  #browserUrl: string;
  #pageCdp: CdpClient | undefined;
  #pageTarget: Target | undefined;
  #processKiller: (() => void) | undefined;
  #snapshotRefs = new Map<number, SnapshotRef>();

  private constructor(browserUrl: string) {
    this.#browserUrl = browserUrl;
  }

  /** Connects to a browser's CDP WebSocket URL and returns a Browser. */
  static async connectToCdp(
    wsUrl: string,
    signal?: AbortSignal,
  ): Promise<Browser> {
    const b = new Browser(wsUrl);
    await b.connectToPage(signal);
    return b;
  }

  async connectToPage(signal?: AbortSignal): Promise<void> {
    const { host, port } = extractHostPort(this.#browserUrl);
    const targets = await listTargets(host, port);
    let pageTarget: Target | undefined;
    for (const t of targets) {
      if (t.type === "page") {
        pageTarget = targetFrom(t);
        break;
      }
    }
    if (!pageTarget) {
      pageTarget = await createTarget(host, port);
    }
    this.#pageTarget = pageTarget;
    this.#pageCdp = await CdpClient.connect(
      pageTarget.webSocketDebuggerUrl,
      signal,
    );
  }

  /** Sets a function that will be called to kill the browser process. */
  setProcessKiller(killer: (() => void) | undefined): void {
    this.#processKiller = killer;
  }

  [Symbol.dispose](): void {
    this.close();
  }

  /** Closes the CDP connection and kills the browser process. */
  close(): void {
    this.#pageCdp?.close();
    this.#pageCdp = undefined;
    if (this.#processKiller) {
      this.#processKiller();
      this.#processKiller = undefined;
    }
  }

  /** Reports whether the CDP connection is alive. */
  isConnected(): boolean {
    return this.#pageCdp !== undefined && this.#pageCdp.isConnected();
  }

  #getClient(): CdpClient {
    if (!this.#pageCdp) throw new Error("browser: not connected");
    return this.#pageCdp;
  }

  async #eval(
    expression: string,
    signal?: AbortSignal,
  ): Promise<RuntimeEvalResult> {
    const msg = await this.#getClient().send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
      signal,
    );
    const result = (msg.result ?? {}) as RuntimeEvalResult;
    if (result.exceptionDetails) {
      let text = result.exceptionDetails.text ?? "";
      if (
        result.exceptionDetails.exception &&
        result.exceptionDetails.exception.description
      ) {
        text = result.exceptionDetails.exception.description;
      }
      throw new Error(`runtime exception: ${text}`);
    }
    return result;
  }

  /** Navigates the browser to a URL. */
  async navigate(
    url: string,
    opts?: NavigationOptions,
    signal?: AbortSignal,
  ): Promise<void> {
    this.#clearSnapshotRefs();
    const client = this.#getClient();
    await client.send("Page.enable", undefined, signal);
    const eventName =
      opts?.waitUntil === "load"
        ? "load"
        : opts?.waitUntil === "domcontentloaded"
          ? "DOMContentLoaded"
          : opts?.waitUntil === "networkidle"
            ? "networkIdle"
            : "";
    if (eventName !== "") {
      const wait = withTimeout(signal, opts?.timeout || 30000);
      try {
        await client.send(
          "Page.setLifecycleEventsEnabled",
          { enabled: true },
          wait.signal,
        );
      } finally {
        wait.cancel();
      }
    }
    const msg = await client.send("Page.navigate", { url }, signal);
    const result = (msg.result ?? {}) as {
      errorText?: string;
      frameId?: string;
      loaderId?: string;
    };
    if (result.errorText) throw new Error(`navigate: ${result.errorText}`);
    if (eventName !== "" && result.loaderId) {
      const wait = withTimeout(signal, opts?.timeout || 30000);
      try {
        await this.#waitForEvent(
          "Page.lifecycleEvent",
          wait.signal,
          () => false,
          (params) => {
            const event = params as {
              name?: string;
              frameId?: string;
              loaderId?: string;
            };
            return (
              event.name === eventName &&
              event.frameId === result.frameId &&
              event.loaderId === result.loaderId
            );
          },
        );
      } catch (err) {
        if (wait.timedOut())
          throw new Error(`navigate: timeout waiting for ${opts?.waitUntil}`);
        throw err;
      } finally {
        wait.cancel();
      }
    }
  }

  async waitForLoad(
    state: string,
    timeout: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const client = this.#getClient();
    const ms = timeout === 0 ? 30000 : timeout;
    const { signal: waitSignal, cancel, timedOut } = withTimeout(signal, ms);
    try {
      switch (state) {
        case "load":
          await client.send("Page.enable", undefined, waitSignal);
          await this.#waitForEvent("Page.loadEventFired", waitSignal, timedOut);
          return;
        case "domcontentloaded":
          await client.send("Page.enable", undefined, waitSignal);
          await this.#waitForEvent(
            "Page.domContentEventFired",
            waitSignal,
            timedOut,
          );
          return;
        case "networkidle":
          await this.waitForNetworkIdle(ms, waitSignal, timedOut);
          return;
        default:
          return;
      }
    } finally {
      cancel();
    }
  }

  async #waitForEvent(
    method: string,
    signal: AbortSignal,
    timedOut: () => boolean,
    matches?: (params: unknown) => boolean,
  ): Promise<void> {
    const client = this.#getClient();
    for (;;) {
      const evt = await client.nextEvent(signal);
      if (evt === null) throw new Error("cdp: connection closed");
      if (evt.method === method && (!matches || matches(evt.params))) return;
      if (timedOut()) {
        throw new Error(`waitForLoad: timeout waiting for ${method}`);
      }
    }
  }

  async waitForNetworkIdle(
    _timeout: number,
    signal?: AbortSignal,
    timedOut?: () => boolean,
  ): Promise<void> {
    const client = this.#getClient();
    await client.send("Network.enable", undefined, signal);
    let pending = 0;
    let lastActivity = Date.now();
    for (;;) {
      if (timedOut?.() || (signal?.aborted ?? false)) {
        if (timedOut?.()) {
          throw new Error("waitForNetworkIdle: timeout");
        }
        throw new DOMException("Aborted", "AbortError");
      }
      const remaining = 500 - (Date.now() - lastActivity);
      if (pending === 0 && remaining <= 0) return;
      const evt = await client.nextEvent(signal);
      if (evt === null) throw new Error("cdp: connection closed");
      switch (evt.method) {
        case "Network.requestWillBeSent":
          pending++;
          lastActivity = Date.now();
          break;
        case "Network.loadingFinished":
        case "Network.loadingFailed":
          pending = Math.max(0, pending - 1);
          lastActivity = Date.now();
          break;
      }
    }
  }

  async reload(signal?: AbortSignal): Promise<void> {
    this.#clearSnapshotRefs();
    await this.#getClient().send("Page.reload", undefined, signal);
  }

  async goBack(signal?: AbortSignal): Promise<void> {
    await this.#navigateHistory(-1, signal);
  }

  async goForward(signal?: AbortSignal): Promise<void> {
    await this.#navigateHistory(1, signal);
  }

  async #navigateHistory(offset: number, signal?: AbortSignal): Promise<void> {
    const client = this.#getClient();
    const msg = await client.send(
      "Page.getNavigationHistory",
      undefined,
      signal,
    );
    const history = (msg.result ?? {}) as {
      currentIndex?: number;
      entries?: Array<{ id: number }>;
    };
    const entries = history.entries ?? [];
    const index = (history.currentIndex ?? 0) + offset;
    if (index < 0 || index >= entries.length) {
      throw new Error("no history entry in requested direction");
    }
    this.#clearSnapshotRefs();
    await client.send(
      "Page.navigateToHistoryEntry",
      { entryId: entries[index].id },
      signal,
    );
  }

  async getUrl(signal?: AbortSignal): Promise<string> {
    return resultString(await this.#eval("window.location.href", signal));
  }

  async getTitle(signal?: AbortSignal): Promise<string> {
    return resultString(await this.#eval("document.title", signal));
  }

  async click(
    selector: string,
    opts?: ClickOptions,
    signal?: AbortSignal,
  ): Promise<void> {
    const [x, y] = await this.resolveElementCenter(selector, signal);
    await this.clickAt(x, y, opts, signal);
  }

  async clickAt(
    x: number,
    y: number,
    opts?: ClickOptions,
    signal?: AbortSignal,
  ): Promise<void> {
    const button = opts?.button || "left";
    const clickCount =
      opts?.clickCount && opts.clickCount > 0 ? opts.clickCount : 1;
    const client = this.#getClient();
    await client.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x, y, button, clickCount },
      signal,
    );
    if (opts?.delay && opts.delay > 0) await delay(opts.delay, signal);
    await client.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x, y, button, clickCount },
      signal,
    );
  }

  async doubleClick(selector: string, signal?: AbortSignal): Promise<void> {
    const [x, y] = await this.resolveElementCenter(selector, signal);
    await this.doubleClickAt(x, y, signal);
  }

  async doubleClickAt(
    x: number,
    y: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.clickAt(x, y, { clickCount: 2 }, signal);
  }

  async fill(
    selector: string,
    value: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#executeOnTarget(
      parseElementTarget(selector),
      "this.focus(); return true;",
      signal,
    );
    const client = this.#getClient();
    await client.send(
      "Input.dispatchKeyEvent",
      { type: "keyDown", key: "a", code: "KeyA", commands: ["selectAll"] },
      signal,
    );
    await client.send("Input.insertText", { text: value }, signal);
  }

  async type(
    selector: string,
    text: string,
    delayMs = 50,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#executeOnTarget(
      parseElementTarget(selector),
      "this.focus(); return true;",
      signal,
    );
    const client = this.#getClient();
    const wait = delayMs === 0 ? 50 : delayMs;
    for (const ch of Array.from(text)) {
      await client.send(
        "Input.dispatchKeyEvent",
        { type: "keyDown", text: ch },
        signal,
      );
      await client.send(
        "Input.dispatchKeyEvent",
        { type: "keyUp", text: ch },
        signal,
      );
      if (wait > 0) await delay(wait, signal);
    }
  }

  async press(key: string, signal?: AbortSignal): Promise<void> {
    const client = this.#getClient();
    await client.send(
      "Input.dispatchKeyEvent",
      { type: "keyDown", key },
      signal,
    );
    await client.send("Input.dispatchKeyEvent", { type: "keyUp", key }, signal);
  }

  async hover(selector: string, signal?: AbortSignal): Promise<void> {
    const [x, y] = await this.resolveElementCenter(selector, signal);
    await this.moveMouse(x, y, signal);
  }

  async moveMouse(x: number, y: number, signal?: AbortSignal): Promise<void> {
    await this.#getClient().send(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x, y },
      signal,
    );
  }

  async drag(
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    steps: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const n = steps < 1 ? 1 : steps;
    const client = this.#getClient();
    await client.send(
      "Input.dispatchMouseEvent",
      {
        type: "mousePressed",
        x: startX,
        y: startY,
        button: "left",
        clickCount: 1,
      },
      signal,
    );
    for (let i = 1; i <= n; i++) {
      const progress = i / n;
      await client.send(
        "Input.dispatchMouseEvent",
        {
          type: "mouseMoved",
          x: startX + (endX - startX) * progress,
          y: startY + (endY - startY) * progress,
          button: "left",
          buttons: 1,
        },
        signal,
      );
    }
    await client.send(
      "Input.dispatchMouseEvent",
      {
        type: "mouseReleased",
        x: endX,
        y: endY,
        button: "left",
        clickCount: 1,
      },
      signal,
    );
  }

  async scroll(
    deltaX: number,
    deltaY: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.scrollAt(0, 0, deltaX, deltaY, signal);
  }

  async scrollAt(
    x: number,
    y: number,
    deltaX: number,
    deltaY: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#getClient().send(
      "Input.dispatchMouseEvent",
      { type: "mouseWheel", x, y, deltaX, deltaY },
      signal,
    );
  }

  async focus(selector: string, signal?: AbortSignal): Promise<void> {
    await this.#executeOnTarget(
      parseElementTarget(selector),
      "this.focus(); return true;",
      signal,
    );
  }

  async check(selector: string, signal?: AbortSignal): Promise<void> {
    await this.#executeOnTarget(
      parseElementTarget(selector),
      "if (!this.checked) this.click(); return true;",
      signal,
    );
  }

  async uncheck(selector: string, signal?: AbortSignal): Promise<void> {
    await this.#executeOnTarget(
      parseElementTarget(selector),
      "if (this.checked) this.click(); return true;",
      signal,
    );
  }

  async select(
    selector: string,
    value: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#executeOnTarget(
      parseElementTarget(selector),
      `this.value = ${JSON.stringify(value)}; this.dispatchEvent(new Event('change', { bubbles: true })); return true;`,
      signal,
    );
  }

  async evalJs(expression: string, signal?: AbortSignal): Promise<unknown> {
    const result = await this.#eval(expression, signal);
    return result.result?.value ?? null;
  }

  async getText(selector: string, signal?: AbortSignal): Promise<string> {
    const result = await this.#executeOnTarget(
      parseElementTarget(selector),
      "return this.innerText || this.textContent || '';",
      signal,
    );
    return resultString(result);
  }

  async getHtml(selector: string, signal?: AbortSignal): Promise<string> {
    return await this.getHtmlWithOptions(selector, undefined, signal);
  }

  async getHtmlWithOptions(
    selector: string,
    opts?: HTMLOptions,
    signal?: AbortSignal,
  ): Promise<string> {
    const result =
      selector === ""
        ? await this.#eval("document.documentElement.outerHTML", signal)
        : await this.#executeOnTarget(
            parseElementTarget(selector),
            "return this.outerHTML;",
            signal,
          );
    return truncateHtml(resultString(result), opts);
  }

  async getValue(selector: string, signal?: AbortSignal): Promise<string> {
    const result = await this.#executeOnTarget(
      parseElementTarget(selector),
      "return this.value || '';",
      signal,
    );
    return resultString(result);
  }

  async getAttr(
    selector: string,
    attr: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const result = await this.#executeOnTarget(
      parseElementTarget(selector),
      `return this.getAttribute(${JSON.stringify(attr)}) || '';`,
      signal,
    );
    return resultString(result);
  }

  async isVisible(selector: string, signal?: AbortSignal): Promise<boolean> {
    const result = await this.#executeOnTarget(
      parseElementTarget(selector),
      "var rect = this.getBoundingClientRect(); var style = window.getComputedStyle(this); return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';",
      signal,
      true,
    );
    return resultBool(result);
  }

  async isEnabled(selector: string, signal?: AbortSignal): Promise<boolean> {
    const result = await this.#executeOnTarget(
      parseElementTarget(selector),
      "return !this.disabled;",
      signal,
      true,
    );
    return resultBool(result);
  }

  async isChecked(selector: string, signal?: AbortSignal): Promise<boolean> {
    const result = await this.#executeOnTarget(
      parseElementTarget(selector),
      "return !!this.checked;",
      signal,
      true,
    );
    return resultBool(result);
  }

  async screenshot(
    opts?: ScreenshotOptions,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const client = this.#getClient();
    const params: Record<string, unknown> = {};
    if (opts) {
      params.format = opts.format || "png";
      if (opts.quality && opts.quality > 0) params.quality = opts.quality;
      if (opts.fullPage) params.captureBeyondViewport = true;
      if (opts.selector) {
        const [x, y, width, height] = await this.resolveElementPageBox(
          opts.selector,
          signal,
        );
        params.clip = { x, y, width, height, scale: 1 };
      }
      if (
        opts.clipWidth &&
        opts.clipWidth > 0 &&
        opts.clipHeight &&
        opts.clipHeight > 0
      ) {
        params.clip = {
          x: opts.clipX ?? 0,
          y: opts.clipY ?? 0,
          width: opts.clipWidth,
          height: opts.clipHeight,
          scale: 1,
        };
      }
    } else {
      params.format = "png";
    }
    const msg = await client.send("Page.captureScreenshot", params, signal);
    const result = (msg.result ?? {}) as { data?: string };
    return base64Decode(result.data ?? "");
  }

  async snapshot(
    opts?: SnapshotOptions,
    signal?: AbortSignal,
  ): Promise<string> {
    const client = this.#getClient();
    await client.send("DOM.enable", undefined, signal);
    await client.send("Accessibility.enable", undefined, signal);
    const msg = await client.send(
      "Accessibility.getFullAXTree",
      undefined,
      signal,
    );
    let nodes = ((msg.result ?? {}) as { nodes?: AxNode[] }).nodes ?? [];
    if (opts?.selector) {
      const backendNodeId = await this.#resolveBackendNodeId(
        parseElementTarget(opts.selector),
        signal,
      );
      const root = nodes.find(
        (node) => node.backendDOMNodeId === backendNodeId,
      );
      if (!root)
        throw new Error(
          `snapshot selector "${opts.selector}" has no accessibility node`,
        );
      nodes = axSubtree(nodes, root.nodeId);
    }
    const formatted = formatAxTreeWithRefs(nodes, opts);
    this.#snapshotRefs = formatted.refs;
    return formatted.text;
  }

  async resolveElementCenter(
    selector: string,
    signal?: AbortSignal,
  ): Promise<[number, number]> {
    const [x, y, width, height] = await this.resolveElementBox(
      selector,
      signal,
    );
    return [x + width / 2, y + height / 2];
  }

  async resolveElementBox(
    selector: string,
    signal?: AbortSignal,
  ): Promise<[number, number, number, number]> {
    const result = await this.#executeOnTarget(
      parseElementTarget(selector),
      "var rect = this.getBoundingClientRect(); return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };",
      signal,
    );
    const value = (result.result?.value ?? {}) as {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
    };
    const x = value.x ?? 0;
    const y = value.y ?? 0;
    const width = value.width ?? 0;
    const height = value.height ?? 0;
    if (width <= 0 || height <= 0) {
      throw new Error(`element has empty bounding box: ${selector}`);
    }
    return [x, y, width, height];
  }

  /** Resolves a screenshot element box in page (document) coordinates. */
  async resolveElementPageBox(
    selector: string,
    signal?: AbortSignal,
  ): Promise<[number, number, number, number]> {
    const result = await this.#executeOnTarget(
      parseElementTarget(selector),
      "var rect = this.getBoundingClientRect(); return { x: rect.x + window.scrollX, y: rect.y + window.scrollY, width: rect.width, height: rect.height };",
      signal,
    );
    const value = (result.result?.value ?? {}) as {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
    };
    const x = value.x ?? 0;
    const y = value.y ?? 0;
    const width = value.width ?? 0;
    const height = value.height ?? 0;
    if (width <= 0 || height <= 0) {
      throw new Error(`element has empty bounding box: ${selector}`);
    }
    return [x, y, width, height];
  }

  async #resolveBackendNodeId(
    target: ElementTarget,
    signal?: AbortSignal,
  ): Promise<number> {
    if (targetNeedsObject(target))
      return await this.#backendNodeId(target, signal);
    const client = this.#getClient();
    const expression = lookupExpression(target);
    const msg = await client.send(
      "Runtime.evaluate",
      { expression, returnByValue: false },
      signal,
    );
    const objectId = ((msg.result ?? {}) as { result?: { objectId?: string } })
      .result?.objectId;
    if (objectId) {
      try {
        const described = await client.send(
          "DOM.describeNode",
          { objectId },
          signal,
        );
        const node = (described.result ?? {}) as {
          node?: { backendNodeId?: number };
        };
        if (node.node?.backendNodeId) return node.node.backendNodeId;
      } finally {
        await client
          .send("Runtime.releaseObject", { objectId }, signal)
          .catch(() => undefined);
      }
    }
    throw new Error(`snapshot selector "${target.raw}" has no DOM node`);
  }

  async resolveNodeId(selector: string, signal?: AbortSignal): Promise<number> {
    const client = this.#getClient();
    const docMsg = await client.send("DOM.getDocument", undefined, signal);
    const docResult = (docMsg.result ?? {}) as { root?: { nodeId?: number } };
    const nodeMsg = await client.send(
      "DOM.querySelector",
      { nodeId: docResult.root?.nodeId ?? 0, selector },
      signal,
    );
    const nodeResult = (nodeMsg.result ?? {}) as { nodeId?: number };
    const nodeId = nodeResult.nodeId ?? 0;
    if (nodeId === 0) throw new Error(`element not found: ${selector}`);
    return nodeId;
  }

  async setViewport(
    width: number,
    height: number,
    deviceScaleFactor = 1,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#getClient().send(
      "Emulation.setDeviceMetricsOverride",
      { width, height, deviceScaleFactor, mobile: false },
      signal,
    );
  }

  async setGeolocation(
    lat: number,
    lng: number,
    accuracy: number,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#getClient().send(
      "Emulation.setGeolocationOverride",
      { latitude: lat, longitude: lng, accuracy },
      signal,
    );
  }

  async setOffline(offline: boolean, signal?: AbortSignal): Promise<void> {
    await this.#getClient().send(
      "Network.emulateNetworkConditions",
      { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
      signal,
    );
  }

  async setHeaders(
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#getClient().send(
      "Network.setExtraHTTPHeaders",
      { headers },
      signal,
    );
  }

  async getCookies(signal?: AbortSignal): Promise<Cookie[]> {
    const msg = await this.#getClient().send(
      "Network.getCookies",
      undefined,
      signal,
    );
    const result = (msg.result ?? {}) as { cookies?: Cookie[] };
    return result.cookies ?? [];
  }

  async setCookie(cookie: Cookie, signal?: AbortSignal): Promise<void> {
    const params: Record<string, unknown> = {
      name: cookie.name,
      value: cookie.value,
    };
    if (cookie.domain) params.domain = cookie.domain;
    if (cookie.path) params.path = cookie.path;
    if (cookie.expires && cookie.expires > 0) params.expires = cookie.expires;
    if (cookie.httpOnly) params.httpOnly = true;
    if (cookie.secure) params.secure = true;
    if (cookie.sameSite) params.sameSite = cookie.sameSite;
    await this.#getClient().send("Network.setCookie", params, signal);
  }

  async clearCookies(signal?: AbortSignal): Promise<void> {
    await this.#getClient().send(
      "Network.clearBrowserCookies",
      undefined,
      signal,
    );
  }

  async waitMs(ms: number, signal?: AbortSignal): Promise<void> {
    await delay(ms, signal);
  }

  async waitForSelector(
    selector: string,
    timeout = 0,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#poll(
      timeout,
      signal,
      async () =>
        await this.#targetExists(parseElementTarget(selector), signal),
      () => `waitForSelector: timeout waiting for ${selector}`,
    );
  }

  async waitForText(
    text: string,
    timeout = 0,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#poll(
      timeout,
      signal,
      async () => {
        const msg = await this.#getClient().send(
          "Runtime.evaluate",
          { expression: "document.body.innerText", returnByValue: true },
          signal,
        );
        const result = (msg.result ?? {}) as { result?: { value?: string } };
        return (result.result?.value ?? "").includes(text);
      },
      () => `waitForText: timeout waiting for "${text}"`,
    );
  }

  async waitForUrl(
    urlPattern: string,
    timeout = 0,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#poll(
      timeout,
      signal,
      async () => {
        try {
          const current = await this.getUrl(signal);
          return current.includes(urlPattern);
        } catch {
          return false;
        }
      },
      () => `waitForURL: timeout waiting for ${urlPattern}`,
    );
  }

  async #poll(
    timeout: number,
    signal: AbortSignal | undefined,
    check: () => Promise<boolean>,
    timeoutMessage: () => string,
  ): Promise<void> {
    const ms = timeout === 0 ? 30000 : timeout;
    const deadline = Date.now() + ms;
    for (;;) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      let matched = false;
      try {
        matched = await check();
      } catch {
        matched = false;
      }
      if (matched) return;
      if (Date.now() >= deadline) throw new Error(timeoutMessage());
      await delay(100, signal);
    }
  }

  async newTab(url: string, signal?: AbortSignal): Promise<string> {
    const msg = await this.#getClient().send(
      "Target.createTarget",
      { url },
      signal,
    );
    const result = (msg.result ?? {}) as { targetId?: string };
    return result.targetId ?? "";
  }

  async closeTab(targetId: string, signal?: AbortSignal): Promise<void> {
    await this.#getClient().send("Target.closeTarget", { targetId }, signal);
  }

  #clearSnapshotRefs(): void {
    this.#snapshotRefs.clear();
  }

  #backendNodeId(target: ElementTarget, signal?: AbortSignal): Promise<number> {
    if (target.kind === "ref") {
      const ref = this.#snapshotRefs.get(target.ref);
      if (!ref) {
        return Promise.reject(
          new Error(`unknown snapshot ref ${target.raw}; run snapshot again`),
        );
      }
      return Promise.resolve(ref.backendNodeId);
    }
    if (target.kind === "role") {
      const matches = [...this.#snapshotRefs.values()].filter(
        (ref) => ref.role === target.role && ref.name === target.name,
      );
      if (matches.length === 1)
        return Promise.resolve(matches[0].backendNodeId);
      if (matches.length > 1) {
        return Promise.reject(
          new Error(
            `role locator ${formatRoleLocator(target.role, target.name)} is ambiguous (${matches.length} matches); use a CSS selector or re-snapshot`,
          ),
        );
      }
      return this.#roleFromAxTree(target, signal);
    }
    return Promise.reject(
      new Error(`selector "${target.raw}" does not resolve to a snapshot node`),
    );
  }

  async #roleFromAxTree(
    target: ElementTarget,
    signal?: AbortSignal,
  ): Promise<number> {
    const client = this.#getClient();
    await client.send("Accessibility.enable", undefined, signal);
    const msg = await client.send(
      "Accessibility.getFullAXTree",
      undefined,
      signal,
    );
    const nodes = ((msg.result ?? {}) as { nodes?: AxNode[] }).nodes ?? [];
    const matches = nodes.filter((node) => {
      if (node.ignored || !node.backendDOMNodeId) return false;
      const role = node.role ? String(node.role.value ?? "") : "";
      const editable = editableState(node);
      const displayRole =
        editable !== "" && !interactiveRoles.has(role) ? "editor" : role;
      const name = node.name ? String(node.name.value ?? "") : "";
      return displayRole === target.role && name === target.name;
    });
    if (matches.length === 0) {
      throw new Error(
        `role locator ${formatRoleLocator(target.role, target.name)} not found; run snapshot again or use a CSS selector`,
      );
    }
    if (matches.length > 1) {
      throw new Error(
        `role locator ${formatRoleLocator(target.role, target.name)} is ambiguous (${matches.length} matches); use a CSS selector`,
      );
    }
    return matches[0].backendDOMNodeId as number;
  }

  async #executeOnTarget(
    target: ElementTarget,
    fn: string,
    signal?: AbortSignal,
    ifFound = false,
  ): Promise<RuntimeEvalResult> {
    if (!targetNeedsObject(target)) {
      const lookup = lookupExpression(target);
      const missing = ifFound
        ? "return false;"
        : `throw new Error(${JSON.stringify(`Element not found: ${target.raw}`)});`;
      return await this.#eval(
        `(function(){var el=${lookup};if(!el){${missing}}return (function(){${fn}}).call(el);})()`,
        signal,
      );
    }
    const backendNodeId = await this.#backendNodeId(target, signal);
    if (backendNodeId <= 0) {
      throw new Error(
        "snapshot ref has no backend node id; run snapshot again",
      );
    }
    const client = this.#getClient();
    await client.send("DOM.enable", undefined, signal);
    const resolved = await client.send(
      "DOM.resolveNode",
      { backendNodeId },
      signal,
    );
    const objectId = (
      (resolved.result ?? {}) as { object?: { objectId?: string } }
    ).object?.objectId;
    if (!objectId)
      throw new Error("node is no longer attached; run snapshot again");
    try {
      const msg = await client.send(
        "Runtime.callFunctionOn",
        {
          objectId,
          functionDeclaration: `function(){${fn}}`,
          returnByValue: true,
          awaitPromise: true,
        },
        signal,
      );
      const result = (msg.result ?? {}) as RuntimeEvalResult;
      if (result.exceptionDetails) {
        const text =
          result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text ||
          "runtime exception";
        throw new Error(`runtime exception: ${text}`);
      }
      return result;
    } finally {
      await client
        .send("Runtime.releaseObject", { objectId }, signal)
        .catch(() => undefined);
    }
  }

  async #targetExists(
    target: ElementTarget,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (targetNeedsObject(target)) {
      try {
        await this.#executeOnTarget(target, "return true;", signal);
        return true;
      } catch {
        return false;
      }
    }
    try {
      return resultBool(
        await this.#eval(`!!(${lookupExpression(target)})`, signal),
      );
    } catch {
      return false;
    }
  }

  /** Returns the underlying CDP client for advanced usage. */
  cdpClient(): CdpClient {
    return this.#getClient();
  }
}

function resultString(result: RuntimeEvalResult | undefined): string {
  const value = result?.result?.value;
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  return String(value);
}

function resultBool(result: RuntimeEvalResult | undefined): boolean {
  const value = result?.result?.value;
  return value === true;
}

/** Applies the byte/character caps described by opts. */
export function truncateHtml(html: string, opts?: HTMLOptions): string {
  let maxBytes = DEFAULT_HTML_MAX_BYTES;
  let maxChars = 0;
  if (opts) {
    if (opts.maxBytes !== 0) maxBytes = opts.maxBytes ?? maxBytes;
    maxChars = opts.maxChars ?? 0;
  }

  const bytes = new TextEncoder().encode(html);
  const totalBytes = bytes.length;
  const totalChars = Array.from(html).length;

  const charCut = maxChars > 0 && totalChars > maxChars;
  const byteCut = maxBytes > 0 && totalBytes > maxBytes;
  if (!charCut && !byteCut) return html;

  const notice = `[truncated: ${totalBytes} bytes total, ${totalChars} chars total, use a narrower selector or GetText]`;

  let prefix = html;
  if (charCut) {
    const runes = Array.from(html);
    if (runes.length > maxChars) prefix = runes.slice(0, maxChars).join("");
  }

  if (!byteCut) return prefix + notice;

  const shortNotice = "[truncated]";
  if (maxBytes >= byteLength(prefix) + byteLength(notice)) {
    return prefix + notice;
  }
  if (maxBytes >= byteLength(notice)) {
    return runeAlignedPrefix(prefix, maxBytes - byteLength(notice)) + notice;
  }
  if (maxBytes >= byteLength(shortNotice)) {
    return (
      runeAlignedPrefix(prefix, maxBytes - byteLength(shortNotice)) +
      shortNotice
    );
  }
  return runeAlignedPrefix(prefix, maxBytes);
}

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** Returns the longest prefix of s whose byte length is <= n. */
export function runeAlignedPrefix(s: string, n: number): string {
  if (n < 0) n = 0;
  if (byteLength(s) <= n) return s;
  const runes = Array.from(s);
  let end = 0;
  let bytes = 0;
  for (const r of runes) {
    const size = byteLength(r);
    if (bytes + size > n) break;
    bytes += size;
    end++;
  }
  return runes.slice(0, end).join("");
}

function editableState(node: AxNode): string {
  for (const prop of node.properties ?? []) {
    if (prop.name !== "editable") continue;
    const v = prop.value.value;
    if (typeof v === "string") {
      if (v !== "" && v !== "false") return v;
    } else if (v === true) {
      return "editable";
    }
  }
  return "";
}

function isInteractiveNode(node: AxNode, role: string): boolean {
  return interactiveRoles.has(role) || editableState(node) !== "";
}

/** Formats the accessibility tree into a readable string. */
export function formatAxTree(nodes: AxNode[], opts?: SnapshotOptions): string {
  return formatAxTreeWithRefs(nodes, opts).text;
}

/** Formats the AX tree and returns the backend-node map behind each [N] ref. */
export function formatAxTreeWithRefs(
  nodes: AxNode[],
  opts?: SnapshotOptions,
): { text: string; refs: Map<number, SnapshotRef> } {
  const refs = new Map<number, SnapshotRef>();
  if (nodes.length === 0) return { text: "(empty page)", refs };
  const nodeMap = new Map(nodes.map((node) => [node.nodeId, node]));
  const interactive = opts?.interactive === true;
  const compact = opts?.compact === true;
  const maxDepth = opts?.depth ?? 0;
  const locatorCounts = new Map<string, number>();
  if (opts?.locators) {
    for (const node of nodes) {
      if (node.ignored) continue;
      const role = axRoleValue(node);
      if (!isInteractiveNode(node, role)) continue;
      const name = axNameValue(node);
      const displayRole = axDisplayRole(node, role);
      if (!name || /[\r\n]/.test(name) || !validRoleLocatorRole(displayRole))
        continue;
      const key = `${displayRole}\0${name}`;
      locatorCounts.set(key, (locatorCounts.get(key) ?? 0) + 1);
    }
  }

  const lines: string[] = [];
  let refCounter = 0;
  const visited = new Set<string>();
  const walk = (nodeId: string, depth: number): void => {
    if (visited.has(nodeId) || (maxDepth > 0 && depth > maxDepth)) return;
    visited.add(nodeId);
    const node = nodeMap.get(nodeId);
    if (!node) return;
    const role = axRoleValue(node);
    const name = axNameValue(node);
    const interactiveNode = isInteractiveNode(node, role);
    // Ignored containers may still contain actionable descendants.
    if (node.ignored || (interactive && !interactiveNode)) {
      for (const childId of node.childIds ?? []) walk(childId, depth);
      return;
    }

    const displayRole = axDisplayRole(node, role);
    const editable = editableState(node);
    let refId = "";
    if (interactiveNode) {
      refCounter++;
      refId = `[${refCounter}]`;
      refs.set(refCounter, {
        backendNodeId: node.backendDOMNodeId ?? 0,
        role: displayRole,
        name,
      });
    }
    let line = compact ? "" : "  ".repeat(depth);
    if (refId) line += `${refId} `;
    line += displayRole;
    if (name) line += ` ${name}`;
    for (const prop of node.properties ?? []) {
      const value = String(prop.value.value ?? "");
      if (prop.name === "checked" && value) line += ` [${value}]`;
      else if (prop.name === "expanded" && value)
        line += ` [expanded:${value}]`;
      else if (prop.name === "disabled" && value === "true")
        line += " [disabled]";
      else if (prop.name === "url" && opts?.urls && prop.value.value != null) {
        line += ` [url:${value}]`;
      }
    }
    if (editable) line += ` [editable:${editable}]`;
    if (
      refId &&
      opts?.locators &&
      name &&
      !/[\r\n]/.test(name) &&
      validRoleLocatorRole(displayRole) &&
      locatorCounts.get(`${displayRole}\0${name}`) === 1
    ) {
      line += ` ${formatRoleLocator(displayRole, name)}`;
    }
    lines.push(line);
    for (const childId of node.childIds ?? []) walk(childId, depth + 1);
  };

  const childSet = new Set<string>();
  for (const node of nodes) {
    for (const childId of node.childIds ?? []) childSet.add(childId);
  }
  const roots = nodes
    .filter((node) => !childSet.has(node.nodeId))
    .map((node) => node.nodeId);
  for (const rootId of roots) walk(rootId, 0);
  if (interactive && lines.length === 0) {
    const rootCount = roots.length === 0 ? nodes.length : roots.length;
    return {
      text: `(no interactive elements found; page has ${rootCount} top-level nodes, retry without interactive=true)`,
      refs,
    };
  }
  return { text: lines.length > 0 ? lines.join("\n") + "\n" : "", refs };
}

function axRoleValue(node: AxNode): string {
  return node.role ? String(node.role.value ?? "") : "";
}

function axNameValue(node: AxNode): string {
  return node.name ? String(node.name.value ?? "") : "";
}

function axDisplayRole(node: AxNode, role: string): string {
  const editable = editableState(node);
  return editable !== "" && !interactiveRoles.has(role) ? "editor" : role;
}

function axSubtree(nodes: AxNode[], rootId: string): AxNode[] {
  const nodeMap = new Map(nodes.map((node) => [node.nodeId, node]));
  const out: AxNode[] = [];
  const seen = new Set<string>();
  const walk = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const node = nodeMap.get(id);
    if (!node) return;
    out.push(node);
    for (const childId of node.childIds ?? []) walk(childId);
  };
  walk(rootId);
  return out;
}

async function createTarget(host: string, port: number): Promise<Target> {
  const resp = await fetch(`http://${host}:${port}/json/new?about:blank`);
  return targetFrom((await resp.json()) as Partial<Target>);
}

function targetFrom(t: Partial<Target>): Target {
  return {
    id: t.id ?? "",
    title: t.title ?? "",
    url: t.url ?? "",
    type: t.type ?? "",
    webSocketDebuggerUrl: t.webSocketDebuggerUrl ?? "",
  };
}

/** Re-exported so callers can detect CDP protocol errors. */
export { CdpError };
export type { CdpMessage };
