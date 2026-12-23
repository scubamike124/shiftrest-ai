// Which build is running, for the on-device voice timing panel: a result is only meaningful next to
// the commit it was measured on. Both values are baked in by vite.config.ts (`define`); outside a
// Vite build (plain `bun` / `node` tests) they read "dev".

declare const __BUILD_ID__: string;
declare const __BUILD_COMMIT__: string;

export const BUILD_ID: string = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";
export const BUILD_COMMIT: string = typeof __BUILD_COMMIT__ === "string" ? __BUILD_COMMIT__ : "dev";
