# acme.aurora — Aurora WebUI appearance

An example OpenSAC appearance plugin. It registers one validated WebUI theme
(structured color tokens + a package-relative PNG wallpaper) through the
standard Cordis plugin lifecycle.

## Install and enable

From the repository:

```sh
npm start -- plugin install ./examples/plugins/appearance-aurora
```

Or with an installed CLI:

```sh
opensac plugin install ./examples/plugins/appearance-aurora
```

Restart `opensac core` (or the TUI/WebUI host), open **Settings → General →
Theme plugins**, and click **Enable** on **Aurora**. The selection is stored
sparsely in `settings.json` as `appearance` and applied to the WebUI; the
wallpaper is fetched through the Core's authorized appearance resource method.

## Disable and uninstall

Use **Disable** (or **Use default**) in the settings section, or remove the
plugin:

```sh
opensac plugin remove acme.aurora
```

## Validate

```sh
node --import ./scripts/test/preload.mjs --test src/plugin/appearance_test.ts
node --import ./scripts/test/preload.mjs --test src/agentruntime/plugin/appearance_loader_test.ts
```

The package's own black-box lifecycle test is `contract_test.ts` and is also
run by `npm run test:plugins` after `npm run build:node`.
