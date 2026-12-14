# Examples

Public SDK (`sdk/agent`) usage examples. They import only the SDK and the
repository's `bootstrap.ts` facade — never a `src/` path — mirroring how
external programs consume the published package.

| Example               | What it shows                                                                                                  |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| `custom_provider.ts`  | Implement the public `Provider` interface in-process and run one agent turn (no network needed).               |
| `builtin_provider.ts` | Resolve a built-in provider through `withProviderByName` and stream one real turn (`OPENAI_API_KEY` required). |
| `plugin_example.ts`    | A Cordis plugin module for the public `sdk/plugin` contract: `inject` the `opensacHooks` service and contribute a reversible hook. |
| `plugin-template/`    | The starting point for an out-of-repo plugin: manifest, public-contract seams, and a black-box CLI contract test. |
| `plugins/agent-todo/` | Pilot plugin: a per-session task list tool (pure tool contributor).                                            |
| `plugins/clock/`      | Pilot plugin: a clock tool with an injectable clock (pure tool contributor).                                   |
| `plugins/appearance-aurora/` | Appearance plugin: a validated WebUI theme with structured colors and a package-relative wallpaper. |
| `dsh-theme-fixture/`  | A declarative dsh-theme v1 package fixture adapted by OpenSAC's conservative dsh appearance adapter.            |
| `dshmarket-catalog-fixture.json` | Small read-only dshmarket catalog sample for `opensac plugin search` / Core `manage.dshmarket.*` tests and docs. |

Run:

```sh
node --import ./scripts/test/preload.mjs examples/custom_provider.ts
OPENAI_API_KEY=sk-... node --import ./scripts/test/preload.mjs examples/builtin_provider.ts
```

## Plugin packages

`plugin-template/` and the two packages under `plugins/` are plugin-repository
shapes, not programs this workspace runs. Each one carries its own
`package.json` manifest, type-only imports from `opensac/sdk/plugin`, and a
`contract_test.ts` that drives the installed `opensac` CLI as a black box
(install → list → remove). They import nothing from `src/`, so a package can be
published and versioned on its own without changing this repository.

The host package is published as `opensac-installer`, while the contract lives at
the `opensac/sdk/plugin` subpath; install the published package under the alias
`opensac` so plugin sources keep the product-shaped specifier:

```sh
npm install --save-dev 'opensac@npm:opensac-installer'
```

The test skips itself when no CLI is reachable. To run every package against the
bundle users install:

```sh
npm run build:node
npm run test:plugins          # CI runs this after building the package
```

Or run one package's contract test directly:

```sh
cd examples/plugins/clock
OPENSAC_BIN=/path/to/opensac node --test contract_test.ts
```
