// Tests for the host appearance registry and contribution validation.
//
// Covers the serializable contract, reversible Cordis registration, duplicate
// id rejection, resource path/MIME/size validation, and unload cleanup.

import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "../compat/assert.ts";
import { join } from "../compat/path.ts";
import { runtime as nodeRuntime } from "../platform/runtime.ts";
import { createPluginHost, type PluginHost } from "./host.ts";
import {
  AppearanceValidationError,
  validateAppearanceContribution,
} from "./appearance.ts";
import { PLUGIN_PACKAGE_META } from "./plugin_meta.ts";
import {
  APPEARANCE_CONTRACT_VERSION,
  APPEARANCE_MAX_RESOURCE_BYTES,
  type AppearanceContribution,
} from "../../sdk/plugin/appearance.ts";
import { testWithIsolatedConfig as test } from "../test_helpers.ts";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF_BYTES = new TextEncoder().encode("GIF89a-bytes");
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

function makePackage(): string {
  const dir = nodeRuntime.makeTempDirSync({
    prefix: "opensac-appearance-pkg-",
  });
  nodeRuntime.mkdirSync(join(dir, "assets"), { recursive: true });
  nodeRuntime.writeFileSync(join(dir, "assets", "wall.png"), PNG_BYTES);
  nodeRuntime.writeFileSync(join(dir, "assets", "wall.jpg"), JPEG_BYTES);
  return dir;
}

function baseContribution(
  overrides: Partial<AppearanceContribution> = {},
): AppearanceContribution {
  return {
    contractVersion: APPEARANCE_CONTRACT_VERSION,
    id: "acme.aurora",
    name: "Aurora",
    description: "Test theme",
    version: "1.0.0",
    targets: ["webui"],
    themeType: "palette",
    modes: ["light", "dark", "system"],
    colors: {
      light: { background: "#ffffff", accent: "#6d4bd1" },
      dark: { background: "#0d0b1e", accent: "#9f7aea" },
    },
    ...overrides,
  };
}

test("the appearance contract validates and normalizes structured colors", () => {
  const dir = makePackage();
  try {
    const contribution = baseContribution({
      themeType: "theme",
      wallpaper: {
        path: "assets/wall.png",
        mediaType: "image/png",
        bytes: PNG_BYTES.byteLength,
        width: 48,
        height: 32,
        alt: "wall",
      },
    });
    const entry = validateAppearanceContribution(contribution, {
      pluginId: "acme.aurora",
      source: "global",
      packageMeta: { id: "acme.aurora", dir, source: "global" },
    });
    assertEquals(entry.contribution.id, "acme.aurora");
    assertEquals(entry.variables.light, {
      "--osaw-alias-bg-base": "#ffffff",
      "--osaw-alias-brand-primary": "#6d4bd1",
    });
    assertEquals(entry.variables.dark, {
      "--osaw-alias-bg-base": "#0d0b1e",
      "--osaw-alias-brand-primary": "#9f7aea",
    });
    assertEquals(entry.wallpaper?.mediaType, "image/png");
    assertEquals(entry.wallpaper?.bytes, PNG_BYTES.byteLength);
    assert(typeof entry.wallpaper?.sha256 === "string");
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("invalid targets, modes, contracts, and CSS values are rejected", () => {
  const dir = makePackage();
  try {
    const owner = {
      pluginId: "acme.bad",
      source: "global",
      packageMeta: { id: "acme.bad", dir, source: "global" },
    };
    assertThrows(
      () =>
        validateAppearanceContribution(
          baseContribution({ contractVersion: 99 }),
          owner,
        ),
      AppearanceValidationError,
      "not supported",
    );
    assertThrows(
      () =>
        validateAppearanceContribution(
          baseContribution({ targets: ["mobile" as never] }),
          owner,
        ),
      AppearanceValidationError,
      "unsupported appearance target",
    );
    assertThrows(
      () =>
        validateAppearanceContribution(
          baseContribution({ modes: ["system"] }),
          owner,
        ),
      AppearanceValidationError,
      "system mode requires",
    );
    assertThrows(
      () =>
        validateAppearanceContribution(
          baseContribution({
            variables: { light: { "--dsw-alias-bg-base": "#fff" } },
          }),
          owner,
        ),
      AppearanceValidationError,
      "--osa- or --osaw-",
    );
    assertThrows(
      () =>
        validateAppearanceContribution(
          baseContribution({
            variables: { light: { "--osaw-alias-bg-base": "url(evil)" } },
          }),
          owner,
        ),
      AppearanceValidationError,
      "unsafe CSS value",
    );
    assertThrows(
      () =>
        validateAppearanceContribution(
          baseContribution({ colors: { light: { nope: "#fff" } as never } }),
          owner,
        ),
      AppearanceValidationError,
      "unsupported appearance color token",
    );
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("resource paths cannot escape the package or use absolute/URL forms", () => {
  const dir = makePackage();
  const outside = nodeRuntime.makeTempDirSync({
    prefix: "opensac-appearance-outside-",
  });
  try {
    const outsideFile = join(outside, "outside.png");
    nodeRuntime.writeFileSync(outsideFile, PNG_BYTES);
    const owner = {
      pluginId: "acme.path",
      source: "global",
      packageMeta: { id: "acme.path", dir, source: "global" },
    };
    for (const path of [
      "../outside.png",
      outsideFile,
      "https://example.com/wall.png",
    ]) {
      assertThrows(
        () =>
          validateAppearanceContribution(
            baseContribution({
              themeType: "wallpaper",
              wallpaper: {
                path,
                mediaType: "image/png",
                bytes: PNG_BYTES.byteLength,
              },
            }),
            owner,
          ),
        AppearanceValidationError,
        "package-relative",
      );
    }
    // A symlink inside the package pointing outside is rejected after realpath.
    const link = join(dir, "assets", "escape.png");
    nodeRuntime.symlinkSync(outsideFile, link);
    assertThrows(
      () =>
        validateAppearanceContribution(
          baseContribution({
            themeType: "wallpaper",
            wallpaper: {
              path: "assets/escape.png",
              mediaType: "image/png",
              bytes: PNG_BYTES.byteLength,
            },
          }),
          owner,
        ),
      AppearanceValidationError,
      "escapes the package",
    );
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
    nodeRuntime.removeSync(outside, { recursive: true });
  }
});

test("resource MIME, size, and byte metadata are validated", () => {
  const dir = makePackage();
  try {
    const owner = {
      pluginId: "acme.mime",
      source: "global",
      packageMeta: { id: "acme.mime", dir, source: "global" },
    };
    const make = (path: string, mediaType: string, bytes: number) =>
      baseContribution({
        themeType: "wallpaper",
        wallpaper: { path, mediaType, bytes },
      });
    assertThrows(
      () =>
        validateAppearanceContribution(
          make("assets/wall.png", "image/svg+xml", PNG_BYTES.byteLength),
          owner,
        ),
      AppearanceValidationError,
      "media type",
    );
    assertThrows(
      () =>
        validateAppearanceContribution(
          make("assets/wall.png", "image/jpeg", PNG_BYTES.byteLength),
          owner,
        ),
      AppearanceValidationError,
      "declares image/jpeg but is image/png",
    );
    assertThrows(
      () =>
        validateAppearanceContribution(
          make("assets/wall.png", "image/png", PNG_BYTES.byteLength + 1),
          owner,
        ),
      AppearanceValidationError,
      "declared",
    );
    assertThrows(
      () =>
        validateAppearanceContribution(
          make(
            "assets/wall.png",
            "image/png",
            APPEARANCE_MAX_RESOURCE_BYTES + 1,
          ),
          owner,
        ),
      AppearanceValidationError,
      "byte limit",
    );
    // A non-image payload with a declared image MIME is rejected by sniffing.
    nodeRuntime.writeFileSync(
      join(dir, "assets", "fake.png"),
      new TextEncoder().encode("not an image"),
    );
    assertThrows(
      () =>
        validateAppearanceContribution(
          make("assets/fake.png", "image/png", 12),
          owner,
        ),
      AppearanceValidationError,
      "not a supported image",
    );
    // Other supported image sniffers work through the same metadata path.
    for (const [file, mime, bytes] of [
      ["assets/wall.jpg", "image/jpeg", JPEG_BYTES.byteLength],
      ["assets/wall.gif", "image/gif", GIF_BYTES.byteLength],
      ["assets/wall.webp", "image/webp", WEBP_BYTES.byteLength],
    ] as const) {
      if (file.endsWith(".gif"))
        nodeRuntime.writeFileSync(join(dir, file), GIF_BYTES);
      if (file.endsWith(".webp"))
        nodeRuntime.writeFileSync(join(dir, file), WEBP_BYTES);
      const entry = validateAppearanceContribution(
        make(file, mime, bytes),
        owner,
      );
      assertEquals(entry.wallpaper?.mediaType, mime);
    }
  } finally {
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("Cordis registration is reversible and duplicate ids are rejected", async () => {
  const dir = makePackage();
  const host: PluginHost = createPluginHost();
  try {
    await host.ready();
    const contribution = baseContribution({
      themeType: "theme",
      wallpaper: {
        path: "assets/wall.png",
        mediaType: "image/png",
        bytes: PNG_BYTES.byteLength,
      },
    });
    const meta = {
      [PLUGIN_PACKAGE_META]: { id: "acme.aurora", dir, source: "global" },
    };
    const first = host.useWithMeta(meta, {
      name: "test/first",
      inject: ["opensacAppearance"],
      apply: (ctx) => {
        // No explicit outer effect: the service owns the reversible effect on
        // the caller's fiber.
        ctx.opensacAppearance.register(contribution);
      },
    });
    await first;
    assertEquals(
      host.appearance.list().map((theme) => theme.id),
      ["acme.aurora"],
    );
    const bytes = host.appearance.readResource("acme.aurora", "wallpaper");
    assertEquals(bytes.mediaType, "image/png");
    assertEquals(bytes.data.byteLength, PNG_BYTES.byteLength);

    const duplicate = host.useWithMeta(meta, {
      name: "test/duplicate",
      inject: ["opensacAppearance"],
      apply: (ctx) => {
        ctx.opensacAppearance.register(contribution);
      },
    });
    await assertRejects(
      async () => {
        await duplicate;
      },
      Error,
      "already registered",
    );

    await first.dispose();
    assertEquals(host.appearance.list(), []);
    assertThrows(
      () => host.appearance.readResource("acme.aurora", "wallpaper"),
      AppearanceValidationError,
      "not registered",
    );
  } finally {
    await host.dispose();
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});

test("an unknown resource slot is rejected instead of reading arbitrary files", async () => {
  const dir = makePackage();
  const host = createPluginHost();
  try {
    await host.ready();
    const fiber = host.useWithMeta(
      { [PLUGIN_PACKAGE_META]: { id: "acme.aurora", dir, source: "global" } },
      {
        name: "test/slot",
        inject: ["opensacAppearance"],
        apply: (ctx) => {
          ctx.opensacAppearance.register(
            baseContribution({
              themeType: "theme",
              wallpaper: {
                path: "assets/wall.png",
                mediaType: "image/png",
                bytes: PNG_BYTES.byteLength,
              },
            }),
          );
        },
      },
    );
    await fiber;
    assertThrows(
      () => host.appearance.readResource("acme.aurora", "../../etc/passwd"),
      AppearanceValidationError,
      "not supported",
    );
  } finally {
    await host.dispose();
    nodeRuntime.removeSync(dir, { recursive: true });
  }
});
