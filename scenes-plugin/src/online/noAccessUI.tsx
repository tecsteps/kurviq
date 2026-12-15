// A cloud scene's link (/s/<id>/<name>) this account may not open: a dialog
// says so, at the link's URL (../router.ts showNoAccess: a reload shows the
// same), with the way out: another account (Google's account choice, back to
// this link), or the person's own scenes. The title names the scene only by
// the name in the link: the server tells nobody without access its name.

import { useRef } from "react";
import { createPortal } from "react-dom";

import { useDialogFocus } from "../dialogFocus";

import { noAccessTitle } from "./cloudShareRules";
import { connectGoogle } from "./drive";

/** the person's own scenes: a new history entry (Back returns to the link), then the editor's scene takes the URL */
const goToMyScenes = (close: () => void) => {
  window.history.pushState(null, "", "/");
  close();
};

export const NoAccessDialog = ({ name, email, onClose }: { name: string; email: string | null; onClose: () => void }) => {
  const dialog = useRef<HTMLDialogElement>(null);
  const leave = () => goToMyScenes(onClose);
  useDialogFocus(dialog, leave);
  const body = (
    <div className="kq-overlay kq-no-access">
      <dialog open className="kq-dialog kq-dialog--narrow" aria-modal="true" aria-labelledby="kq-no-access-title" ref={dialog} data-no-access>
        <h2 id="kq-no-access-title">{noAccessTitle(name)}</h2>
        {email ? (
          <p>
            You're signed in as <strong>{email}</strong>.
          </p>
        ) : (
          <p>You're not signed in.</p>
        )}
        <p className="kq-muted">
          {email
            ? "If it was shared with another of your Google accounts, switch to that account. Otherwise ask its owner to share it with you."
            : "Sign in with Google: you see it if it was shared with you."}
        </p>
        <div className="scenes-row kq-no-access__actions">
          <button type="button" className="scenes-btn scenes-btn--primary" data-autofocus onClick={() => connectGoogle()}>
            {email ? "Switch account" : "Sign in with Google"}
          </button>
          <button type="button" className="scenes-btn" onClick={leave}>
            Go to my scenes
          </button>
        </div>
      </dialog>
    </div>
  );
  return createPortal(body, document.querySelector(".excalidraw") ?? document.body);
};
