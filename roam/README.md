# Macuse

The `fitchmultz.macuse` plugin lets Pi Roam agents read and control Mac apps and signed-in browser tabs, working in the background when possible.

- Worker facet (`roam/worker.ts`): registers the direct tools (`macuse_list`, `macuse_observe`, `macuse_act`, `macuse_wait`, and `macuse_reset`) and deferred workflow recording tools (`macuse_record_start`, `macuse_record_status`, and `macuse_record_stop`), tearing down local sessions on reload or disable.
- Web facet (`roam/web.tsx`): registers transcript tool cards, inline screenshot galleries, standalone saved-screenshot artifact cards, and English copy for every Macuse tool.

`@fitchmultz/macuse` is private (`package.json` sets `"private": true`). Install it from Git (`git:github.com/fitchmultz/macuse`) or a full checkout so `lib/macuse-session.mjs` and the native helper assets are available alongside `roam/`.

Native execution requires Apple Silicon macOS (`darwin`/`arm64`) and the local machine (`node:local`). Other hosts register no tools. If a conversation moves to a remote machine or loses its machine binding, Macuse refuses calls without targeting the local Mac.
