// The homes' live sessions, wired once by the app (index.tsx) when the editor
// is there. Kept apart from ./drive.ts and ./cloud.ts: the sessions import
// the controller, which imports the homes.

import { cloudLive } from "../online/cloudLive";
import { pen } from "../online/pen";

import { cloudHome } from "./cloud";
import { driveHome } from "./drive";

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

driveHome.live = pen;
cloudHome.live = cloudLive;

/** every home with a live session follows the editor's open scene (each joins only scenes of its own home) */
export const attachLiveSessions = (api: ExcalidrawImperativeAPI) => {
  for (const home of [driveHome, cloudHome]) {
    home.live?.attach(api);
  }
};
