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
}

/** Props for the section. */
export interface PluginsSectionProps {
  plugins: InventoryRow[];
  loading: boolean;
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
}: PluginsSectionProps): React.ReactNode {
  const [query, setQuery] = useState("");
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
                        : row.trusted
                          ? "trusted"
                          : "not trusted"
                    }
                    tag={
                      row.loaded ? (
                        <Tag tone="success">loaded</Tag>
                      ) : row.trusted ? (
                        <Tag tone="warning">trusted</Tag>
                      ) : (
                        <Tag tone="neutral">not trusted</Tag>
                      )
                    }
                    expanded={expanded}
                    onToggle={toggle}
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
      <button
        type="button"
        className={inventoryCss.cardContent}
        aria-expanded={open}
        aria-label={`${title}, ${row.id}, ${props.stateText}`}
        onClick={() => props.onToggle(props.rowKey)}
      >
        <span className={inventoryCss.cardMainRow}>
          <strong className={inventoryCss.cardTitle} title={row.id}>
            {title}
          </strong>
          <span className={inventoryCss.cardTrailing}>
            {props.tag}
            <IconChevronDownOutlineRegular
              className={inventoryCss.chevron}
              size={12}
              aria-hidden="true"
            />
          </span>
        </span>
        <span className={inventoryCss.cardDescription}>
          {row.contributes.join(", ") || "—"}
          {row.reason !== "" ? ` · ${row.reason}` : ""}
        </span>
        <span className={inventoryCss.cardMeta}>
          <code className={inventoryCss.cardIdentity}>{row.id}</code>
        </span>
      </button>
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

/**
 * The short display name of one entry: dsh's `moduleShortName`, adapted to the
 * OpenSAC id shape (`builtin:core-tools` → `core-tools`).
 */
function shortName(id: string): string {
  const colon = id.indexOf(":");
  return colon === -1 ? id : id.slice(colon + 1);
}
