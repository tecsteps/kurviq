// Shared scenes: kurviq.com/s/<fileId>/<slug>. The file id is the scene's
// Google Drive file (unique, and it stays when the scene is renamed), the
// slug only makes the link readable; nothing is stored here.
//
//   /s/<fileId>/<slug>     the app, with the scene's title for link previews
//                          (Slack, Teams, …)
//   /pub/<name>            the same for a short link (./pubLinks.ts)
//   /s/<driveFileId>/…     a Drive file imported into Kurviq cloud: 302 to the cloud
//                          scene's /s/<sceneId>/<name> for whoever may read it (anyone,
//                          if it is link-readable); the rest get the Drive page as before.
//                          A short link to such a file names the cloud scene instead
//   /api/public/<fileId>   a public scene's name, author and version (metadata
//                          only, never its content; not cached)
//   /api/public/<fileId>/version   its version alone (Drive's MD5)
//
// The scene's content never passes through Kurviq's servers: the viewer reads
// a scene shared "anyone with the link" from Drive in the browser (with
// Kurviq's browser API key), and any other with the visitor's own sign-in
// (scenes-plugin/src/online/drive.ts readSharedScene). The Worker only asks
// Drive for the name, uncached, so a link preview shows the scene's title.

import { BYLINE_PROPERTY, SCENE_MIME, cleanByline } from "../../scenes-plugin/src/online/driveNames";
import { pubNameFromPath } from "../../scenes-plugin/src/online/pubName";

import { cloudSceneOfDriveFile, importedSceneFor } from "./cloud";
import type { CloudEnv } from "./cloud";
import { googleUrls } from "./google";
import type { GoogleEnv } from "./google";
import { CLOUD_ID_RE, pubFile } from "./pubLinks";
import { PRIVATE_PUB } from "../../scenes-plugin/src/online/pubName";
import type { PubEnv } from "./pubLinks";

export type SharedEnv = GoogleEnv & {
  /** API key (Drive API only) for files shared "anyone with the link" */
  GOOGLE_API_KEY?: string;
};

const FILE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
const EXTENSION = ".excalidraw";

export type PublicMeta = { name: string; by: string; version: string | null };

/** a public scene's name, author (if they chose to be named) and version; null: not a public scene (or Drive didn't answer) */
export const publicMeta = async (fileId: string, env: SharedEnv): Promise<PublicMeta | null> => {
  if (!env.GOOGLE_API_KEY || !FILE_ID_RE.test(fileId)) {
    return null;
  }
  const res = await fetch(
    `${googleUrls(env).api}/files/${fileId}?fields=name,mimeType,md5Checksum,properties&supportsAllDrives=true&key=${env.GOOGLE_API_KEY}`,
  ).catch(() => null);
  const info: any = res?.ok ? await res.json().catch(() => null) : null;
  if (!info || !(info.mimeType === SCENE_MIME || String(info.name).endsWith(EXTENSION))) {
    return null;
  }
  return {
    name: String(info.name).replace(/\.excalidraw$/, ""),
    by: cleanByline(info.properties?.[BYLINE_PROPERTY]),
    version: typeof info.md5Checksum === "string" ? info.md5Checksum : null,
  };
};

const metaAnswer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

/** /api/public/<fileId>, /api/public/<fileId>/version: metadata only (null: not a request for it) */
export const handlePublicApi = (request: Request, env: SharedEnv): Promise<Response> | null => {
  const url = new URL(request.url);
  const match = /^\/api\/public\/([^/]+)(\/version)?$/.exec(url.pathname);
  if (!match) {
    return null;
  }
  if (!FILE_ID_RE.test(match[1]) || request.method !== "GET") {
    return Promise.resolve(new Response("Not found", { status: 404 }));
  }
  return publicMeta(match[1], env).then((meta) => {
    if (!meta) {
      return metaAnswer({ error: "Not a public scene" }, 404);
    }
    return metaAnswer(match[2] ? { version: meta.version } : meta);
  });
};

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => `&#${char.codePointAt(0)};`);

/**
 * The rewritten page goes out without the asset's validators: its title,
 * preload and short-link target depend on the scene, not only on the asset, so
 * a revalidation (304) must never bring back the browser's old copy.
 */
const uncached = (page: Response) => {
  const response = new Response(page.body, page);
  response.headers.set("Cache-Control", "no-cache");
  response.headers.delete("ETag");
  response.headers.delete("Last-Modified");
  return response;
};

/**
 * What a shared page names: a cloud scene (its own id, if link-readable; a
 * Drive file imported into one, if the person asking may read that, D19 and
 * the concept's "Old links keep working"), else a public Drive file. A cloud
 * scene the person can't open is never named, and a cloud id never asked of
 * Drive.
 */
const pageMeta = async (request: Request, env: SharedEnv & PubEnv, fileId: string, origin: string, pubName: string | null): Promise<(PublicMeta & { cloudId?: string; open?: boolean }) | null> => {
  const isCloud = CLOUD_ID_RE.test(fileId);
  // a cloud scene's own id (/s/<id>/…): only whether it is open to anyone with the link; a short link's: also whether this person may read it
  const cloud =
    isCloud && !pubName
      ? await cloudSceneOfDriveFile(env as CloudEnv, fileId, origin).then((scene) => scene && { ...scene, open: true })
      : await importedSceneFor(request, env as CloudEnv, fileId, origin);
  if (cloud) {
    return { name: cloud.name, by: "", version: null, cloudId: cloud.id, open: cloud.open };
  }
  return isCloud ? null : publicMeta(fileId, env);
};

/** an old Drive link /s/<driveFileId>/… of a scene imported into Kurviq cloud: to the cloud scene's link (the app opens it) */
const toCloudScene = (url: URL, sceneId: string, name: string) =>
  new Response(null, {
    status: 302,
    headers: { Location: `/s/${sceneId}/${encodeURIComponent(name)}${url.search}`, "Cache-Control": "no-store", Vary: "Cookie" },
  });

/** a short link that names nothing: the app page, kept out of search engines */
const missingPubPage = (page: Response) =>
  uncached(
    new HTMLRewriter()
      .on("head", { element: (el) => el.append(`<meta name="robots" content="noindex">`, { html: true }) })
      .transform(page),
  );

/** the app page, whole every time (no If-None-Match / If-Modified-Since): it is rewritten */
const wholeAppPage = (request: Request, url: URL, assets: Fetcher) => {
  const headers = new Headers(request.headers);
  headers.delete("If-None-Match");
  headers.delete("If-Modified-Since");
  return assets.fetch(new Request(new URL("/", url), { headers }));
};

/** the shared page's title and description: the scene's name and author if it is public */
const pageWords = (name: string, by: string) => {
  if (!name) {
    return { title: "A shared scene on Kurviq", description: "Shared with you on Kurviq. Sign in with Google to see it, if it was shared with you." };
  }
  const byline = by ? `By ${by}. ` : "";
  return { title: `${name} · Kurviq`, description: `${byline}A drawing made with Kurviq. Open it in your browser: no sign-up.` };
};

/**
 * /s/<fileId>/<slug> and the short link /pub/<name> (./pubLinks.ts): the app
 * page, titled after the scene (if it is public: onPublic is called then). A
 * short link's page names its file (meta kurviq-pub), so the app needs no
 * lookup of its own.
 */
export const handleSharedPage = async (
  request: Request,
  env: SharedEnv & PubEnv,
  assets: Fetcher,
  onPublic: () => void,
): Promise<Response | null> => {
  const url = new URL(request.url);
  const match = /^\/s\/([^/]+)(?:\/[^/]*)?\/?$/.exec(url.pathname);
  const pubName = pubNameFromPath(url.pathname);
  if ((!match && !pubName) || request.method !== "GET") {
    return null;
  }
  const page = await wholeAppPage(request, url, assets);
  const fileId = match ? match[1] : await pubFile(env, pubName!).catch(() => null);
  if (!fileId || !FILE_ID_RE.test(fileId) || !(page.headers.get("Content-Type") || "").includes("text/html")) {
    return pubName && !fileId ? missingPubPage(page) : page;
  }
  const meta = await pageMeta(request, env, fileId, url.origin, pubName);
  if (meta?.cloudId && !pubName && meta.cloudId !== fileId) {
    return toCloudScene(url, meta.cloudId, meta.name);
  }
  const cloud = meta?.cloudId ? { id: meta.cloudId } : null;
  if (meta && meta.open !== false) {
    onPublic();
  }
  const { title, description } = pageWords(meta?.name ?? "", meta?.by ?? "");
  const link = pubName ? `${url.origin}/pub/${pubName}` : `${url.origin}${url.pathname}`;
  const content = (value: string) => ({ element: (el: Element) => el.setAttribute("content", value) });
  // a short link of a cloud scene this person may not open names no scene (its id stays unknown to them): only that it
  // is private, so the app offers to sign in
  const publicName = `${pubName} ${cloud?.id ?? (CLOUD_ID_RE.test(fileId) ? PRIVATE_PUB : fileId)}`;
  const rewritten = new HTMLRewriter()
    .on("title", { element: (el) => el.setInnerContent(title) })
    .on('meta[property="og:title"], meta[name="twitter:title"]', content(title))
    .on('meta[name="description"], meta[property="og:description"], meta[name="twitter:description"]', content(description))
    .on('meta[property="og:url"]', content(link))
    .on('link[rel="canonical"]', { element: (el) => el.setAttribute("href", link) })
    .on("head", {
      element: (el) =>
        el.append(
          (pubName ? `<meta name="kurviq-pub" content="${escapeHtml(publicName)}">` : "") +
            (meta?.name ? "" : `<meta name="robots" content="noindex">`),
          { html: true },
        ),
    })
    .transform(page);
  return uncached(rewritten);
};
