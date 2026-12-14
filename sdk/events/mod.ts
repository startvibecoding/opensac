// Public SDK surface for the canonical event vocabulary (`opensac/sdk/events`).
//
// Front ends (WebUI, desktop renderer) import the event numbers from here so the
// vocabulary stays single-sourced; see `sdk/events.ts` for why the constants are
// mirrored rather than imported from `src/`.

export * from "./types.ts";
