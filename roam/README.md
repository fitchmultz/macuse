# Macuse

The `fitchmultz.macuse` plugin lets Pi Roam agents read and control Mac apps and signed-in browser tabs, working in the background when possible.

- Server and worker facets: on Fitch Pi Roam, mention `@macuse` before or during a session to load the bundled skill. On hosts without plugin skills, install `skills/macuse` under `~/.config/pi/skills/` on the execution machine.
- Worker facet (`roam/worker.ts`): offers all eight tools through code mode. Use `return await api("fitchmultz__macuse")` to discover them, then call `tools.macuse_list({})` or another tool by name. Reloading or disabling the plugin closes local sessions.
- Web facet (`roam/web.tsx`): registers transcript tool cards, inline screenshot galleries, standalone saved-screenshot artifact cards, and English copy for every Macuse tool.

`@fitchmultz/macuse` is private (`package.json` sets `"private": true`). Install it from Git (`git:github.com/fitchmultz/macuse`) or a full checkout so `lib/macuse-session.mjs` and the native helper assets are available alongside `roam/`.

Native execution requires a local Apple Silicon Mac (`node:local`, `darwin/arm64`). Other hosts register no tools. Macuse stops local sessions when the target becomes remote, unbound, or incompatible (including `darwin/x64` under Rosetta). On Roam 1.12.0 hosts that omit the target OS and architecture, the local machine ID still works.

On Roam hosts with private prompts, `page_enter_code` opens a single-use **Sign-in code** drawer for people listed with participant or higher access on the session’s share list (including owners). Viewers and group-only members do not receive the drawer; enter the code directly on the verified site instead. Check the host before entering the code. The answer goes to the sign-in field without appearing in chat or saved session history. Sites can submit it immediately.

Official Roam 1.12.0 has no private drawer. Enter the code directly on the verified site, never in chat.
