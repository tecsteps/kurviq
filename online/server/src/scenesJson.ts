// Between the scene file format (Excalidraw's .excalidraw JSON plus Kurviq's
// kurviqComments / kurviqFonts and appState fields) and the room's state:
// elements one by one, images as files in R2, the rest as the doc.

import { createHash } from "node:crypto";

import { orderedElements } from "./room/core";

import type { Doc, El, SceneState } from "./room/core";

export type SceneFile = { mimeType: string; id: string; dataURL: string; created?: number; lastRetrieved?: number };

export const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml", "image/avif", "image/bmp", "image/x-icon"]);
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const FILE_ID_RE = /^[\w-]{1,100}$/;

/** the scene file of a state: live elements in z-order, the doc's fields, the images given */
export const sceneJsonOf = (state: SceneState, name: string, files: Record<string, SceneFile>) => {
  const elements = orderedElements(state.elements.values()).filter((el) => !el.isDeleted);
  const used: Record<string, SceneFile> = {};
  for (const el of elements) {
    const fileId = el.fileId as string | undefined;
    if (fileId && files[fileId]) {
      used[fileId] = files[fileId];
    }
  }
  const data: Record<string, unknown> = {
    type: "excalidraw",
    version: 2,
    source: "https://kurviq.com",
    elements,
    appState: { gridSize: 20, gridStep: 5, gridModeEnabled: false, viewBackgroundColor: "#ffffff", ...(state.doc.appState ?? {}), name },
    files: used,
  };
  if (state.doc.kurviqFonts?.length) {
    data.kurviqFonts = state.doc.kurviqFonts;
  }
  if (state.doc.kurviqComments?.length) {
    data.kurviqComments = state.doc.kurviqComments;
  }
  return JSON.stringify(data);
};

/** the parts of a scene file the room takes (a whole-scene save) */
export const parseSceneJson = (json: string): { elements: El[]; doc: Doc; files: SceneFile[] } => {
  const data = JSON.parse(json);
  if (!data || typeof data !== "object" || Array.isArray(data) || !Array.isArray(data.elements ?? [])) {
    throw new Error("not a scene");
  }
  const files: SceneFile[] = [];
  for (const file of Object.values((data.files ?? {}) as Record<string, SceneFile>)) {
    if (file && typeof file.dataURL === "string" && typeof file.id === "string" && FILE_ID_RE.test(file.id)) {
      files.push(file);
    }
  }
  const { name: _name, ...appState } = (data.appState ?? {}) as Record<string, unknown>;
  return {
    elements: data.elements ?? [],
    doc: { appState, kurviqComments: Array.isArray(data.kurviqComments) ? data.kurviqComments : [], ...(Array.isArray(data.kurviqFonts) ? { kurviqFonts: data.kurviqFonts } : {}) },
    files,
  };
};

/** the bytes of a data: URL and its type, checked (null: not an image we keep) */
export const imageOfDataUrl = (dataURL: string): { mime: string; bytes: Uint8Array } | null => {
  const match = /^data:([\w./+-]+)(;base64)?,/.exec(dataURL.slice(0, 100));
  if (!match) {
    return null;
  }
  const mime = match[1].toLowerCase();
  const payload = dataURL.slice(match[0].length);
  let bytes: Buffer;
  try {
    bytes = match[2] ? Buffer.from(payload, "base64") : Buffer.from(decodeURIComponent(payload), "utf8");
  } catch {
    return null; // not a valid data: URL
  }
  if (!IMAGE_TYPES.has(mime) || bytes.length > MAX_IMAGE_BYTES || !sniffMatches(mime, bytes)) {
    return null;
  }
  return { mime, bytes: new Uint8Array(bytes) };
};

/** the bytes are what the type says (not a script dressed as an image) */
export const sniffMatches = (mime: string, bytes: Uint8Array) => {
  const head = (n: number) => [...bytes.slice(0, n)];
  const startsWith = (...sig: number[]) => sig.every((byte, i) => bytes[i] === byte);
  switch (mime) {
    case "image/png":
      return startsWith(0x89, 0x50, 0x4e, 0x47);
    case "image/jpeg":
      return startsWith(0xff, 0xd8, 0xff);
    case "image/gif":
      return startsWith(0x47, 0x49, 0x46, 0x38);
    case "image/webp":
      return startsWith(0x52, 0x49, 0x46, 0x46) && String.fromCharCode(...head(12).slice(8)) === "WEBP";
    case "image/svg+xml": {
      const text = Buffer.from(bytes.slice(0, 2_000)).toString("utf8").trimStart().toLowerCase();
      return text.startsWith("<svg") || text.startsWith("<?xml") || text.startsWith("<!--") || text.startsWith("<!doctype svg");
    }
    default:
      return bytes.length > 0;
  }
};

export const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export const dataUrlOf = (mime: string, bytes: Uint8Array) => `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
