// What the scene list and its notes call the remote home of this tab's space:
// Google Drive, or Kurviq cloud for a cloud space ("c:", ./spaces.ts).

import { isCloudSpace } from "./spaces";
import { currentSpace } from "./storage";

const cloud = isCloudSpace(currentSpace);

export const REMOTE = cloud
  ? { cloud: true, name: "Kurviq cloud", short: "the cloud", start: "Kurviq cloud", your: "your Kurviq cloud" }
  : { cloud: false, name: "Google Drive", short: "Drive", start: "Drive", your: "your Google Drive" };
