// The agents dialog (?dialog=agents, ./agents.ts): the agents the signed-in
// account allowed, per agent "May work without an open tab" (Kurviq's server
// tab works on the account's own cloud scenes when no Kurviq tab is open) and
// "Sign out"; for every agent of this browser "Sign out all agents" and "Turn
// agent access off" (also in the MCP dialog, ./ui.tsx). The list comes from
// the server when the dialog opens and when the tab comes back into view.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useDialogFocus } from "../dialogFocus";

import { AgentsError, agentsApi, agentsOpenIn, dayText as day, keyRevokerOf, lastUsedText, searchWithAgents } from "./agents";
import { connection } from "./drive";
import { pairing } from "./pairing";

import type { AgentGrant, AgentsList, CutOff } from "./agents";

const api = agentsApi();

/** this browser's key, revoked on the server before it is replaced (./agents.ts) */
export const keyRevoker = keyRevokerOf({ api, storage: window.localStorage, pairing });

/** at start: keys the server couldn't be told about before are sent again */
export const retryRevocations = () => {
  if (keyRevoker.pending.get().length) {
    keyRevoker.retry().catch(() => undefined);
  }
};

const VIEW_EVENT = "kurviq-agents-view";

const subscribeView = (listener: () => void) => {
  window.addEventListener("popstate", listener);
  window.addEventListener(VIEW_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(VIEW_EVENT, listener);
  };
};

const currentSearch = () => window.location.search;

/** open the agents dialog or close it: a new history entry, so Back goes to where one was */
export const showAgents = (open: boolean) => {
  const search = searchWithAgents(window.location.search, open);
  if (search !== window.location.search) {
    window.history.pushState(window.history.state, "", `${window.location.pathname}${search}${window.location.hash}`);
    window.dispatchEvent(new Event(VIEW_EVENT));
  }
};

const close = () => showAgents(false);

export const AgentsDialogHost = () => {
  const search = useSyncExternalStore(subscribeView, currentSearch);
  return agentsOpenIn(search) ? <AgentsDialog /> : null;
};

const useAgents = (signedIn: boolean) => {
  const [list, setList] = useState<AgentsList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    if (!signedIn) {
      return;
    }
    api.list().then(
      (next) => {
        setList(next);
        setError(null);
      },
      (error_: Error) => setError(error_.message),
    );
  }, [signedIn]);
  useEffect(() => {
    reload();
    const onShow = () => document.visibilityState === "visible" && reload();
    document.addEventListener("visibilitychange", onShow);
    return () => document.removeEventListener("visibilitychange", onShow);
  }, [reload]);
  return { list, setList, error, reload };
};

const AgentsDialog = () => {
  const dialog = useRef<HTMLDialogElement>(null);
  useDialogFocus(dialog, close);
  const { user } = useSyncExternalStore(connection.subscribe, connection.getState);
  const { list, setList, error, reload } = useAgents(!!user);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  // the dialog opened: keys still to revoke are sent again
  useEffect(retryRevocations, []);

  const replace = (agent: AgentGrant) => setList((current) => current && { ...current, agents: current.agents.map((item) => (item.id === agent.id ? agent : item)) });

  const act = (id: string, run: () => Promise<unknown>) => {
    setBusy(id);
    setProblem(null);
    run()
      .catch((error_: Error) => setProblem(error_ instanceof AgentsError && error_.reason ? `${error_.message} ${error_.reason}` : error_.message))
      .finally(() => {
        setBusy(null);
        reload();
      });
  };

  const setWithoutTab = (agent: AgentGrant, on: boolean) => act(agent.id, async () => replace(await api.setWithoutTab(agent.id, on)));

  const signOut = (agent: AgentGrant) => {
    if (window.confirm(`Sign out “${agent.name}”? It asks you to allow it again on its next use.`)) {
      act(agent.id, () => api.signOut(agent.id));
    }
  };

  // the list (not while it failed to load: the error says why)
  const listView = user ? (
    <AgentList list={list} email={list?.account ?? user.email} busy={busy} onSwitch={setWithoutTab} onSignOut={signOut} />
  ) : (
    <p className="kq-settings__info">Sign in to see the agents you allowed.</p>
  );

  return (
    <div className="kq-overlay" onPointerDown={(event) => event.target === event.currentTarget && close()}>
      <dialog open className="kq-dialog kq-settings kq-agents" aria-modal="true" aria-labelledby="kq-agents-title" ref={dialog} data-agents-dialog>
        <div className="kq-dialog__head">
          <h2 id="kq-agents-title">Agents</h2>
          <button type="button" className="kq-close" aria-label="Close" onClick={close}>
            ×
          </button>
        </div>
        <PendingRevocation />
        {error && (
          <p className="kq-settings__error" role="alert">
            {error}
          </p>
        )}
        {problem && (
          <p className="kq-settings__error" role="alert" data-agents-problem>
            {problem}
          </p>
        )}
        {!(error && !list) && listView}
        <AgentKeyActions onOff={close} />
        <div className="scenes-row">
          <button type="button" className="scenes-btn scenes-btn--primary" onClick={close}>
            Done
          </button>
        </div>
      </dialog>
    </div>
  );
};

type ListProps = {
  list: AgentsList | null;
  email: string;
  busy: string | null;
  onSwitch: (agent: AgentGrant, on: boolean) => void;
  onSignOut: (agent: AgentGrant) => void;
};

const AgentList = ({ list, email, busy, onSwitch, onSignOut }: ListProps) => {
  const now = Date.now();
  if (!list) {
    return <p className="kq-muted">Loading your agents…</p>;
  }
  return (
    <>
      <p className="kq-muted">
        Agents you allowed with <strong>{email}</strong>. They work through your open Kurviq tab. With “May work without an open tab”, Kurviq’s server opens your
        own cloud scenes for that agent when no Kurviq tab is open; nobody watches, you see its changes when you open the scene.
      </p>
      {list.agents.length === 0 ? (
        <p className="kq-settings__info" data-agents-empty>
          No agents yet. Connect one with MCP (top right).
        </p>
      ) : (
        <ul className="kq-agents__list" data-agents-list>
          {list.agents.map((agent) => (
            <AgentRow key={agent.id} agent={agent} email={email} now={now} busy={busy} onSwitch={onSwitch} onSignOut={onSignOut} />
          ))}
        </ul>
      )}
    </>
  );
};

type RowProps = { agent: AgentGrant; email: string; now: number; busy: string | null; onSwitch: ListProps["onSwitch"]; onSignOut: ListProps["onSignOut"] };

const AgentRow = ({ agent, email, now, busy, onSwitch, onSignOut }: RowProps) => (
  <li className="kq-agents__item" data-agent={agent.id}>
    <div className="kq-agents__head">
      <div className="kq-agents__text">
        <span className="kq-agents__name">
          {agent.name}
          {agent.legacy && (
            <span className="kq-agents__badge" title="Allowed before agents were listed here: it works with an open Kurviq tab. Allow it again to let it work without one.">
              older sign-in
            </span>
          )}
        </span>
        <span className="kq-settings__detail">
          {agent.redirectHost ? `${agent.redirectHost} · ` : ""}allowed {day(agent.createdAt)} · {lastUsedText(agent.lastUsed, now)}
        </span>
      </div>
      <button type="button" className="scenes-btn kq-settings__danger" disabled={!!busy} onClick={() => onSignOut(agent)} data-agent-sign-out>
        {busy === agent.id ? "Working…" : "Sign out"}
      </button>
    </div>
    <label className="kq-settings__switch kq-agents__switch">
      <input
        type="checkbox"
        role="switch"
        checked={agent.withoutTab}
        disabled={!!busy || (!agent.withoutTab && !agent.canWithoutTab)}
        onChange={(event) => onSwitch(agent, event.target.checked)}
        data-agent-without-tab
      />
      <span>May work without an open tab (as {email})</span>
    </label>
    {!agent.canWithoutTab && !agent.withoutTab && agent.reason && (
      <span className="kq-settings__detail" data-agent-reason>
        {agent.reason}
      </span>
    )}
  </li>
);

/** "not done yet": the server hasn't confirmed an earlier "Sign out all agents" / "Turn agent access off" */
export const PendingRevocation = () => {
  const pending = useSyncExternalStore(keyRevoker.pending.subscribe, keyRevoker.pending.get);
  const [busy, setBusy] = useState(false);
  if (!pending.length) {
    return null;
  }
  const retry = () => {
    setBusy(true);
    keyRevoker
      .retry()
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };
  return (
    <div className="kq-settings__error" role="alert" data-agents-pending>
      <p>
        Signing out agents isn’t done yet: Kurviq’s server couldn’t be reached. Agents allowed before may still work on your cloud scenes without an open tab
        until it is. Kurviq tries again each time it starts.
      </p>
      <div className="scenes-row">
        <button type="button" className="scenes-btn" disabled={busy} onClick={retry}>
          {busy ? "Trying…" : "Try again now"}
        </button>
      </div>
    </div>
  );
};

/** "Sign out all agents" · "Turn agent access off": on the server first (./agents.ts), then this browser's key */
export const AgentKeyActions = ({ onOff }: { onOff?: () => void }) => {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const cut = (next: CutOff, question: string) => {
    if (!window.confirm(question)) {
      return;
    }
    setBusy(true);
    setResult(null);
    keyRevoker
      .cutOff(next)
      .then(({ done }) => {
        setResult(done ? "Done: every agent allowed in this browser is signed out." : null);
        if (done && next === "no-key") {
          onOff?.();
        }
      })
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };
  return (
    <>
      <p className="kq-muted kq-small">
        Cut every agent allowed in this browser off:{" "}
        <button
          type="button"
          className="scenes-link"
          disabled={busy}
          onClick={() => cut("new-key", "Sign out every agent allowed in this browser? Each one asks you to allow it again on its next use.")}
          data-agents-sign-out-all
        >
          Sign out all agents
        </button>{" "}
        ·{" "}
        <button
          type="button"
          className="scenes-link scenes-link--danger"
          disabled={busy}
          onClick={() => cut("no-key", "Turn agent access off in this browser? Every agent is signed out.")}
          data-agents-off
        >
          Turn agent access off
        </button>
      </p>
      {result && (
        <p className="kq-settings__info" data-agents-cut>
          {result}
        </p>
      )}
    </>
  );
};
