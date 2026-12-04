# Changelog

## 0.4.0 (2026-12-04)

A settings window, and GNOME 51. Thanks to @Auxy6858, who wrote both (#2). Update both parts: run the installer again, since the new `override_wallpaper` setting needs the new `wwe`.

- Settings window: open it from GNOME's Extensions app or from "Settings…" at the bottom of the top bar picker. It covers every option of `wwe config` (scaling, frame rate, pausing, GPU, video player, audio, mouse, renderer backend, engine path and arguments), plus buttons to restart the service, open the config file and reset to defaults. Reset keeps your current wallpaper.
- New `override_wallpaper` setting (off by default): GNOME's own background and lock screen image become a snapshot of the live wallpaper, so places that show the static image match it. Turning it off, or uninstalling, puts your original image back.
- GNOME 51 support.
- Video wallpapers follow the fps setting. A 60 fps video used to make GNOME redraw the background 60 times a second on every monitor.
- CI fails when the extensions.gnome.org review checker (Shexli) finds a problem. Before, it only printed the findings.

## 0.3.0 (2026-11-14)

Better support for several monitors. Only the GNOME extension changed: updating it is enough, `wwe` stays the same.

- A monitor with no windows on it keeps playing the wallpaper while you work on another monitor. Its sound stays muted until you click that desktop. The overview, the lock screen and fullscreen apps (games) still pause every monitor.
- Clicking the bare desktop now focuses it, so the wallpaper plays with sound. Before, this only worked with the Desktop Icons extension, because GNOME keeps the focus on the last window when you click the background.
- Fix: parallax and cursor effects on a second monitor got pointer positions from beyond the edge of the wallpaper. The pointer is now mapped through the monitor it is on.

## 0.2.0 (2026-11-01)

The GNOME extension follows the extensions.gnome.org best practices. Update both parts: run the installer again (the extension alone cannot pause the wallpaper with an older `wwe`).

- Pausing no longer starts a `kill` process on every focus change. The extension sends `pause`/`resume` messages to `wwe run`, which stops and continues its own renderer. It only acts on processes of the renderer it started.
- The extension is split into small modules (renderer tracking, background clones, shell overrides, pausing, input, picker), each cleaning up what it creates. This fixes two signal handlers on the renderer window that were never disconnected.
- Backgrounds that exist when the extension starts are found directly, instead of rebuilding GNOME's backgrounds through internal functions and a fake `monitors-changed` signal (used for blur-my-shell). Disabling restores the original layout of every background.
- No more optional calls into shell internals, and an explicit GNOME version check for GNOME 46/47 instead of probing for properties.
- The picker cancels its `wwe` calls when it is destroyed.

## 0.1.2 (2026-10-30)

- Fix: after logging in, the live wallpaper did not appear and the overview lost its workspace view. The extension looked up mutter's surface actor type when it loaded, which at login is before any window exists, and every later attempt to attach the wallpaper failed. The type is now looked up when needed, and an error while attaching can no longer break GNOME's own backgrounds.

## 0.1.1 (2026-10-29)

- Extension passes the extensions.gnome.org review checker (Shexli) with no findings: the config is read asynchronously, the config monitor's signal and the blur-my-shell refresh timer are cleaned up in `disable()`, and the use of the lock-screen session mode is documented there.
- CI runs Shexli on every push.

## 0.1.0 (2026-10-29)

First public release.

- GNOME Shell extension (GNOME 46–50, tested on 50) that shows the wallpaper renderer as the desktop, overview and lock screen background.
- Scene and web wallpapers through a patched linux-wallpaperengine; video wallpapers through mpv.
- Mouse interaction (parallax, cursor effects, clicks on the desktop) via a control socket (engine patch 0002).
- Wallpaper audio only while the desktop is focused; live volume changes.
- Pauses the renderer (SIGSTOP) while an app is focused, the overview or lock screen is open, or a window is fullscreen.
- Top bar wallpaper picker with thumbnails, search, volume, random, pause switch and Steam Workshop link.
- `wwe` CLI: list, set, random, pick, properties, config, sync, doctor, service control; supervisor with crash handling.
- Audio visualiser input (records the speaker output; GNOME shows it as microphone use) is opt-in: `audio_processing=auto` enables it for wallpapers that use it.
- One-command installer with dependency handling for apt, dnf, pacman and zypper.
- Engine install layout fix for web wallpapers (CEF aborted when `icudtl.dat` was next to `libcef.so`).
