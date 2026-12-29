# Macuse

The `fitchmultz.macuse` plugin lets Pi Roam agents read and control Mac apps and signed-in browser tabs, working in the background when possible.

- Server facet (`roam/server.ts`): registers the seeded `Macuse` settings thing (`fitchmultz.macuse.settings`, implementing `AgentTools`) with workspace overrides, `pi.json` policy values, and edit locks, and contributes the `@macuse` skill on Fitch Pi Roam. On hosts without plugin skills, install `skills/macuse` under `~/.config/pi/skills/` on the execution machine.
- Worker facet (`roam/worker.ts`): watches the nearest readable `Macuse` settings thing, offers enabled tools through code mode (`return await api("fitchmultz__macuse")`), and applies effective runtime settings on the conversation's Mac. Reloading or disabling the plugin, moving work to another machine, or changing runtime settings disconnects the previous Macuse session.
- Web facet (`roam/web.tsx`): registers the native Global Settings -> **Agent tools** -> **Macuse** screen, transcript tool cards, inline screenshot galleries, standalone saved-screenshot artifact cards, and English and German copy.

## Settings

Admins can configure Macuse in Roam Global Settings -> **Agent tools** -> **Macuse**, override it per workspace (**Override here**), or hide it below a workspace (**Disable here**):

- **Mac control**: `macuse_list`, `macuse_observe`, `macuse_act`, `macuse_wait`, `macuse_reset`.
- **Workflow recording**: `macuse_record_start`, `macuse_record_status`, `macuse_record_stop`.
- **Idle disconnect timeout**: non-negative integer in milliseconds (`0` disables idle disconnect). Leave blank (`null`) to fall back to `MACUSE_IDLE_TIMEOUT_MS` or the 5-minute (`300000` ms) default.
- **macOS permission prompts**: choose **Use Mac default** (`null`, follows `MACUSE_NO_PERMISSION_PROMPT !== "1"`), **On** (`true`), or **Off** (`false`).

Low-level helper path, signing, and host identity variables (`MACUSE_HELPER_DIR`, `MACUSE_HELPER_SIGN_IDENTITY`, `MACUSE_ISOLATED_HELPER`, `MACUSE_HOST_ID`) remain environment-only because macOS Screen Recording grants and helper identity are path-bound.

## Host and install requirements

`@fitchmultz/macuse` is private (`package.json` sets `"private": true`). Install it from Git (`git:github.com/fitchmultz/macuse`) or a full checkout so `lib/macuse-session.mjs` and the native helper assets are available alongside `roam/`.

Start the conversation on the Apple Silicon Mac you want to control. It can be Roam's own Mac or a remote Mac connected through Roam. On a remote Mac, install Macuse with `pi install git:github.com/fitchmultz/macuse` or make the installed `macuse` CLI available on its `PATH`. The remote Mac needs arm64 Node.js and a signed-in macOS desktop, and uses its own apps, browser profiles, and permission grants. Screenshots saved to files and other file paths are on that Mac.

When Macuse is enabled, Official Roam 1.12 registers its tools for the whole session if any conversation uses a supported Mac. Code mode can list them in a conversation running on Linux, Android, or an Intel Mac in the same session, but Macuse refuses those calls before they reach a helper.

On Roam hosts with private prompts, `page_enter_code` opens a single-use **Sign-in code** drawer for people listed with participant or higher access on the session’s share list (including owners). Viewers and group-only members do not receive the drawer; enter the code directly on the verified site instead. Check the host before entering the code. The answer goes to the sign-in field without appearing in chat or saved session history. Sites can submit it immediately.

Official Roam 1.12.0 has no private drawer. Enter the code directly on the verified site, never in chat.
