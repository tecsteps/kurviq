// How large an element change is, as the scene room counts it
// (online/server/src/room/core.ts): the one rule for the room and the app
// (which keeps an element the room would refuse on the device instead of
// sending it). Sizes are UTF-8 bytes of the JSON, as stored and sent.

/** the largest element change the room takes: the element and its bindings delta, as JSON */
export const ELEMENT_BYTES = 1_000_000;

/**
 * The UTF-8 length of a string (what Buffer.byteLength and TextEncoder give; a
 * lone surrogate counts as the 3 bytes of its replacement character).
 * @param {string} text
 * @returns {number}
 */
export const utf8Bytes = (text) => {
  let bytes = 0;
  // by code point: a surrogate pair is one (4 bytes), a lone surrogate its own (3)
  for (const char of text) {
    const code = /** @type {number} */ (char.codePointAt(0));
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code < 0x10000) {
      bytes += 3;
    } else {
      bytes += 4;
    }
  }
  return bytes;
};

/**
 * An element change's size: the element's JSON and its bindings delta's
 * (`bound`, none counts as `null`), in UTF-8 bytes.
 * @param {unknown} el
 * @param {unknown} [bound]
 * @returns {number}
 */
export const changeBytes = (el, bound) => utf8Bytes(JSON.stringify(el)) + utf8Bytes(JSON.stringify(bound ?? null));

/**
 * Whether the room refuses this change as too large.
 * @param {unknown} el
 * @param {unknown} [bound]
 * @returns {boolean}
 */
export const elementTooLarge = (el, bound) => changeBytes(el, bound) > ELEMENT_BYTES;
