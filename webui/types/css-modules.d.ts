// CSS Modules declarations for the WebUI type check.
//
// The vendored primitives import their styles as CSS Modules
// (`import styles from "./Button.module.css"`), which esbuild resolves and
// emits as a class-name map. TypeScript has no built-in shape for that, so the
// module is declared here once instead of editing a vendored file (the vendoring
// contract forbids touching them, and `scripts/vendor_webui.ts --check` asserts
// they stay byte-identical to upstream).

declare module "*.module.css" {
  const classes: Readonly<Record<string, string>>;
  export default classes;
}
