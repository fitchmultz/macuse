# Releasing Macuse Helper

Only native changes need a new helper. The release tag identifies the Swift sources, Objective-C bridging header, installer, bundle ID and build recipe. `npm run check:compat` rejects a package whose pin no longer matches those inputs. For local development before signing, use the [source build](local-install.md#building-from-source-developers-only).

## Sign and notarize

On the project's Apple Silicon signing Mac, select full Xcode and sign in to the developer team in Xcode Settings. The **Developer ID Application** identity and private key stay in the signing Mac's keychain. No CI credentials, exported certificate or app-specific password are needed.

Run from the reviewed checkout. Use a new staging path on a local Mac volume, outside the repository:

```sh
stage="$(mktemp -d)/release"
node tools/release-helper.mjs submit "$stage"
```

This signs the nested installer before the app and submits an Xcode archive for Developer ID distribution. After Apple finishes processing:

```sh
node tools/release-helper.mjs finish "$stage"
npm run check:compat
```

If Xcode reports that the archive is still processing, rerun **finish** with the same staging path, not **submit**. Xcode re-signs the app at submission. Only `MacuseHelper-arm64.zip` from **finish** contains the exported app verified after ZIP extraction, including its stapled ticket. The command updates `lib/helper-release.json` with the source tag, ZIP SHA-256 and signed app CDHash.

## Publish and verify

Commit the pin with its source changes and push the branch. The tag must point to the commit containing those inputs. Publish before merging so a fresh install can fetch the pinned binary. Never replace an existing asset; older package versions depend on the exact bytes.

```sh
tag=$(node -p 'require("./lib/helper-release.json").tag')
gh release create "$tag" "$stage/MacuseHelper-arm64.zip" \
  --repo fitchmultz/macuse --target "$(git rev-parse HEAD)" --latest=false \
  --title "Macuse Helper · ${tag:7:12}" \
  --notes-file - <<'EOF'
Developer ID signed and notarized Macuse Helper for Apple Silicon, macOS 14 or later. Macuse installs and verifies this helper automatically.
EOF
```

Check the public download and then reuse the same installation offline. This should report a valid Developer ID release signature without compiling Swift. A new user may still need to [grant macOS access](local-install.md#granting-macos-permissions).

Keep this temporary smoke test capture-free: screenshots or OCR from a new app path can trigger a separate macOS private window picker alert.

```sh
unset MACUSE_HELPER_SIGN_IDENTITY
MACUSE_HELPER_DIR="$stage/smoke" node tools/macuse-doctor.mjs --json
xcrun stapler validate "$stage/smoke/MacuseHelper.app"
```

Remove the temporary staging directory after the release and deployment are verified. Keep the GitHub asset available for existing clients.
