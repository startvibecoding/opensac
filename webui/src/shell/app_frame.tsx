// The column frame (dsh `ui-layout` `AppFrame`), rebuilt over the OpenSAC Core.
//
// The geometry, class names, drag handles, and per-platform chrome all come from
// the vendored upstream sheet (`webui/vendored/screens/layout/AppFrame.module.css`);
// this file supplies only the state the dsh original read from its layout store:
// the sidebar width preference, the responsive collapse, and the viewport
// measurement. That keeps the columns pixel-for-pixel the upstream frame's while
// the control flow stays OpenSAC's.

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

import appCss from "../../vendored/screens/layout/AppFrame.module.css";

/** Sidebar width before any user drag (px), from dsh `columns.ts`. */
const SIDEBAR_DEFAULT = 280;
/** Sidebar drag clamp floor (px). */
const SIDEBAR_MIN = 264;
/** Sidebar drag clamp ceiling (px). */
const SIDEBAR_MAX = 420;
/** Closed-sidebar rail width (px): a 24px icon column between 16px paddings. */
const SIDEBAR_COLLAPSED = 56;
/** Viewport width below which the sidebar auto-collapses to the rail. */
const SIDEBAR_AUTO_COLLAPSE = 1024;

/** Props for {@link AppFrame}. */
export interface AppFrameProps {
  /** Renders the sidebar column occupant for the current collapse state. */
  renderSidebar: (toggle: SidebarToggle) => React.ReactNode;
  /** The centre column occupant. */
  children: React.ReactNode;
  /** The overlay-layer occupant (dialogs that live beside the frame, e.g. settings). */
  overlay?: React.ReactNode;
}

/**
 * Renders the three-column frame: a filled sidebar column beside the centre
 * conversation surface, with a draggable divider and a 56px rail when collapsed.
 * The right column is a zero-width track (OpenSAC has no right panel), which is
 * what lets the centre take the whole frame width without a second occupant.
 */
export function AppFrame({
  renderSidebar,
  children,
  overlay,
}: AppFrameProps): React.ReactNode {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState(() =>
    typeof window === "undefined" ? SIDEBAR_AUTO_COLLAPSE : window.innerWidth,
  );
  const [preference, setPreference] = useState<number>(SIDEBAR_DEFAULT);
  const [narrowExpanded, setNarrowExpanded] = useState(false);
  const narrow = viewport < SIDEBAR_AUTO_COLLAPSE;
  const collapsed = narrow ? !narrowExpanded : preference === 0;
  const sidebarWidth = collapsed
    ? SIDEBAR_COLLAPSED
    : narrow
      ? SIDEBAR_DEFAULT
      : clampWidth(preference);

  // Track the frame's own box, rAF-throttled (dsh AppFrame's ResizeObserver).
  useLayoutEffect(() => {
    const measure = (): void => setViewport(window.innerWidth);
    measure();
    let raf: number | null = null;
    const observer = new ResizeObserver(() => {
      raf ??= requestAnimationFrame(() => {
        raf = null;
        measure();
      });
    });
    observer.observe(document.documentElement);
    return () => {
      observer.disconnect();
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, []);

  // A track toggle eases; viewport-driven changes stay instant, so only a real
  // collapse/expand sets data-animating (mirrors the upstream behavior).
  const [animating, setAnimating] = useState(false);
  const toggleSidebar = useCallback(() => {
    setAnimating(true);
    if (narrow) setNarrowExpanded((open) => !open);
    else setPreference((current) => (current === 0 ? SIDEBAR_DEFAULT : 0));
  }, [narrow]);

  const toggle = useMemo(
    () => ({ collapsed, toggle: toggleSidebar }),
    [collapsed, toggleSidebar],
  );
  const sidebarNode = renderSidebar(toggle);

  const onResize = useCallback((width: number) => {
    setPreference(clampWidth(width));
  }, []);

  return (
    <div
      ref={frameRef}
      className={appCss.frame}
      style={{
        gridTemplateColumns: `${sidebarWidth}px minmax(0, 1fr) minmax(0px, 0px)`,
      }}
      data-sidebar-collapsed={collapsed || undefined}
      data-rightbar-collapsed
      data-animating={animating || undefined}
      onTransitionEnd={() => setAnimating(false)}
    >
      <div className={appCss.sidebarCol}>{sidebarNode}</div>
      <div className={appCss.centerCol}>{children}</div>
      <div className={appCss.rightbarCol} />
      <div className={appCss.bottomRow} data-shell-bottom />
      <div className={appCss.overlayLayer} data-shell-overlay>
        {overlay}
      </div>
      {!collapsed && (
        <DragHandle
          left={sidebarWidth}
          baseWidth={sidebarWidth}
          onResize={onResize}
        />
      )}
    </div>
  );
}

/** Clamps a drag width into the sidebar's contract range. */
function clampWidth(px: number): number {
  return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(px)));
}

/** The per-column state the sidebar occupant needs to render its two widths. */
export interface SidebarToggle {
  collapsed: boolean;
  toggle: () => void;
}

/**
 * One drag handle: pointer capture and rAF-throttled width reports against the
 * width the drag started from (the upstream frame's own handle, without its
 * easing). Reporting an absolute width keeps a multi-frame drag from applying
 * the same cumulative delta on every frame.
 */
function DragHandle(props: {
  left: number;
  baseWidth: number;
  onResize: (width: number) => void;
}): React.ReactNode {
  const [dragging, setDragging] = useState(false);
  const origin = useRef(0);
  const base = useRef(props.baseWidth);
  const latest = useRef(0);
  const frame = useRef<number | null>(null);
  const capture = useRef<{ element: HTMLDivElement; id: number } | null>(null);
  const callback = useRef(props.onResize);
  callback.current = props.onResize;

  const endDrag = useCallback(() => {
    const active = capture.current;
    if (active === null) return;
    capture.current = null;
    if (frame.current !== null) {
      cancelAnimationFrame(frame.current);
      frame.current = null;
    }
    if (active.element.hasPointerCapture(active.id)) {
      active.element.releasePointerCapture(active.id);
    }
    setDragging(false);
  }, []);

  return (
    <div
      className={appCss.handle}
      style={{ left: props.left }}
      data-side="sidebar"
      data-dragging={dragging || undefined}
      onPointerDown={(event) => {
        if (event.button !== 0 || capture.current !== null) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        capture.current = { element: event.currentTarget, id: event.pointerId };
        origin.current = event.clientX;
        base.current = props.baseWidth;
        latest.current = event.clientX;
        setDragging(true);
      }}
      onPointerMove={(event) => {
        if (capture.current?.id !== event.pointerId) return;
        latest.current = event.clientX;
        frame.current ??= requestAnimationFrame(() => {
          frame.current = null;
          callback.current(base.current + (latest.current - origin.current));
        });
      }}
      onPointerUp={(event) => {
        if (capture.current?.id !== event.pointerId) return;
        callback.current(base.current + (event.clientX - origin.current));
        endDrag();
      }}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
    />
  );
}
