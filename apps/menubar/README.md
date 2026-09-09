# Closure Quick Search (menu-bar app)

A tiny macOS menu-bar app that makes searching your Closure store feel like
pulling down on your phone — press a hotkey, type, see results, hit Enter.
No terminal, no re-typing what you already said once.

It is a thin GUI shell around the `closure` CLI. All matching, scoring, and
tiering happens in the CLI (`packages/cli`) via `closure search --json`; this
app only shells out to it, parses the JSON, and renders it.

## What it does

- Lives in the menu bar (a small magnifying-glass icon), no Dock icon.
- Global hotkey **⌘⇧K** opens a centered, Spotlight/Raycast-style search
  palette. (Not ⌘⇧Space — that collides with Spotlight itself.)
- Type-to-search hits `closure search "<query>" --tier all --json --limit 25`
  live, debounced ~120ms.
- Each result shows a title, a compact source badge (e.g. `superwhisper`,
  `imessage`, `web`), and a snippet with matched query words highlighted.
- Arrow keys move the selection; Enter opens the underlying record
  (`~/.closure/store/<tier>/<id>.md`) via `NSWorkspace.shared.open(_:)`,
  which hands it to the system's default markdown handler (Quick Look's
  renderer on a stock Mac) — fast, and it doesn't yank focus the way
  launching a full editor would.
- Escape closes the palette. So does clicking anywhere else (blur-to-close).
- Reopening restores your last query.
- If the `closure` binary can't be found, the palette just says so
  ("closure CLI not found — run closure/install.sh") instead of crashing or
  silently doing nothing.
- Zero telemetry. Nothing here calls out to a network — it shells out to a
  local binary and reads local files, full stop.

## Build

Requires Xcode 15+ / Swift 5.9+ and macOS 13 (Ventura) or later.

```sh
cd closure/apps/menubar
swift build -c release
```

The binary lands at `.build/release/ClosureMenuBar`.

## Run

Quickest way to try it, straight from the build output:

```sh
.build/release/ClosureMenuBar &
```

You should see a magnifying-glass icon appear in the menu bar. No Dock icon,
no window, until you summon the palette.

### Install as a proper app

A minimal `.app` bundle is checked in under `build/ClosureMenuBar.app` (it's
~350KB, so it ships with the source). To install it:

```sh
cp -R closure/apps/menubar/build/ClosureMenuBar.app /Applications/
open /Applications/ClosureMenuBar.app
```

To rebuild that bundle yourself after making changes instead of using the
checked-in one:

```sh
cd closure/apps/menubar
swift build -c release
rm -rf build/ClosureMenuBar.app
mkdir -p build/ClosureMenuBar.app/Contents/MacOS build/ClosureMenuBar.app/Contents/Resources
cp .build/release/ClosureMenuBar build/ClosureMenuBar.app/Contents/MacOS/ClosureMenuBar
cp Info.plist build/ClosureMenuBar.app/Contents/Info.plist
```

To have it launch at login, add `ClosureMenuBar.app` in
**System Settings → General → Login Items**.

## Grant the hotkey permission

The global ⌘⇧K monitor uses `NSEvent.addGlobalMonitorForEvents`, which macOS
gates behind a privacy permission — the same one keyloggers would need, so
the OS is careful about it. The first time you press the hotkey, if nothing
happens:

1. Open **System Settings → Privacy & Security → Accessibility** (or
   **Input Monitoring** on some macOS versions).
2. Add `ClosureMenuBar.app` (or the `ClosureMenuBar` binary, if you're
   running it unbundled) and enable it.
3. Quit and relaunch the app.

Until that's granted, you can still open the palette from the menu-bar
icon's dropdown ("Open Quick Search") — that path doesn't need any special
permission since it's driven by the app's own menu, not a system-wide key
monitor.

## Configuration

None, by design. On launch the app looks for `closure` on `$PATH`, then at
`/usr/local/bin/closure`, then `/opt/homebrew/bin/closure`. If your install
lives somewhere else, symlink it onto your `PATH` — see
`closure/install.sh`.

The store location follows the same rule the CLI uses: `$CLOSURE_STORE` if
set, else `~/.closure/store`.

## Testing

```sh
swift test
```

Covers the two things worth unit-testing in a GUI app like this:

- `ClosureCLI.parse(stdout:)` — decoding real `closure search --json` output
  (including the empty-results and malformed-JSON cases) and deriving the
  source badge / clipped title from a hit.
- `SearchHit.recordURL(storeRoot:)` — building the `<tier>/<id>.md` path,
  including the `$CLOSURE_STORE` override.

The palette UI itself (hotkey, centering, blur-to-close, arrow-key
navigation) is meant to be checked by hand — it isn't worth the XCUITest
investment for an app this small.

## Project layout

```
apps/menubar/
  Package.swift
  Info.plist                          # for the .app bundle; LSUIElement etc.
  Sources/ClosureMenuBar/
    ClosureMenuBarApp.swift           # @main App + MenuBarExtra + AppDelegate
    HotKeyMonitor.swift               # global + local ⌘⇧K monitor
    PalettePanelController.swift      # the floating NSPanel + keyboard nav
    SearchPaletteView.swift           # the SwiftUI search UI
    SearchViewModel.swift             # debounced search state
    ClosureCLI.swift                  # shells out to `closure search --json`
    SearchHit.swift                   # decodes one JSON result row
  Tests/ClosureMenuBarTests/
  build/ClosureMenuBar.app/           # checked-in prebuilt bundle (<5MB)
```
