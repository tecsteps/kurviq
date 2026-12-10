// What a scene name may be (stored as <name>.excalidraw in Google Drive): letters,
// numbers, spaces and _ . ( ) -, up to 100 characters, no "..". The one rule
// for the app, the local server, the Worker and the MCP tools.

const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.()-]{0,99}$/u;

/** a valid scene name */
export const isSceneName = (name) => typeof name === "string" && NAME_RE.test(name) && !name.includes("..");

/**
 * A name not taken yet: "Plan", "Plan (2)", "Plan (3)", … (valid, max 100 characters; an invalid one becomes "Untitled").
 * @param {string} name
 * @param {(name: string) => boolean} taken
 * @returns {string}
 */
export const freeName = (name, taken) => {
  const base = isSceneName(name) ? name : "Untitled";
  if (!taken(base)) {
    return base;
  }
  for (let n = 2; ; n++) {
    const suffix = ` (${n})`;
    const candidate = `${base.slice(0, 100 - suffix.length).trimEnd()}${suffix}`;
    if (!taken(candidate)) {
      return candidate;
    }
  }
};
