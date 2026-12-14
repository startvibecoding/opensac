# dsh declarative theme fixture

This package shows the conservative declarative path for a dsh appearance
package: a normal dsh Cordis package (`dsh.bundle.patch` + host entry) whose
`dsh.appearance` field points at a `dsh-theme` v1 JSON document.

- `theme.dsh-theme.json` uses the same fields as `dsh-theme-center`'s exported
  `dsh-theme` format (`format`, `version`, `id`, `name`, `colorScheme`, `tokens`).
- `--dsw-*` tokens are mapped to OpenSAC's `--osaw-*` CSS variables; `--dsh-*`
  tokens map to `--osa-*`. Unknown token names are rejected, not ignored.
- The optional `wallpaper` path is resolved inside the package and validated by
  the host before it is served through the Core resource API.
- The package is installed through the ordinary `opensac plugin install` flow;
  its host half is imported as a standard Cordis plugin, and the converted theme
  is registered as a reversible Cordis effect.

Install in a disposable config and inspect the projection:

```sh
OPENSAC_DIR=$(mktemp -d) npm start -- plugin install ./examples/dsh-theme-fixture
OPENSAC_DIR=$(mktemp -d) npm start -- plugin list --json
```

Client-JavaScript-only dsh themes (for example packages whose `dsh.client`
injects `@deepseek-ai/dsh-client-ui-theme`) are reported as incompatible with a
reason instead of being marked active.
