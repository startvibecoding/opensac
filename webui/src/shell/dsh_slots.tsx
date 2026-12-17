// React bridge for dsh WebUI slot contributions.
//
// The plugin runtime owns the slot registry; this file only renders the entries
// the OpenSAC shell has an owner for. Each entry is isolated in an error
// boundary so a broken plugin component cannot take down the conversation or
// settings screen.

import {
  Component,
  createElement,
  useCallback,
  useSyncExternalStore,
} from "react";
import type { ElementType, ReactNode } from "react";

import {
  slotEntryProps,
  type DshClientPluginStatus,
  type DshPluginRuntime,
  type DshSlotEntry,
} from "../dsh-plugin-runtime.ts";

/** Props for one owned slot location. */
export interface DshSlotProps {
  runtime: DshPluginRuntime | undefined;
  name: string;
  /** Keyed slots render only entries registered for this key. */
  slotKey?: string;
  /** List slots can select one contribution by its stable id. */
  entryId?: string;
  /** Skip contributions owned by these plugin ids. */
  excludePlugins?: readonly string[];
  /** Owner-provided props (for example `close` for settings.section). */
  ownerProps?: Record<string, unknown>;
  /** Optional wrapper for list-like surfaces. */
  renderEntry?: (node: ReactNode, entry: DshSlotEntry) => ReactNode;
}

const EMPTY_ENTRIES: DshSlotEntry[] = [];
const EMPTY_STATUSES: DshClientPluginStatus[] = [];

/** Subscribes to one slot's entries. */
export function useDshSlotEntries(
  runtime: DshPluginRuntime | undefined,
  name: string,
): DshSlotEntry[] {
  const subscribe = useCallback(
    (listener: () => void) =>
      runtime === undefined ? () => {} : runtime.subscribeSlot(name, listener),
    [runtime, name],
  );
  const getSnapshot = useCallback(
    () => (runtime === undefined ? EMPTY_ENTRIES : runtime.slotEntries(name)),
    [runtime, name],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Subscribes to the dsh WebUI client-plugin status projection. */
export function useDshPluginStatuses(
  runtime: DshPluginRuntime | undefined,
): DshClientPluginStatus[] {
  const subscribe = useCallback(
    (listener: () => void) =>
      runtime === undefined ? () => {} : runtime.subscribe(listener),
    [runtime],
  );
  const getSnapshot = useCallback(
    () => (runtime === undefined ? EMPTY_STATUSES : runtime.statuses()),
    [runtime],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Renders every entry registered into one slot. */
export function DshSlot({
  runtime,
  name,
  slotKey,
  entryId,
  excludePlugins,
  ownerProps,
  renderEntry,
}: DshSlotProps): ReactNode {
  const entries = useDshSlotEntries(runtime, name);
  if (runtime === undefined) return null;
  const selected = entries.filter(
    (entry) =>
      (slotKey === undefined || entry.key === slotKey) &&
      (entryId === undefined || entry.id === entryId) &&
      (excludePlugins === undefined ||
        !excludePlugins.includes(entry.pluginId)),
  );
  if (selected.length === 0) return null;
  return (
    <>
      {selected.map((entry) => {
        const props = slotEntryProps(runtime, entry, {
          ...(ownerProps ?? {}),
          renderSlot: renderChildSlot(runtime, entry),
        });
        const node = (
          <SlotErrorBoundary key={`${entry.name}:${entry.sequence}`}>
            <PluginComponent entry={entry} props={props} />
          </SlotErrorBoundary>
        );
        return (
          <SlotEntryFragment key={`${entry.name}:${entry.sequence}`}>
            {renderEntry === undefined ? node : renderEntry(node, entry)}
          </SlotEntryFragment>
        );
      })}
    </>
  );
}

function SlotEntryFragment({ children }: { children: ReactNode }): ReactNode {
  return <>{children}</>;
}

function PluginComponent({
  entry,
  props,
}: {
  entry: DshSlotEntry;
  props: Record<string, unknown>;
}): ReactNode {
  let component = entry.component as unknown;
  if (
    component !== null &&
    typeof component === "object" &&
    "default" in (component as Record<string, unknown>)
  ) {
    component = (component as Record<string, unknown>)["default"];
  }
  if (typeof component !== "function" && !isReactComponentObject(component)) {
    return null;
  }
  return createElement(
    component as ElementType,
    props as Record<string, unknown>,
  );
}

function isReactComponentObject(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    "$$typeof" in record ||
    typeof record["render"] === "function" ||
    typeof record["type"] === "function"
  );
}

function renderChildSlot(
  runtime: DshPluginRuntime,
  parent: DshSlotEntry,
): (
  name: string,
  keyOrProps?: unknown,
  maybeProps?: Record<string, unknown>,
) => ReactNode {
  return (name, keyOrProps, maybeProps) => {
    let slotKey: string | undefined;
    let ownerProps: Record<string, unknown> = {};
    if (typeof keyOrProps === "string") {
      slotKey = keyOrProps;
      ownerProps = maybeProps ?? {};
    } else if (keyOrProps !== null && typeof keyOrProps === "object") {
      ownerProps = keyOrProps as Record<string, unknown>;
    }
    const key = `${parent.pluginId}:${name}:${slotKey ?? ""}`;
    return (
      <DshSlot
        key={key}
        runtime={runtime}
        name={name}
        slotKey={slotKey}
        ownerProps={ownerProps}
      />
    );
  };
}

class SlotErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    if (this.state.failed) return null;
    return this.props.children;
  }
}
