// Built-in WebUI plugin: session expert binding and inspection.
//
// Mirrors the MothX experts view through the Core's session-scoped expert
// projection (`expert.list` / `expert.show` / `expert.state` / `expert.set` and
// `session.fork` for switching a bound expert). Binding stays Runtime-owned;
// switching a non-empty binding forks through the Core so history is preserved.

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { IconUsersOutlineMedium } from "../../vendored/primitives/icons/index.tsx";
import {
  errorMessage,
  localized,
  PluginBadge,
  PluginButton,
  PluginEmpty,
  PluginPage,
  PluginSection,
  shortId,
  useCoreData,
  useHostState,
} from "./kit.tsx";
import type { BuiltinWebuiPlugin, WebuiPluginComponentProps } from "./types.ts";

interface LocalizedText {
  zh: string;
  en: string;
}

interface ExpertSummary {
  name: string;
  displayName: LocalizedText;
  expertType: string;
  source: string;
  invalid: boolean;
  invalidReason: string;
}

interface ExpertMember {
  id: string;
  name: LocalizedText;
  profession: LocalizedText;
  role: string;
}

interface ExpertBundle {
  name: string;
  displayName: LocalizedText;
  expertType: string;
  invalid: boolean;
  invalidReason: string;
  members: ExpertMember[];
}

interface ExpertState {
  expertId: string;
}

interface ExpertData {
  experts: ExpertSummary[];
  state: ExpertState;
}

const EMPTY_DATA: ExpertData = { experts: [], state: { expertId: "" } };

export const EXPERTS_WEBUI_PLUGIN: BuiltinWebuiPlugin = {
  id: "builtin:webui-experts",
  name: "Experts",
  description:
    "Browse session experts and teams, inspect their members, and bind or switch the active session expert.",
  panels: [
    {
      id: "experts",
      label: "Experts",
      order: 30,
      icon: IconUsersOutlineMedium,
      component: ExpertsPanel,
    },
  ],
};

function ExpertsPanel({ core }: WebuiPluginComponentProps): ReactNode {
  const host = useHostState(core);
  const sessionId = host.activeSessionId;
  const [selectedId, setSelectedId] = useState("");
  const [busy, setBusy] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");

  const query = useCoreData<ExpertData>(
    core,
    `experts:${sessionId}`,
    async () => {
      if (sessionId === "") return EMPTY_DATA;
      const [experts, state] = await Promise.all([
        core.call<ExpertSummary[]>("expert.list", { sessionId }),
        core.call<ExpertState>("expert.state", { sessionId }),
      ]);
      return {
        experts: Array.isArray(experts) ? experts : [],
        state: { expertId: state?.expertId ?? "" },
      };
    },
    EMPTY_DATA,
  );

  const boundId = query.data.state.expertId;
  useEffect(() => {
    if (sessionId === "") {
      setSelectedId("");
      return;
    }
    if (boundId !== "") {
      setSelectedId(boundId);
      return;
    }
    setSelectedId((current) => {
      if (
        current !== "" &&
        query.data.experts.some((expert) => expert.name === current)
      ) {
        return current;
      }
      return query.data.experts.find((expert) => !expert.invalid)?.name ?? "";
    });
  }, [sessionId, boundId, query.data.experts]);

  const detail = useCoreData<ExpertBundle | null>(
    core,
    `expert-detail:${sessionId}:${selectedId}`,
    async () => {
      if (sessionId === "" || selectedId === "") return null;
      return await core.call<ExpertBundle>("expert.show", {
        sessionId,
        expertId: selectedId,
      });
    },
    null,
  );

  const selectedSummary =
    query.data.experts.find((expert) => expert.name === selectedId) ?? null;

  const bind = async (): Promise<void> => {
    if (sessionId === "" || selectedId === "" || busy !== "") return;
    setBusy("bind");
    setActionError("");
    setNotice("");
    try {
      if (boundId !== "" && boundId !== selectedId) {
        if (
          typeof window !== "undefined" &&
          !window.confirm(
            `Switching from "${boundId}" to "${selectedId}" forks this session. Continue?`,
          )
        ) {
          return;
        }
        const child = await core.call<{ sessionId: string }>("session.fork", {
          sessionId,
          expertId: selectedId,
          titleMode: "",
        });
        if (typeof child?.sessionId === "string" && child.sessionId !== "") {
          setNotice(
            `Forked session ${shortId(child.sessionId)} with expert ${selectedId}.`,
          );
          core.selectSession(child.sessionId);
        }
        return;
      }
      await core.call("expert.set", { sessionId, expertId: selectedId });
      setNotice(`Bound expert ${selectedId}.`);
      query.reload();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusy("");
    }
  };

  const unbind = async (): Promise<void> => {
    if (sessionId === "" || boundId === "" || busy !== "") return;
    setBusy("unbind");
    setActionError("");
    setNotice("");
    try {
      await core.call("expert.set", { sessionId, expertId: "" });
      setNotice(`Unbound expert ${boundId}.`);
      query.reload();
    } catch (caught) {
      setActionError(errorMessage(caught));
    } finally {
      setBusy("");
    }
  };

  if (sessionId === "") {
    return (
      <PluginPage
        title="Experts"
        subtitle="Bind an expert or expert team to the active session."
      >
        <PluginSection>
          <PluginEmpty>
            Start or select a session first; experts are bound to a session
            identity owned by the Core.
          </PluginEmpty>
        </PluginSection>
      </PluginPage>
    );
  }

  return (
    <PluginPage
      title="Experts"
      subtitle={`Session ${shortId(sessionId)} · expert bundles resolved by the Core.`}
      actions={
        <>
          {boundId !== "" && (
            <PluginBadge tone="success">bound: {boundId}</PluginBadge>
          )}
          <PluginButton disabled={query.loading} onClick={query.reload}>
            {query.loading ? "Refreshing…" : "Refresh"}
          </PluginButton>
        </>
      }
      error={actionError || query.error}
      notice={notice}
    >
      <PluginSection
        title="Current binding"
        actions={
          boundId !== "" ? (
            <PluginButton
              variant="ghost"
              disabled={busy !== ""}
              onClick={() => void unbind()}
            >
              {busy === "unbind" ? "Unbinding…" : "Unbind expert"}
            </PluginButton>
          ) : undefined
        }
      >
        <p className="plugin-muted">
          {boundId === ""
            ? "No expert is bound to this session."
            : `This session is bound to ${boundId}. Switching to another expert forks a child session.`}
        </p>
      </PluginSection>

      <div className="plugin-split">
        <PluginSection title={`Available (${query.data.experts.length})`}>
          {query.loading && query.data.experts.length === 0 && (
            <PluginEmpty>Loading experts…</PluginEmpty>
          )}
          {!query.loading && query.data.experts.length === 0 && (
            <PluginEmpty>
              No expert bundles discovered for this workspace.
            </PluginEmpty>
          )}
          <div className="plugin-list">
            {query.data.experts.map((expert) => (
              <button
                key={expert.name}
                type="button"
                className="plugin-select-row"
                data-active={expert.name === selectedId ? "true" : undefined}
                onClick={() => setSelectedId(expert.name)}
              >
                <span className="plugin-select-row-copy">
                  <strong>{localized(expert.displayName, expert.name)}</strong>
                  <small>
                    {expert.name} · {expert.expertType} · {expert.source}
                  </small>
                </span>
                <span className="plugin-row-badges">
                  {expert.name === boundId && (
                    <PluginBadge tone="success">bound</PluginBadge>
                  )}
                  {expert.invalid && (
                    <PluginBadge tone="danger">invalid</PluginBadge>
                  )}
                </span>
              </button>
            ))}
          </div>
        </PluginSection>

        <PluginSection title="Details">
          {selectedId === "" && (
            <PluginEmpty>Select an expert to inspect it.</PluginEmpty>
          )}
          {detail.loading && detail.data === null && (
            <PluginEmpty>Loading expert bundle…</PluginEmpty>
          )}
          {detail.error !== "" && (
            <div className="plugin-banner plugin-banner-error" role="alert">
              {detail.error}
            </div>
          )}
          {detail.data !== null && (
            <div className="plugin-detail-stack">
              <div>
                <h3 className="plugin-card-title">
                  {localized(detail.data.displayName, detail.data.name)}
                </h3>
                <div className="plugin-card-meta">
                  <PluginBadge>{detail.data.expertType}</PluginBadge>
                  <code className="plugin-code">{detail.data.name}</code>
                </div>
              </div>
              {detail.data.invalid ? (
                <p className="plugin-danger">
                  {detail.data.invalidReason ||
                    "This expert bundle is invalid."}
                </p>
              ) : (
                <>
                  {detail.data.expertType === "team" && (
                    <p className="plugin-muted">
                      Binding a team enables the shared multi-agent capability
                      for this session.
                    </p>
                  )}
                  {detail.data.members.length > 0 && (
                    <div className="plugin-list">
                      {detail.data.members.map((member) => (
                        <div className="plugin-card" key={member.id}>
                          <div className="plugin-card-head">
                            <div className="plugin-card-copy">
                              <strong>
                                {localized(member.name, member.id)}
                              </strong>
                              <span className="plugin-muted">
                                {localized(member.profession, member.id)}
                              </span>
                            </div>
                            <PluginBadge>{member.role || "member"}</PluginBadge>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="plugin-form-actions">
                    {selectedId === boundId ? (
                      <PluginBadge tone="success">already bound</PluginBadge>
                    ) : (
                      <PluginButton
                        variant="primary"
                        disabled={
                          busy !== "" || selectedSummary?.invalid === true
                        }
                        onClick={() => void bind()}
                      >
                        {busy === "bind"
                          ? "Binding…"
                          : boundId !== ""
                            ? "Switch expert (fork session)"
                            : "Bind expert"}
                      </PluginButton>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </PluginSection>
      </div>
    </PluginPage>
  );
}
