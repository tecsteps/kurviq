/**
 * The scenes MCP tools, independent of where they run:
 *
 * = the upstream excalidraw-mcp tools (create_view, …; read_me is replaced by
 *   Kurviq's own element reference), plus tools to manage scenes in Google
 *   Drive (list/get/save/open/rename/delete/clone, co-working on scenes,
 *   slides, conflicts, …).
 *
 * Stateless: drafts (create_view checkpoints) and agent baselines are kept by
 * the app in the browser; scenes live in the browser and in Google Drive.
 *
 * Everything goes through `serverFetch` = the scenes server's HTTP API, and
 * everything runs in the user's open Kurviq tab (reads, edits, pictures,
 * conversions), which the server relays to:
 *  - locally (./server.mjs, stdio): the scenes server on this machine;
 *    detached mode (default) = the agent edits scenes by name, merged into
 *    what the user does; live mode = it co-edits the canvas the user has open
 *  - online (../online/worker, Kurviq): through the pairing WebSocket
 *    (always detached)
 */
import { z } from "zod";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { PSEUDO_TYPES, REQUEST_ID, isEmptyEdit } from "./agentEdits.mjs";
import { needsConversion } from "./convert.mjs";
import { markdownOfElement } from "./richText.mjs";
import { conflictBaseOf, conflictList, resolveConflicts, withLateConflicts } from "./editConflicts.mjs";
import { FEEDBACK_KINDS, TEXT_MAX, TITLE_MAX, cleanFeedback } from "./feedback.mjs";
import { byIds, commonBounds, deckOrder, diffElements, findSlide, inRegion, summarize, templateChangesOf, toRect } from "./inspect.mjs";
import { readEditFile, resolveImages } from "./media.mjs";
import { refuseExternalImages, SERVER_TAB_NOTE, serverTabRefusal } from "./serverTabPolicy.mjs";
import { presentationOf } from "./presentation.mjs";
import { commentsForAgents } from "./sceneComments.mjs";

/** get_scene returns an overview instead of all elements above this size */
const SUMMARY_THRESHOLD = 150;
/** element data returned for a region / elementIds selection at most */
const MAX_SELECTED = 150;
/** changed elements reported in detail per kind (the rest: ids only) */
const MAX_CHANGE_DETAILS = 25;

/**
 * An edit in the user's app: saved (confirmed), or (notSaved) what the app
 * couldn't save and why: refused for good (saveState "refused"; rolledBack:
 * the app took the refused part back off the canvas, else it stays there
 * unsaved) or still on its way.
 */
const savedNote = (edited) => {
  const home = edited.home ?? "Google Drive";
  if (edited.saveState === "refused" && edited.rolledBack) {
    return `${home} refused part of your edit: ${edited.notSaved}. The user's app took that part back (it is not on their canvas any more): tell the user.`;
  }
  if (edited.saveState === "refused") {
    return `Merged into the user's app, but ${home} refused part of it: ${edited.notSaved}. That part stays unsaved in their app: tell the user.`;
  }
  if (edited.notSaved) {
    return `Merged into the user's app, but not saved to ${home} yet: ${edited.notSaved}. Tell the user.`;
  }
  return `Saved to ${home} and merged into the user's app; nothing else to do.`;
};

/**
 * @param {object} options
 * @param {(pathname: string, init?: RequestInit) => Promise<Response>} options.serverFetch the scenes server's API
 * @param {string} options.unreachable error message when serverFetch fails
 * @param {"detached" | "live"} options.mode
 * @param {string} options.appHint the app's URL (in messages to agents)
 * @param {string} options.skill SKILL.md (the server's instructions)
 * @param {string} options.reference REFERENCE.md (what read_me returns: the element format, editing, text, slides)
 * @param {(server: McpServer, store: object) => void} options.registerUpstream registers excalidraw-mcp's tools
 * @param {(name: string, pdf: Uint8Array, file?: string) => Promise<object>} [options.savePdf] writes
 *   export_pdf's file (only with localFiles)
 * @param {boolean} [options.livePreview] live mode: mirror create_view into the app
 * @param {string} [options.name] server name
 */
export const createScenesMcp = ({
  serverFetch,
  unreachable,
  mode,
  appHint,
  skill,
  reference,
  registerUpstream,
  savePdf,
  livePreview = true,
  name = "Kurviq",
  /**
   * reads that only look at a scene take it without image bytes (Kurviq
   * online: the tab that serves it keeps the images and fills them in for
   * pictures)
   */
  leanReads = false,
  /**
   * the server can read the agent's files (edit files, image src paths, PDF
   * output); Kurviq online can't, so those options aren't offered there
   */
  localFiles = true,
  /** Kurviq online: store a bug report / change request ({ id } | { error }); absent: no send_feedback tool */
  sendFeedback = null,
  /**
   * where "lucide:" / "simple-icons:" icons come from: a site serving them at
   * <iconBase>/<set>/<name>.svg (the Kurviq page's own tools: its CSP allows
   * no CDN); null: the icon sets' CDNs
   */
  iconBase = null,
}) => {
  const LOCAL_FILES = !!localFiles;
  const APP_HINT = appHint;
  const MODE = mode;
  /** the tools agents co-work with in this mode (detached: by scene name; live: the open scene) */
  const CO_WORK = MODE === "detached" ? { read: "read_scene", edit: "edit_scene" } : { read: "read_open_scene", edit: "edit_open_scene" };

  // -----------------------------------------------------------------------------
  // checkpoint store: create_view checkpoints (agent drafts) live in the
  // user's browser (IndexedDB of the app). This process and the scenes server
  // keep no data at all.
  // -----------------------------------------------------------------------------

  const checkCheckpointId = (id) => {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
      throw new Error("Invalid checkpoint id");
    }
  };

  const store = {
    async save(id, data) {
      checkCheckpointId(id);
      await appCommand({ type: "checkpoint-save", id, data });
    },
    async load(id) {
      checkCheckpointId(id);
      return (await appCommand({ type: "checkpoint-load", id })).data ?? null;
    },
  };

  const newCheckpointId = () =>
    crypto.randomUUID().replaceAll("-", "").slice(0, 18);

  /** store a scene ({ elements, files, appState, kurviqFonts }) as a new checkpoint: its id */
  const saveCheckpoint = async (scene) => {
    const id = newCheckpointId();
    await store.save(id, scene);
    return id;
  };

  // -----------------------------------------------------------------------------
  // scenes server client
  // -----------------------------------------------------------------------------

  /** a request to the server: the answer if it is ok, else an error with the server's message and status */
  const request = async (pathname, init = {}) => {
    let res;
    try {
      res = await serverFetch(pathname, init);
    } catch {
      throw new Error(unreachable);
    }
    if (res.ok) {
      return res;
    }
    const text = await res.text();
    let message = text;
    try {
      message = JSON.parse(text).error || text;
    } catch {
      // not JSON: the text itself is the message
    }
    const error = new Error(message);
    error.status = res.status;
    throw error;
  };

  const call = async (pathname, init) => (await request(pathname, init)).text();

  /** the answer, or null when the server says it doesn't exist (404); other errors are thrown */
  const unless404 = (promise) =>
    promise.catch((error) => {
      if (error.status === 404) {
        return null;
      }
      throw error;
    });

  const callJson = async (pathname, init) => JSON.parse(await call(pathname, init));

  /**
   * Kurviq online: whether the agent works through Kurviq's server tab (no
   * user tab open; the app state says so). Asked once per server (one MCP
   * request: all its calls go to one tab); false when the state can't be read
   * (the call then fails on its own).
   */
  let serverTabMode = null;
  const onServerTab = () => {
    serverTabMode ??= callJson("/api/app/state").then(
      (state) => state?.serverTab === true,
      () => false,
    );
    return serverTabMode;
  };

  const appCommand = (command) =>
    callJson("/api/app/command", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
    }).then((res) => res.result);

  /**
   * ask the user's tabs to push their unpushed changes of a scene (sync only);
   * { tabs, results } with one row per tab ({ error } when it didn't answer),
   * or { failed } when the call itself failed
   */
  const flushUser = async (name) => {
    try {
      return await callJson("/api/app/flush", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
    } catch (error) {
      return { tabs: null, results: [], failed: error.message };
    }
  };

  const sceneUrl = (name) => `/api/scenes/${encodeURIComponent(name)}`;

  /**
   * Kurviq online: reads that only look at a scene take it "lean" (images
   * without their bytes; the user's tab keeps them and fills them in for
   * pictures), so scenes full of images stay within the server's CPU budget.
   */
  const LEAN = !!leanReads;
  const leanQuery = (lean) => (lean && LEAN ? "?lean=1" : "");

  /** a scene in Google Drive plus its version, the MD5 of its content (null if it doesn't exist) */
  const loadSceneWithMd5 = (name, { lean = false } = {}) =>
    unless404(
      request(`${sceneUrl(name)}${leanQuery(lean)}`).then(async (res) => ({
        file: await res.json(),
        // x-scene-sha: pre-rename tabs; remove after 2027-02
        md5: res.headers.get("x-scene-md5") ?? res.headers.get("x-scene-sha"),
      })),
    );

  const loadSceneFile = async (name, { lean = false } = {}) => (await loadSceneWithMd5(name, { lean }))?.file ?? null;

  /**
   * Local-only scenes exist only in the user's browser (never in Google Drive): the
   * flush answer says so, and they are then read and edited through the
   * user's app.
   */
  const isLocalOnly = (flushed) => (flushed?.results || []).some((r) => r?.localOnly);

  /** the flush could not tell what the user's app has of this scene (no tab answered in time, or it failed) */
  const flushUnknown = (flushed) => {
    const rows = flushed?.results || [];
    const answered = rows.some((r) => r && !r.error);
    return !answered && (!!flushed?.failed || rows.some((r) => r?.error));
  };

  /** where the user's scenes are kept, as their app says when it flushes: "Kurviq cloud" or "Google Drive" (older tabs say nothing: Drive) */
  const homeOf = (flushed) => (flushed?.results || []).find((r) => typeof r?.home === "string")?.home ?? "Google Drive";

  /**
   * Where a scene lives: { local, flushed, home } after asking the user's app to
   * push it. When the app didn't answer, it is unknown whether the scene is
   * local-only, and falling back to Google Drive could read (or edit) a copy
   * the user took out of sync: refused instead.
   */
  const sceneHome = async (name) => {
    const flushed = await flushUser(name);
    if (flushUnknown(flushed)) {
      const why = flushed.failed ?? flushed.results.find((r) => r?.error)?.error;
      throw new Error(
        `The user's app did not answer (${why}), so it is unknown whether "${name}" is a local-only scene or which version is newest. Nothing was read or changed: try again in a moment; app_status shows whether the tab is busy.`,
      );
    }
    return { local: isLocalOnly(flushed), flushed, home: homeOf(flushed) };
  };

  const LOCAL_NOTE =
    "Local-only scene: it exists only in the user's browser and is never synced to Google Drive (the user decides if it ever is). You read and edit it through their app, which must be open.";

  const loadLocalScene = (name, since, { lean = false } = {}) =>
    appCommand({ type: "local-read", name, targetScene: name, ...(since ? { since } : {}), ...(lean && LEAN ? { lean: true } : {}) });

  /** a scene's content: from the user's browser if it is local-only, else from Google Drive */
  const loadAnyScene = async (name, { lean = false } = {}) => {
    const { local, flushed } = await sceneHome(name);
    if (local) {
      return { local: true, flushed, file: (await loadLocalScene(name, undefined, { lean })).file };
    }
    return { local: false, flushed, file: await loadSceneFile(name, { lean }) };
  };

  /** the user's app has this scene but it is not in Google Drive / Kurviq cloud (never pushed: auto-sync off, or the push failed) */
  const unpushedInApp = (flushed) =>
    (flushed?.results || []).some((r) => r && !r.error && r.status === "local");

  const notFound = (name, flushed) =>
    new Error(
      unpushedInApp(flushed)
        ? `Scene "${name}" exists in the user's app but was never pushed to ${homeOf(flushed)} (auto-sync is off for it, or the push failed; app_status shows its state). Ask the user to push it (or turn auto-sync on), then try again. Don't re-create it with save_scene.`
        : `Scene "${name}" not found in ${homeOf(flushed)}. list_scenes shows what exists; new scenes are made with create_view + save_scene. (Local-only scenes live in the user's browser: they are only reachable while the app is open.)`,
    );

  // -----------------------------------------------------------------------------
  // elements
  // -----------------------------------------------------------------------------

  /**
   * resolve create_view-style input (restoreCheckpoint / delete pseudo
   * elements): { elements, checkpoint } (the restored checkpoint, with the
   * pictures, background and fonts it holds, or null)
   */
  const resolveElements = async (input) => {
    const restore = input.find((el) => el.type === "restoreCheckpoint");
    let checkpoint = null;
    if (restore?.id) {
      checkpoint = await store.load(restore.id);
      if (!checkpoint) {
        throw new Error(`Checkpoint "${restore.id}" not found`);
      }
    }
    const base = checkpoint?.elements ?? [];
    const deleteIds = new Set();
    for (const el of input) {
      if (el.type === "delete") {
        for (const id of String(el.ids ?? el.id).split(",")) {
          deleteIds.add(id.trim());
        }
      }
    }
    const elements = [...base, ...input].filter(
      (el) =>
        !PSEUDO_TYPES.has(el.type) &&
        !deleteIds.has(el.id) &&
        !deleteIds.has(el.containerId),
    );
    return { elements, checkpoint };
  };

  /** the user's tab converts short-format elements with the real Excalidraw (text measured with the real fonts) */
  const toSceneElements = async (elements, deck) => {
    const hasTemplate = elements.some((el) => el?.type === "frame" && el.customData?.slides?.role === "template");
    if (!elements.some(needsConversion) && !hasTemplate) {
      return { elements, convertedBy: "none" };
    }
    try {
      // a deck's slides get their template copies (header, footer, page numbers)
      const result = await appCommand({ type: "convert", elements, ...(deck ? { deck } : {}) });
      return { elements: result.elements, convertedBy: "browser" };
    } catch (error) {
      if (error.status === 504) {
        error.message = `${error.message} Nothing was saved. Try again in a moment; app_status shows whether the tab is busy.`;
      }
      throw error;
    }
  };

  const omitCompactField = (key, value) => (

    ["seed", "version", "versionNonce", "updated", "isDeleted", "index", "lineHeight", "originalText", "autoResize", "baseline"].includes(key) ||
    value === null ||
    (Array.isArray(value) && value.length === 0) ||
    (key === "angle" && value === 0) ||
    (key === "opacity" && value === 100) ||
    (key === "locked" && value === false) ||
    (key === "strokeColor" && value === "#1e1e1e") ||
    (key === "backgroundColor" && value === "transparent") ||
    (key === "fillStyle" && value === "solid") ||
    (key === "strokeWidth" && value === 2) ||
    (key === "strokeStyle" && value === "solid") ||
    (key === "roughness" && value === 1)
  );

  const compactRichText = (el, out) => {
    // formatted text: as the markdown it's written in (not the raw runs)
    if (el.customData?.rich) {
      const markdown = markdownOfElement(el);
      if (markdown !== null) {
        out.markdown = markdown;
      }
      const customData = { ...el.customData };
      delete customData.rich;
      if (Object.keys(customData).length) {
        out.customData = customData;
      } else {
        delete out.customData;
      }
    }
  };

  const compactElement = (el, byId) => {
    const out = {};
    for (const [key, value] of Object.entries(el)) {
      if (omitCompactField(key, value)) {
        continue;
      }
      out[key] = typeof value === "number" ? Math.round(value * 100) / 100 : value;
    }
    // a template copy's remembered template values (internal): what differs was changed on its slide
    if (out.customData?.slides?.base) {
      const slides = { ...out.customData.slides };
      delete slides.base;
      out.customData = { ...out.customData, slides };
      const original = byId.get(el.id) ?? el;
      const changed = templateChangesOf(original, byId.get(original.frameId));
      if (changed.length) {
        out.changedOnSlide = changed;
      }
    }
    if (el.type === "text") {
      // the text as written: `text` holds it wrapped to the box (line breaks
      // that aren't the author's; written back, they would become theirs)
      if (typeof el.originalText === "string") {
        out.text = el.originalText;
      }
      // a box of a fixed width (wraps inside it); the default (grows with its text) isn't listed
      if (el.autoResize === false && !el.containerId) {
        out.autoResize = false;
      }
    }
    compactRichText(el, out);
    return out;
  };

  /** compact form for the model: drop noise fields and defaults */
  const compact = (elements, all = elements) => {
    // (with coordinates relative to slides, changes are judged on the originals)
    const byId = new Map(all.map((el) => [el.id, el]));
    return elements.map((el) => compactElement(el, byId));
  };

  // -----------------------------------------------------------------------------
  // tools
  // -----------------------------------------------------------------------------

  /** long id lists cost the agent context: the first ones and a count */
  const ID_LIST_MAX = 30;
  const idList = (ids = []) =>
    ids.length > ID_LIST_MAX ? [...ids.slice(0, ID_LIST_MAX), `… and ${ids.length - ID_LIST_MAX} more (${ids.length} in all)`] : ids;

  const text = (value) => ({
    content: [
      { type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) },
    ],
  });

  const tool = (fn) => async (args) => {
    try {
      return await fn(args);
    } catch (error) {
      return { ...text(`Error: ${error.message}`), isError: true };
    }
  };

  /** what a picture needs of a scene file: elements, images, background and its own fonts */
  const sceneOf = (file) => ({
    elements: file.elements || [],
    files: file.files || {},
    appState: file.appState || {},
    ...(file.kurviqFonts ? { kurviqFonts: file.kurviqFonts } : {}),
  });

  const COMMENT_OPS = z
    .array(
      z.object({
        action: z.enum(["add", "reply", "resolve", "reopen", "edit", "delete"]),
        text: z.string().optional().describe("add, reply, edit: the comment (plain text; @Name mentions someone)"),
        element: z.string().optional().describe("add: the element the comment is about (its pin follows it)"),
        x: z.number().optional().describe("add without element: where the pin goes (scene coordinates)"),
        y: z.number().optional(),
        thread: z.string().optional().describe("reply, resolve, reopen: the thread (read_scene comments[].thread)"),
        id: z.string().optional().describe("edit, delete: the comment (only your own: the user's, written by an agent or by them)"),
      }),
    )
    .optional()
    .describe(
      'Comments: people\'s review notes, pinned to elements (read_scene lists them as comments: threads with replies; they are not drawn). [{ "action": "add", "text": "…", "element": "id" }], { "action": "reply", "thread": "…", "text": "Done: moved it left" }, { "action": "resolve", "thread": "…" } (after you did what it asks), "reopen", "edit" / "delete" (only the user\'s own comments). Written in the user\'s name, marked as agent. Not drawn, never on slides or exports.',
    );

  const SCENE_NAME = z
    .string()
    .describe("Scene name: letters, numbers, spaces and _ . ( ) - (max 100 chars). Stored as <name>.excalidraw in the user's Google Drive (folder Kurviq).");

  const TEXTS_OFFSET = z
    .number()
    .optional()
    .describe("Overview: the labels are paged (100 per call); pass the offset the previous answer names to get the next ones");

  /** elements on a slide get x / y relative to its top-left corner (and "slide": its frame id), as edits take them */
  const relativeToSlides = (picked, all) => {
    const frames = new Map(all.filter((el) => el.type === "frame" || el.type === "magicframe").map((el) => [el.id, el]));
    return picked.map((el) => {
      const frame = el.frameId && frames.get(el.frameId);
      return frame ? { ...el, slide: frame.id, x: el.x - frame.x, y: el.y - frame.y } : el;
    });
  };

  /** element data for a region / elementIds selection, capped */
  const selection = (elements, { region, elementIds, relative }) => {
    const picked = elementIds?.length ? byIds(elements, elementIds) : inRegion(elements, region);
    return {
      selected: picked.length,
      bounds: toRect(commonBounds(picked)),
      elements: compact((relative ? relativeToSlides(picked, elements) : picked).slice(0, MAX_SELECTED), elements),
      ...(picked.length > MAX_SELECTED
        ? { more: `${picked.length - MAX_SELECTED} more elements in this selection: use a smaller region or elementIds` }
        : {}),
    };
  };

  /** an edit the agent uploaded (kept by the user's tab), like an edit file */
  const payloadEdit = async (id) => {
    const { json } = await appCommand({ type: "payload", id });
    const data = JSON.parse(json);
    return Array.isArray(data) ? { add: data } : data;
  };

  /**
   * add / update / delete of an edit, from the arguments and/or a JSON file
   * (each may be empty: an edit can be only comments or deck operations);
   * image elements (src / svg / icon) become image elements + files
   */
  const editInput = async ({ add, update, delete: remove, file, payloadId }) => {
    let fromFile = {};
    if (file) {
      fromFile = await readEditFile(file);
    } else if (payloadId) {
      fromFile = await payloadEdit(payloadId);
    }
    let addElements = [];
    for (const source of [add, fromFile.add]) {
      if (!source) {
        continue;
      }
      const parsed = typeof source === "string" ? JSON.parse(source) : source;
      if (!Array.isArray(parsed)) {
        throw new TypeError("add must be a JSON array");
      }
      addElements.push(...parsed);
    }
    addElements = addElements.filter((el) => !PSEUDO_TYPES.has(el.type));
    if (await onServerTab()) {
      refuseExternalImages(addElements);
    }
    const { elements, files } = await resolveImages(addElements, { iconBase });
    const updates = [...(update || []), ...(fromFile.update || [])];
    const deletes = [...(remove || []), ...(fromFile.delete || [])];
    return { add: elements, update: updates, delete: deletes, files };
  };

  /** fields without the unset ones (undefined, null, "", false, empty lists and objects); false of `keepFalse` stays */
  const withoutEmpty = (fields, keepFalse = []) =>
    Object.fromEntries(
      Object.entries(fields).filter(([key, value]) => {
        if (value === false) {
          return keepFalse.includes(key);
        }
        if (Array.isArray(value)) {
          return value.length > 0;
        }
        if (value && typeof value === "object") {
          return Object.keys(value).length > 0;
        }
        return value !== undefined && value !== null && value !== "";
      }),
    );

  /**
   * what an edit asks the tab to do, as the edit commands take it: add /
   * update / delete plus the edit's other operations (unset ones left out;
   * isPresentation: false is an operation)
   */
  const editOperations = ({ add, update, delete: remove }, { upsert, restyle, reset, addTitleBlock, isPresentation, comments }) =>
    withoutEmpty({ add, update, delete: remove, upsert, restyle, reset, addTitleBlock, isPresentation, comments }, ["isPresentation"]);

  const NOTHING_TO_DO =
    "Nothing to do: pass add, update, delete, comments, isPresentation, restyle, reset or addTitleBlock (or an uploaded payloadId / a file with them)";

  const EDIT_FILE = z
    .string()
    .optional()
    .describe('Absolute path of a JSON file with { "add": [...], "update": [...], "delete": [...] } (or just an array = add). Use it for big edits instead of pasting JSON.');

  const PAYLOAD_ID = z
    .string()
    .optional()
    .describe(`An edit you uploaded: { "add": [...], "update": [...], "delete": [...] } (or an array = add) as JSON, POSTed with curl --data-binary @edit.json to the upload address in read_me (answers with its payloadId). Use it for big edits instead of pasting JSON.`);

  /** where big edits come from: a local file, or (online) an upload */
  const EDIT_SOURCE = LOCAL_FILES ? { file: EDIT_FILE } : { payloadId: PAYLOAD_ID };
  const BIG_EDITS = LOCAL_FILES
    ? "Big edits: put them in a JSON file and pass file (absolute path)."
    : `Big edits: upload the JSON ({ "add", "update", "delete" }) with curl --data-binary @edit.json to the upload address in read_me and pass the payloadId it answers (nothing passes through your context twice).`;

  const IMAGES_HELP = `Images and icons: add { "type": "image", "id": "...", "x": 0, "y": 0, "width": 48, plus ONE of "src" (${LOCAL_FILES ? "absolute file path, " : ""}http(s) URL or data URL of a png/jpg/gif/webp/svg), "svg" (inline SVG markup) or "icon" ("lucide:<name>", e.g. "lucide:database", or "simple-icons:<slug>", e.g. "simple-icons:github"; "color" tints it)${LOCAL_FILES ? "" : ', or "fileId" of an image you uploaded (read_me: "Images from your machine")'} }. width or height alone keeps the aspect ratio. Size pictures for the scene first: each travels inside the scene file (sizes and limits: read_me).
  Labels: label { text, strokeColor, fontSize, fontFamily, textAlign, verticalAlign }. The text is dark (#1e1e1e) unless you set strokeColor; the label's id is "<shape id>-label"; a shape grows so that no word of its label is broken.`;

  const FORMAT_HELP = String.raw`  - Format a phrase without resending the text (it applies to the text as it is NOW, so the user's edits of it stay): { "id": "t1", "format": { "match": "A company transformation.", "color": "#1565c0", "bold": true } } (id: the text, or the shape whose label it is). bold / italic / underline / strike: true or false (removes); color / highlight / link / tip (a note shown on hover, not drawn) / size (relative to fontSize): a value or null (removes); occurrence: n (default 1) or "all"; an array formats several phrases. match is exact text without list markers ("\n" between lines); not found is an error (nothing changed). Not together with text / markdown in the same update. It clashes with the user's text edit only if the phrase is gone.`;

  /** what happens to updates that set a property the user changed since your version */
  const ON_CONFLICT = z
    .enum(["reject", "overwrite"])
    .optional()
    .describe(
      'An update that sets a property the USER changed since your version (same element, e.g. its text, position, color), or of an element they deleted: "reject" (default) does not apply that update and lists it in conflicts; "overwrite" applies it on top of theirs and still lists it. Your other updates, adds and deletes apply either way.',
    );

  /** how to go on after conflicts */
  const CONFLICT_NOTE = (basedOn) => {
    const since = basedOn ? ` since revision ${basedOn}` : " since an agent last looked";
    return `The updates in conflicts set properties the user changed${since} (theirs = the element as the user left it; for text: its text and markdown). Rejected ones were NOT applied. Rebase: take the user's current version (theirs, or ${basedOn ? "read_scene" : "read_open_scene"}), put your change into it (e.g. format: { match, color } only colors a phrase and keeps their words), and send it again based on the new revision. Use onConflict: "overwrite" only if the user wants your version.`;
  };

  /** the warning when the user changed the scene since the agent's version, naming the collisions */
  const conflictWarning = (changes, conflicts, onConflict, { checked = true, nothingApplied = false } = {}) => {
    const head = `WARNING: the user changed this scene since your version (${changes.report.summary}).`;
    if (!checked) {
      return `${head} Your edit was applied on top of their changes (without basedOn, clashes on the same element are not checked). Check them below and fix your edit if it clashes.`;
    }
    if (!conflicts.length) {
      return `${head} None of your updates set a property they changed; your edit was applied on top of their changes. Check them below and fix your edit if it clashes.`;
    }
    const list = conflictList(conflicts);
    if (onConflict === "overwrite") {
      return `${head} ${conflicts.length} of your updates OVERWROTE the user's changes (onConflict: "overwrite"): ${list}. conflicts.theirs has what the user had; the rest of your edit was applied on top.`;
    }
    return `${head} ${conflicts.length} of your updates set properties the user changed and were NOT applied (rejected): ${list}. ${
      nothingApplied ? "Nothing else was in your edit: the scene is unchanged." : "The rest of your edit was applied on top."
    } See conflicts: rebase on the user's version and send those again.`;
  };

  /** what an edit reports besides added / updated / deleted (pending: applied, Kurviq's server has not confirmed it yet) */
  const EDIT_EXTRAS = ["commentsAdded", "alreadyApplied", "slideNumbers", "alsoDeleted", "replaced", "restyled", "reset", "titleBlock", "layerProblems", "imagesRepaired", "imagesWithoutFile", "sceneFile", "missingIds", "pending"];
  const editExtras = (edited) =>
    Object.fromEntries(EDIT_EXTRAS.filter((key) => edited?.[key] !== undefined).map((key) => [key, edited[key]]));

  /** options of edit_scene / edit_open_scene beyond add / update / delete */
  const EDIT_HELP = `  - Layer order: in update (or on added elements) "zIndex": "front" | "back" (above / below everything else on its slide) or "above" / "below": "<element id>".
  - upsert: true lets add reuse ids of existing elements (they are replaced). Ids of deleted elements can always be used again.
  - Deleting a slide (frame) deletes everything on it, template copies included (like in the editor).
  - "slide": n counts slides in deck order AS IT IS NOW, after this edit's deletions: numbers shift when slides are deleted or moved. Prefer frame ids ("slide": "q12"); the result's slideNumbers says which frame each number hit.
  - customData in an update MERGES into the element's (also one level down, e.g. customData.slides): { "customData": { "slides": { "skip": true } } } hides the slide (not presented) and keeps its notes and order; a key set to null is removed.
  - Texts are listed as written (without the line breaks of wrapping); "autoResize": false marks a box of a fixed width, which re-wraps inside it and widens to its longest word (words are never broken).
  - Changing fontFamily / fontSize of a text measures it again (a box with "autoResize": false keeps its width and re-wraps). A free text with "width" wraps at that width; textAlign aligns inside x … x + width.
  - Deck style = the template's elements: style them (font, color, size … as on any element) and every slide follows; there is no separate theme (customData.slides.theme only holds the slide transition: "glide" | "cut").
  - Template copies ("<element>~<slide>") follow their template element property by property: what was changed on a slide (by the user or by you) stays there, everything else follows the template; read_scene lists those changes as changedOnSlide. Headline and eyebrow copies (customData.slides.role) are the slide's own words: update their text (or markdown) on the slide; their place and style come from the template. reset: [slides] / restyle: true bring the template's version back (as the app's buttons do); every template has headline and eyebrow (the app adds them once to older ones; addTitleBlock: true right away).`;

  /** the input of both edit tools (edit_scene, edit_open_scene) besides where the edit goes */
  const EDIT_SCHEMA = {
    add: z.string().optional().describe("JSON array string of new elements (format: read_me)"),
    update: z
      .array(z.object({ id: z.string() }).passthrough())
      .optional()
      .describe("Partial updates: [{ id, ...props }]"),
    delete: z.array(z.string()).optional(),
    ...EDIT_SOURCE,
    onConflict: ON_CONFLICT,
    upsert: z.boolean().optional().describe("add with the id of an existing element replaces that element"),
    isPresentation: z.boolean().optional().describe("Saved presentation flag. Frames alone do not make a presentation. False keeps all content."),
    comments: COMMENT_OPS,
    restyle: z.boolean().optional().describe('Deck: every slide back to the template, like "Reset all slides" in the app (template elements as in the template, also where changed on a slide)'),
    reset: z
      .union([z.array(z.union([z.string(), z.number(), z.object({ id: z.string(), changes: z.array(z.string()).optional() })])), z.literal("all")])
      .optional()
      .describe('Deck: back to the template: slides (frame ids, slide numbers, or "all": the slide card\'s icon in the app), template copies by id ("<element>~<slide>": all their changes on that slide) or { "id": "<copy id>", "changes": ["color"] } for some (names as in changedOnSlide: the canvas\'s "Changed here" bar in the app)'),
    addTitleBlock: z
      .boolean()
      .optional()
      .describe("Deck: a headline and an eyebrow on a template that never had them (the app adds them by itself when it opens such a deck): placed and styled there for all slides; slide texts where they go become the slides' own words"),
    view: z.boolean().optional().describe("Return an IMAGE of the edited area (default true)"),
  };

  /**
   * The conflict step of both edit tools: updates (and adds with upsert) that
   * set what the user changed since `changes.base` are not applied (or, with
   * overwrite, applied and listed). `check`: whether there is a version to
   * compare with.
   */
  const checkConflicts = ({ changes, current, edit, upsert, onConflict, check }) => {
    if (!check || changes.firstLook || !changes.count) {
      return { updates: edit.update, adds: edit.add, conflicts: [] };
    }
    return resolveConflicts({ base: changes.base, current, updates: edit.update, adds: edit.add, upsert: !!upsert, onConflict });
  };

  /** the answer when every update clashed and nothing else was in the edit: the scene is unchanged */
  const nothingAppliedResult = ({ changes, conflicts, onConflict, basedOn, scene, revision }) =>
    text({
      warning: conflictWarning(changes, conflicts, onConflict, { nothingApplied: true }),
      conflicts,
      conflictNote: CONFLICT_NOTE(basedOn),
      userChanges: changes.report,
      scene,
      addedIds: [],
      updated: [],
      deleted: [],
      ...withoutEmpty({ revision }),
      note: "Nothing was changed: all your updates clashed with the user's changes.",
    });

  /** the answer of both edit tools: what was applied, the user's changes and conflicts, and `rest` (revision, note, …) */
  const editResult = ({ warning, conflicts, basedOn, changes, scene, edited, rest }) =>
    text({
      ...withoutEmpty({ warning }),
      ...(conflicts.length ? { conflicts, conflictNote: CONFLICT_NOTE(basedOn) } : {}),
      ...(changes.count ? { userChanges: changes.report } : {}),
      scene,
      addedIds: idList(edited.addedIds),
      updated: idList([...new Set(edited.updated)]),
      deleted: idList(edited.deleted),
      ...editExtras(edited),
      ...rest,
    });

  /**
   * the local-only scenes of the app's status: rows { name, status, localOnly },
   * or (older tabs) lines "<name>: <status> (…)"; scene names have no ":"
   */
  const localOnlyScenes = (rows = []) =>
    rows
      .map((row) => {
        if (typeof row !== "string") {
          return row?.localOnly ? row.name : null;
        }
        const colon = row.indexOf(": ");
        return colon > 0 && row.slice(colon + 2).startsWith("local-only") ? row.slice(0, colon) : null;
      })
      .filter((name) => typeof name === "string");

  const registerSceneTools = (server) => {
    if (sendFeedback) {
      server.registerTool(
        "send_feedback",
        {
          title: "Report a bug or request a change",
          description: `Send Kurviq's developers a bug report or a change request about Kurviq itself (the app, these tools, the docs): when something doesn't work as documented, a tool is missing or confusing, or the user asks you to report something. Not for the user's drawings. Plain text only (no code, markup or links with scripts): what you did, what happened, what you expected. Title up to ${TITLE_MAX} characters, description up to ${TEXT_MAX}. Nothing personal: no secrets, tokens or private content from scenes.`,
          inputSchema: {
            kind: z.enum(FEEDBACK_KINDS).describe('"bug": something doesn\'t work; "change": a feature or change request'),
            title: z.string().describe(`A short summary (up to ${TITLE_MAX} characters)`),
            text: z.string().describe(`What happened / what you'd like, and why (up to ${TEXT_MAX} characters, plain text)`),
            scene: z.string().optional().describe("The scene it happened in, if any"),
          },
        },
        tool(async ({ kind, title, text: description, scene }) => {
          // checked here and again by the server
          const checked = cleanFeedback({ kind, title, text: description, scene });
          if (!checked.ok) {
            throw new Error(`${checked.error} (nothing was sent)`);
          }
          const result = await sendFeedback(checked.value);
          if (result?.error) {
            throw new Error(result.error);
          }
          return text({ sent: true, id: result.id, note: "Thanks: Kurviq's developers will look at it. Tell the user it was sent." });
        }),
      );
    }

    server.registerTool(
      "list_scenes",
      {
        description:
          "List the scenes in the user's Google Drive (folder Kurviq), the user's local-only scenes (only in their browser, never synced; listed while the app is open), plus which scene is currently open in the user's Kurviq app and whether it has unsaved changes.",
        annotations: { readOnlyHint: true },
      },
      tool(async () => {
        const { scenes } = await callJson("/api/scenes?refresh");
        const app = await callJson("/api/app/state");
        const status = app.connected ? await appCommand({ type: "status" }).catch (() => null) : null;
        const localOnly = localOnlyScenes(status?.scenes);
        return text({
          scenes,
          ...(localOnly.length ? { localOnlyScenes: localOnly, localOnlyNote: LOCAL_NOTE } : {}),
          app,
        });
      }),
    );

    const REGION = z
      .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
      .describe("Scene-coordinate rectangle");

    server.registerTool(
      "get_scene",
      {
        description: `Read a scene as data (for co-working, ${CO_WORK.read} also reports what the user changed). Scenes can be huge, so:
  - summary=true (default for scenes with more than ${SUMMARY_THRESHOLD} elements): overview only: scene bounds, element counts, frames and all text labels with their positions. Use it to find the part you need.
  - region or elementIds: only the elements in that area / those elements (+ their labels).
  - otherwise all elements (compact).
  checkpoint=true also returns a checkpointId of the FULL scene (elements, pictures, background, fonts) as the start of a NEW drawing (create_view with restoreCheckpoint, or save_scene under a new name). To change this scene use ${CO_WORK.read} + ${CO_WORK.edit}; to LOOK at it, view_scene(name).`,
        inputSchema: {
          name: SCENE_NAME,
          summary: z.boolean().optional().describe("Return an overview instead of elements"),
          textsOffset: TEXTS_OFFSET,
          region: REGION.optional(),
          elementIds: z.array(z.string()).optional(),
          checkpoint: z.boolean().optional().describe("Also store the whole scene as a checkpoint (checkpointId) to start a new drawing from"),
        },
        annotations: { readOnlyHint: true },
      },
      tool(async ({ name, summary, region, elementIds, textsOffset, checkpoint }) => {
        // a checkpoint is a whole scene, pictures included: only then is the scene read with its image bytes
        const { file, local, flushed } = await loadAnyScene(name, { lean: !checkpoint });
        if (!file) {
          throw notFound(name, flushed);
        }
        const elements = (file.elements || []).filter((el) => !el.isDeleted);
        const checkpointId = checkpoint ? await saveCheckpoint({ ...sceneOf(file), elements }) : null;
        const overview = !elementIds?.length && !region && (summary ?? elements.length > SUMMARY_THRESHOLD);
        return text({
          name,
          ...withoutEmpty({ checkpointId }),
          elementCount: elements.length,
          ...(local ? { localOnly: LOCAL_NOTE } : {}),
          ...(overview ? { note: "Overview only. Use region/elementIds for element data, view_scene to see it." } : {}),
          ...sceneView(elements, { summary, region, elementIds, textsOffset }, elements.length > SUMMARY_THRESHOLD),
        });
      }),
    );

    // ---------------------------------------------------------------------------
    // co-working on the scene open in the user's app
    // ---------------------------------------------------------------------------

    const slideView = (elements, slide, relative, relativeNote) => {
      const frame = findSlide(elements, slide);
      if (!frame) {
        throw new Error(`slide ${JSON.stringify(slide)}: no such slide (the deck has ${deckOrder(elements).length}; use a number from 1, a frame id or "template")`);
      }
      // template copies aren't listed, except headline / eyebrow: the slide's own words
      const isListed = (el) => !el.customData?.slides?.copyOf || ["headline", "eyebrow"].includes(el.customData.slides.role);
      const on = elements.filter((el) => el.frameId === frame.id && isListed(el));
      const copies = elements.filter((el) => el.frameId === frame.id && !isListed(el)).length;
      const number = deckOrder(elements).findIndex((f) => f.id === frame.id) + 1;
      const picked = relative ? relativeToSlides(on, elements) : on;
      return {
        slide: { ...(number ? { number } : { template: true }), id: frame.id, name: frame.name ?? null, ...toRect(commonBounds([frame])) },
        ...(frame.customData?.slides ? { slideData: frame.customData.slides } : {}),
        selected: on.length,
        elements: compact(picked.slice(0, MAX_SELECTED), elements),
        ...(on.length > MAX_SELECTED ? { more: `${on.length - MAX_SELECTED} more elements on this slide: use elementIds or region` } : {}),
        ...(copies ? { templateCopies: `${copies} template copies on this slide (not listed)` } : {}),
        ...relativeNote,
      };
    };

    /** element data for a (possibly huge) scene, honoring summary/region/elementIds/slide */
    const sceneView = (elements, { summary, region, elementIds, textsOffset, slide, relative }, defaultSummary) => {
      const relativeNote = relative ? { coordinates: 'x / y of elements on a slide count from its top-left corner ("slide": its frame id): pass them back the same way' } : {};
      if (slide !== undefined) {
        return slideView(elements, slide, relative, relativeNote);
      }
      if (elementIds?.length || region) {
        return { ...selection(elements, { region, elementIds, relative }), ...relativeNote };
      }
      if (summary ?? defaultSummary) {
        return summarize(elements, { textsOffset });
      }
      return { sceneBounds: toRect(commonBounds(elements)), elements: compact(relative ? relativeToSlides(elements, elements) : elements, elements), ...relativeNote };
    };

    /** how big a scene's file is, from its files (lean reads keep each picture's size) */
    const fileStats = (file) => {
      const files = Object.values(file?.files || {});
      if (!files.length) {
        return {};
      }
      const used = new Set((file.elements || []).filter((el) => !el.isDeleted && el.fileId).map((el) => el.fileId));
      const bytes = files.reduce((sum, f) => sum + (f?.size ?? f?.dataURL?.length ?? 0), 0);
      const unused = files.filter((f) => f?.id && !used.has(f.id)).length;
      const unusedNote = unused ? ` (${unused} no longer used: dropped with the next edit)` : "";
      return {
        sceneFile: `${files.length} pictures, ${(bytes / 1024 / 1024).toFixed(1)} MB of image data${unusedNote}`,
      };
    };

    /** userChanges of a read: the report, or what a first look means */
    const userChangesOf = (changes, firstLookNote) => (changes.firstLook ? firstLookNote : changes.report);

    /** the scene's comment threads (people's review notes): what agents read of them */
    const sceneComments = (file, elements) => {
      const threads = commentsForAgents(file.kurviqComments, new Map(elements.map((el) => [el.id, el])));
      return threads.length ? { comments: threads } : {};
    };

    /**
     * the picture of a read: what the user changed (`changedImages`), else the
     * scene (`source`: which one, for the render command) or the part asked for
     */
    const appendReadImage = async (result, changedImages, source, elements, { region, elementIds }) => {
      if (changedImages) {
        result.content.push(...(await changedImages()));
        return;
      }
      if (!elements.length) {
        return;
      }
      try {
        const { image, meta } = await renderImage({ ...source, ...withoutEmpty({ region, elementIds }) });
        result.content.push(image, {
          type: "text",
          text: `Image above: the scene (${meta.elementsRendered}/${meta.elementsTotal} elements, scale ${meta.scale}).`,
        });
      } catch (error) {
        result.content.push({ type: "text", text: `(could not render image: ${error.message})` });
      }
    };

    /**
     * the elements of save_scene (checkpoint and / or elements), converted:
     * { withImages, sceneElements, convertedBy, checkpoint } (the restored
     * checkpoint's pictures, background and fonts go into the scene too)
     */
    const saveSceneElements = async (checkpointId, elements, name) => {
      let input = [];
      if (checkpointId) {
        input.push({ type: "restoreCheckpoint", id: checkpointId });
      }
      if (elements) {
        const parsed = JSON.parse(elements);
        if (!Array.isArray(parsed)) {
          throw new TypeError("elements must be a JSON array");
        }
        input = parsed.some((el) => el.type === "restoreCheckpoint") ? parsed : [...input, ...parsed];
      }
      const resolved = await resolveElements(input);
      if (await onServerTab()) {
        refuseExternalImages(resolved.elements);
      }
      const withImages = await resolveImages(resolved.elements, { iconBase });
      const { elements: sceneElements, convertedBy } = await toSceneElements(withImages.elements, name);
      return { withImages, sceneElements, convertedBy, checkpoint: resolved.checkpoint };
    };

    const appendConflictImages = async (result, info, name) => {
      if (!info.clashes.length) {
        return;
      }
      const ids = info.clashes.map((c) => c.id);
      for (const side of ["mine", "theirs"]) {
        const sideIds = ids.filter((id) => info.clashes.find((c) => c.id === id)[side]);
        if (!sideIds.length) {
          result.content.push({ type: "text", text: `(${side === "mine" ? "mine" : "Drive's"}: all clashing elements are deleted there)` });
          continue;
        }
        try {
          const { image, meta } = await renderImage({ conflict: { name, side }, elementIds: sideIds, maxSize: 1200 }); // NOSONAR S9382: in order on purpose (preserves rendering or server operation order)
          result.content.push(image, {
            type: "text",
            text: `Image above: ${side === "mine" ? "the USER's version (mine)" : "DRIVE's version"} of the clashing area (bounds ${JSON.stringify(meta.renderedBounds)}).`,
          });
        } catch (error) {
          result.content.push({ type: "text", text: `(could not render ${side}: ${error.message})` });
        }
      }
    };

    /** an edit for the tab, asked again once if the tab was slow; `stillLanding`: what to tell the agent if it stays slow */
    const sendEdit = async (send, stillLanding) => {
      let edited;
      try {
        edited = await send();
      } catch (error) {
        if (error.status !== 504) {
          throw error;
        }
        // the tab was slow: asking again joins the edit still running there (or
        // returns its result), it is never applied twice
        try {
          edited = await send();
        } catch (error_) {
          if (error_.status !== 504) {
            throw error_;
          }
          throw new Error(`${error_.message} ${stillLanding}`);
        }
      }
      return edited;
    };

    const appendDetachedEditImages = async (view, result, after, edited, changes, before) => {
      if (view) {
        result.content.push(...(await imageOf(after, [...edited.addedIds, ...edited.updated], "the edited area")));
        if (changes.count) {
          // as the user left it, before this edit (which may have replaced their changes); what they deleted can't be drawn
          const shown = (before.file.elements || []).filter((el) => !el.isDeleted);
          const userIds = changes.changedIds.filter((id) => hasElement(shown, id));
          const deleted = changes.changedIds.filter((id) => !hasElement(shown, id));
          if (userIds.length) {
            const deletedNote = deleted.length ? ` (not drawn: deleted by them: ${deleted.join(", ")})` : "";
            result.content.push({ type: "text", text: "Next image: what the USER changed, as they left it before your edit." }, ...(await imageOf(before.file, userIds, `the user's changes${deletedNote}`)));
          } else if (deleted.length) {
            result.content.push({ type: "text", text: `The user deleted: ${deleted.join(", ")} (see userChanges).` });
          }
        }
      }
    };

    const prepareSaveDestination = async (name, local, replace) => {
      if (!local && (await callJson("/api/app/state")).drive === false) {
        local = true; // no Google Drive in the user's app: the browser is the scene's home
      }
      const { local: localOnly, flushed } = await sceneHome(name);
      const emptyLocal = (flushed?.results || []).some((r) => r?.localOnly && r.empty);
      if (localOnly && !local && !emptyLocal) {
        throw new Error(
          `"${name}" exists as a local-only scene in the user's browser. Change it with read_scene + edit_scene; replace it with save_scene(local: true, replace: true) only if the user wants the whole scene replaced.`,
        );
      }
      const current = local ? null : await loadSceneWithMd5(name);
      if (current && !replace) {
        const advice = MODE === "detached" ? `change it with read_scene("${name}") + edit_scene("${name}", …), which merges with the user's work.` : `the user's app syncs it by itself. To change it, open_scene("${name}") (if it isn't open), read_open_scene, then edit_open_scene; the app pushes the result.`;
        throw new Error(
          `Scene "${name}" already exists. Don't overwrite it: ${advice} Only if the user explicitly wants the whole scene replaced by your drawing, or the app is not open at all (app_status: connected false; it then merges your version on its next sync), call save_scene again with replace: true.`,
        );
      }
      return { local, current };
    };

    /** a step after a save that succeeded: its failure is reported in the result, never as the save's */
    const afterSave = (promise) => promise.catch((error) => ({ error: error.message }));

    const saveDriveScene = async (name, scene, current, open, convertedBy) => {
      const result = await callJson(sceneUrl(name), {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-Scenes-Source": "agent", "X-Scenes-Client": "mcp",
          // only replace the version we just looked at (X-Base-Sha: pre-rename tabs; remove after 2027-02)
          "X-Base-Md5": current?.md5 || "none",
          "X-Base-Sha": current?.md5 || "none",
        },
        body: JSON.stringify(scene, null, 2),
      });
      let app = null;
      if (open) {
        app = await afterSave(appCommand({ type: "open", name }));
        if (MODE === "live") {
          // the agent knows this content; later user edits are reported relative to it
          await appCommand({ type: "read", targetScene: name, storeBaseline: "save" }).catch (() => null);
        }
      }
      // checkpoint of the saved state, for further drawings
      const checkpointId = await afterSave(saveCheckpoint(sceneOf(scene)));
      return text({
        saved: name,
        created: !current,
        driveRevision: result.driveRevision ?? result.commit, // commit: pre-rename tabs
        changed: result.changed,
        elementCount: scene.elements.length,
        convertedBy,
        ...savedCheckpoint(checkpointId),
        ...(MODE === "detached" ? { revision: result.md5 ?? result.sha } : {}),
        ...(app ? { app } : {}),
      });
    };

    /**
     * The file save_scene writes: the elements with the pictures they use
     * (new ones, the checkpoint's, the replaced scene's), the background of
     * the replaced scene or the checkpoint, and what belongs to the scene
     * rather than the drawing: a replaced scene keeps its comment threads,
     * and its fonts (the tab adds the fonts the new elements use).
     */
    const newSceneFile = (name, elements, { files, checkpoint, existing }) => {
      const used = new Set(elements.map((el) => el.fileId).filter(Boolean));
      const allFiles = { ...checkpoint?.files, ...existing?.files, ...files };
      const appState = existing?.appState ?? checkpoint?.appState ?? { viewBackgroundColor: "#ffffff", gridSize: 20 };
      const fonts = [...(existing?.kurviqFonts ?? []), ...(checkpoint?.kurviqFonts ?? [])];
      return {
        type: "excalidraw",
        version: 2,
        source: "excalidraw-scenes-mcp",
        elements,
        // the name ties the content to this scene (the server rejects mismatches)
        appState: { ...appState, name, kurviqPresentation: presentationOf({ elements, appState: existing?.appState }) },
        files: Object.fromEntries(Object.entries(allFiles).filter(([id]) => used.has(id))),
        ...(fonts.length ? { kurviqFonts: [...new Map(fonts.map((font) => [font?.id, font])).values()] } : {}),
        ...(existing?.kurviqComments ? { kurviqComments: existing.kurviqComments } : {}),
      };
    };

    /** the result's checkpoint of a save, or why there is none */
    const savedCheckpoint = (checkpointId) =>
      typeof checkpointId === "string" ? { checkpointId } : { checkpointNote: `Saved, but no checkpoint of it could be stored (${checkpointId.error}).` };

    const SLIDE_FILTER = z
      .union([z.number(), z.string()])
      .optional()
      .describe('Only the elements of this slide: number (deck order), frame id or "template" (template copies left out)');
    const RELATIVE = z
      .boolean()
      .optional()
      .describe('x / y of elements on a slide relative to its top-left corner (with "slide": frame id), as edits take them');

    /** render in the user's tab → MCP image content */
    const renderImage = async (command) => {
      const { png, ...meta } = await appCommand({ type: "render", ...command });
      return { image: { type: "image", data: png, mimeType: "image/png" }, meta };
    };

    /** best-effort picture of some elements of the open scene */
    const imageOfOpen = async (elementIds, targetScene) => {
      if (!elementIds.length) {
        return [];
      }
      try {
        const { image, meta } = await renderImage({
          elementIds,
          maxSize: 1200,
          ...(targetScene !== undefined ? { targetScene } : {}),
        });
        return [image, { type: "text", text: `Image above: the affected area (${meta.elementsRendered} elements, bounds ${JSON.stringify(meta.renderedBounds)}).` }];
      } catch (error) {
        return [{ type: "text", text: `(could not render image: ${error.message})` }];
      }
    };


    const sceneLabel = (scene) => scene ?? "Untitled (not saved yet)";

    /** how the open scene syncs, so agents leave pushing to the app */
    const syncNote = ({ scene, syncStatus, autoSync }) => {
      if (scene === null) {
        return "Untitled scene, not in Google Drive. Only save it (save_open_scene with a name) if the user asks.";
      }
      if (syncStatus === "conflict") {
        return `CONFLICT: the user's version and Drive's both changed the same elements. Nothing syncs until it is resolved: get_conflict("${scene}") shows the clashes, resolve_conflict settles them.`;
      }
      return autoSync
        ? `status: ${syncStatus}. Auto-sync is on: the app pushes changes (yours and the user's) to Google Drive by itself about 10 s after the last edit. Don't push yourself.`
        : `status: ${syncStatus}. Auto-sync is OFF for this scene: the user decides when it goes to Google Drive. Don't push unless the user asks.`;
    };

    const liveEditNote = (info) => {
      if (info.scene === null) {
        return "Live in the user's app. The scene is untitled; it reaches Google Drive once it gets a name (save_open_scene with name).";
      }
      return info.autoSync
        ? "Live in the user's app, not pushed yet; the app's auto-sync pushes it after 10s without edits (save_open_scene pushes now)."
        : "Live in the user's app. Auto-sync is OFF for this scene: it is only pushed when the user saves or you call save_open_scene.";
    };

    /** diff → compact report of what changed */
    const describeChanges = (before, after, sinceText) => {
      const { added, modified, deleted } = diffElements(before, after);
      const changedIds = [...added, ...modified.map((m) => m.element)].map((el) => el.id);
      const count = added.length + modified.length + deleted.length;
      const isFrame = (el) => el?.type === "frame" || el?.type === "magicframe";
      return {
        count,
        changedIds,
        // slides added, deleted or moved: slide numbers may mean other slides now
        framesChanged:
          added.some(isFrame) ||
          deleted.some(isFrame) ||
          modified.some(({ element, changedFields }) => isFrame(element) && changedFields.some((f) => ["x", "y", "customData"].includes(f))),
        report: {
          summary: count
            ? `${added.length} added, ${modified.length} modified, ${deleted.length} deleted ${sinceText}`
            : `No changes ${sinceText}`,
          ...(added.length ? { added: compact(added.slice(0, MAX_CHANGE_DETAILS)) } : {}),
          ...(modified.length
            ? {
                modified: modified.slice(0, MAX_CHANGE_DETAILS).map(({ element, changedFields }) => ({
                  changedFields,
                  ...compact([element])[0],
                })),
              }
            : {}),
          ...(deleted.length ? { deleted: deleted.slice(0, MAX_CHANGE_DETAILS) } : {}),
          ...(added.length > MAX_CHANGE_DETAILS || modified.length > MAX_CHANGE_DETAILS || deleted.length > MAX_CHANGE_DETAILS
            ? {
                moreChanges: {
                  note: `Details for the first ${MAX_CHANGE_DETAILS} per kind; the rest by id (read them with elementIds).`,
                  addedIds: added.slice(MAX_CHANGE_DETAILS).map((el) => el.id),
                  modifiedIds: modified.slice(MAX_CHANGE_DETAILS).map(({ element }) => element.id),
                  deletedIds: deleted.slice(MAX_CHANGE_DETAILS).map((el) => el.id),
                },
              }
            : {}),
        },
      };
    };

    /**
     * User changes on the open scene since an agent last read/edited it. The
     * baseline is kept per scene by the app in the browser (IndexedDB) and comes
     * back with the read command (withBaseline).
     */
    const userChangesSinceAgent = (baseline, elements) => {
      if (!baseline) {
        return { count: 0, changedIds: [], report: null, firstLook: true };
      }
      let action = "read";
      if (baseline.action === "edit") {
        action = "edited";
      } else if (baseline.action === "save") {
        action = "saved";
      }
      const when = `since an agent last ${action} this scene (${baseline.at})`;
      return {
        ...describeChanges(baseline.elements, elements, `by the user (or pulled from Google Drive) ${when}`),
        base: baseline.elements.filter((el) => !el.isDeleted),
        firstLook: false,
      };
    };

    /** live mode: what changed since a revision (a checkpoint of the open scene) */
    const changesSinceRevision = async (since, elements) => {
      const previous = await store.load(since);
      if (!previous) {
        throw new Error(`Revision "${since}" not found (expired?): call without since`);
      }
      return { ...describeChanges(previous.elements, elements, `since revision ${since}`), firstLook: false };
    };

    if (MODE === "live") {
      server.registerTool(
        "read_open_scene",
        {
          description: `Read the scene the user has open in Kurviq RIGHT NOW, including their unsaved manual edits, and find out what the USER changed since an agent last looked.
    Automatic change tracking: the app remembers (per scene, in the browser) what the canvas looked like after the last read_open_scene / edit_open_scene by any agent. Every call reports "userChanges" relative to that (added / modified with changedFields / deleted) and then moves the baseline to now. You don't need to remember anything: just call this before you edit, and it tells you what the user did in the meantime. With view=true you also get an IMAGE of the user's changes (or of the scene if nothing changed / first look).
    Presentation: read_scene returns isPresentation. Set edit_scene(isPresentation: true/false) explicitly; frames alone do not make a presentation.
  Scene data: summary=true (default above ${SUMMARY_THRESHOLD} elements) gives an overview (bounds, counts, frames, all text labels with positions); region / elementIds give element data for a part; otherwise all elements. changesOnly=true skips the scene data.
    since=<revision> (optional, advanced) diffs against a specific revision instead of the stored baseline.`,
          inputSchema: {
            scene: z
              .string()
              .optional()
              .describe("Read this scene, if it is open in one of the user's tabs (default: the tab the user used last). Pass it when you keep co-working on a scene."),
            view: z.boolean().optional().describe("Also return an IMAGE: of the user's changes, or of the scene"),
            changesOnly: z.boolean().optional().describe("Only report the user's changes, no scene data"),
            summary: z.boolean().optional(),
            textsOffset: TEXTS_OFFSET,
            region: REGION.optional(),
            elementIds: z.array(z.string()).optional(),
            since: z.string().optional().describe("Advanced: diff against this revision instead of the stored baseline"),
          },
          annotations: { readOnlyHint: true },
        },
        tool(async ({ scene, since, view, changesOnly, summary, region, elementIds, textsOffset }) => {
          const revision = newCheckpointId();
          const open = await appCommand({
            type: "read",
            ...(scene ? { targetScene: scene } : {}),
            withBaseline: !since,
            storeBaseline: "read",
            revision,
          });
          if (scene && open.scene !== scene) {
            // (the app stored nothing for the other scene)
            throw new Error(
              `"${scene}" is not open in any tab; the user's app shows ${sceneLabel(open.scene)}. Ask the user, or open_scene("${scene}").`,
            );
          }
          const elements = open.elements;
          const changes = since ? await changesSinceRevision(since, elements) : userChangesSinceAgent(open.agentBaseline, elements);
          const result = text({
            scene: sceneLabel(open.scene),
            isPresentation: open.isPresentation === true,
            unsavedChanges: open.dirty,
            sync: syncNote(open),
            elementCount: elements.length,
            userChanges: userChangesOf(changes, "First time an agent reads this scene: no earlier baseline to compare with. From now on, changes by the user will be reported."),
            revision,
            ...(changesOnly ? {} : sceneView(elements, { summary, region, elementIds, textsOffset }, elements.length > SUMMARY_THRESHOLD)),
          });
          if (view) {
            const changedImages = changes.changedIds.length ? () => imageOfOpen(changes.changedIds, open.scene) : null;
            await appendReadImage(result, changedImages, { targetScene: open.scene }, elements, { region, elementIds });
          }
          return result;
        }),
      );

      server.registerTool(
        "edit_open_scene",
        {
          description: `Edit the scene open in the user's app, live and in place, merged with the user's own work (never overwrites their other changes). It does not enter the user's undo history (Cmd/Ctrl+Z doesn't undo it): to take it back, edit again. This is THE way to co-work on a drawing with the user, and to change any existing scene. It does not push to Google Drive and you don't need to: the app's auto-sync pushes about 10 s after the last edit (save_open_scene only when the user asks to push now).
    Safety net: before applying, it checks whether the USER changed the scene since an agent last read/edited it. If so, the result starts with a WARNING listing the user's changes (plus an image of them). An update entry that sets a property the user changed on that element (text, position, size, a style, a customData key, a shape's label) or of an element they deleted is NOT applied (onConflict "reject", default) but listed in "conflicts" with their current values; "overwrite" applies it anyway (still listed). The rest of the edit applies. Calling read_open_scene first avoids surprises.
    - add: JSON array string of new elements (format: read_me; labels, startBinding/endBinding; arrows may bind to existing elements). Use new unique ids.
    - update: [{ "id": "...", ...props }] partial updates of existing elements, e.g. move (x, y), resize, recolor, change "text" of a text element. Like in the editor, a moved / resized shape takes its label and bound arrows along, and a moved frame (slide) takes everything on it. A shape's label: { "id": "box", "label": { "text": "…", "fontSize": 28 } } (changes it or adds one; it is re-wrapped and the shape grows to fit).
    - delete: ids to remove (a container's label goes with it).
  ${FORMAT_HELP}
    - To label an EXISTING shape, add a text element with "containerId": "<shape id>" (it gets centered in the shape).
  ${EDIT_HELP}
    ${BIG_EDITS}
  ${IMAGES_HELP}
  Returns an IMAGE of the edited area (view=false to skip). Nothing is applied if the user switched to another scene since your last read (or pass expectScene explicitly).`,
          inputSchema: {
            ...EDIT_SCHEMA,
            expectScene: z
              .string()
              .optional()
              .describe("The scene you are co-working on (as returned by read_open_scene): routes the edit to the tab showing it; nothing is applied if no tab shows it"),
          },
        },
        tool(async ({ add, update, delete: remove, file, payloadId, expectScene, onConflict = "reject", view = true, ...options }) => {
          const edit = await editInput({ add, update, delete: remove, file, payloadId });
          if (isEmptyEdit(editOperations(edit, options))) {
            throw new Error(NOTHING_TO_DO);
          }

          // what did the user do since an agent last looked?
          const before = await appCommand({
            type: "read",
            ...(expectScene === undefined ? {} : { targetScene: expectScene }),
            withBaseline: true,
          });
          const changes = userChangesSinceAgent(before.agentBaseline, before.elements);
          const revision = newCheckpointId();

          // updates of properties the user changed since an agent last looked: not applied (or overwritten, and listed)
          const current = (before.elements || []).filter((el) => !el.isDeleted);
          const { updates, adds, conflicts } = checkConflicts({ changes, current, edit, upsert: options.upsert, onConflict, check: true });
          const operations = editOperations({ ...edit, add: adds, update: updates }, options);
          if (conflicts.length && isEmptyEdit(operations)) {
            return nothingAppliedResult({ changes, conflicts, onConflict, basedOn: null, scene: sceneLabel(before.scene) });
          }

          const command = {
            type: "edit",
            onConflict,
            targetScene: before.scene,
            expectScene: expectScene ?? before.scene,
            ...operations,
            ...withoutEmpty({ files: edit.files }),
            storeBaseline: "edit",
            revision,
            // sent again after a timeout (the tab may still be working on it), it is never applied twice
            requestId: `edit-${revision}`,
          };
          const { elements, ...info } = await sendEdit(
            () => appCommand(command),
            "Your edit may still land (the tab is busy): read_open_scene shows whether it did before you send it again. app_status shows what the tab is working on.",
          );
          delete info.agentBaseline;

          let warning = null;
          if (changes.firstLook) {
            warning = "You edited without reading this scene first (no earlier agent baseline). Call read_open_scene before editing next time.";
          } else if (changes.count) {
            warning = conflictWarning(changes, conflicts, onConflict);
          }

          const result = editResult({ warning, conflicts, basedOn: null, changes, scene: sceneLabel(info.scene), edited: info, rest: { revision, note: liveEditNote(info) } });
          if (view) {
            result.content.push(...(await imageOfOpen([...info.addedIds, ...info.updated], info.scene)));
            const userIds = changes.changedIds.filter((id) => hasElement(elements, id));
            if (changes.count && userIds.length) {
              result.content.push({ type: "text", text: "Next image: what the USER changed since an agent last looked." }, ...(await imageOfOpen(userIds, info.scene)));
            }
          }
          return result;
        }),
      );
    }

    // ---------------------------------------------------------------------------
    // detached mode: the agent reads and edits scenes by name; the edits run
    // in the user's tab, which merges them into what the user does and saves
    // them (to Google Drive, or in the browser for local-only scenes)
    // ---------------------------------------------------------------------------

    /** a specific version (MD5 of its content) of a scene: null if there is no such version (other errors are thrown) */
    const loadVersion = (name, md5) =>
      // sha=: for pre-rename tabs; remove after 2027-02
      unless404(call(`${sceneUrl(name)}?md5=${encodeURIComponent(md5)}&sha=${encodeURIComponent(md5)}${LEAN ? "&lean=1" : ""}`).then((json) => JSON.parse(json)));

    /** user's sync state for this scene, after the flush, so the agent knows what it sees */
    const userSyncNote = (flushed) => {
      const results = (flushed?.results || []).filter((r) => r && !r.error);
      if (!flushed?.tabs) {
        return "The user's app is not open: you see the Google Drive version.";
      }
      const unsaved = results.find((r) => r.notSaved);
      if (unsaved) {
        return `The user's app could not save all its changes of this scene yet (${unsaved.notSaved}): you see the saved version, without them.`;
      }
      if (results.some((r) => r.status === "conflict")) {
        return "The user's app has a merge CONFLICT on this scene: their newest edits are not in Google Drive until it is resolved (get_conflict / resolve_conflict, or the user in the scene's panel).";
      }
      if (results.some((r) => r.autoSync === false && ["ahead", "local", "diverged"].includes(r.status))) {
        return "Auto-sync is OFF for this scene in the user's app and they have unpushed changes, which you don't see. The user decides when to push.";
      }
      return "Up to date: the user's app pushed its changes of this scene before this read.";
    };

    /** what the user (or anyone else) changed since `since` or the agent's last edit */
    const changesSince = async (name, current, since) => {
      let base = null;
      let label;
      if (since) {
        base = await loadVersion(name, since);
        if (!base) {
          throw new Error(`Revision "${since}" of "${name}" not found: call without since/basedOn`);
        }
        label = `since revision ${since.slice(0, 7)}`;
      } else {
        const { version } = await callJson(`${sceneUrl(name)}/agent-version`);
        if (version) {
          base = await loadVersion(name, version.md5 ?? version.sha); // sha: pre-rename tabs
          label = `since an agent last edited this scene (${version.at})`;
        }
      }
      if (!base) {
        return { count: 0, changedIds: [], report: null, firstLook: true };
      }
      const baseElements = (base.elements || []).filter((el) => !el.isDeleted);
      return {
        ...describeChanges(baseElements, current, `by the user (or others) ${label}`),
        base: baseElements,
        firstLook: false,
      };
    };

    /** image of some elements of a scene version */
    const imageOf = async (file, elementIds, caption) => {
      if (!elementIds.length) {
        return [];
      }
      try {
        const { image, meta } = await renderImage({
          scene: sceneOf(file),
          elementIds,
          maxSize: 1200,
        });
        return [image, { type: "text", text: `Image above: ${caption} (${meta.elementsRendered} elements, bounds ${JSON.stringify(meta.renderedBounds)}).` }];
      } catch (error) {
        return [{ type: "text", text: `(could not render image: ${error.message})` }];
      }
    };

    const localChanges = (base, elements) => {
      if (!base) {
        return { count: 0, changedIds: [], report: null, firstLook: true };
      }
      const baseElements = (base.elements || []).filter((el) => !el.isDeleted);
      return { ...describeChanges(baseElements, elements, `by the user ${base.label}`), base: baseElements, firstLook: false };
    };

    /** a local-only scene from the user's browser, shaped like a Google Drive version */
    const localVersion = async (name, since) => {
      const { file, revision, base } = await loadLocalScene(name, since, { lean: true });
      return {
        file,
        md5: revision,
        changes: (elements) => localChanges(base, elements),
      };
    };

    const detachedEditWarning = (changes, conflicts, onConflict, basedOn) => {
      if (changes.firstLook) {
        return basedOn ? null : "You edited without reading this scene first. Call read_scene before editing next time.";
      }
      if (changes.count) {
        return conflictWarning(changes, conflicts, onConflict, { checked: !!basedOn });
      }
      return conflicts.length ? lateConflictWarning(conflicts, onConflict) : null;
    };

    /** the user changed what the edit sets after this check, before the tab applied it (the tab's own check found it) */
    const lateConflictWarning = (conflicts, onConflict) => {
      const head = "WARNING: the user changed this scene while your edit was on its way.";
      const list = conflictList(conflicts);
      return onConflict === "overwrite"
        ? `${head} ${conflicts.length} of your updates OVERWROTE the user's changes (onConflict: "overwrite"): ${list}.`
        : `${head} ${conflicts.length} of your updates set properties the user changed and were NOT applied (rejected): ${list}. See conflicts: rebase on the user's version and send those again.`;
    };

    /** no user changes to report */
    const NO_CHANGES = { count: 0, changedIds: [], report: null, firstLook: false, framesChanged: false };

    /** the warnings of an edit_scene result (user changes, slides named by number after slides moved, pictures without file) */
    const detachedWarning = ({ changes, conflicts, onConflict, basedOn, edit, edited }) => {
      const usesSlideNumbers = [...edit.add, ...edit.update].some((el) => typeof el?.slide === "number" || /^\d+$/.test(String(el?.slide ?? "")));
      return [
        detachedEditWarning(changes, conflicts, onConflict, basedOn),
        usesSlideNumbers && changes.framesChanged
          ? `WARNING: slides were added, deleted or reordered since your version, and your edit names slides by number: check slideNumbers below (which frame each number hit) and use frame ids.`
          : null,
        edited.imagesWithoutFile,
      ]
        .filter(Boolean)
        .join(" ");
    };

    const hasElement = (elements, id) => elements.some((el) => el.id === id);

    function registerDetachedTools() {
      server.registerTool(
        "read_scene",
        {
          description: `Read a scene and find out what the USER changed since an agent last edited it. Before reading, the user's app is asked to push its unpushed changes of this scene, so you see their latest work.
  userChanges lists what changed (added / modified with changedFields / deleted) since the last agent edit of this scene (remembered in the scene's history: Google Drive, or Kurviq cloud), or since revision=<since> if you pass one. The result has a "revision": pass it as basedOn to edit_scene, or as since to the next read_scene, to get exactly what changed in between. view=true adds an IMAGE of the user's changes (or of the scene).
  Presentation: read_scene returns isPresentation. Set edit_scene(isPresentation: true/false) explicitly; frames alone do not make a presentation.
  Scene data: summary=true (default above ${SUMMARY_THRESHOLD} elements) gives an overview (bounds, counts, slides in deck order, all text labels with positions); slide = one slide's elements (number, frame id or "template"); region / elementIds give element data for a part; otherwise all elements. relative=true gives x / y of elements on a slide relative to the slide, as edits take them with "slide". changesOnly=true skips the scene data. sceneFile tells how big the file is (pictures).`,
          inputSchema: {
            name: SCENE_NAME,
            view: z.boolean().optional().describe("Also return an IMAGE: of the user's changes, or of the scene"),
            changesOnly: z.boolean().optional().describe("Only report the user's changes, no scene data"),
            summary: z.boolean().optional(),
            textsOffset: TEXTS_OFFSET,
            region: REGION.optional(),
            elementIds: z.array(z.string()).optional(),
            slide: SLIDE_FILTER,
            relative: RELATIVE,
            since: z.string().optional().describe("A revision returned earlier: report changes since then"),
          },
          annotations: { readOnlyHint: true },
        },
        tool(async ({ name, view, changesOnly, summary, region, elementIds, slide, relative, since, textsOffset }) => {
          const { local, flushed } = await sceneHome(name);
          const current = local ? await localVersion(name, since) : await loadSceneWithMd5(name, { lean: true });
          if (!current) {
            throw notFound(name, flushed);
          }
          const elements = (current.file.elements || []).filter((el) => !el.isDeleted);
          const changes = local ? current.changes(elements) : await changesSince(name, elements, since);
          const result = text({
            scene: name,
            isPresentation: presentationOf(current.file),
            revision: current.md5,
            sync: local ? LOCAL_NOTE : userSyncNote(flushed),
            elementCount: elements.length,
            ...fileStats(current.file),
            userChanges: userChangesOf(changes, "No earlier agent edit of this scene found: everything is new to you. From your first edit on, the user's changes are reported."),
            ...(changesOnly ? {} : sceneView(elements, { summary, region, elementIds, textsOffset, slide, relative }, elements.length > SUMMARY_THRESHOLD)),
            ...sceneComments(current.file, elements),
          });
          if (view) {
            const changedImages = changes.changedIds.length ? () => imageOf(current.file, changes.changedIds, "what the user changed") : null;
            await appendReadImage(result, changedImages, { scene: sceneOf(current.file) }, elements, { region, elementIds });
          }
          return result;
        }),
      );

      server.registerTool(
        "edit_scene",
        {
          description: `Edit a scene: applied with the real Excalidraw to the newest version and saved right away (one version per edit). Call read_me once before your first edit (the element reference). The edit runs in the user's open Kurviq tab, which merges it with whatever they are doing: their other changes are never overwritten, and their view is not touched. This is the ONLY way to change an existing scene: never push, sync, write .excalidraw files or call Kurviq's HTTP API yourself (direct writes are refused).
  Safety net: the user's app first pushes its unpushed changes of this scene. If the user changed the scene since basedOn (the revision from your last read_scene / edit_scene; default: the last agent edit), the result starts with a WARNING listing their changes (plus an image). With basedOn, an update entry that sets a property the user changed on that element since then (text / markdown, position (x, y, also slide-relative), size, a style like strokeColor or fontSize, a customData key, a shape's label) or of an element they deleted is NOT applied (onConflict "reject", the default): it comes back in "conflicts" ({ id, properties, yours, theirs: their current values, for text their text and markdown, resolution }); rebase it on their version and send it again. onConflict "overwrite" applies it anyway (still listed). The other updates, adds and deletes apply; if nothing is left, nothing is changed.
  - add: JSON array string of new elements (format: read_me; labels, startBinding/endBinding; arrows may bind to existing elements). Use new unique ids.
  - update: [{ "id": "...", ...props }] partial updates of existing elements, e.g. move (x, y), resize, recolor, change "text" of a text element (labels are text elements with containerId). Send only what you change: resending a whole markdown to color one phrase clashes with the user's edit of that text; use format.
${FORMAT_HELP}
  - delete: ids to remove (a container's label goes with it).
  - To label an EXISTING shape, add a text element with "containerId": "<shape id>" (it gets centered in the shape).
${EDIT_HELP}
  ${BIG_EDITS}
  ${IMAGES_HELP}
  Safe to retry: every edit has a requestId (yours, or one the result names). Sent again with the same requestId, an edit that already landed is not applied twice: you get its result with alreadyApplied. After a timeout, retry with the same requestId.
  Returns an IMAGE of the edited area (view=false to skip) and the new revision.`,
          inputSchema: {
            name: SCENE_NAME,
            ...EDIT_SCHEMA,
            basedOn: z.string().optional().describe("The revision your edit is based on (from read_scene / edit_scene)"),
            requestId: z
              .string()
              .regex(REQUEST_ID)
              .optional()
              .describe("Your id for this edit (letters, digits, _ . : -): sent again, it is never applied twice. Default: a new one, named in the result"),
          },
        },
        tool(async ({ name, add, update, delete: remove, file, payloadId, basedOn, onConflict = "reject", requestId: givenRequestId, view = true, ...options }) => {
          const requestId = givenRequestId || `edit-${newCheckpointId()}`;
          const edit = await editInput({ add, update, delete: remove, file, payloadId });
          if (isEmptyEdit(editOperations(edit, options))) {
            throw new Error(NOTHING_TO_DO);
          }

          // what did the user do since the agent's version?
          const { local, flushed } = await sceneHome(name);
          const before = local ? await localVersion(name, basedOn) : await loadSceneWithMd5(name, { lean: true });
          if (!before) {
            throw notFound(name, flushed);
          }
          const beforeElements = (before.file.elements || []).filter((el) => !el.isDeleted);
          const changes = local ? before.changes(beforeElements) : await changesSince(name, beforeElements, basedOn);

          // updates of properties the user changed since basedOn: not applied (or, with overwrite, applied and listed)
          const { updates, adds, conflicts } = checkConflicts({ changes, current: beforeElements, edit, upsert: options.upsert, onConflict, check: !!basedOn });
          const operations = editOperations({ ...edit, add: adds, update: updates }, options);
          if (conflicts.length && isEmptyEdit(operations)) {
            return nothingAppliedResult({ changes, conflicts, onConflict, basedOn, scene: name, revision: before.md5 });
          }

          // the same check again in the tab, against the version it edits (the user may change it meanwhile)
          const conflictBase = basedOn && !changes.firstLook ? conflictBaseOf(changes.base, { updates: operations.update, adds: operations.add, upsert: options.upsert }) : [];
          // local-only scenes are edited in the user's app (their only copy)
          const command = {
            type: local ? "local-edit" : "scene-edit",
            ...(local ? { targetScene: name } : {}),
            name,
            requestId,
            onConflict,
            ...operations,
            ...withoutEmpty({ files: edit.files, conflictBase }),
          };
          const edited = await sendEdit(
            () => appCommand(command),
            `Your edit may still land: it has requestId "${requestId}". Call edit_scene again with the same arguments plus requestId: "${requestId}": if it was applied you get its result (alreadyApplied), otherwise it is applied then; it is never applied twice. app_status shows whether the tab is busy.`,
          );
          const after = {
            elements: edited.elements,
            files: { ...before.file.files, ...edit.files },
            appState: before.file.appState || {},
          };
          // a retry of an edit that had landed: what changed since basedOn is that edit itself, not the user's work
          const userChanges = edited.alreadyApplied ? NO_CHANGES : changes;

          // with the conflicts the tab found against the version it edited
          const allConflicts = edited.alreadyApplied ? [] : withLateConflicts(conflicts, edited.conflicts);
          const result = editResult({
            warning: detachedWarning({ changes: userChanges, conflicts: allConflicts, onConflict, basedOn, edit, edited }),
            conflicts: allConflicts,
            basedOn,
            changes: userChanges,
            scene: name,
            edited,
            rest: {
              requestId,
              // sha / commit: pre-rename tabs; remove after 2027-02
              revision: local ? edited.revision : edited.md5 ?? edited.sha,
              ...(local
                ? { note: `${LOCAL_NOTE} Your edit is in their app now; nothing else to do.` }
                : { driveRevision: edited.driveRevision ?? edited.commit, note: savedNote(edited) }),
            },
          });
          await appendDetachedEditImages(view, result, after, edited, userChanges, before);
          return result;
        }),
      );
    }

    if (MODE === "detached") {
      registerDetachedTools();
    }

    /** what view_scene draws: { scene, source } (scene undefined: the scene open in the app, which the tab has) */
    const viewSource = async (name, checkpointId) => {
      if (checkpointId) {
        const checkpoint = await store.load(checkpointId);
        if (!checkpoint) {
          throw new Error(`Checkpoint "${checkpointId}" not found`);
        }
        const elements = (checkpoint.elements || []).filter((el) => !PSEUDO_TYPES.has(el.type));
        return { scene: { ...sceneOf(checkpoint), elements }, source: `checkpoint ${checkpointId}` };
      }
      if (name) {
        // the tab reads and renders it itself: the scene doesn't travel here and back
        const { local, home } = await sceneHome(name);
        return { sceneName: name, source: `scene "${name}" (${local ? "local only, from the user's browser" : home})` };
      }
      const state = await callJson("/api/app/state");
      if (!state.connected) {
        throw new Error("No scene name given and the app is not open: pass name or checkpointId");
      }
      const label = state.current === null ? "Untitled" : `"${state.current}"`;
      return { scene: undefined, source: `open scene in the app: ${label}${state.dirty ? " (unsaved edits)" : ""}` };
    };

    server.registerTool(
      "view_scene",
      {
        description: `SEE a scene: returns an actual PNG image of it, rendered by Excalidraw itself in the user's open Kurviq tab (no browser automation needed).
  Source (pick one): name = a saved scene (in the user's app / Google Drive); checkpointId = a create_view checkpoint or one of get_scene(checkpoint: true) / save_scene (e.g. to check your drawing before saving); neither = the scene currently open in the user's app, including unsaved edits.
  Slides: slide = slide number (1-based, deck order) or frame id renders exactly that slide as the audience sees it, with the template's header/footer/logo and filled-in {page}/{total}/{deck}; step = what is visible after that many clicks (default: everything). slides = "all" (or "2-5") renders a contact sheet of the whole deck in one image; add steps=true for every click state.
  Focus (optional): elementIds = just those elements (+padding, + whatever overlaps that area), ideal to check the part you worked on; region = a scene-coordinate rectangle. Without focus the whole scene is rendered; for huge scenes render an overview first (get_scene summary=true tells you where things are), then zoom in with region.
  The result also reports renderedBounds/sceneBounds (scene coordinates) and the scale.`,
        inputSchema: {
          name: SCENE_NAME.optional(),
          checkpointId: z.string().optional(),
          elementIds: z.array(z.string()).optional(),
          region: REGION.optional(),
          padding: z.number().optional().describe("Margin around elementIds in scene px (default 80)"),
          maxSize: z.number().optional().describe("Longest side of the image in px (default 1500, max 4000)"),
          slide: z.union([z.number(), z.string()]).optional().describe("Render just this slide: number (1-based, deck order) or frame id"),
          step: z.number().optional().describe("With slide / slides: show what is visible after this many clicks"),
          slides: z
            .union([z.string(), z.array(z.union([z.number(), z.string()]))])
            .optional()
            .describe('Contact sheet: these slides in ONE image ("all", "2-5", [1, 3]), each as presented, labelled with number and title'),
          steps: z.boolean().optional().describe("With slides: one tile per click step (what the audience sees after 0, 1, 2 … clicks)"),
        },
        annotations: { readOnlyHint: true },
      },
      tool(async ({ name, checkpointId, elementIds, region, padding, maxSize, slide, step, slides, steps }) => {
        const { scene, sceneName, source } = await viewSource(name, checkpointId);
        const { image, meta } = await renderImage({
          ...(scene ? { scene, deck: name ?? "Untitled" } : {}),
          ...(sceneName ? { sceneName, deck: sceneName, targetScene: sceneName } : {}),
          ...withoutEmpty({ slide, step, sheet: slides, steps, elementIds, region, padding, maxSize }),
        });
        return {
          content: [image, { type: "text", text: JSON.stringify({ source, ...meta }, null, 2) }],
        };
      }),
    );

    server.registerTool(
      "validate_deck",
      {
        description: `CHECK a presentation (isPresentation is the saved flag; frames alone do not make a presentation) the way a careful reviewer would, measured by Excalidraw itself: lists the slides in deck order (number, frame id, title, click steps, notes) and findings per slide: elements cut off at the slide edge, elements lying on a slide without being part of it (frameId missing: left out of presentations/PDFs), labels that don't fit their shape, free text bigger than its own box (the user's browser cuts it off at the box, although view_scene draws it whole), overlapping text, text over images, text too small or too low in contrast, click steps that never hide or have gaps, placeholders outside the template, missing speaker notes, wrong slide size.
  Text on a picture is checked against the picture's colors under it. Intended findings (a decorative circle bleeding off the slide, sticky notes on a mock UI) can be silenced per element: "customData": { "slides": { "ignore": ["clipped", "overlap"] } } (finding kinds, or true for all); on a slide frame for its slide-wide findings (e.g. ["notes"]).
  Run it after building or changing a deck; fix the findings with edit_scene, then look at the slides you changed with view_scene(slide: n).`,
        inputSchema: { name: SCENE_NAME },
        annotations: { readOnlyHint: true },
      },
      tool(async ({ name }) => {
        const { file, flushed } = await loadAnyScene(name, { lean: true });
        if (!file) {
          throw notFound(name, flushed);
        }
        if (!presentationOf(file)) {
          return text({ isPresentation: false, slides: [], findings: [], note: "This scene is not marked as a presentation." });
        }
        const result = await appCommand({
          type: "deck-check",
          elements: file.elements || [],
          // pictures (for text on them); lean online: the tab fills in the bytes
          files: file.files || {},
          kurviqFonts: file.kurviqFonts,
          deck: name,
          background: file.appState?.viewBackgroundColor || "#ffffff",
        });
        return text({ ...result, isPresentation: presentationOf(file) });
      }),
    );

    server.registerTool(
      "measure_text",
      {
        description: `Measure text BEFORE placing it, exactly as Excalidraw will (real fonts): width and height in px for each item, and with maxWidth the wrapped lines. Use it to size boxes, table cells and chart labels, or to right-align / center text without guessing.
  fontFamily: 5 Excalifont (hand-drawn, default), 6 Nunito, 7 Lilita One, 8 Comic Shanns, 1 Virgil, 2 Helvetica, 3 Cascadia, or the name of any Google font (e.g. "Inter", added on first use) or of a font in app_status → customFonts.`,
        inputSchema: {
          items: z
            .array(
              z.object({
                text: z.string().optional(),
                markdown: z.string().optional().describe("formatted text instead of text (see read_me: Formatted text)"),
                fontSize: z.number().optional().describe("default 20"),
                fontFamily: z.union([z.number(), z.string()]).optional(),
                lineHeight: z.number().optional().describe("default: the font's"),
                maxWidth: z.number().optional().describe("wrap at this width"),
              }),
            )
            .describe("Texts to measure (up to 200)"),
        },
        annotations: { readOnlyHint: true },
      },
      tool(async ({ items }) => {
        if (items.length > 200) {
          throw new Error("At most 200 items per call");
        }
        if (items.some((item) => typeof item.text !== "string" && typeof item.markdown !== "string")) {
          throw new Error("Each item needs text or markdown");
        }
        return text(await appCommand({ type: "measure", items }));
      }),
    );

    // PDFs are written to the agent's machine: not with Kurviq online (the user exports there)
    if (LOCAL_FILES && savePdf) {
    server.registerTool(
      "export_pdf",
      {
        description: `Export slides of a presentation scene as a PDF file: one 16:9 page per slide (with the template's header/footer and filled-in page numbers), real selectable text with embedded fonts, pictures embedded once. Only when the user asks for a PDF.
  slides: "all" (default; skipped slides left out unless includeSkipped), or which ones: [1, 3] / "2-4, 7" (1-based, deck order) or frame ids.`,
        inputSchema: {
          name: SCENE_NAME,
          slides: z.union([z.string(), z.array(z.union([z.number(), z.string()]))]).optional().describe('"all" (default), "1, 3-5" or [1, 3]'),
          includeSkipped: z.boolean().optional(),
          file: z.string().optional().describe("Absolute path of the PDF to write (default: <scene name>.pdf in the current directory)"),
        },
      },
      tool(async ({ name, slides, includeSkipped, file }) => {
        const { file: scene, flushed } = await loadAnyScene(name);
        if (!scene) {
          throw notFound(name, flushed);
        }
        const { html, slides: exported } = await appCommand({
          type: "slides-html",
          elements: scene.elements || [],
          files: scene.files || {},
          kurviqFonts: scene.kurviqFonts,
          deck: name,
          background: scene.appState?.viewBackgroundColor || "#ffffff",
          ...(slides !== undefined ? { slides } : {}),
          ...(includeSkipped ? { includeSkipped } : {}),
        });
        const res = await serverFetch("/api/pdf", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ html }),
        });
        if (!res.ok) {
          throw new Error(`PDF export failed: ${(await res.text()).slice(0, 300)}`);
        }
        const pdf = new Uint8Array(await res.arrayBuffer());
        const saved = await savePdf(name, pdf, file);
        return text({ ...saved, pages: exported.length, slides: exported, sizeKB: Math.round(pdf.length / 1024) });
      }),
    );
    }

    server.registerTool(
      "save_scene",
      {
        description: `Save a NEW drawing as a scene: saved where the user's scenes are kept (app_status → home: as <name>.excalidraw in their Google Drive, folder Kurviq, or in Kurviq cloud), or local-only in their browser. Call read_me once before your first drawing (the element reference).
  Provide EITHER checkpointId (from create_view: draw with create_view, then save its checkpoint) OR elements (same JSON format as create_view, incl. restoreCheckpoint/delete). open=true switches the user's app to it${MODE === "detached" ? " (only when the user asked to see it)" : ""}.
  NOT for changing an existing scene: the user's app holds the newest version (possibly with unpushed edits) and syncs it to Google Drive by itself (auto-sync), so writing to Google Drive directly races with it and causes conflicts. To change an existing scene: ${MODE === "detached" ? "read_scene + edit_scene" : "open_scene(name) if it isn't open, then read_open_scene + edit_open_scene; the app pushes"}. save_scene refuses existing scenes unless replace=true: for when the user explicitly wants the whole scene replaced by a new drawing, or when the app isn't open in any browser (the app merges it on its next sync).
  ${IMAGES_HELP}
  ${MODE === "live" ? 'Note: while you draw, every create_view call is mirrored live into the user\'s app (scene "agent-live"), so the user can watch.' : ""}`,
        inputSchema: {
          name: SCENE_NAME,
          checkpointId: z.string().optional().describe("Checkpoint id returned by create_view / get_scene"),
          elements: z.string().optional().describe("JSON array string of elements (format: read_me)"),
          ...(LOCAL_FILES
            ? { elementsFile: z.string().optional().describe("Absolute path of a JSON file with the elements array (instead of elements)") }
            : { payloadId: PAYLOAD_ID }),
          open: z.boolean().optional().describe("Switch the user's Kurviq app to this scene after saving"),
          replace: z
            .boolean()
            .optional()
            .describe("Overwrite an EXISTING scene with this drawing. Only when the user explicitly asked to replace the whole scene"),
          local: z
            .boolean()
            .optional()
            .describe("Keep it only in the user's browser: a local-only scene, never synced to Google Drive (needs the app open). Only when the user asks for a local / private / not-synced scene"),
        },
      },
      tool(async ({ name, checkpointId, elements, elementsFile, payloadId, open, replace, local }) => {
        if (elementsFile) {
          elements = JSON.stringify((await readEditFile(elementsFile)).add || []);
        }
        if (payloadId) {
          const add = (await payloadEdit(payloadId)).add || [];
          elements = typeof add === "string" ? add : JSON.stringify(add);
        }
        if (!checkpointId && !elements) {
          throw new Error(`Provide checkpointId, elements or ${LOCAL_FILES ? "elementsFile" : "payloadId"}`);
        }
        const destination = await prepareSaveDestination(name, local, replace);
        local = destination.local;
        const current = destination.current;
        const { withImages, sceneElements, convertedBy, checkpoint } = await saveSceneElements(checkpointId, elements, name);
        const scene = newSceneFile(name, sceneElements, { files: withImages.files, checkpoint, existing: current?.file });
        if (local) {
          // the user's app keeps it (their browser is its only home)
          const saved = await appCommand({ type: "local-save", name, json: JSON.stringify(scene), replace: !!replace, open: !!open });
          const savedCheckpointId = await afterSave(saveCheckpoint(sceneOf(scene)));
          return text({
            ...saved,
            elementCount: sceneElements.length,
            convertedBy,
            ...savedCheckpoint(savedCheckpointId),
            note: LOCAL_NOTE,
          });
        }
        return saveDriveScene(name, scene, current, open, convertedBy);
      }),
    );

    // ---------------------------------------------------------------------------
    // rename / delete / clone: through the app when it is open (keeps its
    // local copies, unpushed changes and agent baselines consistent and works
    // offline), else directly in Google Drive
    // ---------------------------------------------------------------------------

    const appConnected = async () => (await callJson("/api/app/state")).connected;

    /** done without the app's own command: in the user's Google Drive or Kurviq cloud (`home`, from the flush) */
    const viaHomeNote = (home) =>
      MODE === "detached"
        ? `Done in ${home}. The user's app follows within seconds (their unpushed changes were pushed first).`
        : `The app is not open in a browser, so this was done in ${home} directly; the app picks it up on its next sync.`;

    server.registerTool(
      "rename_scene",
      {
        description: `Rename a scene in Google Drive or Kurviq cloud (it keeps its id, so links keep working); the user's app follows (its local copy incl. unpushed changes moves along, the URL follows if it is open). Fails if newName exists.`,
        inputSchema: { name: SCENE_NAME, newName: SCENE_NAME },
      },
      tool(async ({ name, newName }) => {
        if (MODE === "live" && (await appConnected())) {
          return text(await appCommand({ type: "rename", name, to: newName }));
        }
        // the user's unpushed changes go along
        const { local, home } = await sceneHome(name);
        if (local) {
          return text({ ...(await appCommand({ type: "rename", name, to: newName })), note: LOCAL_NOTE });
        }
        await callJson(`${sceneUrl(name)}/rename`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Scenes-Source": "agent", "X-Scenes-Client": "mcp" },
          body: JSON.stringify({ to: newName }),
        });
        return text({ renamed: name, to: newName, note: viaHomeNote(home) });
      }),
    );

    server.registerTool(
      "delete_scene",
      {
        description: `Delete a scene (Google Drive: it goes to the Drive bin, restorable for 30 days; Kurviq cloud: to its trash, restorable by the owner); the user's app follows. Only delete when the user asked for it, and name the scene exactly.`,
        inputSchema: { name: SCENE_NAME },
        annotations: { destructiveHint: true },
      },
      tool(async ({ name }) => {
        if (MODE === "live" && (await appConnected())) {
          return text(await appCommand({ type: "delete", name }));
        }
        const { local, home } = await sceneHome(name);
        if (local) {
          return text({ ...(await appCommand({ type: "delete", name })), note: "Deleted in the user's browser (it was local only, so there is no other copy)." });
        }
        await callJson(sceneUrl(name), {
          method: "DELETE",
          headers: { "X-Scenes-Source": "agent", "X-Scenes-Client": "mcp" },
        });
        return text({ deleted: name, note: viaHomeNote(home) });
      }),
    );

    server.registerTool(
      "clone_scene",
      {
        description: `Duplicate a scene under a new name (incl. the user's latest changes). open=true switches the user's app to the copy, only when the user asked to continue in the copy.`,
        inputSchema: {
          name: SCENE_NAME,
          newName: SCENE_NAME,
          open: z.boolean().optional().describe("Switch the user's app to the copy (default false)"),
        },
      },
      tool(async ({ name, newName, open }) => {
        if (MODE === "live" && (await appConnected())) {
          return text(await appCommand({ type: "clone", name, to: newName, open: !!open }));
        }
        const { local, home, flushed } = await sceneHome(name);
        if (local) {
          return text({ ...(await appCommand({ type: "clone", name, to: newName, open: !!open })), note: "The copy is local only too." });
        }
        const file = await loadSceneFile(name);
        if (!file) {
          throw notFound(name, flushed);
        }
        const result = await callJson(sceneUrl(newName), {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-Scenes-Source": "agent", "X-Scenes-Client": "mcp", "X-Base-Md5": "none", "X-Base-Sha": "none" },
          body: JSON.stringify({ ...file, appState: { ...file.appState, name: newName } }, null, 2),
        });
        const app = open ? await appCommand({ type: "open", name: newName }).catch ((error) => ({ error: error.message })) : null;
        return text({ cloned: name, to: newName, driveRevision: result.driveRevision ?? result.commit, note: viaHomeNote(home), ...(app ? { app } : {}) });
      }),
    );

    server.registerTool(
      "open_scene",
      {
        description:
          MODE === "detached"
            ? "Switch the USER's Kurviq app (their browser) to a scene. You don't need this for your own work (read_scene / edit_scene work on any scene): only use it when the user asks you to show them a scene. create=true creates a new empty scene there."
            : "Switch the user's Kurviq app (open in the browser) to a scene. Unsaved changes of the previous scene are kept locally in the browser. Set create=true to create a new empty scene with that name instead.",
        inputSchema: {
          name: SCENE_NAME,
          create: z.boolean().optional().describe("Create a new empty, unsaved scene"),
        },
      },
      tool(async ({ name, create }) =>
        text(await appCommand({ type: create ? "create" : "open", name })),
      ),
    );

    server.registerTool(
      "add_font",
      {
        description:
          'Add a font from Google Fonts (fonts.google.com) by its exact name, e.g. "Inter", "Geist", "JetBrains Mono", to the user\'s app, so texts can use it with "fontFamily": "Inter" (also in labels). The font then travels with every scene that uses it. Using a Google font name in fontFamily adds it automatically too; this tool is for adding it ahead (e.g. to measure text). Needs the app open.',
        inputSchema: { name: z.string().describe('Font family name as on fonts.google.com, e.g. "Inter"') },
      },
      tool(async ({ name }) => text(await appCommand({ type: "add-font", name }))),
    );

    server.registerTool(
      "app_status",
      {
        description:
          "Which scene is open in the user's Kurviq app, whether it has unpushed changes, and every scene the app knows about with its sync status: synced, ahead (not pushed yet), behind (newer in Google Drive), diverged, conflict (needs get_conflict / resolve_conflict), local (not in Google Drive). The app syncs by itself (auto-sync); scenes marked \"auto-sync off\" are pushed only when the user decides. health checks that edits and pictures are answered right now (what the tab is busy with, if not): use it when calls time out.",
        annotations: { readOnlyHint: true },
      },
      tool(async () => {
        const state = await callJson("/api/app/state");
        if (!state.connected) {
          return text({ connected: false, message: "Kurviq is not open in a browser." });
        }
        const status = await appCommand({ type: "status" });
        const serverTabNote = state.serverTab ? { serverTab: true, note: SERVER_TAB_NOTE } : {};
        // the health check: a ping through the same queues as edits and pictures
        const started = Date.now();
        const answered = await Promise.race([
          appCommand({ type: "ping" }).then(
            () => true,
            (error) => (/Unknown command/.test(error.message) ? true : error.message),
          ),
          new Promise((resolve) => setTimeout(() => resolve(false), 8000)),
        ]);
        const ms = Date.now() - started;
        let health;
        if (answered === true) {
          health = `ok: edits and pictures are answered (${ms} ms)`;
        } else if (answered === false) {
          const working = status.busy?.length ? `; working on: ${status.busy.join(", ")}` : "";
          health = `BUSY: edits and pictures wait (no answer within 8 s)${working}. Edits sent now run when it is done (a stuck task is given up after ${status.queueWatchdog ?? "90 s"}); Background tabs may answer more slowly. Wait and retry the same requestId (never applied twice); edits are not lost. Keep working on other tasks. Only mention the tab to the user if retries still fail after about 2 minutes.`;
        } else {
          health = `error: ${answered}`;
        }
        return text({ connected: true, health, ...status, ...serverTabNote });
      }),
    );

    server.registerTool(
      "set_local_only",
      {
        description:
          "Make a scene local-only (kept only in the user's browser, never pushed to or pulled from Google Drive; a copy already in Google Drive stays there unchanged) or sync it with Google Drive again (localOnly=false: the app pushes it, or merges it with the Google Drive copy). Only when the user asks. Needs the app open.",
        inputSchema: { name: SCENE_NAME, localOnly: z.boolean() },
      },
      tool(async ({ name, localOnly }) => {
        if (!(await appConnected())) {
          throw new Error(`Local-only scenes live in the user's app (browser), which is not open. Ask the user to open ${APP_HINT}.`);
        }
        return text(await appCommand({ type: "local-only", name, on: localOnly }));
      }),
    );

    server.registerTool(
      "short_link",
      {
        description:
          "A scene's links to share: the long one (kurviq.com/s/<fileId>/<name>, always works) and its optional short link kurviq.com/pub/<shortName>. shortName gives the scene that short link (any free name, not necessarily the scene's: 3 to 40 lowercase letters, digits and hyphens; unique on Kurviq, first come first served; the scene's old short name is freed); null removes it; leave it out to just read the links. generalAccess changes who can open the links: \"reader\" = anyone with the link can view and present (public), \"writer\" = anyone can edit, \"restricted\" = only people it is shared with. Only make a scene public or change its short link when the user asks. Needs the app open and the scene synced (Google Drive, or Kurviq cloud: there the long link is kurviq.com/s/<sceneId>/<name>, a short link needs Can edit by being added (not through the link) and generalAccess the owner). presentLink starts presenting.",
        inputSchema: {
          name: SCENE_NAME,
          shortName: z
            .string()
            .regex(/^[a-z0-9-]{3,40}$/)
            .nullable()
            .optional()
            .describe("The short name to claim (kurviq.com/pub/<shortName>), null to remove it, omit to read"),
          generalAccess: z.enum(["restricted", "reader", "writer"]).optional().describe("Who can open the links (only when the user asks)"),
        },
      },
      tool(async ({ name, shortName, generalAccess }) => {
        if (!(await appConnected())) {
          throw new Error(`Links are made through the user's app (browser), which is not open. Ask the user to open ${APP_HINT}.`);
        }
        return text(await appCommand({ type: "short-link", name, shortName, access: generalAccess }));
      }),
    );

    if (MODE === "live") {
      server.registerTool(
        "save_open_scene",
        {
          description:
            "Push the scene open in the user's app to Google Drive right now, including the user's edits. Usually NOT needed: with auto-sync on (the default) the app pushes by itself about 10 s after the last edit and pulls Google Drive changes within about a minute. Use it only when the user asks to save/push now, or to give an untitled scene a name. If auto-sync is off for the scene, the user wants to decide when it goes to Google Drive: only push when they ask.",
          inputSchema: { name: SCENE_NAME.optional() },
        },
        tool(async ({ name }) => text(await appCommand({ type: "save", ...(name ? { name } : {}) }))),
      );
    }

    // ---------------------------------------------------------------------------
    // merge conflicts: the user's version and Drive's changed the same elements
    // ---------------------------------------------------------------------------

    const requireApp = async () => {
      if (!(await appConnected())) {
        throw new Error(`Conflicts live in the user's app (browser), which is not open. Ask the user to open ${APP_HINT}.`);
      }
    };

    /** a clashing element side by side, compact */
    const clashView = (clash) => {
      const side = (el) => (el ? compact([el])[0] : "deleted");
      return {
        id: clash.id,
        type: (clash.mine || clash.theirs || clash.base)?.type,
        label: (clash.mine || clash.theirs || clash.base)?.text,
        mineChanged: clash.mineChanged,
        driveChanged: clash.theirsChanged,
        base: clash.base ? compact([clash.base])[0] : "(unknown or not in base)",
        mine: side(clash.mine),
        drive: side(clash.theirs),
      };
    };

    server.registerTool(
      "get_conflict",
      {
        description: `Show a merge conflict of a scene (status "conflict" in app_status / ${CO_WORK.read}): elements that the user's local version AND Drive's version both changed differently since their common version. Everything else was merged automatically. Per clashing element you get base / mine (the user's local version) / drive, and which fields each side changed. view=true adds two images of the clashing area: the user's version and Drive's. Then settle it with resolve_conflict.`,
        inputSchema: {
          name: SCENE_NAME,
          view: z.boolean().optional().describe("Also return images of the clashing area: mine and Drive's version"),
          limit: z.number().optional().describe("Max clashes with full details (default 40); the rest are listed by id"),
        },
        annotations: { readOnlyHint: true },
      },
      tool(async ({ name, view, limit = 40 }) => {
        await requireApp();
        const info = await appCommand({ type: "conflict-info", name });
        const result = text({
          scene: info.scene,
          clashes: info.clashes.length,
          autoMerged: info.autoMerged,
          ...(info.baseKnown ? {} : { note: "The common base version is unknown, so every difference counts as a clash." }),
          details: info.clashes.slice(0, limit).map(clashView),
          ...(info.clashes.length > limit ? { moreIds: info.clashes.slice(limit).map((c) => c.id) } : {}),
          next: 'resolve_conflict(name, resolution: "merge", choices: {id: "mine" | "drive"}, otherwise: "mine" | "drive") keeps the auto-merged changes of both sides and decides each clashing element. Other resolutions: "mine" (overwrite Google Drive with the user\'s whole version), "drive" (discard the user\'s local changes), "both" (Google Drive\'s version, user\'s kept as a copy). Ask the user when the right choice is not obvious.',
        });
        if (view) {
          await appendConflictImages(result, info, name);
        }
        return result;
      }),
    );

    const SIDE = z.enum(["mine", "drive"]);
    const toSide = (choice) => (choice === "drive" ? "theirs" : choice);

    server.registerTool(
      "resolve_conflict",
      {
        description: `Resolve a merge conflict of a scene (see get_conflict) and push the result to Google Drive.
  - resolution "merge" (recommended): keeps every change that only one side made, and decides each clashing element: choices = {"<element id>": "mine" | "drive"}, otherwise = the side for all clashes not in choices. Every clash needs a decision. "mine" = the user's local version of that element, "drive" = the version in Google Drive; a side where the element is deleted removes it.
  - "mine": the user's whole local version overwrites Google Drive (Drive's other changes are lost).
  - "drive": take Drive's version, discard the user's local changes.
  - "both": take Drive's version and keep the user's version as a copy scene.
  Afterwards, fix details with ${CO_WORK.read} / ${CO_WORK.edit} if needed. Ask the user when it is unclear which version they want; never silently discard their work.`,
        inputSchema: {
          name: SCENE_NAME,
          resolution: z.enum(["merge", "mine", "drive", "both"]),
          choices: z.record(z.string(), SIDE).optional().describe('For "merge": element id -> "mine" | "drive"'),
          otherwise: SIDE.optional().describe('For "merge": side for clashes not listed in choices'),
        },
        annotations: { destructiveHint: true },
      },
      tool(async ({ name, resolution, choices, otherwise }) => {
        await requireApp();
        const result = await appCommand({
          type: "conflict-resolve",
          name,
          resolution: resolution === "drive" ? "theirs" : resolution,
          ...(choices ? { choices: Object.fromEntries(Object.entries(choices).map(([id, c]) => [id, toSide(c)])) } : {}),
          ...(otherwise ? { otherwise: toSide(otherwise) } : {}),
        });
        if (result.resolved === false) {
          return text({
            ...result,
            note: "Google Drive changed again meanwhile and the newest version clashes too. Call get_conflict again.",
          });
        }
        return text(result);
      }),
    );
  };

  /**
   * Store handed to the upstream tools: every create_view (and widget edit)
   * saves a checkpoint: mirror it into the open app so the user can watch the
   * agent draw. Fire-and-forget: never slows down or fails the drawing.
   */
  const previewingStore = {
    load: store.load,
    async save(id, data) {
      await store.save(id, data);
      if (MODE === "live" && livePreview) {
        appCommand({ type: "preview", elements: data.elements }).catch (() => {});
      }
    },
  };

  /** the skill doubles as the server's instructions (shown to agents by MCP clients) */
  const INSTRUCTIONS = skill.replace(/^---[\s\S]*?---\s*/, "");

  const server = new McpServer(
    { name, version: "1.0.0" },
    { instructions: INSTRUCTIONS },
  );
  /**
   * read_me: Kurviq's own element reference instead of excalidraw-mcp's cheat
   * sheet (that one is written for create_view in a chat: long streaming
   * examples, and advice that is wrong here, e.g. on text width). The workflow
   * is in the instructions, the format here: each fact in one place.
   */
  const READ_ME = {
    title: "Kurviq element reference",
    description:
      "Kurviq's reference for writing elements: format (shapes, labels, text boxes, fonts, arrows, images, icons), colors, edit_scene details, limits, formatted text, slides and create_view drafts. Call it once before your first edit or drawing.",
  };
  const plainRegister = server.registerTool.bind(server);
  /** every tool: refused before any work when the agent works on the server tab and the policy says no (./serverTabPolicy.mjs) */
  const registerTool = (name, config, handler) =>
    plainRegister(name, config, async (args, extra) => {
      const refusal = name === "read_me" || name === "send_feedback" || !(await onServerTab()) ? null : serverTabRefusal(name, args);
      return refusal ? { ...text(`Error: ${refusal}`), isError: true } : handler(args, extra);
    });
  server.registerTool = (name, config, handler) =>
    name === "read_me"
      ? registerTool(name, { ...config, ...READ_ME }, async () => ({ content: [{ type: "text", text: reference }] }))
      : registerTool(name, config, handler);
  registerUpstream(server, previewingStore);
  server.registerTool = registerTool;
  registerSceneTools(server);
  return server;
};
