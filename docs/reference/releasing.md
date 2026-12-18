# Releasing Macuse Helper

Release a new helper when the inputs to [`helperInputs()`](../../lib/helper-build.mjs) change: `native/*.swift`, `native/ApplicationName.h`, `lib/helper-install.swift`, the helper bundle ID or the contents of `lib/helper-build.mjs` itself. The release tag is `helper-` followed by the digest of those inputs. [The pin check](../../tools/tests/helper-bundle.test.mjs) rejects a mismatch.

For local testing before signing, use a [source build](local-install.md#building-from-source-developers-only).

## Sign and notarize

On the project's Apple Silicon signing Mac, select full Xcode and sign in to the developer team in Xcode Settings. Keep the **Developer ID Application** identity and private key in the Mac's keychain. Xcode handles [notarization](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution) without CI credentials, an exported certificate or an app-specific password.

### Submit the archive

Run these commands from the reviewed checkout. Use a local Mac volume outside the repository. The [release script](../../tools/release-helper.mjs) creates the final `release` directory, so it must not already exist.

```sh
stage="$(mktemp -d)/release"
node tools/release-helper.mjs submit "$stage"
```

The script signs the nested installer first, signs the app and submits an Xcode archive for Developer ID distribution. Keep `$stage` for the remaining steps.

### Export the notarized app

Once Apple finishes processing, run:

```sh
node tools/release-helper.mjs finish "$stage"
```

- If Xcode is still processing the archive, rerun **finish** with the same path.
- If native inputs changed since submission, start again with **submit** in a new staging directory.

Xcode re-signs the app during submission. Publish only the `MacuseHelper-arm64.zip` that **finish** creates from the exported app. The script extracts the ZIP, validates the stapled ticket, checks Gatekeeper and verifies the signatures. It writes the source tag, ZIP SHA-256 and signed app CDHash to [`lib/helper-release.json`](../../lib/helper-release.json).

Run `npm run check:compat` with the new pin.

## Publish and verify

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

### Check the public download and offline reuse

Use a fresh installation in the staging directory. Keep this check capture-free: screenshots or OCR from a new app path can trigger a separate macOS private window picker alert.

```sh
unset MACUSE_HELPER_SIGN_IDENTITY
MACUSE_HELPER_DIR="$stage/smoke" node tools/macuse-doctor.mjs --json
xcrun stapler validate "$stage/smoke/MacuseHelper.app"
```

Repeat the doctor command offline with the same `$stage/smoke` path. Both runs should report **Valid Developer ID release signature** and a successful helper ping without compiling Swift. Read the individual checks: missing [macOS permissions](local-install.md#granting-macos-permissions) can make the overall command exit nonzero even when signing and launch pass.

Remove the temporary staging directory after verifying the release and deployment. Keep the GitHub asset available for existing clients.
