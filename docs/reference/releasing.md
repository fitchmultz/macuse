# Releasing Macuse

Release [MacuseHelper.app](#macusehelperapp) and the [Chrome Web Store extension](#chrome-web-store-extension) independently. A browser-only change doesn't require signing or notarizing the helper.

## MacuseHelper.app

Release a new helper when the inputs to [`helperInputs()`](../../lib/helper-build.mjs) change: `native/*.swift`, `native/ApplicationName.h`, `lib/helper-install.swift`, the helper bundle ID or the contents of `lib/helper-build.mjs` itself. The release tag is `helper-` followed by the digest of those inputs. [The pin check](../../tools/tests/helper-bundle.test.mjs) rejects a mismatch.

For local testing before signing, use a [source build](local-install.md#building-from-source-developers-only).

### Sign and notarize

On the project's Apple Silicon signing Mac, select full Xcode and sign in to the developer team in Xcode Settings. Keep the **Developer ID Application** identity and private key in the Mac's keychain. Xcode handles [notarization](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution) without CI credentials, an exported certificate or an app-specific password.

#### Submit the archive

Run these commands from the reviewed checkout. Use a local Mac volume outside the repository. The [release script](../../tools/release-helper.mjs) creates the final `release` directory, so it must not already exist.

```sh
stage="$(mktemp -d)/release"
node tools/release-helper.mjs submit "$stage"
```

The script signs the nested installer first, signs the app and submits an Xcode archive for Developer ID distribution. Keep `$stage` for the remaining steps.

#### Export the notarized app

Once Apple finishes processing, run:

```sh
node tools/release-helper.mjs finish "$stage"
```

- If Xcode is still processing the archive, rerun **finish** with the same path.
- If native inputs changed since submission, start again with **submit** in a new staging directory.

Xcode re-signs the app during submission. Publish only the `MacuseHelper-arm64.zip` that **finish** creates from the exported app. The script extracts the ZIP, validates the stapled ticket, checks Gatekeeper and verifies the signatures. It writes the source tag, ZIP SHA-256, app CDHash and signed `MacuseBuildTag` to [`lib/helper-release.json`](../../lib/helper-release.json). The install stamp and daemon handshake use the build tag derived from the source and signing identity. Repacking the same app can change the ZIP hash without changing that tag.

Run `npm run check:compat` with the new pin.

### Publish and verify

Commit the pin with its source changes and push the branch. From that commit, publish **before merging** so fresh installs can fetch the pinned binary. Never replace an existing asset. Older package versions depend on its exact bytes.

```sh
tag=$(node -p 'require("./lib/helper-release.json").tag')
gh release create "$tag" "$stage/MacuseHelper-arm64.zip" \
  --repo fitchmultz/macuse --target "$(git rev-parse HEAD)" --latest=false \
  --title "Macuse Helper · ${tag:7:12}" \
  --notes-file - <<'EOF'
Developer ID signed and notarized Macuse Helper for Apple Silicon, macOS 14 or later. Macuse installs and verifies this helper automatically.
EOF
```

#### Check the public download and offline reuse

Use a fresh installation in the staging directory. Keep this check capture-free: screenshots or OCR from a new app path can trigger a separate macOS private window picker alert.

```sh
unset MACUSE_HELPER_SIGN_IDENTITY
MACUSE_HELPER_DIR="$stage/smoke" node tools/macuse-doctor.mjs --json
xcrun stapler validate "$stage/smoke/MacuseHelper.app"
```

Repeat the doctor command offline with the same `$stage/smoke` path. Both runs should report **Valid Developer ID release signature** and a successful helper ping without compiling Swift. Read the individual checks: missing [macOS permissions](local-install.md#granting-macos-permissions) can make the overall command exit nonzero even when signing and launch pass.

Remove the temporary staging directory after verifying the release and deployment. Keep the GitHub asset available for existing clients.

## Chrome Web Store extension

### Check a running extension

With a [linked Chrome or Brave profile](local-install.md#link-chrome-or-brave), run `node tools/validate-browser-live.mjs` on a Mac. If several profiles are linked, pass `--browser-id <browserId>` from `macuse_list({ includeBrowserTabs: true })`. Leave the selected tabs and frontmost app unchanged during the run.

The fixture opens one inactive loopback tab, checks controls, scroll offset, key events and byte-for-byte uploads (including a file over 1 MiB), then closes its inactive tab and removes the files. Check the reported actions: on older workers, missing actions are tested for refusal before any batch step runs, not counted as working. Run against both editions: Store must refuse `page_eval`; unpacked should execute it with **Allow User Scripts** enabled.

Test unpacked upgrades in place as well as fresh installs. Refresh an older install at the same path, restart the test browser without manually reloading the extension, then list tabs again. Confirm `supportedActions` includes an action the old worker lacked (for example, `page_scroll`) and the fixture exercises it. [Chromium can keep running old code](https://issues.chromium.org/issues/578562493) even when the manifest on disk is current.

Add `--late-navigation` to check navigation readiness on the candidate worker. The loopback server delays the new document until after the old worker's single readiness check, then holds an image request open. The fixture verifies the new URL, reads the page's response timing and `interactive` marker before `load`, then reloads the same URL and checks for a fresh server-generated token in the DOM. Omit this option for the baseline capability check on older workers.

For an isolated Brave test on macOS, copy the complete signed `Brave Browser.app` bundle into a temporary directory and launch **the copy** with a fresh `--user-data-dir`. Never launch a second instance of the production bundle with a different data directory. A pending Sparkle update can replace the framework and renderer helpers under the running browser, leaving new tabs blank or crashing renderers ([Brave #59560](https://github.com/brave/brave-browser/issues/59560), [#40992](https://github.com/brave/brave-browser/issues/40992)). Quit only the test copy before removing its temporary files.

### Build the ZIP

For each Store update, increase `storeVersion` in [`lib/browser-install.mjs`](../../lib/browser-install.mjs). The ZIP uses that value for its manifest version. Separately, increase `version` in [`browser/manifest.json`](../../browser/manifest.json) for each unpacked update, including any change to `worker.js` or `page.js`. Only the unpacked installer adds `?v=<version>` to the worker URL. This URL change leaves the Store ZIP unchanged and needs no Store resubmission.

From the repository root, run:

```sh
node tools/package-browser-extension.mjs /tmp/macuse-extension.zip
```

The deterministic ZIP puts `manifest.json` and the other `browser/` assets at the archive root. It excludes the local native messaging host, omits the development [`key`](https://developer.chrome.com/docs/extensions/reference/manifest/key), removes `userScripts` from `permissions` and replaces `evaluate.js` with a denial stub so the Store edition executes only bundled code. Keep `key` and `userScripts` in Git so unpacked installations retain their ID and `page_eval` support.

### Registered Store ID

- **Unlisted Chrome Web Store item:** `nbjndgjgnjgibbdkofmeppjoakpfdjhl` (`https://chromewebstore.google.com/detail/macuse/nbjndgjgnjgibbdkofmeppjoakpfdjhl`)
- **Unpacked development ID:** `hgifihkifpfjeiikcjdopoohnckhfmma` (derived from `browser/manifest.json#key`)

[`lib/browser-install.mjs`](../../lib/browser-install.mjs) takes both IDs from [`lib/browser-wire.mjs`](../../lib/browser-wire.mjs). `/macuse-setup` and `node tools/macuse.mjs browser install` register `chrome-extension://<id>/` in `allowed_origins` for Chrome and Brave automatically. If a new Store item is ever created, update its ID in `lib/browser-wire.mjs` and ship the host registration before directing anyone to the new listing.

### Prepare the listing and submit for review

- **Store listing:** Describe the single purpose: connect a browser profile to a local Macuse client so it can find and operate tabs on request, with a toolbar popup to view connection status and pause access per profile. Explain that Macuse must also be installed on the Mac. Upload a `128x128` store icon (96×96 artwork with 16px transparent padding) and at least one `1280x800` (or `640x400`) screenshot showing the connected popup.
- **[Privacy practices](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy):** Use `https://github.com/fitchmultz/macuse/blob/main/PRIVACY.md` as the public privacy policy URL. Align the disclosures with the policy on use, sharing and retention of tab titles, URLs, page content and form input. [Disclose authentication information](https://developer.chrome.com/docs/webstore/program-policies/disclosure-requirements) in the listing and dashboard: a one-time code entered in Pi’s private terminal field passes through the extension to the chosen site, which may submit it immediately. Include agent-requested uploads: the selected website receives file names and contents and may upload them immediately. Certify [Limited Use](https://developer.chrome.com/docs/webstore/program-policies/limited-use) compliance.
- **Permission justifications:** `tabs` lists open tab titles and URLs; `scripting` runs bundled `page.js` actions; `nativeMessaging` connects to the local `com.fitchmultz.macuse` host; `storage` saves the profile's **Allow Macuse in this profile** pause switch locally and keeps tab/window IDs and positions in [in-memory session storage](https://developer.chrome.com/docs/extensions/reference/api/storage#property-session) (`chrome.storage.session`) to return tabs. Explain why `host_permissions` covers HTTP and HTTPS: users choose which sites their local agent works on, including background tabs.
- **Remote code declaration:** Because `tools/package-browser-extension.mjs` removes `userScripts` and `evaluate.js` from the Store ZIP, every script executed by the Store edition is packaged inside the extension. Answer **No, I am not using Remote code** under the [Manifest V3 policy](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements). Custom `page_eval` expressions remain unpacked-only.
- **Reviewer instructions:** Provide the [Mac prerequisites and installation steps](local-install.md#install-and-reload). Have reviewers run `node tools/macuse.mjs browser install` from the checkout to register the host, use the submitted extension instead of loading an unpacked copy, then [verify the link](local-install.md#link-chrome-or-brave) with a public page such as `https://example.org/`.
- **[Distribution](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution):** Select **Unlisted**. Anyone with the link can install it, but it won't appear in Store searches.

[Submit for review](https://developer.chrome.com/docs/webstore/publish). After approval and publication, verify the listing link and native connection in Chrome and Brave before adding the link to setup instructions. Keep the unpacked instructions available during review.

### Update the existing item

Build a complete ZIP with a higher version. On the **Package** tab of the same item, [upload the new package](https://developer.chrome.com/docs/webstore/update). Update any affected listing details, disclosures and reviewer instructions, confirm **Unlisted** visibility and submit for review again. The Store ID stays the same.
