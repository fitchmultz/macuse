# Macuse

Macuse lets your coding agent work in Mac apps and browser tabs where you’re already signed in. You can keep typing while the agent checks a build in another tab or reads an error from a window behind yours.

## Install and start

You’ll need an Apple Silicon Mac running macOS 14.0+ and arm64 Node.js `24.22.3+` (24.x) or `26.13.1+`. CI qualifies Node 26; Node 24 remains within the declared range but is not CI-qualified.

Using [Antigravity, Cursor, Claude Desktop, Claude Code, Codex or another MCP client](https://github.com/fitchmultz/macuse/blob/main/docs/reference/cursor-mcp-setup.md)? You can skip Pi and connect your client directly.

For [Pi](https://github.com/earendil-works/pi) or [Fitch Pi](https://github.com/fitchmultz/pi) 1.10.0 or later, run these commands in Terminal:

```bash
pi install git:github.com/fitchmultz/macuse
pi
```

Open a Finder window and ask Pi:

> Which folder is my Finder window showing? Leave the selection alone.

The first time Pi inspects a Mac app, Macuse downloads and verifies its signed, notarized helper. When macOS asks, grant **Macuse Helper** Accessibility access. If the request interrupted the task, ask Pi again.

Screenshots and text recognition (OCR) use Screen Recording access. You can wait for macOS to ask or run `/macuse-setup` in Pi to grant either permission in advance. To check the helper’s status without starting it, use `/macuse-status`.

### Pi Durable and Roam

In a Pi Durable app, import `createMacuseDurableHost` from `@fitchmultz/macuse/durable`, pass it your `@earendil-works/pi-durable` module, and install the returned `extension` in your registry. Call `controller.stopAll()` when the app shuts down.

For Pi Roam, install the full package to get the [Macuse plugin](roam/README.md), including its worker tools and web tool cards. Run the conversation on the Mac you want to control.

If you see `wrong_host` after moving a conversation, run `macuse_list` on the intended Mac. Verify the target with `macuse_observe` or `page_read` before acting. Don’t reuse IDs from the previous Mac.

## Work in a signed-in tab

**Chrome or Brave:** Run `/macuse-setup` in Pi and choose your browser. Then, once per profile, open the unlisted [Chrome Web Store listing](https://chromewebstore.google.com/detail/macuse/nbjndgjgnjgibbdkofmeppjoakpfdjhl) and click **Add to Chrome** or **Add to Brave**.

If you need custom `page_eval` expressions, load the unpacked extension instead:

1. Open `chrome://extensions` or `brave://extensions`.
2. Turn on **Developer mode** and choose **Load unpacked**.
3. Press **⌘⇧G**, paste `~/Library/Application Support/macuse/browser`, press Return and select the folder.
4. In **Macuse → Details**, turn on **Allow User Scripts** for `page_eval`.

Click **Reload** on the Macuse card after turning on **Allow User Scripts**. Linked `page_eval` runs in an isolated `USER_SCRIPT` world.

**Safari:** Open Safari, choose **Safari** in `/macuse-setup` and allow Macuse Helper to control Safari. In **Safari → Settings → Advanced**, turn on **Show features for web developers**. Then go to **Settings → Developer** and enable **Allow JavaScript from Apple Events**.

Try asking Pi:

> In my open Jobs tab, filter by Staging and tell me which builds failed. Leave my current tab and typing alone.

Macuse can read, fill and click on the page without selecting its tab or sending keystrokes. A linked Chrome or Brave profile can also open a new tab in the background. See [browser setup](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md#browser-setup) for setup without Pi and the Apple Events option for Chromium browsers.

Some sites pause updates when a tab is hidden. If a list stalls, Macuse can move a tab it opened to a separate, unfocused window, check the missing data and move it back. You don’t need to switch tabs. See [how to check a stalled page](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md#check-a-stalled-page).

### If the site asks you to sign in

You complete any required personal approval. For a numeric one-time code, check the displayed host and type directly into **Pi’s private terminal field**. Don’t use a chat reply or an external composer, which may save drafts. Macuse fills the field without returning the digits in the action result. The site can read or submit them immediately. [See how sign-in works](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md#sign-in-on-a-linked-tab).

## What you can do

- **Filter a table:** “Of the selected jobs that failed in Staging, show just the name and owner.” Macuse can read offscreen rows when the app makes them available through Accessibility.
- **Edit in place:** “Change only the second Friday to Monday.”
- **Move a card:** “In the Staging row, drag the ‘Fix login’ card from Queue to Ready and check it landed there.” Macuse can use text recognition even on boards with no accessible controls.
- **Arrange your workspace:** “Put the editor and preview side by side on my external display.”

You can also inspect notifications and the clipboard, run a Shortcut or record a local walkthrough of your actions. Workflow recordings capture Accessibility events rather than video and redact password fields.

## Focus and privacy

Macuse stays in the background by default. For Mac apps, automatic focus changes and foreground input are off unless a call explicitly opts in with `allowFocus: true`. If a background action needs focus, Macuse stops with `focus_required` instead of interrupting your typing. Browser page actions never switch to foreground input. Apps, websites, dialogs and explicit focus, navigation or script actions can still change focus themselves.

If typing or dictation goes to the wrong place, [watch focus changes](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md#diagnose-focus-changes) with `macuse focus` or check recent window activity with `macuse focus --last 10m`. Both commands print local events without capturing what you type.

What the agent reads, including tab titles, URLs, page text, screenshots and clipboard contents, can become part of the conversation sent to your model provider. A private prompt doesn’t prevent a website from displaying a code elsewhere or a later screenshot or script from capturing it. When the agent attaches a file, the site can upload it immediately.

To pause new requests through the Chrome or Brave extension, open its toolbar popup and turn off **Allow Macuse in this profile**. See the [browser extension privacy policy](PRIVACY.md).

In Pi, `/macuse-reset` clears old observations and `/macuse-stop` disconnects Pi from the helper. Neither undoes changes in your apps.

## Update Macuse

If you installed with Pi, run this in Terminal:

```bash
pi update git:github.com/fitchmultz/macuse
pi
```

Macuse updates the helper when it’s next needed. Chrome and Brave update **Store** extensions separately. For **unpacked** installs, use a linked browser to refresh the files, then click **Reload** for Macuse on the profile’s extensions page. Ask Pi to list the [actions the running extension supports](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md#check-browser-tabs-from-the-cli).

## More docs

- [Command line, permissions and troubleshooting](https://github.com/fitchmultz/macuse/blob/main/docs/reference/local-install.md) · [Antigravity, Cursor, Claude Desktop, Claude Code, Codex and other MCP clients](https://github.com/fitchmultz/macuse/blob/main/docs/reference/cursor-mcp-setup.md)
- [Macuse skill for agents](skills/macuse/SKILL.md) · [Documentation index](https://github.com/fitchmultz/macuse/blob/main/docs/README.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
