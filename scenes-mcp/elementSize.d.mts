// types of elementSize.mjs (used by the server's room and the app)
export declare const ELEMENT_BYTES: number;
export declare const utf8Bytes: (text: string) => number;
export declare const changeBytes: (el: unknown, bound?: unknown) => number;
export declare const elementTooLarge: (el: unknown, bound?: unknown) => boolean;
