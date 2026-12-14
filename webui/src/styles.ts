// The global sheet entry the app loads first.
//
// Two groups, in dsh's own order: the vendored shell chrome (`ui-web/base.css`:
// mount defaults, the font reset, window-drag rules), then the vendored design
// tokens the atoms and the screen sheets are styled from. Everything else the
// shell renders — the column frame, sidebar, conversation, chat rows, tool rows,
// settings panel — is a CSS Module imported by the component that uses it.

import "../vendored/chrome/base.css";
import "../vendored/theme/base.css";
import "../vendored/theme/corner-shape.css";
import "../vendored/theme/design-platform.css";
import "../vendored/theme/focus.css";
import "../vendored/theme/gradient-shadow-text.css";
import "../vendored/theme/scrollbar.css";
import "../vendored/theme/shiki.css";
import "./app.css";

export const TOKEN_SHEETS = [
  "base",
  "corner-shape",
  "design-platform",
  "focus",
  "gradient-shadow-text",
  "scrollbar",
  "shiki",
] as const;
