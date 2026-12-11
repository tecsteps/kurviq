// Wraps the upstream excalidraw-app Vite config and injects the scenes plugin
// at build time; the excalidraw checkout itself stays untouched.
//
// Must be run with cwd = excalidraw/excalidraw-app (upstream config resolves
// its env dir relative to cwd), e.g.:
//   cd excalidraw/excalidraw-app && npx vite --config ../../scenes-plugin/vite.config.mts

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { VitePWA } from "vite-plugin-pwa";

import upstreamConfig from "../excalidraw/excalidraw-app/vite.config.mts";

import { APP_BUILD_INFO, kurviqBuild } from "../online/build-info.mjs";
import { thirdPartyNotices } from "../online/licenses.mjs";
import { loadEnv } from "../scripts/env.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(HERE, "..");
const EXCALIDRAW_ROOT = path.resolve(WORKSPACE, "excalidraw");
const PLUGIN_ENTRY = path.resolve(HERE, "src/index.tsx");
const ONLINE_DIR = path.resolve(WORKSPACE, "online");
/** a build against the fake Google of `wrangler dev` (npm run build:online:fake); the Worker's switch is the same "1" (online/dev-vars.mjs) */
const FAKE_GOOGLE = process.env.KURVIQ_FAKE_GOOGLE === "1";

const readEnv = () => loadEnv(WORKSPACE) as Record<string, string>;

type PatchStep = [string | RegExp, string, number?];

/**
 * Replaces anchors in an upstream source file. Each step says how often its
 * anchor occurs (default: once) and every occurrence is replaced; any other
 * count fails the build, so a change upstream is noticed instead of leaving
 * the code silently unpatched. `head` goes before the patched code (imports).
 */
/** a pattern that finds every match (matchAll needs the g flag) */
/**
 * The upstream files Kurviq patches: each check names its file (hits), and
 * a build fails if one of them was never patched (moved or renamed
 * upstream: the patch would silently not run).
 */
const expectedPatches = new Set<string>();
const donePatches = new Set<string>();
const hits = (file: string, suffix: string) => {
  expectedPatches.add(suffix);
  const hit = file.split("?")[0].endsWith(suffix);
  if (hit) {
    donePatches.add(suffix);
  }
  return hit;
};
const checkPatches = () => ({
  name: "excalidraw-scenes-check-patches",
  apply: "build" as const,
  buildEnd(error?: Error) {
    const missing = [...expectedPatches].filter((suffix) => !donePatches.has(suffix));
    if (!error && missing.length) {
      throw new Error(`[excalidraw-scenes] upstream files to patch were not found (moved upstream?): ${missing.join(", ")}. Update scenes-plugin/vite.config.mts.`);
    }
  },
});

const globalPattern = (pattern: RegExp) => new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);

const patchSource = (code: string, label: string, steps: PatchStep[], head = "") => {
  let next = code;
  for (const [from, to, count = 1] of steps) {
    const pattern = typeof from === "string" ? null : globalPattern(from);
    const found = pattern ? Array.from(next.matchAll(pattern)).length : next.split(from as string).length - 1;
    if (found !== count) {
      throw new Error(
        `[excalidraw-scenes] ${label} changed upstream (expected ${count}× ${String(from).slice(0, 80)}, found ${found}). Update scenes-plugin/vite.config.mts.`,
      );
    }
    next = pattern ? next.replace(pattern, to) : next.split(from as string).join(to);
  }
  return { code: head + next, map: null };
};

/**
 * Hooks the scenes UI into excalidraw-app/App.tsx using public <Excalidraw/>
 * extension points only:
 *  - `renderTopLeftUI` prop  -> <ScenesTopLeftUI/>
 *  - `renderTopRightUI` prop -> Slides / MCP buttons before the app's own
 *  - child <Sidebar/>         -> <ScenesSidebar/>
 * Fails loudly if upstream changes so the anchors no longer match.
 */
const injectScenesPlugin = () => ({
  name: "excalidraw-scenes-inject",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (!hits(id.replaceAll("\\", "/"), "/excalidraw-app/App.tsx")) {
      return null;
    }
    const fail = (what: string) => {
      throw new Error(
        `[excalidraw-scenes] could not inject into App.tsx: ${what}. ` +
          `Upstream probably changed: update scenes-plugin/vite.config.mts.`,
      );
    };
    if (/\brenderTopLeftUI=/.test(code)) {
      fail("App.tsx already uses renderTopLeftUI");
    }
    const topRight = /(\n\s*)renderTopRightUI=\{/; // NOSONAR S8786: build-time matching of trusted local configuration or upstream source
    if (!topRight.test(code)) {
      fail("anchor `renderTopRightUI={` not found");
    }
    // the end of the app's renderTopRightUI arrow function (the prop after it)
    const topRightEnd = /\}\}(\n\s*)onLinkOpen=\{/;
    if (!topRightEnd.test(code)) {
      fail("anchor `}}` + `onLinkOpen={` after renderTopRightUI not found");
    }
    const sidebar = /<AppSidebar\s*\/>/;
    if (!sidebar.test(code)) {
      fail("anchor `<AppSidebar />` not found");
    }
    // upstream copies the canvas another tab saved last into this tab when
    // it gets focus; with scenes, that is another scene's drawing (which
    // auto-sync would then push under this tab's scene name). Each tab keeps
    // its own scene; changes reach other tabs through the sync.
    const tabSync = "if (isBrowserStorageStateNewer(STORAGE_KEYS.VERSION_DATA_STATE)) {";
    if (!code.includes(tabSync)) {
      fail("anchor for the cross-tab canvas sync not found");
    }
    // following someone in a Kurviq cloud scene (clicking an avatar): the
    // app's userToFollow is Kurviq's while it follows someone, and the
    // "Following …" frame's close button stops that too
    const follow = "const userToFollow = useAtomValue(userToFollowAtom);";
    const unfollow = "onClose: () => collabAPI?.setUserToFollow(null),";
    if (!code.includes(follow) || !code.includes(unfollow)) {
      fail("anchors for the follow state (userToFollow) not found");
    }
    // the canvas the browser keeps for a reload: someone's live preview in a
    // cloud scene is not this tab's content (the room's version is kept)
    const localSave = "LocalData.save(elements, appState, files, () => {";
    if (!code.includes(localSave)) {
      fail("anchor for the browser's saved canvas (LocalData.save) not found");
    }
    return {
      code:
        `import { ScenesTopLeftUI, ScenesSidebar, scenesTopRight, useKurviqFollow, kurviqUnfollow, kurviqOwnElements } from ${JSON.stringify(
          PLUGIN_ENTRY,
        )};\n` +
        code
          .replace(
            topRight,
            "$1renderTopLeftUI={(isMobile) => <ScenesTopLeftUI isMobile={isMobile} />}$1renderTopRightUI={scenesTopRight(",
          )
          .replace(topRightEnd, "})}$1onLinkOpen={")
          .replace(sidebar, (match) => `${match}\n<ScenesSidebar />`)
          .replace(tabSync, "if (false /* excalidraw-scenes: tabs keep their own scene */) {")
          .replace(follow, "const userToFollow = useKurviqFollow(useAtomValue(userToFollowAtom));")
          .replace(unfollow, "onClose: () => { collabAPI?.setUserToFollow(null); kurviqUnfollow(); },")
          .replace(localSave, "LocalData.save(kurviqOwnElements(elements), appState, files, () => {"),
      map: null,
    };
  },
});

const TEXT_PADDING_ENTRY = path.resolve(HERE, "src/textPadding.tsx");

const FONTS_UI_ENTRY = path.resolve(HERE, "src/fontsUI.tsx");

/** "Add font…" at the bottom of Excalidraw's font picker (custom fonts: src/fonts.ts); no font size in the shape panel */
const customFonts = () => ({
  name: "excalidraw-scenes-custom-fonts",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    const file = id.replaceAll("\\", "/").split("?")[0];
    if (hits(file, "/packages/excalidraw/components/Actions.tsx")) {
      // no font size in the shape panel: the text editor's toolbar sets it per character (src/richText/toolbar.ts)
      const fontSize = 'renderAction("changeFontSize")';
      if (code.split(fontSize).length !== 3) throw new Error("[excalidraw-scenes] font size: Actions.tsx changed upstream. Update scenes-plugin/vite.config.mts.");
      return { code: code.replaceAll(fontSize, "null"), map: null };
    }
    if (!hits(file, "/packages/excalidraw/components/FontPicker/FontPickerList.tsx")) {
      return null;
    }
    const anchor = "        </ScrollableList>\n";
    if (code.split(anchor).length !== 2) {
      throw new Error("[excalidraw-scenes] custom fonts: FontPickerList.tsx changed upstream. Update scenes-plugin/vite.config.mts.");
    }
    const patched = code.replace(anchor, `${anchor}        <__KurviqAddFont />\n`);
    return {
      code: `import { AddFontButton as __KurviqAddFont } from ${JSON.stringify(FONTS_UI_ENTRY)};\n${patched}`,
      map: null,
    };
  },
});

const MOVE_UI_ENTRY = path.resolve(HERE, "src/browserMoveUI.tsx");

/** "Move browser scenes…" in the main menu, below Help (both builds; src/browserMoveUI.tsx) */
const moveScenesMenu = () => ({
  name: "excalidraw-scenes-move-menu",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (!hits(id.replaceAll("\\", "/").split("?")[0], "/excalidraw-app/components/AppMainMenu.tsx")) {
      return null;
    }
    const anchor = "<MainMenu.DefaultItems.Help />";
    if (code.split(anchor).length !== 2) {
      throw new Error("[excalidraw-scenes] move menu: AppMainMenu.tsx changed upstream. Update scenes-plugin/vite.config.mts.");
    }
    const imported = `import { MoveScenesMenuItem as __KurviqMoveScenes } from ${JSON.stringify(MOVE_UI_ENTRY)};\n`;
    return { code: imported + code.replace(anchor, anchor + "\n<__KurviqMoveScenes />"), map: null };
  },
});

/**
 * Text padding per shape (`customData.textPadding`, default 5px): Excalidraw
 * lays out a shape's text with a fixed BOUND_TEXT_PADDING. These patches make
 * the layout (wrap width, position, auto-grow, the text editor) read the
 * shape's own value, and add a slider below Opacity in the properties panel.
 */
const textPadding = () => ({
  name: "excalidraw-scenes-text-padding",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    const file = id.replaceAll("\\", "/").split("?")[0];
    const patch = (name: string, steps: PatchStep[]) => patchSource(code, `text padding: ${name}`, steps);
    const resize = /computeContainerDimensionForBoundText\(\s*([\w.]+),\s*container\.type,\s*\)/;
    if (hits(file, "/packages/element/src/textElement.ts")) {
      return patch("textElement.ts", [
        // the shape's padding (a function declaration: hoisted, so it may come before the imports)
        [
          /^/,
          "function __textPadding(container: any): number {\n  return typeof container?.customData?.textPadding === \"number\" ? container.customData.textPadding : BOUND_TEXT_PADDING;\n}\n",
        ],
        // the text position
        ["    : BOUND_TEXT_PADDING;\n  let offsetX = padding;", "    : __textPadding(container);\n  let offsetX = padding;"],
        // auto-grow
        [
          "  containerType: ExtractSetType<typeof VALID_CONTAINER_TYPES>,\n) => {\n  dimension = Math.ceil(dimension);\n  const padding = BOUND_TEXT_PADDING * 2;",
          "  containerType: ExtractSetType<typeof VALID_CONTAINER_TYPES>,\n  container?: any,\n) => {\n  dimension = Math.ceil(dimension);\n  const padding = __textPadding(container) * 2;",
        ],
        [resize, "computeContainerDimensionForBoundText($1, container.type, container)", 3],
        // the max text width (2×) and height (3×) of a shape: the only uses left, both with `container` in scope
        ["BOUND_TEXT_PADDING * 2", "__textPadding(container) * 2", 5],
        ["      : BOUND_TEXT_PADDING) *\n", "      : __textPadding(container)) *\n"],
      ]);
    }
    if (hits(file, "/packages/excalidraw/wysiwyg/textWysiwyg.tsx")) {
      return patch("textWysiwyg.tsx", [[resize, "computeContainerDimensionForBoundText($1, container.type, container)", 2]]);
    }
    if (hits(file, "/packages/excalidraw/components/Actions.tsx")) {
      const control = (indent: string) =>
        `${indent}<TextPaddingControl appState={appState} elementsMap={elementsMap as any} />`;
      return patch("Actions.tsx", [
        [
          '      {predicates.opacity && renderAction("changeOpacity")}\n\n      {predicates.layers',
          `      {predicates.opacity && renderAction("changeOpacity")}\n${control("      ")}\n\n      {predicates.layers`,
        ],
        [
          '              {predicates.opacity && renderAction("changeOpacity")}\n            </div>',
          `              {predicates.opacity && renderAction("changeOpacity")}\n${control("              ")}\n            </div>`,
        ],
        [/^/, `import { TextPaddingControl } from ${JSON.stringify(TEXT_PADDING_ENTRY)};\n`],
      ]);
    }
    return null;
  },
});

const RICH_LAYOUT_ENTRY = path.resolve(HERE, "src/richText/layout.ts");
const RICH_EDITOR_ENTRY = path.resolve(HERE, "src/richText/editor.ts");

/**
 * Formatted text (`customData.rich`, see src/richText): Excalidraw measures,
 * wraps and draws text as one font and size. These patches hand formatted
 * texts to src/richText/layout.ts instead (measuring and wrapping, the
 * canvas, SVG export), and give the text editor a contenteditable with a
 * formatting toolbar instead of its textarea (src/richText/editor.ts).
 */
const richText = () => ({
  name: "excalidraw-scenes-rich-text",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    const file = id.replaceAll("\\", "/").split("?")[0];
    const patch = (name: string, entry: string, imports: string[], steps: PatchStep[]) =>
      patchSource(
        code,
        `rich text: ${name}`,
        steps,
        imports.length ? `import { ${imports.join(", ")} } from ${JSON.stringify(entry)};\n` : "",
      );
    const MEASURE = ["richMeasure as __richMeasure", "richWrap as __richWrap"];

    if (hits(file, "/packages/element/src/renderElement.ts")) {
      return patch("renderElement.ts", RICH_LAYOUT_ENTRY, ["drawRich as __richDraw"], [
        [
          "      if (isTextElement(element)) {\n        const rtl = isRTL(element.text);",
          "      if (\n        isTextElement(element) &&\n        __richDraw(element as any, context, renderConfig.theme === THEME.DARK)\n      ) {\n        // formatted text: drawn by the scenes plugin\n      } else if (isTextElement(element)) {\n        const rtl = isRTL(element.text);",
        ],
      ]);
    }
    if (hits(file, "/packages/excalidraw/renderer/staticSvgScene.ts")) {
      return patch("staticSvgScene.ts", RICH_LAYOUT_ENTRY, ["svgRich as __richSvg"], [
        [
          '        for (let i = 0; i < lines.length; i++) {\n          const text = svgRoot.ownerDocument.createElementNS(SVG_NS, "text");',
          '        const __isRich = __richSvg(element as any, node, svgRoot.ownerDocument, renderConfig.theme === THEME.DARK);\n        for (let i = 0; !__isRich && i < lines.length; i++) {\n          const text = svgRoot.ownerDocument.createElementNS(SVG_NS, "text");',
        ],
      ]);
    }
    if (hits(file, "/packages/element/src/newElement.ts")) {
      return patch("newElement.ts", RICH_LAYOUT_ENTRY, MEASURE, [
        [
          "    if (measureText(text, font, textElement.lineHeight).width > maxWidth) {\n      const wrappedText = wrapText(text, font, maxWidth);",
          "    if (\n      (__richMeasure(textElement as any, text) ?? measureText(text, font, textElement.lineHeight)).width > maxWidth\n    ) {\n      const wrappedText = __richWrap(textElement as any, text, maxWidth) ?? wrapText(text, font, maxWidth);",
        ],
        [
          "    text = wrapText(\n      text,\n      getFontString(textElement),\n      container\n        ? getBoundTextMaxWidth(container, textElement)\n        : textElement.width,\n    );",
          "    const __maxWidth = container\n      ? getBoundTextMaxWidth(container, textElement)\n      : textElement.width;\n    text =\n      __richWrap(textElement as any, text, __maxWidth) ??\n      wrapText(text, getFontString(textElement), __maxWidth);",
        ],
        [
          "  let { width: nextWidth, height: nextHeight } = measureText(\n    nextText,",
          "  let { width: nextWidth, height: nextHeight } = __richMeasure(element as any, nextText) ?? measureText(\n    nextText,",
        ],
        // the size before the change: the element's own
        [
          "    const prevMetrics = measureText(\n      element.text,",
          "    const prevMetrics = (element.customData?.rich ? { width: element.width, height: element.height } : null) ?? measureText(\n      element.text,",
        ],
      ]);
    }
    if (hits(file, "/packages/element/src/textElement.ts")) {
      return patch("textElement.ts", RICH_LAYOUT_ENTRY, MEASURE, [
        [
          "    boundTextUpdates.text = wrapText(\n      textElement.originalText,",
          "    boundTextUpdates.text = __richWrap(textElement as any, textElement.originalText, maxWidth) ?? wrapText(\n      textElement.originalText,",
        ],
        [
          "  const metrics = measureText(\n    boundTextUpdates.text,",
          "  const metrics = __richMeasure(textElement as any, boundTextUpdates.text) ?? measureText(\n    boundTextUpdates.text,",
        ],
        [
          "        text = wrapText(\n          textElement.originalText,",
          "        text = __richWrap(textElement as any, textElement.originalText, maxWidth) ?? wrapText(\n          textElement.originalText,",
        ],
        [
          "      const metrics = measureText(\n        text,\n        getFontString(textElement),",
          "      const metrics = __richMeasure(textElement as any, text) ?? measureText(\n        text,\n        getFontString(textElement),",
        ],
      ]);
    }
    if (hits(file, "/packages/element/src/resizeElements.ts")) {
      return patch("resizeElements.ts", RICH_LAYOUT_ENTRY, MEASURE, [
        [
          "    const text = wrapText(\n      element.originalText,\n      getFontString(element),\n      Math.abs(newWidth),\n    );\n    const metrics = measureText(\n      text,",
          "    const text = __richWrap(element as any, element.originalText, Math.abs(newWidth)) ?? wrapText(\n      element.originalText,\n      getFontString(element),\n      Math.abs(newWidth),\n    );\n    const metrics = __richMeasure(element as any, text) ?? measureText(\n      text,",
        ],
      ]);
    }
    if (hits(file, "/packages/excalidraw/actions/actionTextAutoResize.ts")) {
      return patch("actionTextAutoResize.ts", RICH_LAYOUT_ENTRY, MEASURE, [
        [
          "    const metrics = measureText(\n      target.originalText,",
          "    const metrics = __richMeasure(target as any, target.originalText) ?? measureText(\n      target.originalText,",
        ],
      ]);
    }
    if (hits(file, "/packages/element/src/stickyNote.ts")) {
      return patch("stickyNote.ts", RICH_LAYOUT_ENTRY, ["richFit as __richFit"], [
        [
          "    const text = wrapText(originalText, font, maxWidth);\n    return { text, fontSize, ...measureText(text, font, lineHeight) };",
          "    const __rich = __richFit(textElement as any, originalText, maxWidth, fontSize);\n    if (__rich) {\n      return { fontSize, ...__rich };\n    }\n    const text = wrapText(originalText, font, maxWidth);\n    return { text, fontSize, ...measureText(text, font, lineHeight) };",
        ],
      ]);
    }
    // duplicating `1. foo` gives `2. foo`: not for formatted text, whose
    // numbers come from its list (the copy is copied as it is)
    if (hits(file, "/packages/element/src/listMarker.ts")) {
      return patch("listMarker.ts", RICH_LAYOUT_ENTRY, [], [
        [
          "    const marker = text && getListItemMarker(text.originalText);",
          "    const marker =\n      text && !(text as any).customData?.rich && getListItemMarker(text.originalText);",
        ],
      ]);
    }
    if (hits(file, "/packages/excalidraw/wysiwyg/textWysiwyg.tsx")) {
      return patch("textWysiwyg.tsx", RICH_EDITOR_ENTRY, ["createRichEditable as __createRichEditable"], [
        [
          '  const editable = ownerDocument.createElement("textarea");',
          "  const editable = __createRichEditable(\n    ownerDocument,\n    element,\n    app,\n    getViewportCoords,\n  ) as unknown as HTMLTextAreaElement;",
        ],
        // a click into the text puts the caret where the browser lays it out
        [
          "  const getCaretIndexFromInitialSceneCoords = () => {",
          "  (editable as any).__initialPoint =\n    initialCaretSceneCoords && !initialSelection\n      ? getViewportCoords(initialCaretSceneCoords.x, initialCaretSceneCoords.y)\n      : null;\n  const getCaretIndexFromInitialSceneCoords = () => {",
        ],
        [
          "      if (target instanceof ownerWindow.HTMLTextAreaElement) {",
          '      if (\n        target instanceof ownerWindow.HTMLElement &&\n        target.closest(".excalidraw-wysiwyg")\n      ) {',
        ],
      ]);
    }
    if (hits(file, "/packages/excalidraw/components/App.wheel.ts")) {
      return patch("App.wheel.ts", RICH_EDITOR_ENTRY, [], [
        [
          "      event.target instanceof ownerWindow.HTMLTextAreaElement ||",
          '      event.target instanceof ownerWindow.HTMLTextAreaElement ||\n      (event.target instanceof ownerWindow.HTMLElement &&\n        !!event.target.closest(".excalidraw-wysiwyg")) ||',
        ],
      ]);
    }
    return null;
  },
});

/**
 * Scene URLs (`/<scene name>`): serve the app for any page path, so the dev
 * server doesn't 404 on names containing dots etc.
 */
const sceneUrls = () => ({
  name: "excalidraw-scenes-urls",
  configureServer(server: any) {
    server.middlewares.use((req: any, _res: any, next: () => void) => {
      const [pathname, query] = (req.url || "/").split("?");
      if (
        req.method === "GET" &&
        req.headers.accept?.includes("text/html") &&
        /^\/[^/]+$/.test(pathname) &&
        !/\.html?$/.test(pathname)
      ) {
        const search = query ? `?${query}` : "";
        req.url = `/${search}`;
      }
      next();
    });
  },
});

/**
 * Kurviq (SCENES_TARGET=online): the same app as a public website. Excalidraw
 * services that would send drawings elsewhere are switched off (live
 * collaboration, analytics), the page carries Kurviq's name and icon, and the
 * service worker leaves the Worker's routes (/auth, /mcp, /live) alone.
 */
const SITE = "https://kurviq.com";
const KURVIQ_TITLE = "Kurviq: free whiteboard with live collaboration and AI agents";
const KURVIQ_DESCRIPTION =
  "Kurviq is a free online whiteboard built on Excalidraw: hand-drawn diagrams, scenes, slides and formatted text. No account: your drawings stay in your browser. Optionally sign in to keep them in Kurviq cloud, work on them together live, share them with anyone, and let AI agents draw with you via MCP.";

const KURVIQ_META = `<!-- Primary Meta Tags -->
    <meta name="title" content="${KURVIQ_TITLE}" />
    <meta name="description" content="${KURVIQ_DESCRIPTION}" />
    <meta name="robots" content="index, follow, max-image-preview:large" />
    <meta name="application-name" content="Kurviq" />
    <meta name="apple-mobile-web-app-title" content="Kurviq" />
    <link rel="canonical" href="${SITE}/" />
    <meta property="og:site_name" content="Kurviq" />
    <meta property="og:type" content="website" />
    <meta property="og:locale" content="en_US" />
    <meta property="og:url" content="${SITE}/" />
    <meta property="og:title" content="${KURVIQ_TITLE}" />
    <meta property="og:description" content="${KURVIQ_DESCRIPTION}" />
    <meta property="og:image" content="${SITE}/og-image.png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="Kurviq: hand-drawn diagrams and slides in Kurviq cloud, live together, AI agents draw with you" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${KURVIQ_TITLE}" />
    <meta name="twitter:description" content="${KURVIQ_DESCRIPTION}" />
    <meta name="twitter:image" content="${SITE}/og-image.png" />
    <link rel="alternate" type="text/plain" title="Kurviq for AI agents" href="/llms.txt" />
    <script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@type": "WebApplication",
      name: "Kurviq",
      url: `${SITE}/`,
      description: KURVIQ_DESCRIPTION,
      applicationCategory: "DesignApplication",
      operatingSystem: "Any (web browser)",
      browserRequirements: "Requires JavaScript",
      isAccessibleForFree: true,
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      image: `${SITE}/og-image.png`,
      featureList: [
        "Hand-drawn diagrams and sketches (Excalidraw)",
        "Named scenes with their own URLs",
        "Slides and presentations with templates and PDF export",
        "Formatted text: bold, lists, checklists, links",
        "Kurviq cloud (servers in Germany): live collaboration, comments, sharing with people or by link",
        "AI agents draw and edit with you (remote MCP server)",
        "Local scenes without an account; works offline",
      ],
      sameAs: ["https://github.com/tecsteps/kurviq"],
    })}</script>`;

const KURVIQ_ICONS = `<link rel="icon" href="/favicon.ico" sizes="48x48" />
    <link rel="icon" type="image/svg+xml" href="/kurviq.svg" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />`;

/**
 * What search engines (and visitors without JavaScript) see; the app replaces
 * it as soon as it starts. Invisible meanwhile (else it flashes on every
 * load): shown at once without JavaScript, and after a few seconds if the app
 * doesn't start.
 */
const KURVIQ_STATIC = `<style>.kq-static{opacity:0;animation:kq-static-show .3s 4s forwards}@keyframes kq-static-show{to{opacity:1}}</style>
    <noscript><style>.kq-static{opacity:1;animation:none}</style></noscript>
    <div id="root"><main class="kq-static" style="max-width:40rem;margin:12vh auto;padding:0 1.5rem;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#555;line-height:1.55">
      <h1 style="color:#1f1d3a;font-size:2rem;margin:0 0 .5rem">Kurviq: hand-drawn diagrams, live together in Kurviq cloud</h1>
      <p>Kurviq is a free online whiteboard built on <a href="https://github.com/excalidraw/excalidraw">Excalidraw</a>. Sketch diagrams with a hand-drawn look, organise them as named scenes, present them as slides and write formatted text. No account needed: your drawings stay in your browser. <a href="/about">About Kurviq</a> · <a href="/features">All features</a>.</p>
      <h2 style="font-size:1.1rem;color:#1f1d3a">Kurviq cloud: work together, share with anyone</h2>
      <p>Sign in with Google to keep your scenes in Kurviq cloud, on Kurviq&#39;s own servers in Germany, on all your devices. Draw together live with named cursors, comment in threads, and share a scene with people (view, comment or edit) or by link. Import your scenes from Google Drive and keep an optional backup there.</p>
      <h2 style="font-size:1.1rem;color:#1f1d3a">AI agents draw with you</h2>
      <p>Connect Claude, Codex, Cursor or any MCP client to Kurviq and it reads, draws and edits your scenes while you work. Agents: see <a href="/llms.txt">llms.txt</a>.</p>
      <p><a href="https://github.com/tecsteps/kurviq">Open source (MIT)</a> · unofficial, not affiliated with Excalidraw · <a href="/third-party-licenses.txt">licenses</a> · <a href="/imprint">imprint</a> · <a href="/privacy">privacy</a> · <a href="/terms">terms</a></p>
    </main></div>`;

const ABOUT_TITLE = "Free online whiteboard with slides, live collaboration and AI agents";
const ABOUT_DESCRIPTION =
  "Kurviq is a free online whiteboard built on Excalidraw: hand-drawn diagrams as named scenes, slides with a presenter view, formatted text, live collaboration and sharing in Kurviq cloud, and AI agents (Claude, Codex, Cursor) that draw with you via MCP. No account needed.";
/** questions on the about page (online/pages/about.html), also as FAQ structured data */
const ABOUT_FAQ: [string, string][] = [
  ["Is Kurviq free?", "Yes. No subscription, no ads; local scenes need no account."],
  ["Where are my drawings stored?", "In your browser. If you sign in with Google, in Kurviq cloud: on Kurviq's own server in Germany (images in Cloudflare's EU storage), so you can open them on any device and share them. You can download all your scenes as .excalidraw files at any time."],
  ["Do I need an account?", "No. Sign in with Google only if you want sync across devices, sharing or live collaboration."],
  ["Can I open my Excalidraw files?", "Yes. Kurviq reads and writes the normal .excalidraw format, so your drawings also open in Excalidraw."],
  ["Which AI agents work with Kurviq?", "Any client that speaks MCP (Model Context Protocol), for example Claude Code, Claude, Codex and Cursor."],
  ["Is Kurviq made by the Excalidraw team?", "No. Kurviq is an unofficial extension of Excalidraw by Fabian Wesner, not affiliated with Excalidraw."],
];
const ABOUT_HEAD = `<meta name="description" content="${ABOUT_DESCRIPTION}" />
<link rel="canonical" href="${SITE}/about" />
<meta property="og:site_name" content="Kurviq" />
<meta property="og:type" content="website" />
<meta property="og:url" content="${SITE}/about" />
<meta property="og:title" content="Kurviq: ${ABOUT_TITLE}" />
<meta property="og:description" content="${ABOUT_DESCRIPTION}" />
<meta property="og:image" content="${SITE}/og-image.png" />
<meta name="twitter:card" content="summary_large_image" />
<script type="application/ld+json">${JSON.stringify({
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: ABOUT_FAQ.map(([name, text]) => ({ "@type": "Question", name, acceptedAnswer: { "@type": "Answer", text } })),
})}</script>
`;
/** the plain pages (online/pages/<page>.html in _layout.html); only those with a head are indexed */
const KURVIQ_PAGES: { page: string; title: string; head?: string }[] = [
  { page: "about", title: ABOUT_TITLE, head: ABOUT_HEAD },
  { page: "imprint", title: "Imprint / Impressum" },
  { page: "privacy", title: "Privacy / Datenschutz" },
  { page: "terms", title: "Terms of Use / Nutzungsbedingungen" },
  { page: "contact", title: "Contact / Kontakt" },
];

/** branded files written over upstream's (Excalidraw-branded) ones in the build */
const KURVIQ_FILES: Record<string, string> = {
  "favicon.ico": "favicon.ico",
  "favicon-16x16.png": "icon-16.png",
  "favicon-32x32.png": "icon-32.png",
  "apple-touch-icon.png": "icon-180.png",
  "android-chrome-192x192.png": "icon-192.png",
  "android-chrome-512x512.png": "icon-512.png",
  "maskable_icon_x192.png": "icon-maskable-512.png",
  "maskable_icon_x512.png": "icon-maskable-512.png",
  "og-image.png": "og-image.png",
  "kurviq.svg": "kurviq.svg",
};
/**
 * Upstream's build loads fonts from Excalidraw's CDN and warms up Google
 * Fonts: Kurviq serves its fonts itself, so visitors' browsers talk to
 * kurviq.com only (and to Google once they sign in).
 */
const EXCALIDRAW_CDN = "https://excalidraw.nyc3.cdn.digitaloceanspaces.com/oss/";
const selfHosted = (text: string) =>
  text
    .split(EXCALIDRAW_CDN)
    .join("/")
    .replace(/<link rel="preconnect" href="https:\/\/fonts\.(googleapis|gstatic)\.com"[^>]*\/?>\s*/g, "");

/** upstream files that only make sense on excalidraw.com */
const UPSTREAM_ONLY = ["og-image-3.png", "favicon.svg", "screenshots"];

/** favicon.ico = PNG images in an ICO container */
const buildIco = (pngs: Buffer[]) => {
  const header = Buffer.alloc(6 + pngs.length * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  let offset = header.length;
  pngs.forEach((png, i) => {
    const size = png.readUInt32BE(16); // PNG IHDR width
    const entry = 6 + i * 16;
    header.writeUInt8(size >= 256 ? 0 : size, entry);
    header.writeUInt8(size >= 256 ? 0 : size, entry + 1);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...pngs]);
};

/** runs after upstream's plugins have written their CDN links into index.html */
const kurviqSelfHosted = () => ({
  name: "kurviq-self-hosted",
  transformIndexHtml: { order: "post" as const, handler: (html: string) => selfHosted(html) },
});

const kurviqOnline = () => ({
  name: "kurviq-online",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    const file = id.replaceAll("\\", "/").split("?")[0];
    const patch = (name: string, steps: PatchStep[]) => patchSource(code, `kurviq: ${name}`, steps);
    if (hits(file, "/excalidraw-app/App.tsx")) {
      return patch("App.tsx", [
        // live collaboration and shareable links run on excalidraw.com's servers
        ["const isCollabDisabled = isRunningInIframe();", "const isCollabDisabled = true; // Kurviq: no live collaboration"],
        ["              onExportToBackend,\n", "              onExportToBackend: undefined,\n"],
        // Excalidraw+ promotions
        ["              renderCustomUI: excalidrawAPI\n", "              renderCustomUI: false\n"],
        [": [ExcalidrawPlusCommand, ExcalidrawPlusAppCommand]),", ": []),"],
        // no scenes from links: #url= (any website's JSON), #json= and ?id=
        // (excalidraw.com's backend) would load foreign content into the
        // editor; Kurviq's own links are /s/<fileId>/<name> (read-only viewer)
        ['const id = searchParams.get("id");', "const id = null as string | null;"],
        [
          "const jsonBackendMatch = window.location.hash.match(\n    /^#json=([a-zA-Z0-9_-]+),([a-zA-Z0-9_-]+)$/,\n  );",
          "const jsonBackendMatch = null as RegExpMatchArray | null;",
        ],
        ["const externalUrlMatch = window.location.hash.match(/^#url=(.*)$/);", "const externalUrlMatch = null as RegExpMatchArray | null;"],
      ]);
    }
    if (hits(file, "/excalidraw-app/components/AppWelcomeScreen.tsx")) {
      return patch("AppWelcomeScreen.tsx", [
        ["<WelcomeScreen.Center.Logo />", '<WelcomeScreen.Center.Logo><KurviqLogo /></WelcomeScreen.Center.Logo>'],
        ["{!isExcalidrawPlusSignedUser && (", "{false && ("],
        ["<WelcomeScreen.Center.MenuItemHelp />", "<WelcomeScreen.Center.MenuItemHelp />\n          <WelcomeConnectDrive />"],
        // Kurviq's own words instead of upstream's storage warning
        ["{headingContent}", "<WelcomeHeading />"],
        [/^/, `import { KurviqLogo, WelcomeConnectDrive, WelcomeHeading } from ${JSON.stringify(path.resolve(HERE, "src/online/ui.tsx"))};\n`],
      ]);
    }
    // bottom right: Kurviq's legal links instead of the shield, whose tooltip
    // is about excalidraw.com's end-to-end encrypted collaboration
    if (hits(file, "/excalidraw-app/components/AppFooter.tsx")) {
      return patch("AppFooter.tsx", [
        ["{!isExcalidrawPlusSignedUser && <EncryptedIcon />}", "<KurviqLegalLinks />"],
        [/^/, `import { KurviqLegalLinks } from ${JSON.stringify(path.resolve(HERE, "src/online/ui.tsx"))};\n`],
      ]);
    }
    if (hits(file, "/excalidraw-app/components/AppMainMenu.tsx")) {
      return patch("AppMainMenu.tsx", [
        [/<MainMenu\.ItemLink\s+icon=\{ExcalLogo\}[\s\S]*?<\/MainMenu\.ItemLink>/, ""],
        [/<MainMenu\.ItemLink\s+icon=\{loginIcon\}[\s\S]*?<\/MainMenu\.ItemLink>/, ""],
        // Excalidraw's and Kurviq's GitHub, posts about Kurviq (not Excalidraw's X / Discord)
        ["<MainMenu.DefaultItems.Socials />", "<KurviqSocials />"],
        [/^/, `import { KurviqSocials } from ${JSON.stringify(path.resolve(HERE, "src/online/ui.tsx"))};\n`],
      ]);
    }
    return null;
  },
  transformIndexHtml: {
    order: "pre" as const,
    handler(html: string) {
      const meta = /<!-- Primary Meta Tags -->[\s\S]*?<link rel="canonical"[^>]*\/>/;
      const analytics = /<!-- 100% privacy friendly analytics -->\s*<script>[\s\S]*?<\/script>/;
      const icons = /<link rel="apple-touch-icon"[^>]*\/>\s*<link rel="icon"[^>]*\/>\s*<link rel="icon"[^>]*\/>/;
      for (const [what, re] of [["meta tags", meta], ["analytics", analytics], ["icons", icons]] as const) {
        if (!re.test(html)) {
          throw new Error(`[excalidraw-scenes] kurviq: ${what} not found in index.html: update scenes-plugin/vite.config.mts`);
        }
      }
      if (!html.includes('<div id="root"></div>')) {
        throw new Error("[excalidraw-scenes] kurviq: #root not found in index.html: update scenes-plugin/vite.config.mts");
      }
      return html
        .replace(/<title>[^<]*<\/title>/, `<title>${KURVIQ_TITLE}</title>`)
        .replace(meta, KURVIQ_META)
        .replace(analytics, "")
        .replace(icons, KURVIQ_ICONS)
        .replace('<h1 class="visually-hidden">Excalidraw</h1>', '<h1 class="visually-hidden">Kurviq</h1>')
        .replace('<div id="root"></div>', KURVIQ_STATIC);
    },
  },
  generateBundle(this: any) {
    // MIT / OFL notices of everything in the bundle (minified code has no comments left)
    this.emitFile({
      type: "asset",
      fileName: "third-party-licenses.txt",
      source: thirdPartyNotices({
        title: "Kurviq app (kurviq.com): third-party licenses",
        // the icon sets served at /icons (copyIcons) with them
        files: [...this.getModuleIds(), ...ICON_SETS.map(({ from }) => path.join(ONLINE_DIR, "node_modules", from, "x.svg"))],
        fonts: true,
      }),
    });
    // plain pages around the app: the about page for search engines, imprint, privacy notice, terms, contact
    const layout = readFileSync(path.join(ONLINE_DIR, "pages/_layout.html"), "utf8");
    for (const { page, title, head } of KURVIQ_PAGES) {
      this.emitFile({
        type: "asset",
        fileName: `${page}.html`,
        source: layout
          .replace("{{lang}}", "en")
          .replace("{{title}}", title)
          .replace("{{robots}}", head ? "index, follow, max-image-preview:large" : "noindex, follow")
          .replace("{{head}}", head ?? "")
          .replace("{{content}}", readFileSync(path.join(ONLINE_DIR, `pages/${page}.html`), "utf8")),
      });
    }
    // public scenes (kurviq.com/<name>, see src/router.ts)
    for (const file of readdirSync(path.join(ONLINE_DIR, "scenes"))) {
      this.emitFile({ type: "asset", fileName: `scenes/${file}`, source: readFileSync(path.join(ONLINE_DIR, "scenes", file)) });
    }
    this.emitFile({ type: "asset", fileName: "robots.txt", source: `User-agent: *\nAllow: /\nDisallow: /auth/\nDisallow: /mcp/\nDisallow: /live/\n\nSitemap: ${SITE}/sitemap.xml\n` });
    this.emitFile({
      type: "asset",
      fileName: "sitemap.xml",
      // only canonical, indexable pages (/features is the app showing a deck: its canonical is /)
      source: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${SITE}/</loc><lastmod>${new Date().toISOString().slice(0, 10)}</lastmod><changefreq>weekly</changefreq><priority>1.0</priority></url>\n  <url><loc>${SITE}/about</loc><lastmod>${new Date().toISOString().slice(0, 10)}</lastmod><changefreq>monthly</changefreq><priority>0.9</priority></url>\n</urlset>\n`,
    });
  },
  // after upstream's public files were copied: Kurviq's icons and images instead
  closeBundle() {
    const out = path.join(ONLINE_DIR, "dist/app");
    if (!existsSync(out)) {
      return;
    }
    // what this app was built for: online/check-deploy.mjs refuses to publish a fake-Google build
    writeFileSync(APP_BUILD_INFO, `${JSON.stringify({ fakeGoogle: FAKE_GOOGLE, build: kurviqBuild() })}\n`);
    const brand = (file: string) => readFileSync(path.join(ONLINE_DIR, "brand", file));
    for (const [target, source] of Object.entries(KURVIQ_FILES)) {
      writeFileSync(
        path.join(out, target),
        target === "favicon.ico" ? buildIco(["icon-16.png", "icon-32.png", "icon-48.png"].map(brand)) : brand(source),
      );
    }
    for (const file of UPSTREAM_ONLY) {
      rmSync(path.join(out, file), { recursive: true, force: true });
    }
    // the UI font: upstream loads it from its CDN; the page preloads it from
    // /fonts/Assistant/ and fonts.css asks for it next to itself in /assets/
    const assistant = path.join(HERE, "../excalidraw/packages/excalidraw/fonts/Assistant");
    mkdirSync(path.join(out, "fonts/Assistant"), { recursive: true });
    for (const file of readdirSync(assistant).filter((name) => name.endsWith(".woff2"))) {
      copyFileSync(path.join(assistant, file), path.join(out, "fonts/Assistant", file));
      copyFileSync(path.join(assistant, file), path.join(out, "assets", file));
    }
    // stylesheets (hashed file names, so the service worker's cache stays valid)
    for (const file of readdirSync(path.join(out, "assets"))) {
      if (file.endsWith(".css")) {
        const full = path.join(out, "assets", file);
        const css = readFileSync(full, "utf8");
        if (css.includes(EXCALIDRAW_CDN)) {
          writeFileSync(full, selfHosted(css));
        }
      }
    }
    copyIcons(out);
    // security headers for every page and asset (Cloudflare applies _headers
    // to what the Worker serves from ASSETS and to the assets it serves itself).
    // Excalidraw's font subsetting (SVG / PDF export) runs in a worker whose
    // Emscripten code builds functions with new Function: only that worker gets
    // 'unsafe-eval' (a thread of its own, it only ever sees font files); the
    // page keeps its strict policy
    writeFileSync(path.join(out, "_headers"), securityHeaders(readFileSync(path.join(out, "index.html"), "utf8")));
  },
});

/**
 * The MCP's scenes tools (scenes-mcp/*.mjs) in the page, for browser agents
 * (src/webmcp): the Node built-ins they import become small browser shims
 * (src/webmcp/shims), and the agent reference (scenes-mcp/skill/…/*.md) is
 * read as text, like the Worker build does.
 */
const NODE_SHIMS: Record<string, string> = {
  "node:buffer": "buffer.ts",
  "node:crypto": "crypto.ts",
  "node:dns/promises": "dns.ts",
  "node:fs/promises": "fs.ts",
  "node:path": "path.ts",
};
const scenesMcpInPage = () => ({
  name: "excalidraw-scenes-mcp-in-page",
  enforce: "pre" as const,
  resolveId(source: string, importer?: string) {
    const shim = NODE_SHIMS[source];
    if (!shim || !importer?.replaceAll("\\", "/").includes("/scenes-mcp/")) {
      return null;
    }
    return path.join(HERE, "src/webmcp/shims", shim);
  },
  transform(code: string, id: string) {
    const file = id.replaceAll("\\", "/").split("?")[0];
    return file.includes("/scenes-mcp/skill/") && file.endsWith(".md") ? `export default ${JSON.stringify(code)};` : undefined;
  },
});

/**
 * WebMCP's origin trial (Chrome): with KURVIQ_WEBMCP_TRIAL_TOKEN (.env or a
 * GitHub secret, never in the repository) the app page carries the token, so
 * Chrome offers document.modelContext without a flag and src/webmcp
 * registers the scene tools. Without it nothing changes.
 */
const webMcpTrial = (token: string) => ({
  name: "excalidraw-scenes-webmcp-trial",
  transformIndexHtml: {
    order: "post" as const,
    handler: (html: string) => {
      if (!/^[\w+/=]+$/.test(token)) {
        throw new Error("[excalidraw-scenes] KURVIQ_WEBMCP_TRIAL_TOKEN is not an origin trial token");
      }
      return html.replace("</head>", `  <meta http-equiv="origin-trial" content="${token}" />\n</head>`);
    },
  },
});

/**
 * The canvas the browser keeps for a reload (LocalData) is written only as
 * this tab's own content, together with which tab wrote it (a tab that opened
 * with another open tab's unsent work doesn't write it before its live
 * session sorted that out: src/online/cloudLive.ts copyWrite).
 */
const liveCopy = () => ({
  name: "excalidraw-scenes-live-copy",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (!hits(id.replaceAll("\\", "/").split("?")[0], "/excalidraw-app/data/LocalData.ts")) {
      return null;
    }
    const head = `import { kurviqCopyWrite as __kurviqCopyWrite } from ${JSON.stringify(PLUGIN_ENTRY)};\n`;
    return patchSource(code, "browser copy: LocalData.ts", [["saveDataStateToLocalStorage(elements, appState);", "if (__kurviqCopyWrite(appState)) saveDataStateToLocalStorage(elements, appState);"]], head);
  },
});

const COMMENTS_UI_ENTRY = path.resolve(HERE, "src/comments/ui.tsx");

/** "Add comment" in Excalidraw's toolbar, after the sticky note (src/comments/ui.tsx CommentToolButton) */
const commentTool = () => ({
  name: "excalidraw-scenes-comment-tool",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (!hits(id.replaceAll("\\", "/").split("?")[0], "/packages/excalidraw/components/Toolbar.tsx")) {
      return null;
    }
    const head = `import { CommentToolButton as __KurviqCommentTool } from ${JSON.stringify(COMMENTS_UI_ENTRY)};\n`;
    return patchSource(code, "comment tool: Toolbar.tsx", [["<StickyNoteToolButton {...toolProps} />", "<StickyNoteToolButton {...toolProps} />\n<__KurviqCommentTool />"]], head);
  },
});

/** the icon sets agents name ("lucide:<name>", "simple-icons:<slug>", scenes-mcp/media.mjs), from online/node_modules */
const ICON_SETS = [
  { set: "lucide", from: "lucide-static/icons", extra: ["lucide-static/tags.json"] },
  { set: "simple-icons", from: "simple-icons/icons", extra: [] as string[] },
];

/**
 * The icons agents put in scenes, served by kurviq.com itself at
 * /icons/<set>/<name>.svg (lucide's tags too, for suggestions): the page's
 * tools (WebMCP) fetch them from here, as the CSP allows, instead of from a
 * CDN. The versions are the ones in online/package-lock.json (checked by its
 * integrity hashes when installed), nothing is fetched from a third party at
 * run time. Not precached (globIgnores).
 */
const copyIcons = (out: string) => {
  for (const { set, from, extra } of ICON_SETS) {
    const source = path.join(ONLINE_DIR, "node_modules", from);
    if (!existsSync(source)) {
      throw new Error(`${source} is missing: run npm ci in online/ (the icon sets agents use come from there)`);
    }
    const target = path.join(out, "icons", set);
    mkdirSync(target, { recursive: true });
    for (const file of readdirSync(source).filter((name) => /^[a-z0-9-]+\.svg$/.test(name))) {
      copyFileSync(path.join(source, file), path.join(target, file));
    }
    for (const file of extra) {
      copyFileSync(path.join(ONLINE_DIR, "node_modules", file), path.join(target, path.basename(file)));
    }
  }
};

/**
 * Content-Security-Policy for kurviq.com. Scripts only from this site (the
 * page's few inline scripts by their hash, Google's Picker), Google's APIs
 * (sign-in tokens come from this site) as the other place to talk to, no
 * plugins, no framing. Scene content can't run code even
 * if something slipped through.
 *   - wasm-unsafe-eval: font subsetting (harfbuzz / woff2 in WebAssembly)
 *   - worker-src blob: data:  image resizing (pica) starts its workers so
 *   - frame-src https:  embeds in scenes (YouTube, Figma …; Excalidraw
 *     keeps its own allowlist of what may be embedded)
 *   - esm.sh: Excalidraw's fallback for fonts it can't find on this site
 *   - connect-src data: imported fonts are read from their data URLs for export
 */
const securityHeaders = (html: string) => {
  const hashes = [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g)]
    .filter(([, attrs]) => !/type="application\/(ld\+)?json"/.test(attrs))
    .map(([, , body]) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`);
  const csp = [
    "default-src 'self'",
    // apis.google.com: Google's Picker (opening a scene someone shared lets Kurviq read it)
    `script-src 'self' 'wasm-unsafe-eval' https://apis.google.com https://www.gstatic.com ${hashes.join(" ")}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data: https://esm.sh",
    // data: imported fonts are subset for SVG / PDF export from their data URLs
    "connect-src 'self' data: https://www.googleapis.com https://content.googleapis.com https://libraries.excalidraw.com https://esm.sh",
    "worker-src 'self' blob: data:",
    "frame-src https:",
    "media-src 'self' data: blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  return `/*
  Content-Security-Policy: ${csp}
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()

/fonts/*
  Access-Control-Allow-Origin: *

/assets/*
  Access-Control-Allow-Origin: *

/icons/*
  ! Content-Security-Policy
  Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox
  Cache-Control: public, max-age=86400

/assets/subset-worker.chunk-*
  ! Content-Security-Policy
  Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self' data:
`;
};

/** upstream's PWA setup, with Kurviq's name and the Worker's routes left to the network */
const kurviqPwa = () =>
  VitePWA({
    registerType: "autoUpdate",
    // icons the page itself uses (tab, header): there offline too
    includeAssets: ["kurviq.svg", "favicon.ico", "favicon-16x16.png", "favicon-32x32.png", "apple-touch-icon.png"],
    workbox: {
      // page loads (the app's HTML: /, /<scene>, /s/…, /features) network first, see runtimeCaching
      navigateFallback: null,
      // no navigation preload: it also fires for navigations the service worker leaves alone (/auth/callback,
      // the plain pages), which then reach the Worker twice (a sign-in code would be used twice)
      navigationPreload: false,
      // the precache must not answer page loads itself ("/" is not index.html; the plain pages are not
      // precached at all, they always come from the network); index.html stays precached as the offline shell
      directoryIndex: null,
      globIgnores: ["icons/**", "fonts.css", "**/locales/**", "service-worker.js", "**/*.chunk-*.js", "**/CodeMirrorEditor-*.js", "**/bridge-*.js", "about.html", "imprint.html", "privacy.html", "terms.html", "contact.html"],
      // only this site's own files, matched by path (a pattern on the whole URL
      // would also catch API requests that happen to contain "woff2");
      // new cache names, so entries of the old, too broad rules are never served
      runtimeCaching: [
        // page loads: from the network (a new deploy shows on the next load; the
        // Worker sees every page load for its statistics), the precached app
        // shell when offline or after 3 s without an answer. Nothing is cached
        // per page (an old page could point to files of an old deploy). The
        // Worker's own routes and the plain pages are not handled here at all.
        // (Serialized into sw.js: the function may not use outside variables.)
        {
          urlPattern: ({ request, url, sameOrigin }) =>
            sameOrigin &&
            request.mode === "navigate" &&
            ![/^\/auth\//, /^\/drive\//, /^\/oauth\//, /^\/\.well-known\//, /^\/mcp(\/|$)/, /^\/live\//, /^\/scene\//, /^\/api\//, /^\/llms\.txt$/, /^\/(about|imprint|privacy|terms|contact)(\.html)?$/, /\.txt$/].some((re) => re.test(url.pathname)),
          handler: "NetworkFirst",
          options: {
            cacheName: "kurviq-pages",
            networkTimeoutSeconds: 3,
            // never stored (no status is "cacheable"): the fallback is the precached shell
            cacheableResponse: { statuses: [599] },
            plugins: [
              {
                // offline, or no answer within 3 s: the precached app shell (stored with a ?__WB_REVISION__)
                cachedResponseWillBeUsed: async ({ cachedResponse }: { cachedResponse?: Response }) =>
                  cachedResponse || (await caches.match(new URL("/index.html", self.location.href).href, { ignoreSearch: true })) || undefined,
              },
            ],
            precacheFallback: { fallbackURL: "index.html" },
          },
        },
        {
          urlPattern: ({ url, sameOrigin }) => sameOrigin && url.pathname.endsWith(".woff2"),
          handler: "CacheFirst",
          options: {
            cacheName: "kurviq-fonts",
            expiration: { maxEntries: 1000, maxAgeSeconds: 60 * 60 * 24 * 90 },
            cacheableResponse: { statuses: [200] },
          },
        },
        {
          urlPattern: ({ url, sameOrigin }) => sameOrigin && url.pathname.endsWith("/fonts.css"),
          handler: "StaleWhileRevalidate",
          options: { cacheName: "kurviq-fonts", expiration: { maxEntries: 50 } },
        },
        {
          urlPattern: ({ url, sameOrigin }) => sameOrigin && /\/locales\/[^/]+\.js$/.test(url.pathname),
          handler: "CacheFirst",
          options: { cacheName: "kurviq-locales", expiration: { maxEntries: 50, maxAgeSeconds: 60 * 60 * 24 * 30 } },
        },
        {
          urlPattern: ({ url, sameOrigin }) =>
            sameOrigin && url.pathname.startsWith("/assets/") && /(\.chunk-[^/]+|CodeMirrorEditor-[^/]+)\.js$/.test(url.pathname),
          handler: "CacheFirst",
          options: { cacheName: "kurviq-chunk", expiration: { maxEntries: 50, maxAgeSeconds: 60 * 60 * 24 * 90 } },
        },
      ],
      // the main bundle must be precached (offline start); it is about 2.3 MiB
      maximumFileSizeToCacheInBytes: 3 * 1024 ** 2,
    },
    manifest: {
      short_name: "Kurviq",
      name: "Kurviq",
      description: "Hand-drawn diagrams, scenes and slides, built on Excalidraw. Optionally synced with Google Drive.",
      icons: [
        { src: "kurviq.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
        { src: "android-chrome-192x192.png", sizes: "192x192", type: "image/png" },
        { src: "android-chrome-512x512.png", sizes: "512x512", type: "image/png" },
        { src: "maskable_icon_x512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
      ],
      start_url: "/",
      id: "kurviq",
      display: "standalone",
      theme_color: "#121212",
      background_color: "#ffffff",
      // opening .excalidraw files with the installed app (no share_target: nothing would receive the shared file)
      file_handlers: [{ action: "/", accept: { "application/vnd.excalidraw+json": [".excalidraw"] } }],
    },
  });

export default async function kurviqConfig(configEnv: { mode: string; command: string }) {
  const config: any = await (typeof upstreamConfig === "function"
    ? (upstreamConfig as any)(configEnv)
    : upstreamConfig);
  const env = readEnv();
  const online = env.SCENES_TARGET === "online";
  // online: upstream's PWA (Excalidraw's name) and sitemap (excalidraw.com) make way for Kurviq's
  const upstreamPlugins = ((config.plugins || []) as any[])
    .flat(Infinity)
    .filter((plugin: any) => !online || !/^vite-plugin-(pwa|sitemap)/.test(plugin?.name || ""));

  return {
    ...config,
    plugins: [
      checkPatches(),
      injectScenesPlugin(),
      textPadding(),
      richText(),
      customFonts(),
      moveScenesMenu(),
      commentTool(),
      liveCopy(),
      scenesMcpInPage(),
      sceneUrls(),
      ...(online ? [kurviqOnline(), kurviqPwa()] : []),
      ...(online && env.KURVIQ_WEBMCP_TRIAL_TOKEN ? [webMcpTrial(env.KURVIQ_WEBMCP_TRIAL_TOKEN)] : []),
      ...upstreamPlugins,
      ...(online ? [kurviqSelfHosted()] : []),
    ],
    ...(online
      ? {
          build: {
            ...config.build,
            outDir: path.join(ONLINE_DIR, "dist/app"),
            emptyOutDir: true,
            // no source maps on the public site
            sourcemap: false,
          },
        }
      : {}),
    define: {
      ...config.define,
      "import.meta.env.VITE_APP_SCENES_TARGET": JSON.stringify(online ? "online" : "local"),
      // the commit this build is made from (the Worker gets the same: a tab can tell it is outdated)
      "import.meta.env.VITE_APP_KURVIQ_BUILD": JSON.stringify(online ? kurviqBuild() : ""),
      // Google sign-in: kurviq.com itself, or (the local install) through kurviq.com
      "import.meta.env.VITE_APP_KURVIQ_AUTH_URL": JSON.stringify(
        online ? "" : (env.KURVIQ_AUTH_URL || "https://kurviq.com").replace(/\/$/, ""),
      ),
      // a dev build against the fake Google of `wrangler dev` (FAKE_GOOGLE=1): "/fake-google"
      "import.meta.env.VITE_APP_GOOGLE_API_BASE": JSON.stringify(FAKE_GOOGLE ? "/fake-google" : ""),
      // the Google Picker's browser API key (restricted by website; set in .env or as a GitHub secret, not kept in the repository)
      // (the fake Google takes its own key: public files are read with it in the browser)
      "import.meta.env.VITE_APP_GOOGLE_BROWSER_KEY": JSON.stringify(FAKE_GOOGLE ? "fake-api-key" : env.KURVIQ_GOOGLE_BROWSER_KEY || ""),
      "import.meta.env.VITE_APP_SCENES_SERVER_URL": JSON.stringify(
        env.SCENES_SERVER_URL || "http://localhost:3101",
      ),
    },
    resolve: {
      ...config.resolve,
      // our sources live outside the checkout and have no node_modules of
      // their own; resolve shared deps from the excalidraw checkout
      dedupe: [
        ...(config.resolve?.dedupe || []),
        "react",
        "react-dom",
        "clsx",
        "idb-keyval",
      ],
    },
    server: {
      ...config.server,
      fs: {
        ...config.server?.fs,
        allow: [...(config.server?.fs?.allow || []), EXCALIDRAW_ROOT, HERE],
      },
    },
  };
}
