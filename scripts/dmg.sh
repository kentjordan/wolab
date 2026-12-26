#!/bin/sh
# Makes the disk image for a release (`npm run dmg`): the app for Apple Silicon and
# Intel, signed and notarized, so that macOS opens a downloaded copy without a
# warning. The README lists what this needs.
set -e

bundle=src-tauri/target/universal-apple-darwin/release/bundle
app=$bundle/macos/wolab.app
dmg=$bundle/wolab_${npm_package_version}_universal.dmg

# Tries again, because Apple's timestamp server does not always answer.
sign() {
  for try in 1 2 3 4 5; do
    codesign --force --timestamp --sign "Developer ID Application" "$@" && return
    sleep 5
  done
  return 1
}

tauri build --target universal-apple-darwin --bundles app
sign --options runtime "$app"
uvx dmgbuild@2.0.0 -s scripts/dmg.py wolab "$dmg"
sign "$dmg"

# Apple checks the disk image and the app in it. The ticket that stapler attaches makes
# the result known offline too. After a rejection there is none, and stapler fails.
xcrun notarytool submit "$dmg" --keychain-profile wolab --wait
xcrun stapler staple "$dmg"
