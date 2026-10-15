// The W1 storyboard: every vendored primitive rendered once, with no Core,
// Runtime, or `src/` import anywhere in the graph.
//
// The build (`npm run webui:storyboard`) bundles this entry with esbuild into
// `webui/dist/`. A test asserts the built CSS carries the `--osa-*` tokens and
// no upstream prefix, and that the bundle's module graph contains nothing from
// `src/` — which is what "renders independently of Core" means here.
//
// Prop shapes are the vendored components' own; nothing here wraps or adapts
// them, so a prop change upstream shows up as a build failure rather than a
// silent divergence.

import { useState } from "react";

import "../src/styles.ts";
import { BrandWordmark } from "../vendored/primitives/BrandWordmark.tsx";
import { Button } from "../vendored/primitives/Button.tsx";
import { Checkbox } from "../vendored/primitives/Checkbox.tsx";
import { CommandText } from "../vendored/primitives/CommandText.tsx";
import { ConfigField } from "../vendored/primitives/ConfigField.tsx";
import { ConnectionIndicator } from "../vendored/primitives/ConnectionIndicator.tsx";
import { DiffBlock } from "../vendored/primitives/DiffBlock.tsx";
import { DisclosureRow } from "../vendored/primitives/DisclosureRow.tsx";
import { FileTypeIcon } from "../vendored/primitives/FileTypeIcon.tsx";
import { FishLogo } from "../vendored/primitives/FishLogo.tsx";
import { FoldToggle } from "../vendored/primitives/FoldToggle.tsx";
import { HoverCard } from "../vendored/primitives/HoverCard.tsx";
import { ImageLightbox } from "../vendored/primitives/ImageLightbox.tsx";
import { ImagePreview } from "../vendored/primitives/ImagePreview.tsx";
import { InlineEditor } from "../vendored/primitives/InlineEditor.tsx";
import { Input } from "../vendored/primitives/Input.tsx";
import { MarkdownText } from "../vendored/primitives/markdown/MarkdownText.tsx";
import { Menu, type MenuEntry } from "../vendored/primitives/Menu.tsx";
import { MenuItemButton } from "../vendored/primitives/Menu.tsx";
import { MenuGroup } from "../vendored/primitives/MenuGroup.tsx";
import { MenuSurface } from "../vendored/primitives/MenuSurface.tsx";
import { Modal } from "../vendored/primitives/Modal.tsx";
import { PathLabel } from "../vendored/primitives/PathLabel.tsx";
import { Pill } from "../vendored/primitives/Pill.tsx";
import { SegmentedControl } from "../vendored/primitives/SegmentedControl.tsx";
import { SegmentedTabs } from "../vendored/primitives/SegmentedTabs.tsx";
import { StateDot } from "../vendored/primitives/StateDot.tsx";
import { Switch } from "../vendored/primitives/Switch.tsx";
import { Tag } from "../vendored/primitives/Tag.tsx";
import { TextShimmer } from "../vendored/primitives/TextShimmer.tsx";

const SAMPLE_IMAGE =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

/** One markdown chrome object, shared by every renderer on the page. */
const MARKDOWN_LABELS = {
  code: {
    copyLabel: "Copy",
    copiedLabel: "Copied",
    toolbarLabels: {
      codeLabel: "Code",
      wrapLabel: "Wrap",
      unwrapLabel: "No wrap",
    },
  },
  footnotes: "Footnotes",
} as const;

const MARKDOWN_SAMPLE = `# Heading

A paragraph with **bold**, *emphasis*, \`inline code\`, and a [link](https://example.com).

- list item one
- list item two

> a block quote

| column | value |
| --- | --- |
| a | 1 |

\`\`\`ts
const answer: number = 42;
\`\`\`

Inline math $e^{i\\pi} = -1$ stays literal while streaming.
`;

const DIFF_LABELS = {
  codeLabel: "Code",
  wrapLabel: "Wrap",
  unwrapLabel: "No wrap",
  copy: "Copy",
  copied: "Copied",
  collapseAria: "Collapse",
  expandAria: (hidden: number) => `Expand ${hidden} more`,
  collapse: "Collapse",
  expand: (hidden: number) => `${hidden} more`,
} as const;

const MENU_ENTRIES: readonly MenuEntry[] = [
  { type: "label", id: "group", text: "Group" },
  { id: "first", label: "First" },
  { type: "separator", id: "rule" },
  { id: "second", label: "Second", danger: true },
];

interface SectionProps {
  title: string;
  children: React.ReactNode;
}

function Section({ title, children }: SectionProps): React.ReactNode {
  return (
    <section className="storyboard-section">
      <h2>{title}</h2>
      <div className="storyboard-row">{children}</div>
    </section>
  );
}

export function Storyboard(): React.ReactNode {
  const [modalOpen, setModalOpen] = useState(false);
  const [draft, setDraft] = useState("inline editable text");
  const [enabled, setEnabled] = useState(true);
  const [checked, setChecked] = useState(true);
  const [mode, setMode] = useState("agent");
  const [tab, setTab] = useState("overview");
  const [disclosure, setDisclosure] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [model, setModel] = useState("step-5-preview");
  return (
    <main className="storyboard">
      <header className="storyboard-header">
        <BrandWordmark size={24} />
        <FishLogo size={32} />
        <h1>OpenSAC WebUI primitives</h1>
        <p>
          Vendored presentation layer (W1): design tokens plus the primitive
          atoms, rendered without any Core dependency.
        </p>
      </header>

      <Section title="Button">
        <Button variant="primary">Primary</Button>
        <Button variant="outline">Outline</Button>
        <Button variant="toolbar">Toolbar</Button>
        <Button variant="ghost">Ghost</Button>
        <Button size="sm" variant="primary">
          Small
        </Button>
        <Button disabled>Disabled</Button>
      </Section>

      <Section title="Input">
        <Input aria-label="sample input" placeholder="Type something" />
        <InlineEditor
          label="Draft"
          value={draft}
          onChange={setDraft}
          onSave={() => setDraft(draft)}
          onCancel={() => setDraft("")}
        />
      </Section>

      <Section title="Selection">
        <Checkbox checked={checked} onChange={setChecked} label="Checkbox" />
        <Switch checked={enabled} onChange={setEnabled} label="Switch" />
        <SegmentedControl
          id="mode"
          label="Execution mode"
          value={mode}
          onChange={setMode}
          options={[
            { value: "plan", label: "Plan" },
            { value: "agent", label: "Agent" },
            { value: "yolo", label: "Yolo" },
          ]}
        />
        <SegmentedTabs
          label="Tabs"
          value={tab}
          onChange={setTab}
          items={[
            {
              value: "overview",
              label: "Overview",
              id: "tab-overview",
              panelId: "panel-overview",
            },
            {
              value: "usage",
              label: "Usage",
              id: "tab-usage",
              panelId: "panel-usage",
            },
          ]}
        />
      </Section>

      <Section title="Status">
        <Pill active>active pill</Pill>
        <Pill>pill</Pill>
        <Tag tone="outline">outline</Tag>
        <Tag tone="solid">solid</Tag>
        <Tag tone="neutral">neutral</Tag>
        <Tag tone="quiet">quiet</Tag>
        <StateDot state="done" />
        <StateDot state="warning" />
        <StateDot state="ongoing" />
        <StateDot state="error" />
        <StateDot state="idle" />
        <ConnectionIndicator
          state="disconnected"
          disconnectedLabel="Disconnected. Reconnect?"
          connectingLabel="Reconnecting"
          recoveredLabel="Reconnected"
          reconnectActionLabel="Reconnect now"
          restartActionLabel="Replace the active attempt"
          onReconnect={() => undefined}
        />
        <ConnectionIndicator
          state="connecting"
          disconnectedLabel="Disconnected. Reconnect?"
          connectingLabel="Reconnecting"
          recoveredLabel="Reconnected"
          reconnectActionLabel="Reconnect now"
          restartActionLabel="Replace the active attempt"
          onReconnect={() => undefined}
        />
        <ConnectionIndicator
          state="recovered"
          disconnectedLabel="Disconnected. Reconnect?"
          connectingLabel="Reconnecting"
          recoveredLabel="Reconnected"
          reconnectActionLabel="Reconnect now"
          restartActionLabel="Replace the active attempt"
          onReconnect={() => undefined}
        />
        <TextShimmer active>streaming…</TextShimmer>
      </Section>

      <Section title="Disclosure">
        <DisclosureRow
          icon={<StateDot state="done" />}
          title="Disclosure row"
          open={disclosure}
          expandable
          onToggle={() => setDisclosure((open) => !open)}
        >
          <p>Revealed content.</p>
        </DisclosureRow>
        <FoldToggle
          className={undefined}
          expanded={disclosure}
          hidden={2}
          labels={{
            collapseAria: "Collapse",
            expandAria: (hidden: number) => `Expand ${hidden} more`,
            collapse: "Collapse",
            expand: (hidden: number) => `${hidden} more`,
          }}
          onToggle={() => setDisclosure((open) => !open)}
        />
        <HoverCard
          anchor={<Button variant="ghost">hover me</Button>}
          content={<p>Hover card body.</p>}
        />
      </Section>

      <Section title="Menu">
        <Menu
          open={menuOpen}
          anchor={
            <Button variant="outline" onClick={() => setMenuOpen(true)}>
              Open menu
            </Button>
          }
          items={MENU_ENTRIES}
          onClose={() => setMenuOpen(false)}
        />
        <MenuSurface>
          <MenuGroup label="Surface group">
            <MenuItemButton onSelect={() => setMenuOpen(false)}>
              Surface item
            </MenuItemButton>
          </MenuGroup>
        </MenuSurface>
      </Section>

      <Section title="Command and config">
        <CommandText text="npm run check" label="npm run check" />
        <ConfigField
          label="Model"
          value={model}
          secret={false}
          choices={[]}
          disabled={false}
          overridden={false}
          invalid={false}
          labels={{
            reset: "Reset",
            inherited: "Inherited",
            invalid: "Invalid",
          }}
          onChange={setModel}
          onReset={() => setModel("")}
        />
      </Section>

      <Section title="Media">
        <ImagePreview
          src={SAMPLE_IMAGE}
          alt="sample"
          loadingLabel="Loading"
          failedLabel="Failed"
        />
        <ImageLightbox
          src={SAMPLE_IMAGE}
          alt="sample"
          labels={{ dialog: "Sample image", close: "Close" }}
          onClose={() => {}}
        />
      </Section>

      <Section title="Modal">
        <Button variant="primary" onClick={() => setModalOpen(true)}>
          Open modal
        </Button>
        <Modal
          open={modalOpen}
          onClose={() => setModalOpen(false)}
          title="Sample modal"
          closeLabel="Close"
        >
          <p>Modal body rendered through the vendored atoms.</p>
        </Modal>
      </Section>

      <Section title="Markdown">
        <div className="storyboard-block">
          <MarkdownText text={MARKDOWN_SAMPLE} labels={MARKDOWN_LABELS} />
        </div>
        <div className="storyboard-block">
          <MarkdownText
            text={MARKDOWN_SAMPLE}
            streaming
            labels={MARKDOWN_LABELS}
          />
        </div>
        <div className="storyboard-block">
          <MarkdownText
            text={MARKDOWN_SAMPLE}
            variant="compact"
            labels={MARKDOWN_LABELS}
          />
        </div>
      </Section>

      <Section title="Diff">
        <DiffBlock
          diffs={[
            {
              path: "src/example.ts",
              oldText: "const answer = 41;\n",
              newText: "const answer = 42;\n",
            },
          ]}
          labels={DIFF_LABELS}
        />
      </Section>

      <Section title="Files">
        <FileTypeIcon path="src/main.ts" />
        <FileTypeIcon path="README.md" />
        <FileTypeIcon path="photo.png" />
        <FileTypeIcon path="Dockerfile" />
        <FileTypeIcon path="data.csv" />
        <PathLabel path="/home/free/src/opensac/src/core/server.ts" />
        <PathLabel path="relative/path/to-a-very-long-file-name.ts" />
      </Section>
    </main>
  );
}
