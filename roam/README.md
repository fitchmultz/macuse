# Macuse

The `fitchmultz.macuse` plugin lets Pi Roam agents read and control Mac apps and signed-in browser tabs, working in the background when possible.

- Worker facet (`roam/worker.ts`): registers the direct tools (`macuse_list`, `macuse_observe`, `macuse_act`, `macuse_wait`, and `macuse_reset`) and deferred workflow recording tools (`macuse_record_start`, `macuse_record_status`, and `macuse_record_stop`), tearing down local sessions on reload or disable.
- Web facet (`roam/web.tsx`): registers transcript tool cards, inline screenshot galleries, standalone saved-screenshot artifact cards, and English copy for every Macuse tool.

`@fitchmultz/macuse` is private (`package.json` sets `"private": true`). Install it from Git (`git:github.com/fitchmultz/macuse`) or a full checkout so `lib/macuse-session.mjs` and the native helper assets are available alongside `roam/`.

Native execution requires a local Apple Silicon Mac (`node:local`, `darwin/arm64`). Other hosts register no tools. Macuse stops local sessions when the target becomes remote, unbound, or incompatible (including `darwin/x64` under Rosetta). On Roam 1.12.0 hosts that omit the target OS and architecture, the local machine ID still works.

On Roam hosts with private prompts, `page_enter_code` opens a single-use **Sign-in code** drawer for people listed with participant or higher access on the session’s share list (including owners). Viewers and group-only members do not receive the drawer; enter the code directly on the verified site instead. Check the host before entering the code. The answer goes to the sign-in field without appearing in chat or saved session history. Sites can submit it immediately.

Official Roam 1.12.0 has no private drawer. Enter the code directly on the verified site, never in chat.
