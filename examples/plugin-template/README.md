# OpenSAC plugin template

The starting point for an out-of-repo OpenSAC plugin. Copy this directory,
rename the package and the manifest id, and replace the tool body — the rest of
the shape (manifest, contract, seams) is what the host already enforces.

```
examples/plugin-template/
├── package.json      # the `opensac` manifest field lives here
├── tsconfig.json     # strict; needs only `typescript` + `@types/node` to check
├── src/plugin.ts     # one tool, one hook node, one observer
└── contract_test.ts  # drives the installed `opensac` CLI as a black box
```

## The contract

`package.json` carries an `opensac` field. It is declarative only:

```json
{
  "opensac": {
    "id": "acme.template",
    "entry": "./src/plugin.ts",
    "apiVersion": 1,
    "contributes": ["tools", "hooks", "events"],
    "hooks": ["beforeToolCall"]
  }
}
```

* `id` — stable identity; the host namespaces every contribution with it, and
  trust is granted per id.
* `entry` — package-relative module exporting `register(context)`.
* `apiVersion` — the host rejects a version it does not support, so an
  incompatible plugin fails at load time rather than half-working at run time.
* `contributes` — the narrow v1 whitelist: `tools`, `hooks`, `events`. A plugin
  that contributes hooks must declare which points.

## The seams

| Seam | What it may do | What it may never do |
|---|---|---|
| `tools` | contribute named tool groups (`ExternalTool`, the same public shape the agent SDK uses) | shadow an already-registered tool name |
| `hooks` | tighten a tool decision (`{ block: true, reason }`) at a declared point | relax one: kernel policy and the ownership fence always run first |
| `events` | observe canonical events read-only | rewrite them, or produce a second event stream |

Types come from `opensac/sdk/plugin` and are **type-only imports**, so Node
erases them: the plugin has no runtime dependency on the host package at all.
For type checking, install the published host package under the alias `opensac`
(the npm package name is `opensac-installer`):

```sh
npm install --save-dev typescript @types/node 'opensac@npm:opensac-installer'
npx tsc -p tsconfig.json
```

## Publishing and installing

```sh
npm publish --access public      # topic: opensac-plugin
opensac plugin install @acme/opensac-plugin-template
opensac plugin list --json
opensac plugin remove acme.template
```

Installing writes the package into the global plugin directory and grants trust
in one step; `opensac plugin install` is the only writer of the trust record.
Install scripts never run.

## Running the contract test

```sh
npm test                                 # skips when `opensac` is not on PATH
OPENSAC_BIN=/path/to/opensac npm test     # or point it at a built/installed CLI
npm run typecheck                         # needs the devDependencies above
```

The test skips itself when no CLI is reachable, so a fresh clone passes. The
repository's own CI runs the same test for this package and both pilots against
the bundle users install (`npm run test:plugins` in the OpenSAC checkout).
