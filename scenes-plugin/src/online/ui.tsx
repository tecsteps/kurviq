// Kurviq's own UI: Sign in with Google (scenes go to the folder "Kurviq" in
// the user's Google Drive), sharing a scene (Drive's permissions), the "MCP"
// button with the agent link and prompt (online), and the footer (built on
// Excalidraw, llms.txt).

import { MainMenu, WelcomeScreen } from "@excalidraw/excalidraw";
import { ExternalLinkIcon, GithubIcon } from "@excalidraw/excalidraw/components/icons";
import clsx from "clsx";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { ReactNode } from "react";

import { scenesController } from "../controller";
import { useDialogFocus } from "../dialogFocus";
import { createStore } from "../externalStore";
import { QuickTip } from "../quickTip";
import { useCopy } from "../useCopy";
import { isCloudSpace, LEGACY_ACCOUNT_KEY, OWN_SPACE_KEY, ownSpaceTarget, spaceMoves } from "../spaces";
import { checkCloud, cloudDecision, cloudKnownFor, cloudOffer, rememberCloud } from "./cloud";
import { currentSpace, moveSpaceData } from "../storage";

import {
  CONNECTING_KEY,
  FOLDER_NAME,
  announceSignIn,
  changeRole,
  checkConnection,
  claimPubName,
  connectGoogle,
  connection,
  disconnectGoogle,
  driveScenes,
  driveWebLink,
  enterSpace,
  folderSharingOf,
  pickFiles,
  pickerAvailable,
  sharedWithMe,
  getByline,
  listPermissions,
  loadPubName,
  ownFolderLink,
  pubLink,
  pubNameHolder,
  pubNameStore,
  releasePubName,
  sceneElsewhere,
  removeAccess,
  setAccessEnd,
  setByline,
  setLinkAccess,
  shareLink,
  sharedCloudId,
  sharedFileId,
  sharedFolderId,
  signOutListeners,
  spaceAccount,
  userOrganization,
} from "./drive";
import { pairing } from "./pairing";
import { AgentKeyActions, PendingRevocation, showAgents } from "./agentsUI";
import { searchWithDialog } from "./account";
import { PUB_MAX, PUB_MIN, pubNameProblem, slugify, toPubName } from "./pubName";
import {
  canHaveEndDate,
  dateFieldValue,
  domainLabel,
  endDateRange,
  generalAccessHint,
  generalAccessLabel,
  generalAccessOf,
  generalAccessOptions,
  linkAccessOf,
  otherDomainGrants,
  untilText,
} from "./shareAccess";
import type { GeneralAccess, SharingRole } from "./shareAccess";

import { TEXT_MAX, TITLE_MAX, cleanFeedback } from "../../../scenes-mcp/feedback.mjs";
import type { SceneListItem } from "../controller";
import type { FolderSharing, Permission, SharedFolder } from "./drive";
import { audienceText, folderAudience, rowAccess, unseenText } from "./folderAccess";
import type { RowAccess } from "./folderAccess";

import lilitaLatin from "@excalidraw/excalidraw/fonts/Lilita/Lilita-Regular-i7dPIFZ9Zz-WBtRtedDbYEF8RXi4EwQ.woff2";

import { deck, isDeck } from "../deck";
import { appVersion, isAutoReloading, reloadApp } from "./version";
import { openPublicScene } from "../router";
import { linkHint } from "./linkHint";
import { guardedViewMode, liveRole } from "./liveRole";

import { cloudShare } from "./cloudShareRoute";
import { cloudSceneLink } from "./cloudSharing";
import { CloudShareDialogs } from "./cloudShareUI";
import { cloudHome } from "../homes/cloud";

import "./online.scss";

const useConnection = () => useSyncExternalStore(connection.subscribe, connection.getState);
const usePairingKey = () => useSyncExternalStore(pairing.subscribe, pairing.getKey);

const GoogleIcon = (
  <svg viewBox="0 0 48 48" width="16" height="16" aria-hidden>
    <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.2-.1-2.3-.4-3.5z" />
    <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
    <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z" />
    <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.2-.1-2.3-.4-3.5z" />
  </svg>
);

export const DriveIcon = (
  <svg viewBox="0 0 87.3 78" width="18" height="16" aria-hidden>
    <path d="m6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8h-27.5c0 1.55.4 3.1 1.2 4.5z" fill="#0066da" />
    <path d="m43.65 25-13.75-23.8c-1.35.8-2.5 1.9-3.3 3.3l-25.4 44a9.06 9.06 0 0 0 -1.2 4.5h27.5z" fill="#00ac47" />
    <path d="m73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5h-27.502l5.852 11.5z" fill="#ea4335" />
    <path d="m43.65 25 13.75-23.8c-1.35-.8-2.9-1.2-4.5-1.2h-18.5c-1.6 0-3.15.45-4.5 1.2z" fill="#00832d" />
    <path d="m59.8 53h-32.3l-13.75 23.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z" fill="#2684fc" />
    <path d="m73.4 26.5-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3l-13.75 23.8 16.15 28h27.45c0-1.55-.4-3.1-1.2-4.5z" fill="#ffba00" />
  </svg>
);

// -----------------------------------------------------------------------------
// start: is this browser signed in? (and the answer of a Google redirect)
// -----------------------------------------------------------------------------

let notice: string | null = null;
let started = false;
/** the answer of a Google redirect, read before anything can rewrite the URL */
const googleAnswer = new URLSearchParams(window.location.search).get("google");
/** the address the page was opened with (the router may rewrite it before the sign-in is known) */
const landing = (() => {
  const url = new URL(window.location.href);
  url.searchParams.delete("google");
  return url;
})();
/** the tab worked in its space once (a later switch starts from where it is then, not from `landing`) */
let settledInSpace = false;

// after signing in: a short dialog (sync is on / Drive access missing)
type Setup = null | { step: "done"; candidates: { name: string; ticked: boolean }[] } | { step: "nodrive" };

const setup = createStore<Setup>(null);
const setSetup = setup.set;

/** signed in just now: the scenes only in this browser the user hasn't decided on (the dialog asks) */
const activateSync = async () => {
  scenesController.syncNow({ refresh: true }).catch((error) => console.error("[drive]", error));
  return scenesController.signInCandidates();
};

const legacyAccount = () => {
  try {
    return localStorage.getItem(LEGACY_ACCOUNT_KEY);
  } catch {
    return null;
  }
};

/** pages that are not one of the user's own scenes keep their address when the tab changes space */
const KEEP_PATH = /^\/(?:s|pub)\/|^\/features(?:\/|$)/;

/**
 * Where the tab goes in its new space: pages that are no own scene stay, and
 * a scene's address (e.g. a link opened signed out, then signed in) unless
 * that scene was one of the old space's and did not come along under its
 * name: then the new space's open scene ("/").
 */
const pathAfterSwitch = (oldScenes: Set<string>, renames: Map<string, string>) => {
  const from = settledInSpace ? new URL(window.location.href) : landing;
  const { pathname } = from;
  if (KEEP_PATH.test(pathname)) {
    return from.href;
  }
  let name: string | null = null;
  try {
    name = decodeURIComponent(pathname.slice(1));
  } catch {}
  const kept = !!name && (!oldScenes.has(name) || renames.get(name) === name);
  return kept ? from.href : `${window.location.origin}/`;
};

let switching = false;

/**
 * This tab's own scenes are another space's now (signed in with an account,
 * or signed out): the open scene is stored, scenes that move along move (see
 * spaceMoves), and the page reloads into the space. A sign-in's answer goes
 * along, so the dialog after sign-in still appears there.
 */
const switchOwnSpace = async (target: string, signIn: string | null) => {
  if (switching) {
    return;
  }
  switching = true;
  try {
    await moveToSpace(target, signIn);
  } catch (error) {
    // the tab stays (and may try again): it didn't leave
    switching = false;
    throw error;
  }
};

const moveToSpace = async (target: string, signIn: string | null) => {
  const oldScenes = new Set(scenesController.getState().list.flatMap((item) => (item.name ? [item.name] : [])));
  await scenesController.leaveForReload();
  const legacy = legacyAccount();
  let renames = new Map<string, string>();
  const moves = async () => {
    for (const move of spaceMoves(currentSpace, target, legacy)) {
      const moved = await moveSpaceData(move.from, move.to, move.keepSync); // NOSONAR S9382: in order on purpose (moves write the same stores)
      if (move.to === target) {
        renames = moved;
      }
    }
    if (legacy) {
      localStorage.removeItem(LEGACY_ACCOUNT_KEY);
    }
  };
  try {
    // one tab at a time (several tabs may follow the same sign-in)
    await (navigator.locks ? navigator.locks.request("kurviq-space-move", moves) : moves());
  } catch (error) {
    // nothing is lost: the scenes stay where they were (the move clears its source last)
    console.error("[drive] could not move the scenes to the account's space", error);
  }
  try {
    if (target) {
      localStorage.setItem(OWN_SPACE_KEY, target);
    } else {
      localStorage.removeItem(OWN_SPACE_KEY);
    }
  } catch {}
  const url = new URL(pathAfterSwitch(oldScenes, renames));
  if (signIn) {
    url.searchParams.set("google", signIn);
    try {
      sessionStorage.setItem(CONNECTING_KEY, String(Date.now()));
    } catch {}
  }
  window.location.replace(url.toString());
};

/** the space of a cloud scene someone shared: whose, who has access, back to one's own */
const SharedCloudCard = ({ name, email }: { name: string | null; email: string }) => {
  const owner = name ? cloudHome.sceneOf(name)?.owner : null;
  return (
    <section className="kq-card">
      <div className="kq-card__title">A scene shared with you</div>
      <div className="kq-muted">
        {owner ? `"${name}" belongs to ${owner.name ?? owner.email}.` : "It belongs to someone else."} Everyone in it sees your changes live.
      </div>
      <div className="scenes-row">
        {name && (
          <button type="button" className="scenes-btn" onClick={() => openShareDialog(name)}>
            Who has access
          </button>
        )}
        <button type="button" className="scenes-btn scenes-btn--primary" onClick={() => leaveSharedScene()}>
          Back to my scenes
        </button>
      </div>
      <span className="kq-muted kq-left">as {email}</span>
    </section>
  );
};

/** back to the user's own scenes, from a shared scene's space */
const leaveSharedScene = async () => {
  await scenesController.leaveForReload();
  enterSpace(null);
};

export const startDrive = () => {
  if (started) {
    return;
  }
  started = true;
  // keep the scenes even under storage pressure (Safari, full disks)
  navigator.storage?.persist?.().catch(() => {});

  const answer = googleAnswer;
  if (answer) {
    if (answer === "connected" || answer === "nodrive") {
      notice = null;
    } else if (answer === "cancelled") {
      notice = "Sign-in cancelled.";
    } else {
      notice = "Sign-in failed. Please try again.";
    }
    const params = new URLSearchParams(window.location.search);
    params.delete("google");
    const query = params.toString();
    const suffix = query ? `?${query}` : "";
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${suffix}`);
  }

  // only the tab that went to Google acts on its answer (a link with ?google=connected does nothing)
  let asked = false;
  try {
    asked = Date.now() - Number(sessionStorage.getItem(CONNECTING_KEY) || 0) < 30 * 60_000;
    sessionStorage.removeItem(CONNECTING_KEY);
  } catch {}
  let afterSignIn = asked ? answer : null;
  if (answer === "connected" || answer === "nodrive") {
    // the other tabs check who is signed in now (only a check: harmless for a link carrying the answer)
    announceSignIn();
  }
  // signed out on purpose: the tab leaves the account's scenes (they stay in this browser for its next sign-in)
  signOutListeners.add(() => {
    if (spaceAccount) {
      switchOwnSpace("", null).catch((error) => console.error("[drive]", error));
    } else if (sharedFileId || sharedFolderId) {
      try {
        localStorage.removeItem(OWN_SPACE_KEY);
      } catch {}
    }
  });
  let last = "";
  const cloudChecked = new Set<string>();
  connection.subscribe(() => {
    const { user, drive } = connection.getState();
    if (user === undefined) {
      return;
    }
    // Accounts with Kurviq cloud move into their cloud space, in every build. History: the switch
    // (CLOUD_SWITCH) was on only in dev and the e2e builds (fake Google) until the launch, so that
    // on kurviq.com an owner wouldn't land in an empty space before importing the Drive folder
    // (phase 2); on for kurviq.com since 2026-12-11 (the launch, phase 7). Who is offered the
    // cloud is the Worker's CLOUD_SCENES (owner / on), and nobody moves without agreeing (D50).
    if (user && !cloudChecked.has(user.email)) {
      // is Kurviq cloud on for this account (now)? when the answer changed, the tab moves (./cloud.ts)
      cloudChecked.add(user.email);
      checkCloud()
        .then((answer) => {
          if (!answer) {
            return;
          }
          // into the cloud only once the account agreed to its terms; until then the banner offers it (D50)
          const decision = cloudDecision(answer);
          cloudOffer.set(decision.offer ? answer.email : null);
          if (rememberCloud(answer.email, decision.cloud)) {
            connection.notify();
          }
        })
        .catch(() => {});
    }
    const target = ownSpaceTarget(currentSpace, user?.email ?? null, legacyAccount(), cloudKnownFor(user?.email));
    if (target !== null) {
      // these scenes are not this account's: the tab moves to the account's own (nothing syncs before)
      scenesController.setSignedIn(false);
      switchOwnSpace(target, afterSignIn).catch((error) => console.error("[drive]", error));
      return;
    }
    settledInSpace = true;
    // a shared folder takes new scenes like the user's own (when they may edit it); a shared scene doesn't
    scenesController.setSignedIn(!!user && (drive || isCloudSpace(currentSpace)) && !sharedFileId);
    if (afterSignIn) {
      const what = afterSignIn;
      afterSignIn = null;
      if (user && !drive && !isCloudSpace(currentSpace)) {
        setSetup({ step: "nodrive" });
      } else if (user && what === "connected" && !isCloudSpace(currentSpace) && !sharedFileId && !sharedFolderId && !window.location.pathname.startsWith("/s/")) {
        activateSync().then((candidates) => setSetup({ step: "done", candidates })).catch((error) => console.error("[drive]", error));
      }
    }
    const key = JSON.stringify([user?.email ?? null, drive]);
    if (key !== last) {
      last = key;
      scenesController.syncNow({ refresh: true }).catch((error) => console.error("[drive]", error));
    }
  });
  checkConnection().catch((error) => console.error("[drive]", error));
};

// -----------------------------------------------------------------------------
// sidebar: Google Drive
// -----------------------------------------------------------------------------

const SignInButton = ({ label = "Sign in with Google" }: { label?: string }) => (
  <>
    <button type="button" className="scenes-btn kq-google-btn" onClick={() => connectGoogle()}>
      <span className="kq-icon">{GoogleIcon}</span> {label}
    </button>
    {/* the terms become part of the agreement where the server starts working for you (§305(2) BGB) */}
    <span className="kq-terms-note">
      By signing in you accept the{" "}
      <a href="/terms" target="_blank" rel="noopener">
        terms
      </a>
      .
    </span>
  </>
);

/** in the scene dropdown: offer Google while not signed in */
export const ConnectDriveOffer = () => {
  const { user } = useConnection();
  if (user !== null) {
    return null;
  }
  return (
    <div className="kq-switcher-signin">
      <span className="kq-muted">Scenes are saved in this browser only.</span>
      <SignInButton />
    </div>
  );
};

const LinkedInIcon = (
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden fill="currentColor">
    <path d="M20.45 20.45h-3.56v-5.57c0-1.33-.02-3.04-1.85-3.04-1.86 0-2.14 1.45-2.14 2.94v5.67H9.35V9h3.41v1.56h.05c.48-.9 1.64-1.85 3.37-1.85 3.6 0 4.27 2.37 4.27 5.46v6.28zM5.34 7.43a2.07 2.07 0 1 1 0-4.13 2.07 2.07 0 0 1 0 4.13zM7.12 20.45H3.56V9h3.56v11.45zM22.22 0H1.77C.79 0 0 .77 0 1.73v20.54C0 23.23.79 24 1.77 24h20.45c.98 0 1.78-.77 1.78-1.73V1.73C24 .77 23.2 0 22.22 0z" />
  </svg>
);

// the wordmark's font: Lilita One, which Excalidraw ships for the canvas
try {
  document.fonts.add(new FontFace("Kurviq Wordmark", `url(${lilitaLatin})`, { display: "block" }));
} catch {}

/** Kurviq's wordmark like Excalidraw's: the icon stands in for the "K" */
export const KurviqLogo = () => (
  <span className="kq-logo" role="img" aria-label="Kurviq">
    <svg className="kq-logo__icon" viewBox="0 0 64 64" aria-hidden>
      <rect width="64" height="64" rx="14" fill="#6965db" />
      <path d="M20 15c-1 11-1 23 0 34" fill="none" stroke="#fff" strokeWidth="5.5" strokeLinecap="round" />
      <path
        d="M45 15C34 22 27 28 21.5 32.5 31 37 39 42 46 49.5"
        fill="none"
        stroke="#e0dfff"
        strokeWidth="5.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
    <span className="kq-logo__text" aria-hidden>
      URVIQ
    </span>
  </span>
);

/** on the welcome screen (injected by ../../vite.config.mts), instead of upstream's storage warning */
/** where the welcome says drawings are kept */
const welcomeStorage = (signedIn: boolean, drive: boolean) => {
  if (signedIn && isCloudSpace(currentSpace)) {
    return "Your drawings are saved in this browser and in your Kurviq cloud.";
  }
  return signedIn && drive
    ? "Your drawings are saved in this browser and in your Google Drive."
    : "Your drawings are saved in this browser. Sign in with Google to keep them safe in your Google Drive.";
};

export const WelcomeHeading = () => {
  const { user, drive } = useConnection();
  return (
    <div className="kq-welcome">
      <p>
        Kurviq is an extension of the excellent{" "}
        <a href="https://excalidraw.com" target="_blank" rel="noopener noreferrer">
          Excalidraw
        </a>{" "}
        that adds{" "}
        <a
          className="kq-welcome__features"
          href="/features"
          onClick={(event) => {
            event.preventDefault();
            openPublicScene("features");
          }}
        >
          what I always wanted
        </a>
        .
      </p>
      <p className="kq-welcome__storage">
        {welcomeStorage(!!user, drive)}
      </p>
      <a
        className="kq-welcome__signature"
        href="https://www.linkedin.com/in/fabian-wesner/"
        target="_blank"
        rel="noopener noreferrer"
        title="Fabian Wesner on LinkedIn"
      >
        Fabian {LinkedInIcon}
      </a>
    </div>
  );
};

/** on the welcome screen (injected by ../../vite.config.mts), while not signed in */
export const WelcomeConnectDrive = () => {
  const { user } = useConnection();
  if (user !== null) {
    return null;
  }
  return (
    <>
      <WelcomeScreen.Center.MenuItem onSelect={() => connectGoogle()} icon={GoogleIcon} shortcut={null}>
        Sign in with Google to sync
      </WelcomeScreen.Center.MenuItem>
      <span className="kq-terms-note kq-terms-note--welcome">
        By signing in you accept the{" "}
        <a href="/terms" target="_blank" rel="noopener">
          terms
        </a>
        .
      </span>
    </>
  );
};

const confirmSignOut = () => {
  if (
    window.confirm(
      "Sign out of Google in this browser? This account's scenes stay in this browser and come back, synced again, when you sign in with it. Signed out (or with another account) you see other scenes.",
    )
  ) {
    disconnectGoogle().catch((error) => console.error("[drive]", error));
  }
};

/** top of the Scenes sidebar: the Google Drive connection of this browser */
export const DrivePanel = () => {
  const { user, drive, error, needsAccess, lost } = useConnection();
  const { remote } = useSyncExternalStore(scenesController.subscribe, scenesController.getState);

  if (user === undefined) {
    return (
      <section className="kq-card kq-muted">
        Checking Google sign-in…
        {error && <div className="scenes-error">{error}</div>}
      </section>
    );
  }
  if (!user && spaceAccount) {
    // the sign-in expired (not signed out on purpose): the account's scenes stay on screen
    return (
      <section className="kq-card">
        {notice && <div className="kq-notice">{notice}</div>}
        <div className="kq-card__title">Not signed in any more</div>
        <div className="kq-muted">
          These are the scenes of {spaceAccount}. Your changes are kept in this browser; sign in with that account to
          sync them with Google Drive again.
        </div>
        {error && <div className="scenes-error">{error}</div>}
        <div className="scenes-row">
          <SignInButton label="Sign in again" />
        </div>
      </section>
    );
  }
  if (!user) {
    return (
      <section className="kq-card">
        {notice && <div className="kq-notice">{notice}</div>}
        <div className="kq-card__title">Your scenes are saved in this browser</div>
        <div className="kq-muted">
          No account needed. Sign in with Google to keep them in your Google Drive: on all your devices, shared with
          whom you choose, and with your coding agents.
        </div>
        {error && <div className="scenes-error">{error}</div>}
        <div className="scenes-row">
          <SignInButton />
        </div>
        <span className="kq-muted kq-left">
          They go to the folder <strong>{FOLDER_NAME}</strong> in your Drive. Kurviq only sees the files it creates.
        </span>
      </section>
    );
  }
  if (sharedCloudId) {
    return <SharedCloudCard name={remote?.[0]?.name ?? null} email={user.email} />;
  }
  if (!drive) {
    return (
      <section className="kq-card">
        <div className="kq-card__title">Signed in as {user.email}, without Google Drive</div>
        <div className="kq-muted">
          Kurviq needs your permission to keep its own files in your Drive (it sees nothing else there). Sign in once
          more and tick the Google Drive box.
        </div>
        <div className="scenes-row">
          <button type="button" className="scenes-btn scenes-btn--primary" onClick={() => connectGoogle({ consent: true })}>
            Allow Google Drive
          </button>
        </div>
        <button type="button" className="scenes-link kq-left" onClick={() => disconnectGoogle()}>
          Sign out
        </button>
      </section>
    );
  }
  // a shared folder's tab looks like the user's own (the scene list says whose scenes these are)
  if (sharedFileId) {
    return (
      <section className="kq-card">
        <div className="kq-card__title">A scene shared with you</div>
        <div className="kq-muted">
          {needsAccess
            ? "Kurviq may not open it yet: open its link again and allow it."
            : `"${remote?.[0]?.name ?? "It"}" is a file in someone's Google Drive: your changes are saved to it, for everyone it is shared with.`}
        </div>
        <div className="scenes-row">
          <button type="button" className="scenes-btn scenes-btn--primary" onClick={() => leaveSharedScene()}>
            Back to my scenes
          </button>
        </div>
        <span className="kq-muted kq-left">as {user.email}</span>
      </section>
    );
  }
  return (
    <section className="kq-card kq-card--folder">
      {sharedFolderId && lost && <div className="kq-notice">{lost}</div>}
      <a className="scenes-folder" href={ownFolderLink()} target="_blank" rel="noopener noreferrer" title="Open the folder in Google Drive">
        <span className="scenes-folder__logo">{DriveIcon}</span>
        <span className="scenes-folder__text">
          <span className="scenes-folder__caption">Synced with Google Drive</span>
          <span className="scenes-folder__name">{FOLDER_NAME}</span>
        </span>
        <span className="scenes-folder__external">{ExternalLinkIcon}</span>
      </a>
      <div className="kq-folder-actions">
        <span className="kq-muted">as {user.email}</span>
        <button type="button" className="scenes-link scenes-link--danger" onClick={confirmSignOut}>
          Sign out
        </button>
      </div>
    </section>
  );
};

// -----------------------------------------------------------------------------
// sharing: Drive's permissions of a scene's file, and its links
// -----------------------------------------------------------------------------

/** kurviq.com/pub/<short name> if the scene has one, else kurviq.com/s/<fileId>/<name> (?present: starts presenting) */
const sceneLink = (fileId: string, name: string, { present = false } = {}) => {
  const short = pubNameStore.get(fileId);
  return `${short ? pubLink(short) : shareLink(fileId, name)}${present ? "?present" : ""}`;
};

/** a file's short name, asked for once per tab (undefined while not known) */
const usePubName = (fileId: string | null | undefined) => {
  const name = useSyncExternalStore(pubNameStore.subscribe, () => (fileId ? pubNameStore.get(fileId) : undefined));
  useEffect(() => {
    if (fileId && pubNameStore.get(fileId) === undefined) {
      loadPubName(fileId).catch(() => {});
    }
  }, [fileId]);
  return name;
};

/** a link button that copies and says so; `tip` says who can open the link (null: nothing to share yet) */
const CopyLink = ({
  link,
  label,
  tip,
  icon,
  className = "scenes-link",
}: {
  link: string | null;
  label: string;
  tip: string;
  icon?: ReactNode;
  className?: string;
}) => {
  const [copied, copy] = useCopy();
  return (
    <QuickTip tip={copied === "failed" ? "Could not copy: your browser refused the clipboard" : tip} label={false}>
      <button
        type="button"
        className={className}
        // not `disabled`: a disabled button gets no hover, so no tooltip saying why
        aria-disabled={!link || undefined}
        onClick={() => link && copy(link)}
      >
        {copiedIcon(copied, label, icon)}
        {label && copyLabel(copied, label)}
      </button>
    </QuickTip>
  );
};

/** an icon-only copy button says how it went with its icon */
const copiedIcon = (copied: string, label: string, icon: ReactNode) => {
  if (label || copied === "idle") {
    return icon;
  }
  return copied === "copied" ? "✓" : "✗";
};

const copyLabel = (copied: string, label: string) => {
  if (copied === "copied") {
    return "Copied ✓";
  }
  return copied === "failed" ? "Could not copy" : label;
};

/** a scene is shared through Drive: it must be synced there (signed in, not local only) */
const isShareable = (item: SceneListItem) => {
  const { user, drive } = connection.getState();
  return !!user && (drive || isCloudSpace(currentSpace)) && item.name !== null && !item.localOnly;
};

const LINK_ICON = (
  <svg viewBox="0 0 20 20" width="14" height="14" aria-hidden>
    <path
      d="M8.5 11.5a3 3 0 0 0 4.2 0l2.6-2.6a3 3 0 0 0-4.2-4.2l-.9.9m1.3 3.9a3 3 0 0 0-4.2 0l-2.6 2.6a3 3 0 0 0 4.2 4.2l.9-.9"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
    />
  </svg>
);

// the share dialog: one at a time, for a scene by name
const sharing = createStore<string | null>(null);
export const openShareDialog = (name: string) => {
  if (!isCloudSpace(currentSpace)) {
    sharing.set(name);
    return;
  }
  // a cloud scene's dialog has its own URL (/<name>/share): the scene opens first
  const open = scenesController.getState().current === name ? Promise.resolve() : scenesController.open(name);
  open.then(() => cloudShare.set(name)).catch((error) => console.error("[cloud] share dialog", error));
};
const closeShareDialog = () => sharing.set(null);

if (import.meta.env.DEV || import.meta.env.VITE_APP_GOOGLE_API_BASE) {
  // end-to-end tests (dev, and builds for the fake Google): the share dialog without the menus
  (window as any).__openShareDialog = openShareDialog;
}
const ROLE_LABEL: Record<string, string> = { reader: "Can view", commenter: "Can comment", writer: "Can edit", owner: "Owner" };

const shortLinkState = (holder: string | null, fileId: string) => {
  if (holder === null) {
    return "free";
  }
  return holder === fileId ? "own" : "taken";
};

const shortLinkStatus = (problem: string | null, wanted: string, state: string | null) => {
  if (problem) {
    return { text: wanted ? problem : "Type a name", tone: "muted" };
  }
  if (state === "free") {
    return { text: "✓ Available", tone: "ok" };
  }
  if (state === "taken") {
    return { text: "Already taken: try another name", tone: "bad" };
  }
  if (state === "own") {
    return { text: "This is the scene's short link already", tone: "muted" };
  }
  if (state === "unknown") {
    return { text: "Could not check right now: it is checked when you save", tone: "muted" };
  }
  return { text: "Checking…", tone: "muted" };
};

/** the short-link dialog over the share dialog: pick a name, see right away whether it is free */
const ShortLinkDialog = ({
  fileId,
  sceneName,
  current,
  restricted,
  onClose,
}: {
  fileId: string;
  sceneName: string;
  current: string | null;
  restricted: boolean;
  onClose: () => void;
}) => {
  const [value, setValue] = useState(current ?? toPubName(sceneName));
  // free / taken (by another scene) / this scene's own / being asked / couldn't ask
  const [check, setCheck] = useState<{ name: string; state: "free" | "taken" | "own" | "checking" | "unknown" } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useDialogFocus(dialog, onClose);
  // a hyphen at the end is where the next word starts while typing: left out
  let end = value.length;
  while (end > 0 && value[end - 1] === "-") {
    end--;
  }
  const wanted = value.slice(0, end);
  const problem = pubNameProblem(wanted);

  useEffect(() => {
    if (problem) {
      setCheck(null);
      return;
    }
    setCheck({ name: wanted, state: "checking" });
    // only the answer for the name typed last counts (an older one may arrive after it)
    let current = true;
    const timer = window.setTimeout(() => {
      pubNameHolder(wanted)
        .then((holder) => current && setCheck({ name: wanted, state: shortLinkState(holder, fileId) }))
        .catch(() => current && setCheck({ name: wanted, state: "unknown" }));
    }, 300);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [wanted, problem, fileId]);

  const state = check?.name === wanted ? check.state : null;
  const canSave = !problem && !busy && (state === "free" || state === "unknown");
  const save = async () => {
    if (!canSave) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await claimPubName(fileId, wanted);
      onClose();
    } catch (err: any) {
      setError(err.message);
      if (err.status === 409) {
        setCheck({ name: wanted, state: "taken" });
      }
    } finally {
      setBusy(false);
    }
  };

  const saveLabel = current ? "Save" : "Make short link";
  const status = shortLinkStatus(problem, wanted, state);

  return (
    <div className="kq-overlay kq-overlay--top" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <dialog open className="kq-dialog kq-dialog--narrow kq-share kq-pub" aria-modal="true" aria-labelledby="kq-pub-title" ref={dialog}>
        <div className="kq-dialog__head">
          <h2 id="kq-pub-title">{current ? "Change the short link" : "Make a short link"}</h2>
          <button type="button" className="kq-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <p className="kq-muted">A short, readable address for "{sceneName}". The long link keeps working.</p>
        <form
          className="kq-pub__form"
          onSubmit={(event) => {
            event.preventDefault();
            save().catch((error) => console.error("[share]", error));
          }}
        >
          <label className={clsx("kq-pub__field", status.tone === "bad" && "kq-pub__field--bad", status.tone === "ok" && "kq-pub__field--ok")}>
            <span className="kq-pub__prefix">{pubLink("").replace(/^https?:\/\//, "")}</span>
            <input
              data-autofocus
              value={value}
              maxLength={PUB_MAX}
              spellCheck={false}
              autoCapitalize="off"
              autoComplete="off"
              aria-label="Short name"
              aria-describedby="kq-pub-status"
              // typed as it will be: lowercase, spaces and other characters become hyphens
              onChange={(event) => setValue(slugify(event.target.value, PUB_MAX, { keepTrailingHyphen: true }))}
              onFocus={(event) => event.target.select()}
            />
          </label>
          <output id="kq-pub-status" className={`kq-pub__status kq-pub__status--${status.tone}`}>
            {status.text}
          </output>
          <p className="kq-muted kq-pub__rules">
            Lowercase letters, digits and hyphens, {PUB_MIN} to {PUB_MAX} characters. Short links are unique on Kurviq: first
            come, first served.
          </p>
          {restricted && (
            <p className="kq-notice">
              Only people you shared the scene with can open it. For everyone, set General access to "Anyone with the
              link can view".
            </p>
          )}
          {error && <p className="scenes-error">{error}</p>}
          <div className="kq-pub__actions">
            <button type="button" className="scenes-btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="scenes-btn scenes-btn--primary" aria-disabled={!canSave || undefined} disabled={busy}>
              {busy ? "Saving…" : saveLabel}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
};

/** the author on the public page: the user's Google name, only if they choose */
const Byline = ({ fileId }: { fileId: string }) => {
  const me = connection.getState().user?.name ?? null;
  const [by, setBy] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    getByline(fileId)
      .then(setBy)
      .catch(() => setBy(null));
  }, [fileId]);
  if (by === undefined || (!me && !by)) {
    return null;
  }
  const change = async (on: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await setByline(fileId, on ? me : null);
      setBy(on ? me : null);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <label className="scenes-switch">
        <input type="checkbox" checked={!!by} disabled={busy || (!me && !by)} onChange={(event) => change(event.target.checked)} />
        <span className="scenes-switch__track" />
        <span className="scenes-switch__label">
          Show {by && by !== me ? `"${by}"` : "my name"} on the public page
          <span className="scenes-switch__hint">{`"by ${by || me}" under the title, for everyone who opens the link`}</span>
        </span>
      </label>
      {error && <p className="scenes-error">{error}</p>}
    </>
  );
};

/** the share dialog's short link: kurviq.com/pub/<name> with copy / change / remove, or a button to make one */
const ShortLink = ({ fileId, sceneName, restricted }: { fileId: string; sceneName: string; restricted: boolean }) => {
  const name = usePubName(fileId);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (name === undefined) {
    return null;
  }
  return (
    <div className="kq-pub__row">
      <span className="kq-field">Short link</span>
      {name ? (
        <div className="scenes-row">
          <code className="kq-pub__link">{pubLink(name).replace(/^https?:\/\//, "")}</code>
          <CopyLink className="scenes-btn" link={pubLink(name)} label="Copy" tip="Copies the short link" />
          <button type="button" className="scenes-link" onClick={() => setEditing(true)}>
            Change
          </button>
          <button
            type="button"
            className="scenes-link scenes-link--danger"
            onClick={() => {
              setError(null);
              releasePubName(fileId, name).catch((err) => setError(err.message));
            }}
          >
            Remove
          </button>
        </div>
      ) : (
        <div className="scenes-row">
          <button type="button" className="scenes-btn" onClick={() => setEditing(true)}>
            {LINK_ICON} Make a short link…
          </button>
          <span className="kq-muted">like kurviq.com/pub/{toPubName(sceneName) || "my-talk"}</span>
        </div>
      )}
      {error && <p className="scenes-error">{error}</p>}
      {editing && (
        <ShortLinkDialog fileId={fileId} sceneName={sceneName} current={name} restricted={restricted} onClose={() => setEditing(false)} />
      )}
    </div>
  );
};

/** what "Add people" does (its tooltip) */
const addPeopleTip = (email: string | undefined) =>
  "Opens the scene in Google Drive" +
  (email ? " as " + email : "") +
  ': click Share at the top right. Google emails them an invitation; in Kurviq they find the scene under "Shared with you…", or with the link.';

const ROLE_TEXT: Record<string, string> = { writer: "can edit", reader: "can view", commenter: "can comment" };

/** above the people: the scene's folder is shared, so these people have every scene in it */
const FolderNote = ({ folder, onShareFolder }: { folder: FolderSharing; onShareFolder?: () => void }) => {
  if (folder.kind === "theirs") {
    return (
      <p className="kq-share__folder">
        You have this scene through the Kurviq folder of <strong>{folder.owner}</strong>
        {folder.ownerEmail ? ` (${folder.ownerEmail})` : ""}, shared with you (you {ROLE_TEXT[folder.role]}). Who else has
        access is decided in Google Drive.
      </p>
    );
  }
  const text = audienceText(folderAudience(folder.permissions));
  if (!text) {
    return null;
  }
  return (
    <p className="kq-share__folder kq-share__folder--mine">
      Your folder <strong>"{folder.name}"</strong> is shared with {text.whom}: they {text.what} (in Kurviq they pick the
      folder once under "Shared with you…").{" "}
      <button
        type="button"
        className="kq-share__textbtn"
        title="Opens the folder in Google Drive: click the people icon next to its name"
        onClick={onShareFolder}
      >
        Folder sharing…
      </button>
    </p>
  );
};

/** where a person's access comes from, under their address (only when the folder is shared) */
const accessNote = (access: RowAccess, folder: FolderSharing | null) => {
  if (folder?.kind !== "mine") {
    return null;
  }
  switch (access.kind) {
    case "folder":
      return `Whole folder "${folder.name}"`;
    case "more":
      return `This scene; ${ROLE_TEXT[access.folderRole] ?? "can view"} the whole folder`;
    default:
      return "This scene only";
  }
};

/** "Access until…" in a viewer's or commenter's row: the day their access ends (Drive's expirationTime) */
const AccessEnd = ({ person, busy, onChange }: { person: Permission; busy: boolean; onChange: (date: string | null) => void }) => {
  const [editing, setEditing] = useState(false);
  const [date, setDate] = useState(() => (person.expirationTime ? dateFieldValue(new Date(person.expirationTime)) : ""));
  const range = endDateRange();
  if (editing) {
    return (
      <form
        className="kq-share__until"
        onSubmit={(event) => {
          event.preventDefault();
          setEditing(false);
          onChange(date);
        }}
      >
        <label className="kq-share__until-field">
          <span>Access until</span>
          <input type="date" value={date} min={range.min} max={range.max} required onChange={(event) => setDate(event.target.value)} />
        </label>
        <button type="submit" className="scenes-btn scenes-btn--primary" disabled={busy || !date}>
          Save
        </button>
        <button type="button" className="scenes-btn" onClick={() => setEditing(false)}>
          Cancel
        </button>
      </form>
    );
  }
  if (person.expirationTime) {
    return (
      <span className="kq-share__until">
        <span className="kq-share__until-text">{untilText(person.expirationTime)}</span>
        <button type="button" className="scenes-link" disabled={busy} onClick={() => setEditing(true)}>
          Change
        </button>
        <button type="button" className="scenes-link" disabled={busy} onClick={() => onChange(null)}>
          No end date
        </button>
      </span>
    );
  }
  return (
    <button type="button" className="scenes-link kq-share__until" disabled={busy} onClick={() => setEditing(true)}>
      Access until…
    </button>
  );
};

/** one person (or group) with access, in the share dialog */
const PersonRow = ({
  person,
  me,
  folder,
  busy,
  run,
  fileId,
}: {
  person: Permission;
  me: string | undefined;
  folder: FolderSharing | null;
  busy: boolean;
  run: (what: () => Promise<unknown>) => void;
  fileId: string;
}) => {
  const isMe = person.emailAddress?.toLowerCase() === me;
  const from = rowAccess(person, folder?.kind === "mine" ? folder.permissions : []);
  const note = accessNote(from, folder);
  const fixed = person.role === "owner" || isMe || from.kind === "folder";
  const label = person.displayName || person.emailAddress || person.domain;
  return (
    <li>
      <span className="kq-share__avatar" aria-hidden="true">
        {(label || "?").charAt(0).toUpperCase()}
      </span>
      <span className="kq-share__who">
        <span className="kq-share__name">
          {label}
          {isMe && " (you)"}
        </span>
        {person.displayName && person.emailAddress && <span className="kq-muted">{person.emailAddress}</span>}
        {note && !isMe && person.role !== "owner" && <span className="kq-share__from">{note}</span>}
        {!fixed && canHaveEndDate(person) ? (
          <AccessEnd key={person.expirationTime ?? "none"} person={person} busy={busy} onChange={(date) => run(() => setAccessEnd(fileId, person, date))} />
        ) : (
          person.expirationTime && <span className="kq-share__until-text">{untilText(person.expirationTime)}</span>
        )}
      </span>
      {fixed ? (
        <span className="kq-muted kq-share__role">{ROLE_LABEL[person.role] ?? person.role}</span>
      ) : (
        <select
          value={person.role === "writer" || person.role === "commenter" ? person.role : "reader"}
          disabled={busy}
          aria-label={`Access of ${label}`}
          onChange={(event) =>
            event.target.value === "remove"
              ? run(() => removeAccess(fileId, person.id))
              : run(() => changeRole(fileId, person.id, event.target.value as SharingRole))
          }
        >
          <option value="writer">Can edit</option>
          <option value="commenter">Can comment</option>
          <option value="reader">Can view</option>
          {from.kind === "direct" && <option value="remove">Remove access</option>}
        </select>
      )}
    </li>
  );
};

/** General access: only the people added, anyone with the link, or (Google Workspace) anyone at the organization with it */
const GeneralAccessField = ({
  permissions,
  busy,
  run,
  fileId,
}: {
  permissions: Permission[];
  busy: boolean;
  run: (what: () => Promise<unknown>) => void;
  fileId: string;
}) => {
  const domain = userOrganization();
  const grants = linkAccessOf(permissions);
  const value = generalAccessOf(grants, domain);
  return (
    <>
      <label className="kq-field">
        <span>General access</span>
        <select value={value} disabled={busy} onChange={(event) => run(() => setLinkAccess(fileId, event.target.value as GeneralAccess))}>
          {generalAccessOptions(domain).map((option) => (
            <option key={option} value={option}>
              {generalAccessLabel(option, domain)}
            </option>
          ))}
        </select>
      </label>
      {otherDomainGrants(grants, value, domain).map((grant) => (
        <p key={grant.id} className="kq-muted kq-share__also">
          Also: {domainLabel(grant.domain, grant.role)}.{" "}
          <button type="button" className="scenes-link scenes-link--danger" disabled={busy} onClick={() => run(() => removeAccess(fileId, grant.id))}>
            Remove
          </button>
        </p>
      ))}
      <p className="kq-muted">{generalAccessHint(value, domain)}</p>
    </>
  );
};

const ShareDialog = ({ name }: { name: string }) => {
  const [fileId, setFileId] = useState<string | null>(null);
  const [permissions, setPermissions] = useState<Permission[] | null>(null);
  const [folder, setFolder] = useState<FolderSharing | null>(null);
  /** who decides on the sharing when this user may not (null: they may) */
  const [sharer, setSharer] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useDialogFocus(dialog, closeShareDialog);
  const me = connection.getState().user?.email?.toLowerCase();
  const presentation = isDeck(useSyncExternalStore(deck.subscribe, deck.getState));
  // a scene of a folder shared with this person: who has access is the owner's business (Drive may not show it to them)
  const inFolderSpace = !!sharedFolderId;
  const listed = !inFolderSpace && !sharer;

  const reload = async (id: string, mayShare = listed) => {
    setPermissions(mayShare ? await listPermissions(id) : []);
  };
  const reloadFolder = (id: string) => {
    folderSharingOf(id).then(setFolder, (err) => console.error("[drive] the scene's folder", err));
  };

  useEffect(() => {
    scenesController
      .fileForSharing(name)
      .then(async (id) => {
        setFileId(id);
        reloadFolder(id);
        // someone else's scene this user may not share: Drive's people list is not theirs to see
        const file = await driveScenes.fileOf(name).catch(() => null);
        const owner = file && !file.canShare ? file.owner : null;
        setSharer(owner);
        await reload(id, !inFolderSpace && !owner);
      })
      .catch((err) => setError(err.message));
  }, [name]);

  // back from sharing in Drive's own window: show who has access now
  useEffect(() => {
    if (!fileId) {
      return;
    }
    const onFocus = () => {
      reload(fileId).catch(() => {});
      reloadFolder(fileId);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [fileId, listed]);

  const run = (what: () => Promise<unknown>) => {
    if (!fileId) {
      return;
    }
    setBusy(true);
    setError(null);
    what()
      .then(() => reload(fileId))
      .then(() => scenesController.syncNow({ refresh: true }).catch((err) => console.error("[drive]", err)))
      .catch((err: any) => setError(err.message))
      .finally(() => setBusy(false));
  };

  /**
   * Drive's own page of the scene or its folder in a small window, as the
   * account signed in to Kurviq (authuser): Share at its top right sends
   * Google's normal invitations. (Google's in-page share dialog runs as the
   * browser's first Google account: with another one first it hangs.)
   * Back here, the focus listener above shows who has access now.
   */
  const shareInDrive = (id: string, isFolder: boolean) => {
    if (!window.open(driveWebLink(id, isFolder), "kurviq-drive-share", "popup,width=1100,height=780")) {
      setError("Your browser blocked Google Drive's window: allow pop-ups for this site and try again.");
    }
  };

  // links (anyone, a domain) are General access, not people
  const people = (permissions ?? []).filter((permission) => permission.type !== "anyone" && permission.type !== "domain");
  const forAnyone = permissions ? linkAccessOf(permissions).anyone !== "restricted" : false;
  // the copy buttons give the short link once there is one
  usePubName(fileId);
  const link = fileId ? sceneLink(fileId, name) : null;

  return (
    <div className="kq-overlay" onPointerDown={(event) => event.target === event.currentTarget && closeShareDialog()}>
      <dialog open className="kq-dialog kq-dialog--narrow kq-share" aria-modal="true" aria-labelledby="kq-share-title" ref={dialog}>
        <div className="kq-dialog__head">
          <h2 id="kq-share-title">Share "{name}"</h2>
          <button type="button" className="kq-close" aria-label="Close" onClick={closeShareDialog}>
            ×
          </button>
        </div>
        {!permissions && !error && <p className="kq-muted">Saving it to Google Drive and asking who has access…</p>}
        {permissions && folder?.kind === "theirs" && <FolderNote folder={folder} />}
        {permissions && sharer && !inFolderSpace && (
          <p className="kq-share__folder">
            <strong>{sharer}</strong> decides who has access to this scene. Its link opens it for everyone who has access.
          </p>
        )}
        {permissions && fileId && listed && (
          <>
            <div className="kq-share__head">
              <span>People with access</span>
              <button type="button" className="scenes-btn scenes-btn--primary" title={addPeopleTip(me)} onClick={() => shareInDrive(fileId, false)}>
                Add people
              </button>
            </div>
            <ul className="kq-share__people">
              {people.map((person) => (
                <PersonRow key={person.id} person={person} me={me} folder={folder} busy={busy} run={run} fileId={fileId} />
              ))}
            </ul>
            {folder?.kind === "mine" && <FolderNote folder={folder} onShareFolder={() => shareInDrive(folder.folderId, true)} />}
            <GeneralAccessField permissions={permissions} busy={busy} run={run} fileId={fileId} />
            {forAnyone && <Byline fileId={fileId} />}
            <ShortLink fileId={fileId} sceneName={name} restricted={!forAnyone} />
          </>
        )}
        {permissions && (
          <div className="scenes-row">
            <CopyLink className="scenes-btn" link={link} label="Copy link" icon={LINK_ICON} tip="Copies the link to this scene" />
            {presentation && (
              <CopyLink
                className="scenes-btn"
                link={fileId ? sceneLink(fileId, name, { present: true }) : null}
                label="Copy presentation link"
                tip="Copies a link that starts presenting this scene"
              />
            )}
          </div>
        )}
        {error && <p className="scenes-error">{error}</p>}
      </dialog>
    </div>
  );
};

/** in the current scene's actions: copies the scene's link */
/** a cloud scene's link, once it is in the cloud (null: not yet) */
const useCloudLink = (name: string | null) => {
  const [link, setLink] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setLink(null);
    if (name !== null && isCloudSpace(currentSpace)) {
      cloudHome
        .idOf(name)
        .then((id) => alive && setLink(id ? cloudSceneLink(window.location.origin, id, name) : null))
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [name]);
  return link;
};

/** how a copy-link button looks: an icon only, or labelled */
const copyLinkLook = (iconOnly: boolean | undefined) =>
  iconOnly ? { label: "", icon: LINK_ICON, className: "scenes-icon-btn" } : { label: "Copy link", icon: undefined, className: undefined };

/** the tip of a Drive scene's copy-link button */
const driveLinkTip = (item: SceneListItem) => {
  if (!item.fileId) {
    return "Not in Google Drive yet: you can copy its link once it has synced";
  }
  return `Copies the link to this scene (${item.public ? "anyone with it can view it" : "only people you share it with can open it"})`;
};

export const SceneSharing = ({ item, iconOnly }: { item: SceneListItem; iconOnly?: boolean }) => {
  useConnection();
  usePubName(item.name === null ? null : item.fileId);
  const cloudLink = useCloudLink(item.name);
  if (item.name === null || !isShareable(item)) {
    return null;
  }
  const look = copyLinkLook(iconOnly);
  if (isCloudSpace(currentSpace)) {
    const tip = cloudLink ? "Copies the link to this scene (it opens for the people you share it with)" : "Not in Kurviq cloud yet: you can copy its link once it has synced";
    return <CopyLink link={cloudLink} {...look} tip={tip} />;
  }
  return <CopyLink link={item.fileId ? sceneLink(item.fileId, item.name) : null} {...look} tip={driveLinkTip(item)} />;
};

/**
 * The hint's Picker: the scene shared with the user (or the shared folder it
 * is in), then the tab goes there (the new scene goes if still empty)
 */
const findShared = async (name: string) => {
  // one file: the scene (or its folder) to open
  const ids = await pickFiles({ shared: true, folders: true, query: name, single: true });
  if (ids.length !== 1) {
    return;
  }
  const scene = (await sharedWithMe()).find((entry) => entry.fileId === ids[0]);
  if (!scene) {
    // a folder: the scene of that name is in it, if Kurviq may open it now (sceneElsewhere goes there)
    const go = await sceneElsewhere(name);
    if (go) {
      await scenesController.leaveForReload();
      go();
    }
    return;
  }
  const picked = scene.name;
  const api = scenesController.getApi();
  if (scenesController.getState().current === name && api && !api.getSceneElements().length) {
    await scenesController.remove(name).catch(() => {});
  }
  await scenesController.leaveForReload();
  enterSpace(ids[0], `/s/${ids[0]}/${encodeURIComponent(picked)}`);
};

export const LinkHint = () => {
  const name = useSyncExternalStore(linkHint.subscribe, linkHint.get);
  const current = useSyncExternalStore(scenesController.subscribe, () => scenesController.getState().current);
  useEffect(() => {
    if (name !== null && current !== name) {
      linkHint.set(null); // another scene: the hint is gone
    }
  }, [name, current]);
  if (name === null || current !== name) {
    return null;
  }
  return (
    <output className="kq-update kq-linkhint">
      <span>
        New scene "{name}". Did someone share a scene of that name with you?
      </span>
      <button
        type="button"
        className="scenes-btn scenes-btn--primary"
        onClick={() => {
          linkHint.set(null);
          findShared(name).catch((error) => console.error("[drive]", error));
        }}
      >
        Find it in Drive…
      </button>
      <button type="button" className="kq-close" aria-label="Close" onClick={() => linkHint.set(null)}>
        ×
      </button>
    </output>
  );
};

/**
 * "Shared with you…": scenes and Kurviq folders others shared in Google
 * Drive. One scene picked: it opens; a folder (or several): their scenes are
 * listed in the scene list from now on.
 */
export const pickSharedWithMe = async () => {
  const ids = await pickFiles({ shared: true, folders: true });
  if (ids.length !== 1) {
    return;
  }
  const scene = (await sharedWithMe()).find((entry) => entry.fileId === ids[0]);
  if (!scene) {
    return;
  }
  await scenesController.leaveForReload();
  enterSpace(ids[0], `/s/${ids[0]}/${encodeURIComponent(scene.name)}`);
};

/**
 * Under a shared folder's group in the scene list: scenes its owner added
 * that Kurviq can't open yet (picking the folder didn't grant them):
 * "3 new scenes in this folder: open them" picks them in Google's Picker.
 */
export const FolderUnseen = ({ folder, onPicked }: { folder?: SharedFolder; onPicked: () => void }) => {
  const [error, setError] = useState<string | null>(null);
  const text = folder ? unseenText(folder.unseen) : null;
  if (!folder || !text || !pickerAvailable()) {
    return null;
  }
  return (
    <div className="scenes-switcher__unseen">
      <span>{text}: </span>
      <button
        type="button"
        className="scenes-link"
        onClick={() => {
          setError(null);
          pickFiles({ parent: folder.folderId })
            .then((ids) => ids.length > 0 && onPicked())
            .catch((err) => setError(err.message));
        }}
      >
        open them
      </button>
      {error && <span className="scenes-error"> {error}</span>}
    </div>
  );
};

/** Kurviq was updated while this tab was open: the agent's commands wait for a reload */
export const UpdateBanner = () => {
  const outdated = useSyncExternalStore(appVersion.subscribe, appVersion.isOutdated);
  return outdated ? (
    <output className="kq-update">
      <span>{isAutoReloading() ? "Kurviq was updated: reloading in a moment (your work is saved)…" : "Kurviq was updated. Reload to continue with your agent (your work is saved)."}</span>
      <button type="button" className="scenes-btn scenes-btn--primary" onClick={() => reloadApp()}>
        Reload
      </button>
    </output>
  ) : null;
};

/** a scene that may only be viewed: the editor shows it, nothing can be changed */
export const ReadOnlyGuard = () => {
  const { sync, checking } = useSyncExternalStore(scenesController.subscribe, scenesController.getState);
  const current = useSyncExternalStore(scenesController.subscribe, () => scenesController.getState().current);
  const readOnly = sync.readOnly && !(current && scenesController.isLocalOnly(current)) ? sync.readOnly : null;
  // the view mode this bar switched on goes off again once the scene may be changed here (a reader made an editor)
  const held = useRef(false);
  useEffect(() => {
    const api = scenesController.getApi();
    if (!api) {
      return;
    }
    const next = guardedViewMode(!!readOnly, held.current, liveRole.get());
    held.current = next.held;
    if (next.set !== null && api.getAppState().viewModeEnabled !== next.set) {
      api.updateScene({ appState: { viewModeEnabled: next.set } });
    }
  }, [readOnly, checking, current]);
  return readOnly ? (
    <output className="kq-readonly">Read only: {readOnly}</output>
  ) : null;
};

/** after signing in: which of the scenes only in this browser go to Drive (nothing goes without a tick) */
const SignInChoice = ({ candidates, onDone }: { candidates: { name: string; ticked: boolean }[]; onDone: () => void }) => {
  const [ticked, setTicked] = useState(() => new Set(candidates.filter((entry) => entry.ticked).map((entry) => entry.name)));
  const [busy, setBusy] = useState(false);
  const toggle = (name: string) =>
    setTicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(name)) {
        next.add(name);
      }
      return next;
    });
  const decide = async (toDrive: string[]) => {
    setBusy(true);
    await scenesController.decideSignIn(
      toDrive,
      candidates.map((entry) => entry.name).filter((name) => !toDrive.includes(name)),
    );
    onDone();
  };
  return (
    <>
      <p>
        {candidates.length === 1 ? "This scene is" : `These ${candidates.length} scenes are`} only in this browser. Tick
        the ones to put in your Google Drive:
      </p>
      <ul className="kq-choice">
        {candidates.map(({ name }) => (
          <li key={name}>
            <label>
              <input type="checkbox" checked={ticked.has(name)} disabled={busy} onChange={() => toggle(name)} />
              <span>{name}</span>
            </label>
          </li>
        ))}
      </ul>
      <p className="kq-muted">The others stay in this browser only. You can put one in Drive later with its cloud icon.</p>
      <div className="scenes-row">
        <button
          type="button"
          className="scenes-btn scenes-btn--primary"
          disabled={busy || ticked.size === 0}
          onClick={() => decide([...ticked])}
        >
          {ticked.size ? `Put ${ticked.size} in Drive` : "Put in Drive"}
        </button>
        <button type="button" className="scenes-btn" disabled={busy} onClick={() => decide([])}>
          Keep all in this browser
        </button>
      </div>
    </>
  );
};

/** after signing in (rendered next to the editor, see index.tsx), and the share dialog */
export const DriveDialogs = () => {
  const current = setup.use();
  const shareName = sharing.use();
  if (isCloudSpace(currentSpace)) {
    return <CloudShareDialogs />;
  }
  if (shareName) {
    return <ShareDialog key={shareName} name={shareName} />;
  }
  return current ? <SetupDialog current={current} /> : null;
};

const closeSetup = () => setSetup(null);

/** after signing in: sync is on (which scenes go to Drive), or Drive access is missing */
const SetupDialog = ({ current }: { current: Exclude<Setup, null> }) => {
  const dialog = useRef<HTMLDialogElement>(null);
  useDialogFocus(dialog, closeSetup);
  const close = closeSetup;
  const body =
    current.step === "nodrive" ? (
      <>
        <h2 id="kq-setup-title">Allow Google Drive</h2>
        <p>
          You're signed in, but Kurviq may not keep your scenes in your Google Drive yet: the Drive box wasn't ticked.
        </p>
        <p className="kq-muted">
          Kurviq only sees the files it creates there (a folder <strong>{FOLDER_NAME}</strong>), nothing else in your
          Drive.
        </p>
        <div className="scenes-row">
          <button type="button" className="scenes-btn scenes-btn--primary" onClick={() => connectGoogle({ consent: true })}>
            Allow Google Drive
          </button>
          <button type="button" className="scenes-btn" onClick={close}>
            Later
          </button>
        </div>
      </>
    ) : (
      <>
        <h2 id="kq-setup-title">Synced with Google Drive ✓</h2>
        <p>
          Your scenes are kept in the folder{" "}
          <a href={ownFolderLink()} target="_blank" rel="noopener noreferrer">
            {FOLDER_NAME}
          </a>{" "}
          of your Google Drive now.
        </p>
        <p className="kq-muted">
          New scenes go there, and your changes are saved by themselves as you draw. The cloud icon next to a
          scene moves it in or out of Drive, the lock shares it.
        </p>
        {current.candidates.length > 0 ? (
          <SignInChoice candidates={current.candidates} onDone={close} />
        ) : (
          <div className="scenes-row">
            <button type="button" className="scenes-btn scenes-btn--primary" onClick={close}>
              Start drawing
            </button>
          </div>
        )}
      </>
    );
  return (
    <div className="kq-overlay">
      <dialog open className="kq-dialog kq-dialog--narrow" aria-modal="true" aria-labelledby="kq-setup-title" ref={dialog}>
        {body}
      </dialog>
    </div>
  );
};

// -----------------------------------------------------------------------------
// MCP: the agent link of this browser
// -----------------------------------------------------------------------------

const agentPrompt = (url: string) => `Connect to my Kurviq whiteboard as a remote MCP server (Streamable HTTP, sign-in with OAuth):

${url}

- Claude Code (all projects): claude mcp add --scope user --transport http kurviq ${url} (then /mcp → kurviq → Authenticate)
- Codex: add to ~/.codex/config.toml: [mcp_servers.kurviq] url = "${url}", then run: codex mcp login kurviq
- Claude Desktop / claude.ai: Settings → Connectors → Add custom connector → this URL
- Other clients: add a remote MCP server with this URL

On first use my browser opens a Kurviq page where I allow you. Then read ${window.location.origin}/llms.txt to learn how to work with my drawings. The tools work while my Kurviq tab is open, or on my cloud scenes without one if I allow it (Kurviq → MCP → Agents).`;

const CopyButton = ({ text, label }: { text: string; label: string }) => {
  const [copied, copy] = useCopy();
  return (
    <button type="button" className="scenes-btn scenes-btn--primary" onClick={() => copy(text)}>
      {copyLabel(copied, label)}
    </button>
  );
};

const MCP_DIALOG = "mcp";
const MCP_VIEW_EVENT = "kurviq-mcp-view";

const subscribeMcpView = (listener: () => void) => {
  window.addEventListener("popstate", listener);
  window.addEventListener(MCP_VIEW_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(MCP_VIEW_EVENT, listener);
  };
};

/** the MCP dialog's address: ?dialog=mcp (RESTful: reload, Back and links work) */
const showMcp = (open: boolean) => {
  if (open) {
    // the approval page reads this browser's key: made when the dialog opens if there is none yet
    pairing.ensureKey();
  }
  const search = searchWithDialog(window.location.search, open ? MCP_DIALOG : null);
  if (search !== window.location.search) {
    window.history.pushState(window.history.state, "", `${window.location.pathname}${search}${window.location.hash}`);
    window.dispatchEvent(new Event(MCP_VIEW_EVENT));
  }
};

const closeMcp = () => showMcp(false);

/** the MCP dialog, where its address says so */
export const McpDialogHost = () => {
  const search = useSyncExternalStore(subscribeMcpView, () => window.location.search);
  const open = new URLSearchParams(search).get("dialog") === MCP_DIALOG;
  useEffect(() => {
    if (open) {
      pairing.ensureKey(); // opened by its address (a reload, a link)
    }
  }, [open]);
  return open ? <McpDialog onClose={closeMcp} /> : null;
};

const McpDialog = ({ onClose }: { onClose: () => void }) => {
  const url = pairing.mcpUrl();
  const prompt = agentPrompt(url);
  const dialog = useRef<HTMLDialogElement>(null);
  useDialogFocus(dialog, onClose);
  const signedIn = !!useSyncExternalStore(connection.subscribe, connection.getState).user;

  return (
    <div className="kq-overlay" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <dialog open className="kq-dialog kq-settings" aria-modal="true" aria-labelledby="kq-mcp-title" ref={dialog} data-mcp-dialog>
        <div className="kq-dialog__head">
          <h2 id="kq-mcp-title">Let an AI agent draw with you</h2>
          <button type="button" className="kq-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <p className="kq-muted">
          Give this prompt to your agent (Claude Code, Codex, Cursor, Claude…). On first use, the agent opens a Kurviq
          page in your browser where you allow it. Then it can read, draw and edit your scenes while a Kurviq tab is
          open in <strong>this browser</strong>, and its edits are merged with yours.
        </p>
        <textarea className="kq-prompt" readOnly value={prompt} rows={9} onFocus={(event) => event.target.select()} />
        <div className="scenes-row">
          <CopyButton text={prompt} label="Copy prompt" />
          <CopyButton text={url} label="Copy MCP address only" />
        </div>
        <PendingRevocation />
        {signedIn && (
          <p className="kq-muted kq-small">
            See and sign out the agents you allowed, or let one work on your cloud scenes without an open tab:{" "}
            <button type="button" className="scenes-link" onClick={() => showAgents(true)} data-mcp-agents>
              Agents…
            </button>
          </p>
        )}
        <p className="kq-muted kq-small">The address holds no secret: an agent only gets in after you allowed it, in this browser.</p>
        <AgentKeyActions onOff={onClose} />
        <p className="kq-muted kq-small">
          How agents work with Kurviq:{" "}
          <a href="/llms.txt" target="_blank" rel="noopener">
            llms.txt
          </a>
        </p>
      </dialog>
    </div>
  );
};

/** top left, next to "Slides" */
export const McpButton = () => {
  const key = usePairingKey();
  return (
    <QuickTip tip={key ? "Connect an AI agent (MCP). Agent access is on in this browser." : "Connect an AI agent (MCP)"} label={false}>
      <button type="button" className="scenes-pill scenes-slides-btn" onClick={() => showMcp(true)}>
        <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden>
          <path d="M7 3v4M13 3v4M5 7h10v3a5 5 0 0 1-10 0V7zM10 15v3" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        MCP
        {key && <span className="kq-dot" />}
      </button>
    </QuickTip>
  );
};

// -----------------------------------------------------------------------------
// footer
// -----------------------------------------------------------------------------

/** main menu: Excalidraw's and Kurviq's code, and the posts about Kurviq (instead of Excalidraw's X / Discord) */
export const KurviqSocials = () => (
  <>
    <MainMenu.ItemLink icon={GithubIcon} href="https://github.com/excalidraw/excalidraw" aria-label="GitHub (Excalidraw)">
      GitHub (Excalidraw)
    </MainMenu.ItemLink>
    <MainMenu.ItemLink icon={GithubIcon} href="https://github.com/tecsteps/kurviq" aria-label="GitHub (Kurviq)">
      GitHub (Kurviq)
    </MainMenu.ItemLink>
    <MainMenu.ItemLink icon={LinkedInIcon} href="https://www.linkedin.com/feed/hashtag/kurviq/" aria-label="LinkedIn posts about Kurviq">
      #kurviq on LinkedIn
    </MainMenu.ItemLink>
  </>
);

/** bug reports and change requests (kurviq.com: stored in the Worker's D1, see online/worker/feedback.ts) */
const FeedbackDialog = ({ onClose }: { onClose: () => void }) => {
  const [kind, setKind] = useState<"bug" | "change">("bug");
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [state, setState] = useState<{ sending?: boolean; error?: string; sent?: boolean }>({});
  const dialog = useRef<HTMLDialogElement>(null);
  useDialogFocus(dialog, onClose);

  const send = async () => {
    const scene = scenesController.getState().current;
    const checked = cleanFeedback({ kind, title, text, scene });
    if (!checked.ok) {
      setState({ error: checked.error });
      return;
    }
    setState({ sending: true });
    try {
      const res = await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(checked.value),
      });
      const body = await res.json().catch(() => ({}));
      setState(res.ok ? { sent: true } : { error: body.error || `Could not send (${res.status})` });
    } catch {
      setState({ error: "Could not send: are you online?" });
    }
  };

  return (
    <div className="kq-overlay" onPointerDown={(event) => event.target === event.currentTarget && onClose()}>
      <dialog open className="kq-dialog kq-feedback" aria-modal="true" aria-labelledby="kq-feedback-title" ref={dialog}>
        <div className="kq-dialog__head">
          <h2 id="kq-feedback-title">Feedback</h2>
          <button type="button" className="kq-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        {state.sent ? (
          <>
            <p>Thanks! We read every report and decide together what to build.</p>
            <div className="scenes-row">
              <button type="button" className="scenes-btn scenes-btn--primary" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="kq-feedback__kinds" role="radiogroup" aria-label="Kind">
              {(
                [
                  ["bug", "Bug report"],
                  ["change", "Change request"],
                ] as const
              ).map(([value, label]) => (
                <label key={value} className={clsx("kq-feedback__kind", { "kq-feedback__kind--on": kind === value })}>
                  <input type="radio" name="kq-feedback-kind" checked={kind === value} onChange={() => setKind(value)} />
                  {label}
                </label>
              ))}
            </div>
            <input
              className="scenes-input"
              placeholder={kind === "bug" ? "What went wrong? (short)" : "What would you like? (short)"}
              value={title}
              maxLength={TITLE_MAX}
              onChange={(event) => setTitle(event.target.value)}
            />
            <textarea
              className="scenes-input kq-feedback__text"
              placeholder={kind === "bug" ? "What did you do, what happened, what did you expect?" : "What should change, and why?"}
              value={text}
              maxLength={TEXT_MAX}
              rows={6}
              onChange={(event) => setText(event.target.value)}
            />
            <div className="kq-muted kq-feedback__hint">
              Plain text, up to {TEXT_MAX} characters ({TEXT_MAX - text.length} left). No personal data, please. The scene you
              have open is sent along by name.
            </div>
            {state.error && <div className="scenes-error">{state.error}</div>}
            <div className="scenes-row">
              <button type="button" className="scenes-btn scenes-btn--primary" disabled={state.sending} onClick={send}>
                {state.sending ? "Sending…" : "Send"}
              </button>
              <button type="button" className="scenes-btn" onClick={onClose}>
                Cancel
              </button>
            </div>
          </>
        )}
      </dialog>
    </div>
  );
};

const FeedbackLink = () => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="kq-legal__feedback" onClick={() => setOpen(true)}>
        Feedback
      </button>
      {open && createPortal(<FeedbackDialog onClose={() => setOpen(false)} />, document.querySelector(".excalidraw") ?? document.body)}
    </>
  );
};

/** bottom right of the canvas (injected by ../../vite.config.mts) */
export const KurviqLegalLinks = () => (
  <span className="kq-legal">
    <FeedbackLink />
    <a href="/about" target="_blank" rel="noopener">
      About
    </a>
    <a href="/imprint" target="_blank" rel="noopener">
      Imprint
    </a>
    <a href="/privacy" target="_blank" rel="noopener">
      Privacy
    </a>
    <a href="/terms" target="_blank" rel="noopener">
      Terms
    </a>
  </span>
);

export const KurviqFooter = () => (
  <footer className="kq-footer">
    <strong>Kurviq</strong> · built on{" "}
    <a href="https://github.com/excalidraw/excalidraw" target="_blank" rel="noopener noreferrer">
      Excalidraw
    </a>{" "}
    (unofficial, not affiliated) ·{" "}
    <a href="/llms.txt" target="_blank" rel="noopener">
      for AI agents
    </a>{" "}
    ·{" "}
    <a href="https://github.com/tecsteps/kurviq" target="_blank" rel="noopener noreferrer">
      source (MIT)
    </a>{" "}
    ·{" "}
    <a href="/third-party-licenses.txt" target="_blank" rel="noopener">
      licenses
    </a>{" "}
    ·{" "}
    <a href="/imprint" target="_blank" rel="noopener">
      imprint
    </a>{" "}
    ·{" "}
    <a href="/privacy" target="_blank" rel="noopener">
      privacy
    </a>{" "}
    ·{" "}
    <a href="/terms" target="_blank" rel="noopener">
      terms
    </a>
  </footer>
);
