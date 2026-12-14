// Tests for the WebUI appearance preference.
//
// The load-bearing claim is that `system` follows the OS and an explicit choice
// does not: the listener is installed once at boot, but the stored preference
// can change afterwards through the Appearance row.

import { assertEquals, assert } from "../../../src/compat/assert.ts";
import { test } from "#testing";
import type { CoreAppearanceTheme } from "../core-client.ts";
import {
  applyAppearance,
  applyTheme,
  installTheme,
  readTheme,
  APPEARANCE_STYLE_ID,
  WALLPAPER_ACTIVE_ATTRIBUTE,
  WALLPAPER_LAYER_ATTRIBUTE,
  APPEARANCE_ATTRIBUTE,
  buildAppearanceCss,
} from "./theme.ts";

/** A tiny `localStorage` stand-in. */
function fakeStorage(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
}

/** A `matchMedia` query whose change listeners the test can fire. */
function fakeMedia(initial: boolean): {
  query: MediaQueryList;
  setDark: (dark: boolean) => void;
} {
  const listeners = new Set<() => void>();
  const query = {
    matches: initial,
    media: "(prefers-color-scheme: dark)",
    onchange: null,
    addEventListener: (_type: string, listener: () => void) =>
      void listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) =>
      void listeners.delete(listener),
    addListener: (listener: () => void) => void listeners.add(listener),
    removeListener: (listener: () => void) => void listeners.delete(listener),
    dispatchEvent: () => true,
  } as unknown as MediaQueryList;
  return {
    query,
    setDark: (dark: boolean) => {
      (query as unknown as { matches: boolean }).matches = dark;
      for (const listener of listeners) listener();
    },
  };
}

/** Installs the browser globals `theme.ts` reads; returns their remover. */
function installDom(initialDark: boolean): {
  media: ReturnType<typeof fakeMedia>;
  dark: () => boolean;
  restore: () => void;
} {
  const storage = fakeStorage();
  const media = fakeMedia(initialDark);
  let dark = false;
  const restore = (): void => {
    Reflect.deleteProperty(globalThis, "localStorage");
    Reflect.deleteProperty(globalThis, "matchMedia");
    Reflect.deleteProperty(globalThis, "document");
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
  });
  Object.defineProperty(globalThis, "matchMedia", {
    value: () => media.query,
    configurable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: {
      body: {
        toggleAttribute: (_name: string, force?: boolean) => {
          dark = force === true;
        },
      },
    },
    configurable: true,
  });
  return { media, dark: () => dark, restore };
}

test("the stored preference is read and defaulted", () => {
  const dom = installDom(false);
  try {
    assertEquals(readTheme(), "system");
    applyTheme("dark");
    assertEquals(readTheme(), "dark");
  } finally {
    dom.restore();
  }
});

test("an explicit choice is not overridden by a later OS change", () => {
  const dom = installDom(false);
  try {
    // Boot as `system` installs the listener, then the user picks Dark.
    const cleanup = installTheme();
    applyTheme("dark");
    assertEquals(dom.dark(), true);
    // The OS switching to light must not drag an explicit Dark back to system.
    dom.media.setDark(false);
    assertEquals(dom.dark(), true);
    cleanup();
  } finally {
    dom.restore();
  }
});

test("the system preference follows the OS while the listener is installed", () => {
  const dom = installDom(false);
  try {
    const cleanup = installTheme();
    assertEquals(dom.dark(), false);
    dom.media.setDark(true);
    assertEquals(dom.dark(), true);
    cleanup();
  } finally {
    dom.restore();
  }
});

/** Minimal element the appearance tests can inspect. */
class FakeElement {
  readonly tagName: string;
  id = "";
  textContent = "";
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parentNode: FakeElement | null = null;

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  toggleAttribute(name: string, force?: boolean): boolean {
    const next = force ?? !this.attributes.has(name);
    if (next) this.attributes.set(name, "");
    else this.attributes.delete(name);
    return next;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement): void {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    child.parentNode = null;
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }
}

function installAppearanceDom(): {
  body: FakeElement;
  head: FakeElement;
  style(): FakeElement | undefined;
  layers(): FakeElement[];
  restore: () => void;
} {
  const head = new FakeElement("head");
  const body = new FakeElement("body");
  const documentElement = new FakeElement("html");
  const findAll = (
    parent: FakeElement,
    match: (el: FakeElement) => boolean,
  ): FakeElement | undefined => {
    for (const child of parent.children) {
      if (match(child)) return child;
      const nested = findAll(child, match);
      if (nested !== undefined) return nested;
    }
    return undefined;
  };
  const doc = {
    head,
    body,
    documentElement,
    createElement: (tag: string) => new FakeElement(tag),
    getElementById: (id: string) =>
      findAll(head, (el) => el.id === id) ??
      findAll(body, (el) => el.id === id) ??
      null,
  };
  const restore = (): void => {
    Reflect.deleteProperty(globalThis, "document");
  };
  Object.defineProperty(globalThis, "document", {
    value: doc,
    configurable: true,
  });
  return {
    body,
    head,
    style: () =>
      head.children.find((el) => el.id === APPEARANCE_STYLE_ID) ??
      body.children.find((el) => el.id === APPEARANCE_STYLE_ID),
    layers: () =>
      body.children.filter((el) => el.hasAttribute(WALLPAPER_LAYER_ATTRIBUTE)),
    restore,
  };
}

function appearanceTheme(
  id: string,
  overrides: Partial<CoreAppearanceTheme> = {},
): CoreAppearanceTheme {
  return {
    id,
    name: id,
    description: "",
    version: "1.0.0",
    pluginId: "acme.theme",
    source: "global",
    targets: ["webui"],
    themeType: "palette",
    modes: ["light", "dark", "system"],
    variables: {
      light: { "--osaw-alias-bg-base": "#ffffff" },
      dark: { "--osaw-alias-bg-base": "#000000" },
    },
    wallpaper: null,
    selected: true,
    ...overrides,
  };
}

test("default appearance clears styles and keeps light/dark/system behavior", async () => {
  const dom = installAppearanceDom();
  try {
    applyTheme("light");
    assert(!dom.body.hasAttribute("data-ds-dark-theme"));
    applyTheme("dark");
    assert(dom.body.hasAttribute("data-ds-dark-theme"));
    await applyAppearance(null);
    assertEquals(dom.style(), undefined);
    assertEquals(dom.layers(), []);
    assert(!dom.body.hasAttribute(APPEARANCE_ATTRIBUTE));
    assert(!dom.body.hasAttribute(WALLPAPER_ACTIVE_ATTRIBUTE));
  } finally {
    await applyAppearance(null);
    dom.restore();
  }
});

test("a theme applies light and dark CSS variables through one style element", async () => {
  const dom = installAppearanceDom();
  try {
    const theme = appearanceTheme("acme.aurora", {
      variables: {
        light: {
          "--osaw-alias-bg-base": "#f6f3ff",
          "--osaw-alias-brand-primary": "#6d4bd1",
        },
        dark: {
          "--osaw-alias-bg-base": "#0d0b1e",
          "--osaw-alias-brand-primary": "#9f7aea",
        },
      },
    });
    await applyAppearance(theme);
    const style = dom.style();
    assert(style !== undefined);
    assertEquals(style?.id, APPEARANCE_STYLE_ID);
    assertEquals(
      style?.textContent,
      "body{--osaw-alias-bg-base:#f6f3ff;--osaw-alias-brand-primary:#6d4bd1;}" +
        "body[data-ds-dark-theme]{--osaw-alias-bg-base:#0d0b1e;--osaw-alias-brand-primary:#9f7aea;}",
    );
    assertEquals(dom.body.getAttribute(APPEARANCE_ATTRIBUTE), "acme.aurora");
    assertEquals(dom.layers(), []);

    // System mode still follows the OS attribute; the same stylesheet covers
    // both palettes, so no second style source appears.
    dom.body.toggleAttribute("data-ds-dark-theme", true);
    assertEquals(dom.head.children.length, 1);
    assert(buildAppearanceCss(theme).includes("body[data-ds-dark-theme]"));
  } finally {
    await applyAppearance(null);
    dom.restore();
  }
});

test("switching themes replaces the old style and wallpaper resource", async () => {
  const dom = installAppearanceDom();
  try {
    const first = appearanceTheme("acme.one", {
      themeType: "theme",
      wallpaper: { mediaType: "image/png", bytes: 3 },
    });
    const second = appearanceTheme("acme.two", {
      themeType: "theme",
      variables: {
        light: { "--osaw-alias-bg-base": "#101010" },
        dark: { "--osaw-alias-bg-base": "#202020" },
      },
      wallpaper: { mediaType: "image/png", bytes: 3 },
    });
    await applyAppearance(first, async () => ({
      mediaType: "image/png",
      contentBase64: "AAAA",
    }));
    assertEquals(dom.layers().length, 1);
    assert(
      dom
        .layers()[0]
        ?.style.backgroundImage?.includes("data:image/png;base64,AAAA") ===
        true,
    );
    assert(dom.body.hasAttribute(WALLPAPER_ACTIVE_ATTRIBUTE));

    await applyAppearance(second, async () => ({
      mediaType: "image/png",
      contentBase64: "BBBB",
    }));
    assertEquals(dom.layers().length, 1);
    assert(
      dom
        .layers()[0]
        ?.style.backgroundImage?.includes("data:image/png;base64,BBBB") ===
        true,
    );
    assert(
      dom.layers()[0]?.style.backgroundImage?.includes("AAAA") === false,
      "the old wallpaper must not remain in the DOM",
    );
    assertEquals(dom.style()?.textContent?.includes("#101010"), true);
    assertEquals(dom.style()?.textContent?.includes("#ffffff"), false);

    await applyAppearance(null);
    assertEquals(dom.style(), undefined);
    assertEquals(dom.layers(), []);
    assert(!dom.body.hasAttribute(APPEARANCE_ATTRIBUTE));
    assert(!dom.body.hasAttribute(WALLPAPER_ACTIVE_ATTRIBUTE));
  } finally {
    await applyAppearance(null);
    dom.restore();
  }
});

test("a stale wallpaper response is ignored after the selection changes", async () => {
  const dom = installAppearanceDom();
  try {
    let resolveWallpaper!: (value: {
      mediaType: string;
      contentBase64: string;
    }) => void;
    const pending = new Promise<{ mediaType: string; contentBase64: string }>(
      (resolve) => {
        resolveWallpaper = resolve;
      },
    );
    const theme = appearanceTheme("acme.slow", {
      themeType: "theme",
      wallpaper: { mediaType: "image/png", bytes: 3 },
    });
    const applying = applyAppearance(theme, () => pending);
    await applyAppearance(null);
    resolveWallpaper({ mediaType: "image/png", contentBase64: "AAAA" });
    await applying;
    assertEquals(dom.layers(), []);
    assert(!dom.body.hasAttribute(WALLPAPER_ACTIVE_ATTRIBUTE));
  } finally {
    await applyAppearance(null);
    dom.restore();
  }
});

test("storage refusal does not stop a theme or preference from applying", async () => {
  const dom = installAppearanceDom();
  const brokenStorage: Storage = {
    getItem: () => {
      throw new Error("storage unavailable");
    },
    setItem: () => {
      throw new Error("storage unavailable");
    },
    removeItem: () => {
      throw new Error("storage unavailable");
    },
    clear: () => {
      throw new Error("storage unavailable");
    },
    key: () => null,
    get length() {
      return 0;
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: brokenStorage,
    configurable: true,
  });
  try {
    assertEquals(readTheme(), "system");
    applyTheme("dark");
    assert(dom.body.hasAttribute("data-ds-dark-theme"));
    const theme = appearanceTheme("acme.aurora");
    await applyAppearance(theme);
    assertEquals(dom.style()?.id, APPEARANCE_STYLE_ID);
    assertEquals(dom.body.getAttribute(APPEARANCE_ATTRIBUTE), "acme.aurora");
  } finally {
    await applyAppearance(null);
    dom.restore();
    Reflect.deleteProperty(globalThis, "localStorage");
  }
});
