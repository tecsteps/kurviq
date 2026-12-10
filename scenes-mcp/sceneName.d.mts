// types of sceneName.mjs (used by the app and the Worker)
export declare const isSceneName: (name: unknown) => name is string;
export declare const freeName: (name: string, taken: (name: string) => boolean) => string;
