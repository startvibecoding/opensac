// The Plugins section (dsh `ui-settings-plugin-inventory`
// `PluginInventorySettingsTab`), rebuilt over the OpenSAC Core projection.
//
// The original is a read-only inventory: a search box over a two-column card
// grid, grouped by scope (an Agent preset's composition, then the global
// plane), where each card expands into the identity and facts behind its status.
// Its sheet comes from the vendored upstream module, so the cards, chips,
// status tags, group headers, and expanded detail grid are dsh's own.
//
// What changes is only where the rows come from. dsh reads one Host inventory
// snapshot; the OpenSAC Core projects two layers through `manage.plugins.list`:
// the built-ins this build compiles in, and the packages discovered on disk. Both
// render here as the same card, because to a user they answer the same question.

import { useState } from "react";

import { Tag } from "../../vendored/primitives/Tag.tsx";
import { IconChevronDownOutlineRegular } from "../../vendored/primitives/icons/index.tsx";
import { IconSearchOutlineRegular } from "../../vendored/primitives/icons/index.tsx";
import inventoryCss from "../../vendored/screens/plugin-inventory/PluginInventorySettingsTab.module.css";
import type { CorePluginWebuiClient } from "../core-client.ts";
import type { DshPluginRuntime } from "../dsh-plugin-runtime.ts";
import type { SettingsStore } from "../settings-store.ts";
import {
  DshSlot,
  useDshPluginStatuses,
  useDshSlotEntries,
} from "./dsh_slots.tsx";

/** One row the panel renders: a built-in capability or a package. */
interface InventoryRow {
  id: string;
  /** `"builtin"` for compiled-in capabilities, otherwise the discovery layer. */
  source: string;
  apiVersion: number;
  contributes: string[];
  trusted: boolean;
  loaded: boolean;
  enabled: boolean;
  reason: string;
  webuiClient?: CorePluginWebuiClient;
}

/** Props for the section. */
export interface PluginsSectionProps {
  plugins: InventoryRow[];
  loading: boolean;
  store?: SettingsStore;
  webuiPlugins?: DshPluginRuntime;
}

/**
 * Renders the read-only plugin inventory.
 *
 * Scope groups mirror the two layers the Core projects: "Built-in capabilities"
 * (compiled in, trusted by construction) and "Plugin packages" (discovered on
 * disk, gated by an explicit trust grant). Both use the same expandable card, so
 * one surface answers "what is this, is it on, and why".
 */
export function PluginsSection({
  plugins,
  loading,
  store,
  webuiPlugins,
}: PluginsSectionProps): React.ReactNode {
  const [query, setQuery] = useState("");
  const [busyPlugin, setBusyPlugin] = useState("");
  const [busyWebui, setBusyWebui] = useState("");
  const clientStatuses = useDshPluginStatuses(webuiPlugins);
  const builtinWebuiStatuses = clientStatuses.filter(
    (status) => status.source === "builtin",
  );
  const packageWebuiStatuses = clientStatuses.filter(
    (status) => status.source !== "builtin",
  );
  const pluginCards = useDshSlotEntries(webuiPlugins, "settings.plugin.item");
  const pluginTabs = useDshSlotEntries(webuiPlugins, "settings.plugins.tab");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [builtinOpen, setBuiltinOpen] = useState(true);
  const [packagesOpen, setPackagesOpen] = useState(true);

  const normalized = query.trim().toLocaleLowerCase();
  const searching = normalized !== "";
  const matches = (row: InventoryRow): boolean =>
    normalized === "" ||
    [row.id, row.reason, row.contributes.join(" "), row.source].some((value) =>
      value.toLocaleLowerCase().includes(normalized),
    );
  const builtins = plugins
    .filter((row) => row.source === "builtin")
    .filter(matches);
  const packages = plugins
    .filter((row) => row.source !== "builtin")
    .filter(matches);
  const nothingMatches =
    searching && builtins.length === 0 && packages.length === 0;

  const toggle = (key: string): void => {
    setExpanded((current) => (current === key ? null : key));
  };

  return (
    <div className={inventoryCss.section} aria-busy={loading}>
      {loading && (
        <div className={inventoryCss.cards} role="status">
          <span className={inventoryCss.visuallyHidden}>Loading plugins…</span>
          {[0, 1, 2, 3].map((slot) => (
            <div
              key={slot}
              className={inventoryCss.skeletonCard}
              aria-hidden="true"
            >
              <span className={inventoryCss.skeletonBar} />
              <span className={inventoryCss.skeletonBar} />
            </div>
          ))}
        </div>
      )}

      <div className={inventoryCss.catalog}>
        <label className={inventoryCss.search}>
          <IconSearchOutlineRegular aria-hidden="true" />
          <span className={inventoryCss.visuallyHidden}>Search plugins</span>
          <input
            type="search"
            value={query}
            placeholder="Search plugins"
            aria-label="Search plugins"
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        </label>

        {nothingMatches && (
          <p className={inventoryCss.status}>No plugins match that search.</p>
        )}

        {builtins.length > 0 && (
          <section className={inventoryCss.group} data-plugin-scope="builtin">
            <div className={inventoryCss.groupTitleRow}>
              <button
                type="button"
                className={inventoryCss.groupToggle}
                aria-expanded={searching || builtinOpen}
                onClick={() => setBuiltinOpen((open) => !open)}
              >
                <IconChevronDownOutlineRegular
                  className={inventoryCss.chevron}
                  size={12}
                  aria-hidden="true"
                />
                <span className={inventoryCss.groupTitle}>
                  Built-in capabilities
                </span>
              </button>
            </div>
            <p className={inventoryCss.groupSub}>
              Compiled into this build · trusted by construction
            </p>
            {(searching || builtinOpen) && (
              <ul className={inventoryCss.cards}>
                {builtins.map((row) => (
                  <PluginCard
                    key={`builtin:${row.id}`}
                    rowKey={`builtin:${row.id}`}
                    row={row}
                    stateText={row.enabled ? "enabled" : "disabled"}
                    tag={
                      row.enabled ? null : <Tag tone="neutral">disabled</Tag>
                    }
                    expanded={expanded}
                    onToggle={toggle}
                    toggle={
                      store !== undefined && isSwitchableBuiltin(row.id)
                        ? (next) => {
                            if (busyPlugin !== "") return;
                            setBusyPlugin(row.id);
                            void store
                              .setBuiltinPluginEnabled(row.id, next)
                              .finally(() => setBusyPlugin(""));
                          }
                        : undefined
                    }
                    busy={busyPlugin === row.id}
                  />
                ))}
              </ul>
            )}
          </section>
        )}

        <section className={inventoryCss.group} data-plugin-scope="packages">
          <div className={inventoryCss.groupTitleRow}>
            <button
              type="button"
              className={inventoryCss.groupToggle}
              aria-expanded={searching || packagesOpen}
              onClick={() => setPackagesOpen((open) => !open)}
            >
              <IconChevronDownOutlineRegular
                className={inventoryCss.chevron}
                size={12}
                aria-hidden="true"
              />
              <span className={inventoryCss.groupTitle}>Plugin packages</span>
            </button>
          </div>
          <p className={inventoryCss.groupSub}>
            Discovered from the global, project, or declared plugin paths
          </p>
          {(searching || packagesOpen) &&
            (packages.length > 0 ? (
              <ul className={inventoryCss.cards}>
                {packages.map((row) => (
                  <PluginCard
                    key={`${row.source}:${row.id}`}
                    rowKey={`${row.source}:${row.id}`}
                    row={row}
                    stateText={
                      row.loaded
                        ? "loaded"
                        : hasUsableWebuiClient(row)
                          ? "WebUI client"
                          : row.trusted
                            ? "trusted"
                            : "not trusted"
                    }
                    tag={
                      row.loaded ? (
                        <Tag tone="success">loaded</Tag>
                      ) : hasUsableWebuiClient(row) ? (
                        <Tag tone="info">WebUI client</Tag>
                      ) : row.trusted ? (
                        <Tag tone="warning">trusted</Tag>
                      ) : (
                        <Tag tone="neutral">not trusted</Tag>
                      )
                    }
                    expanded={expanded}
                    onToggle={toggle}
                    toggle={
                      store !== undefined
                        ? (next) => {
                            if (busyPlugin !== "") return;
                            setBusyPlugin(row.id);
                            void store
                              .setPluginEnabled(row.id, next)
                              .then(() => webuiPlugins?.reloadPackages())
                              .finally(() => setBusyPlugin(""));
                          }
                        : undefined
                    }
                    busy={busyPlugin === row.id}
                  />
                ))}
              </ul>
            ) : (
              <p className={inventoryCss.status}>
                No plugin packages discovered. Install one with{" "}
                <code>opensac plugin install &lt;package-directory&gt;</code>.
              </p>
            ))}
        </section>

        {webuiPlugins !== undefined && builtinWebuiStatuses.length > 0 && (
          <section
            className={inventoryCss.group}
            data-plugin-scope="webui-builtin"
          >
            <div className={inventoryCss.groupTitleRow}>
              <span className={inventoryCss.groupTitle}>
                Built-in WebUI plugins
              </span>
            </div>
            <p className={inventoryCss.groupSub}>
              Compiled into this WebUI bundle · trusted by construction
            </p>
            <ul className={inventoryCss.cards}>
              {builtinWebuiStatuses.map((status) => (
                <li
                  key={`webui-builtin:${status.id}`}
                  className={inventoryCss.card}
                  data-open="true"
                >
                  <div className={inventoryCss.cardContent}>
                    <span className={inventoryCss.cardMainRow}>
                      <strong
                        className={inventoryCss.cardTitle}
                        title={status.id}
                      >
                        {status.packageName || shortName(status.id)}
                      </strong>
                      <span className={inventoryCss.cardTrailing}>
                        <Tag tone={statusTone(status.state)}>
                          {status.state}
                        </Tag>
                        {webuiPlugins !== undefined && (
                          <button
                            type="button"
                            className="plugin-button"
                            aria-label={`${
                              webuiPlugins.isBuiltinEnabled(status.id)
                                ? "Disable"
                                : "Enable"
                            } ${status.packageName || shortName(status.id)}`}
                            disabled={busyWebui !== ""}
                            onClick={() => {
                              if (busyWebui !== "") return;
                              const next = !webuiPlugins.isBuiltinEnabled(
                                status.id,
                              );
                              setBusyWebui(status.id);
                              void webuiPlugins
                                .setBuiltinEnabled(status.id, next)
                                .finally(() => setBusyWebui(""));
                            }}
                          >
                            {busyWebui === status.id
                              ? "Saving…"
                              : webuiPlugins.isBuiltinEnabled(status.id)
                                ? "Disable"
                                : "Enable"}
                          </button>
                        )}
                      </span>
                    </span>
                    <span className={inventoryCss.cardDescription}>
                      {status.reason !== ""
                        ? status.reason
                        : (status.description ?? "")}
                    </span>
                    <span className={inventoryCss.cardMeta}>
                      <code className={inventoryCss.cardIdentity}>
                        {status.id}
                      </code>
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {webuiPlugins !== undefined && packageWebuiStatuses.length > 0 && (
          <section
            className={inventoryCss.group}
            data-plugin-scope="webui-client"
          >
            <div className={inventoryCss.groupTitleRow}>
              <span className={inventoryCss.groupTitle}>
                WebUI client plugins
              </span>
            </div>
            <p className={inventoryCss.groupSub}>
              DSH browser-half bundles loaded in this page
            </p>
            <ul className={inventoryCss.cards}>
              {packageWebuiStatuses.map((status) => (
                <li
                  key={`webui-client:${status.id}`}
                  className={inventoryCss.card}
                  data-open="true"
                >
                  <div className={inventoryCss.cardContent}>
                    <span className={inventoryCss.cardMainRow}>
                      <strong
                        className={inventoryCss.cardTitle}
                        title={status.id}
                      >
                        {shortName(status.id)}
                      </strong>
                      <span className={inventoryCss.cardTrailing}>
                        <Tag tone={statusTone(status.state)}>
                          {status.state}
                        </Tag>
                      </span>
                    </span>
                    <span className={inventoryCss.cardDescription}>
                      {status.reason !== ""
                        ? status.reason
                        : `loaded ${status.modules.length} module(s)`}
                    </span>
                    <span className={inventoryCss.cardMeta}>
                      <code className={inventoryCss.cardIdentity}>
                        {status.packageName}
                      </code>
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {webuiPlugins !== undefined &&
          (pluginCards.length > 0 || pluginTabs.length > 0) && (
            <section
              className={inventoryCss.group}
              data-plugin-scope="webui-panels"
            >
              <div className={inventoryCss.groupTitleRow}>
                <span className={inventoryCss.groupTitle}>Plugin panels</span>
              </div>
              <p className={inventoryCss.groupSub}>
                Interfaces contributed through the DSH slots API
              </p>
              <div className={inventoryCss.cards}>
                <DshSlot runtime={webuiPlugins} name="settings.plugins.tab" />
                <DshSlot
                  runtime={webuiPlugins}
                  name="settings.plugin.item"
                  excludePlugins={[
                    ...new Set(pluginTabs.map((entry) => entry.pluginId)),
                  ]}
                />
              </div>
            </section>
          )}
      </div>
    </div>
  );
}

/** One expandable inventory card (dsh `PluginCard`). */
function PluginCard(props: {
  rowKey: string;
  row: InventoryRow;
  stateText: string;
  tag: React.ReactNode;
  expanded: string | null;
  onToggle: (key: string) => void;
  toggle?: (next: boolean) => void;
  busy?: boolean;
}): React.ReactNode {
  const { row } = props;
  const open = props.expanded === props.rowKey;
  // The card title is the capability's own name; the id stays as the code chip
  // so a built-in reads as `browser` with `builtin:browser` underneath, exactly
  // the way dsh separates a module title from its Loader entry id.
  const title = shortName(row.id);
  return (
    <li
      className={inventoryCss.card}
      data-plugin-entry={row.id}
      data-open={open ? "true" : undefined}
      // `data-failed` is reserved for a row discovery actually rejected. A
      // capability that is simply switched off (`builtin:browser` with no
      // session enabling it) is a normal disabled state, not a failure.
      data-failed={
        row.source !== "builtin" && !row.enabled ? "true" : undefined
      }
    >
      <div
        className={inventoryCss.cardContent}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-label={`${title}, ${row.id}, ${props.stateText}`}
        onClick={() => props.onToggle(props.rowKey)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            props.onToggle(props.rowKey);
          }
        }}
      >
        <span className={inventoryCss.cardMainRow}>
          <strong className={inventoryCss.cardTitle} title={row.id}>
            {title}
          </strong>
          <span className={inventoryCss.cardTrailing}>
            {props.tag}
            {props.toggle !== undefined && (
              <button
                type="button"
                className="plugin-button"
                disabled={props.busy === true}
                aria-label={`${row.enabled ? "Disable" : "Enable"} ${title}`}
                onClick={(event) => {
                  event.stopPropagation();
                  props.toggle?.(!row.enabled);
                }}
              >
                {props.busy === true
                  ? "Saving…"
                  : row.enabled
                    ? "Disable"
                    : "Enable"}
              </button>
            )}
            <IconChevronDownOutlineRegular
              className={inventoryCss.chevron}
              size={12}
              aria-hidden="true"
            />
          </span>
        </span>
        <span className={inventoryCss.cardDescription}>
          {row.contributes.join(", ") || "—"}
          {row.webuiClient !== undefined && row.webuiClient.declared
            ? ` · WebUI client ${row.webuiClient.available ? row.webuiClient.platform : "incompatible"}`
            : ""}
          {row.reason !== "" && !(hasUsableWebuiClient(row) && !row.loaded)
            ? ` · ${row.reason}`
            : ""}
        </span>
        <span className={inventoryCss.cardMeta}>
          <code className={inventoryCss.cardIdentity}>{row.id}</code>
        </span>
      </div>
      {open && (
        <div className={inventoryCss.cardDetails}>
          <code className={inventoryCss.entryValue}>{row.id}</code>
          <dl className={inventoryCss.details}>
            <div>
              <dt>Source</dt>
              <dd>{row.source}</dd>
            </div>
            <div>
              <dt>Contributes</dt>
              <dd>{row.contributes.join(", ") || "—"}</dd>
            </div>
            <div>
              <dt>API</dt>
              <dd>{row.apiVersion}</dd>
            </div>
            <div>
              <dt>Configuration</dt>
              <dd>{props.stateText}</dd>
            </div>
            {row.webuiClient !== undefined && row.webuiClient.declared && (
              <div>
                <dt>WebUI client</dt>
                <dd>
                  {row.webuiClient.available
                    ? `available (${row.webuiClient.platform})`
                    : row.webuiClient.reason || "unavailable"}
                  {row.webuiClient.inject.length > 0
                    ? ` · inject: ${row.webuiClient.inject.join(", ")}`
                    : ""}
                </dd>
              </div>
            )}
            {row.reason !== "" && (
              <div>
                <dt>Reason</dt>
                <dd>{row.reason}</dd>
              </div>
            )}
          </dl>
        </div>
      )}
    </li>
  );
}

/** Reports whether a package has a trusted, enabled WebUI client half. */
function hasUsableWebuiClient(row: InventoryRow): boolean {
  return (
    row.trusted &&
    row.enabled &&
    row.webuiClient?.declared === true &&
    row.webuiClient.available === true
  );
}

/** Maps a client-plugin lifecycle state onto the shared Tag tones. */
function statusTone(
  state: string,
): "success" | "warning" | "danger" | "neutral" {
  if (state === "active") return "success";
  if (state === "pending") return "warning";
  if (state === "failed") return "danger";
  return "neutral";
}

/** Compiled-in capabilities that are backed by a settings switch. */
function isSwitchableBuiltin(id: string): boolean {
  return (
    id === "builtin:context-files" ||
    id === "builtin:compaction" ||
    id === "builtin:plan-tool" ||
    id === "builtin:web-tools" ||
    id === "builtin:image-generation" ||
    id === "builtin:artifact"
  );
}

/**
 * The short display name of one entry: dsh's `moduleShortName`, adapted to the
 * OpenSAC id shape (`builtin:core-tools` → `core-tools`).
 */
function shortName(id: string): string {
  const colon = id.indexOf(":");
  return colon === -1 ? id : id.slice(colon + 1);
}
