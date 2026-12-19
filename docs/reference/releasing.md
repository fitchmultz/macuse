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

Xcode re-signs the app during submission. Publish only the `MacuseHelper-arm64.zip` that **finish** creates from the exported app. The script extracts the ZIP, validates the stapled ticket, checks Gatekeeper and verifies the signatures. It writes the source tag, ZIP SHA-256 and signed app CDHash to [`lib/helper-release.json`](../../lib/helper-release.json).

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

### Build the ZIP

Increase `version` in [`browser/manifest.json`](../../browser/manifest.json) for every extension update, including any change to `worker.js` or `page.js`. From the repository root, run:

```sh
node tools/package-browser-extension.mjs /tmp/macuse-extension.zip
```

The deterministic ZIP puts `manifest.json` and the other `browser/` assets at the archive root. It excludes the local native messaging host and omits the development [`key`](https://developer.chrome.com/docs/extensions/reference/manifest/key) from the packaged manifest. Keep the key in Git so unpacked installations retain their ID.

### Register the Store ID once

1. In the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole), choose **Add new item** and upload the ZIP. Record the extension ID assigned on the **Package** tab.
2. In [`lib/browser-install.mjs`](../../lib/browser-install.mjs), add `chrome-extension://<id>/` to `allowed_origins`, replacing `<id>` with the assigned ID. Keep `chrome-extension://hgifihkifpfjeiikcjdopoohnckhfmma/` for unpacked installations. Both Chrome and Brave need both exact origins.
3. Ship the updated host registration before directing anyone to the listing. The Store installs the extension, not the local host.

### Prepare the listing and submit for review

- **Store listing:** Describe the single purpose: connect a browser profile to a local Macuse client so it can find and operate tabs on request. Explain that Macuse must also be installed on the Mac.
- **[Privacy practices](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy):** Use `https://github.com/fitchmultz/macuse/blob/main/PRIVACY.md` as the public privacy policy URL. Check that the policy and disclosures agree on what data passes through the host to the client, including tab titles, URLs, page content and form input, how it is used, shared and retained.
- **Permission justifications:** `tabs` reads tab titles and URLs; `scripting` runs bundled page actions; `nativeMessaging` connects to the local host. Explain why `host_permissions` covers HTTP and HTTPS: users choose which sites to work on, including background tabs.
- **Custom scripts:** Explain that `userScripts` runs client-supplied `page_eval` expressions, distinct from the bundled actions. Describe who supplies the code and the [browser controls for user scripts](local-install.md#link-chrome-or-brave). Chrome's [user script exception](https://developer.chrome.com/docs/extensions/develop/migrate/remote-hosted-code#user-scripts-api) is for user-provided scripts. Don't assume it covers agent-generated code. Review the [Manifest V3 policy](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements) and answer the remote code question based on actual behavior.
- **Reviewer instructions:** Provide the [Mac prerequisites and installation steps](local-install.md#install-and-reload). Have reviewers run `node tools/macuse.mjs browser install` from the checkout to register the host, use the submitted extension instead of loading an unpacked copy, then [verify the link](local-install.md#link-chrome-or-brave) with a public page such as `https://example.org/`.
- **[Distribution](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution):** Select **Unlisted**. Anyone with the link can install it, but it won't appear in Store searches.

[Submit for review](https://developer.chrome.com/docs/webstore/publish). After approval and publication, verify the listing link and native connection in Chrome and Brave before adding the link to setup instructions. Keep the unpacked instructions available during review.

### Update the existing item

Build a complete ZIP with a higher version. On the **Package** tab of the same item, [upload the new package](https://developer.chrome.com/docs/webstore/update). Update any affected listing details, disclosures and reviewer instructions, confirm **Unlisted** visibility and submit for review again. The Store ID stays the same.
