# Settings for dmgbuild, which makes the disk image to download (`npm run dmg`).
# Tauri can make one too, but lets the Finder arrange the icons, and that needs
# a permission and opens windows.
files = ["src-tauri/target/universal-apple-darwin/release/bundle/macos/wolab.app"]
symlinks = {"Applications": "/Applications"}
icon = "src-tauri/icons/icon.icns"
format = "ULMO"
window_rect = ((300, 300), (660, 400))
icon_size = 128
icon_locations = {"wolab.app": (180, 170), "Applications": (480, 170)}
