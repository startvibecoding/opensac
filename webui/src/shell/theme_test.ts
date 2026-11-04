// Tests for the WebUI appearance preference.
//
// The load-bearing claim is that `system` follows the OS and an explicit choice
// does not: the listener is installed once at boot, but the stored preference
// can change afterwards through the Appearance row.

import { assertEquals } from "../../../src/compat/assert.ts";
import { test } from "#testing";
import { applyTheme, installTheme, readTheme } from "./theme.ts";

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
