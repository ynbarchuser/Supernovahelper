#!/usr/bin/env bash
# Supernova 1.0 - local AI assistant for GNOME on Wayland. One file.
#   Install:    bash supernova-install.sh
#   Uninstall:  bash supernova-install.sh --uninstall
#   Problems:   bash supernova-install.sh --doctor
set -euo pipefail
UUID="supernova@local"
EXT="${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/$UUID"
APPS="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
ICONS="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps"
say() { printf '\033[1;35m✦\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

# add or remove one item in a gsettings string list
gs_list() {
  python3 - "$@" <<'PY'
import ast, subprocess, sys
op, key, item = sys.argv[1:]
cur = subprocess.run(["gsettings", "get", "org.gnome.shell", key], capture_output=True, text=True, check=True).stdout.strip()
items = ast.literal_eval(cur.removeprefix("@as "))
items = [i for i in items if i != item] + ([item] if op == "add" else [])
subprocess.run(["gsettings", "set", "org.gnome.shell", key, str(items)], check=True)
PY
}

[ "$(id -u)" -ne 0 ] || die "Run this as your normal user, without sudo."

if [ "${1:-}" = "--uninstall" ]; then
  gs_list remove enabled-extensions "$UUID" || true
  gs_list remove favorite-apps supernova.desktop || true
  rm -rf "$EXT" "$APPS/supernova.desktop" "$ICONS/supernova.svg"
  say "Supernova removed. Your models in ~/Supernova and settings in ~/.config/supernova were kept."
  say "Log out and back in to finish."
  exit 0
fi

if [ "${1:-}" = "--doctor" ]; then
  say "GNOME:        $(gnome-shell --version 2>/dev/null || echo MISSING)"
  say "Session:      ${XDG_SESSION_TYPE:-unknown}"
  say "llama-server: $(command -v llama-server || echo MISSING)"
  say "Extension:    $(gnome-extensions info "$UUID" 2>/dev/null | grep -E 'State|Enabled' | tr '\n' ' ' || true)"
  say "Brain:        $("$EXT/supernova-brain" --version 2>&1 || echo MISSING)"
  say "Models:"; find -L "$HOME/Supernova/models" -name '*.gguf' 2>/dev/null || true
  say "Recent errors:"; journalctl --user -b --no-pager 2>/dev/null | grep -i supernova | tail -n 15 || true
  [ -f "$HOME/.cache/supernova/llama.log" ] && { say "Model log:"; tail -n 15 "$HOME/.cache/supernova/llama.log"; }
  exit 0
fi

command -v gnome-shell >/dev/null || die "GNOME Shell was not found. Supernova needs the GNOME desktop."
VER=$(gnome-shell --version | grep -oE '[0-9]+' | head -n1)
[ "$VER" -ge 46 ] && [ "$VER" -le 51 ] || die "GNOME $VER is not supported yet (46 to 51)."

if command -v pacman >/dev/null; then
  need=()
  command -v python3 >/dev/null || need+=(python)
  command -v notify-send >/dev/null || need+=(libnotify)
  command -v canberra-gtk-play >/dev/null || need+=(libcanberra)
  if ! command -v llama-server >/dev/null; then
    need+=(llama-cpp)
    if lspci 2>/dev/null | grep -qiE '(vga|3d).*nvidia'; then need+=(ggml-cuda); else need+=(ggml-vulkan); fi
  fi
  if [ "${#need[@]}" -gt 0 ]; then
    say "Installing: ${need[*]} (type your password if asked)"
    sudo pacman -S --needed "${need[@]}" || die "pacman failed. Run 'sudo pacman -Syu' first, then run me again."
  fi
fi

say "Installing Supernova…"
rm -rf "$EXT"
mkdir -p "$EXT/schemas" "$EXT/icons" "$APPS" "$ICONS" "$HOME/Supernova/models"
