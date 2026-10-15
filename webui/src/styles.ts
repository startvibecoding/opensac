// The token entry the app loads first: the vendored design-token sheets.
//
// Order matters only in that `base.css` defines the composite variables the
// other sheets read; bundlers preserve import order, so this module is imported
// once at the top of the entry.

import "./styles.css";
import "../vendored/theme/base.css";
import "../vendored/theme/corner-shape.css";
import "../vendored/theme/design-platform.css";
import "../vendored/theme/focus.css";
import "../vendored/theme/gradient-shadow-text.css";
import "../vendored/theme/scrollbar.css";
import "../vendored/theme/shiki.css";

export const TOKEN_SHEETS = [
  "base",
  "corner-shape",
  "design-platform",
  "focus",
  "gradient-shadow-text",
  "scrollbar",
  "shiki",
] as const;
