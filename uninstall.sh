#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Remove Wayland Wallpaper Engine.
#
#   ./uninstall.sh           keep your settings and the linux-wallpaperengine build
#   ./uninstall.sh --purge   remove those too
set -uo pipefail

UUID="wayland-wallpaperengine@bhuwanjoshi-01.github.io"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}"
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}"
STATE="${XDG_STATE_HOME:-$HOME/.local/state}"

systemctl --user disable --now wwe.service 2>/dev/null
rm -f "$CONFIG/systemd/user/wwe.service"
systemctl --user daemon-reload

# Restore GNOME's original static wallpaper if override_wallpaper had replaced it
if [[ -f "$STATE/wwe/wallpaper-backup.json" ]] && command -v python3 >/dev/null && command -v gsettings >/dev/null; then
    python3 - "$STATE/wwe/wallpaper-backup.json" <<'PY' 2>/dev/null || true
import json, subprocess, sys
from pathlib import Path
p = Path(sys.argv[1])
data = json.loads(p.read_text())
for k in ("picture-uri", "picture-uri-dark", "picture-options"):
    if k in data and isinstance(data[k], str):
        subprocess.run(["gsettings", "set", "org.gnome.desktop.background", k, data[k]],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
p.unlink(missing_ok=True)
PY
    rm -f "$CACHE/wwe"/override-*.png 2>/dev/null || true
fi

gnome-extensions disable "$UUID" 2>/dev/null
rm -rf "$DATA/gnome-shell/extensions/$UUID"
rm -f "$HOME/.local/bin/wwe"

if [[ "${1:-}" == "--purge" ]]; then
    rm -rf "$CONFIG/wwe" \
        "$CACHE/wwe" \
        "$STATE/wwe" \
        "$DATA/wayland-wallpaperengine" \
        "$HOME/.local/opt/linux-wallpaperengine"
fi
echo "Wayland Wallpaper Engine removed."
