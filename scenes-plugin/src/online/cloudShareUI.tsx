// The share dialog of a Kurviq cloud scene (concept, "Sharing"), at
// /<name>/share (./cloudShareRoute.ts): people added by email with a role
// (pending until they sign in with that address), general access (only people
// added, or anyone with the link), the switch for the people added, and the
// scene's link. No emails are sent: the owner copies the link.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { scenesController } from "../controller";
import { deck, isDeck } from "../deck";
import { useDialogFocus } from "../dialogFocus";
import { cloudHome } from "../homes/cloud";
import { useCopy } from "../useCopy";
import { cloudShare } from "./cloudShareRoute";
import { LINK_LABELS, ROLE_LABELS, cloudSceneLink, cloudSharing, memberNote, sharingRights } from "./cloudSharing";
import { connection } from "./drive";

import type { CloudMember, CloudSharing, LinkAccess, MemberRole } from "./cloudSharing";

const close = () => cloudShare.set(null);

const initials = (text: string) => (text.trim()[0] ?? "?").toUpperCase();

const CopyButton = ({ link, label, primary = false }: { link: string | null; label: string; primary?: boolean }) => {
  const [copied, copy] = useCopy();
  const text = { idle: label, copied: "Copied", failed: "Could not copy" }[copied];
  return (
    <button type="button" className={primary ? "scenes-btn scenes-btn--primary" : "scenes-btn"} disabled={!link} onClick={() => link && copy(link)}>
      {text}
    </button>
  );
};

const MemberRow = ({
  member,
  ownerEmail,
  manage,
  busy,
  onRole,
  onRemove,
}: {
  member: CloudMember;
  ownerEmail: string;
  manage: boolean;
  busy: boolean;
  onRole: (role: MemberRole) => void;
  onRemove: () => void;
}) => (
  <li data-email={member.email}>
    <span className="kq-share__avatar" aria-hidden="true">
      {initials(member.name ?? member.email)}
    </span>
    <span className="kq-share__who">
      <span className="kq-share__name">{member.name ?? member.email}</span>
      <span className="kq-muted">{memberNote(member, ownerEmail)}</span>
    </span>
    {manage ? (
      <>
        <select aria-label={`Role of ${member.email}`} value={member.role} disabled={busy} onChange={(event) => onRole(event.target.value as MemberRole)}>
          {(Object.keys(ROLE_LABELS) as MemberRole[]).map((role) => (
            <option key={role} value={role}>
              {ROLE_LABELS[role]}
            </option>
          ))}
        </select>
        <button type="button" className="scenes-link scenes-link--danger" disabled={busy} onClick={onRemove}>
          Remove
        </button>
      </>
    ) : (
      <span className="kq-muted kq-share__role">{ROLE_LABELS[member.role]}</span>
    )}
  </li>
);

const AddPeople = ({ roles, busy, onAdd }: { roles: MemberRole[]; busy: boolean; onAdd: (email: string, role: MemberRole) => Promise<boolean> }) => {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<MemberRole>("comment");
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (email.trim() && (await onAdd(email.trim(), role))) {
      setEmail("");
    }
  };
  return (
    <form className="kq-share__add" onSubmit={submit}>
      <label className="kq-field">
        <span>Add people by email</span>
        <input type="email" name="email" value={email} placeholder="name@example.com" autoComplete="off" disabled={busy} onChange={(event) => setEmail(event.target.value)} />
      </label>
      <label className="kq-field">
        <span>Role</span>
        <select name="role" value={role} disabled={busy} onChange={(event) => setRole(event.target.value as MemberRole)}>
          {roles.map((option) => (
            <option key={option} value={option}>
              {ROLE_LABELS[option]}
            </option>
          ))}
        </select>
      </label>
      <button type="submit" className="scenes-btn scenes-btn--primary" disabled={busy || !email.trim()}>
        Add
      </button>
    </form>
  );
};

const GeneralAccess = ({ sharing, manage, busy, onChange }: { sharing: CloudSharing; manage: boolean; busy: boolean; onChange: (change: { linkAccess?: LinkAccess; membersEnabled?: boolean }) => void }) => (
  <>
    <label className="kq-field">
      <span>General access</span>
      <select name="linkAccess" value={sharing.linkAccess} disabled={!manage || busy} onChange={(event) => onChange({ linkAccess: event.target.value as LinkAccess })}>
        {(Object.keys(LINK_LABELS) as LinkAccess[]).map((option) => (
          <option key={option} value={option}>
            {LINK_LABELS[option]}
          </option>
        ))}
      </select>
    </label>
    {sharing.linkAccess !== "none" && sharing.linkAccess !== "read" && (
      <p className="kq-muted">Signed out, the link opens it read-only: commenting and editing need a Google sign-in.</p>
    )}
    {manage && (
      <label className="kq-check">
        <input type="checkbox" name="membersEnabled" checked={sharing.membersEnabled} disabled={busy} onChange={(event) => onChange({ membersEnabled: event.target.checked })} />
        <span>People added have access</span>
      </label>
    )}
    {!sharing.membersEnabled && <p className="kq-muted">Switched off: only you (and the link, if it is on) can open it. The people stay listed.</p>}
  </>
);

/** the share dialog of the open cloud scene `name` */
export const CloudShareDialog = ({ name }: { name: string }) => {
  const [sceneId, setSceneId] = useState<string | null>(null);
  const [sharing, setSharing] = useState<CloudSharing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useDialogFocus(dialog, close);
  const presentation = isDeck(useSyncExternalStore(deck.subscribe, deck.getState));
  const me = connection.getState().user?.email?.toLowerCase() ?? null;

  useEffect(() => {
    let alive = true;
    cloudHome
      .idOf(name)
      .then(async (id) => {
        if (!id) {
          throw new Error("This scene is not in Kurviq cloud yet: it can be shared once it has synced.");
        }
        const info = await cloudSharing.of(id);
        if (alive) {
          setSceneId(id);
          setSharing(info);
        }
      })
      .catch((err: Error) => alive && setError(err.message));
    return () => {
      alive = false;
    };
  }, [name]);

  const run = async (what: () => Promise<CloudSharing>) => {
    setBusy(true);
    setError(null);
    try {
      setSharing(await what());
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const rights = sharingRights(sharing?.role ?? "read", sharing?.canAdd !== false);
  const link = sceneId ? cloudSceneLink(window.location.origin, sceneId, sharing?.name ?? name) : null;
  const others = sharing?.members.filter((member) => member.email !== me) ?? [];

  return (
    <div className="kq-overlay" onPointerDown={(event) => event.target === event.currentTarget && close()}>
      <dialog open className="kq-dialog kq-dialog--narrow kq-share kq-cloud-share" aria-modal="true" aria-labelledby="kq-cloud-share-title" ref={dialog}>
        <div className="kq-dialog__head">
          <h2 id="kq-cloud-share-title">Share "{name}"</h2>
          <button type="button" className="kq-close" aria-label="Close" onClick={close}>
            ×
          </button>
        </div>
        {!sharing && !error && <p className="kq-muted">Asking who has access…</p>}
        {sharing && sceneId && (
          <>
            {rights.add && <AddPeople roles={rights.roles} busy={busy} onAdd={(email, role) => run(() => cloudSharing.add(sceneId, email, role))} />}
            <div className="kq-share__head">
              <span>People with access</span>
            </div>
            <ul className="kq-share__people">
              <li data-email={sharing.owner.email}>
                <span className="kq-share__avatar" aria-hidden="true">
                  {initials(sharing.owner.name ?? sharing.owner.email)}
                </span>
                <span className="kq-share__who">
                  <span className="kq-share__name">{sharing.owner.name ?? sharing.owner.email}</span>
                  <span className="kq-muted">{sharing.owner.email}</span>
                </span>
                <span className="kq-muted kq-share__role">Owner</span>
              </li>
              {others.map((member) => (
                <MemberRow
                  key={member.email}
                  member={member}
                  ownerEmail={sharing.owner.email}
                  manage={rights.manage}
                  busy={busy}
                  onRole={(role) => void run(() => cloudSharing.add(sceneId, member.email, role))}
                  onRemove={() => void run(() => cloudSharing.remove(sceneId, member.email))}
                />
              ))}
            </ul>
            <GeneralAccess sharing={sharing} manage={rights.manage} busy={busy} onChange={(change) => void run(() => cloudSharing.set(sceneId, change))} />
            <p className="kq-muted">Kurviq sends no emails: copy the link and send it. People you added see the scene under "Shared with me" once they sign in with that address.</p>
          </>
        )}
        {sharing && (
          <div className="scenes-row">
            <CopyButton link={link} label="Copy link" primary />
            {presentation && <CopyButton link={sceneId ? cloudSceneLink(window.location.origin, sceneId, sharing.name, { present: true }) : null} label="Copy presentation link" />}
          </div>
        )}
        {error && <p className="scenes-error">{error}</p>}
      </dialog>
    </div>
  );
};

/** the open scene's share dialog, while the URL says so (rendered next to the editor) */
export const CloudShareDialogs = () => {
  const name = cloudShare.use();
  const current = useSyncExternalStore(scenesController.subscribe, () => scenesController.getState().current);
  return name !== null && name === current ? <CloudShareDialog key={name} name={name} /> : null;
};
