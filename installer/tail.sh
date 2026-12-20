
[ -f "$0" ] || die "Save this file first, then run: bash supernova-install.sh"
sed '1,/^__PAYLOAD__$/d' "$0" | base64 -d | gunzip > "$EXT/supernova-brain" || die "The embedded program is damaged. Download the installer again."
chmod 755 "$EXT/supernova-brain"
"$EXT/supernova-brain" --version >/dev/null 2>&1 || die "The Supernova program cannot start. Try: sudo pacman -S gcc-libs"
cp "$EXT/icons/supernova.svg" "$ICONS/supernova.svg"
glib-compile-schemas "$EXT/schemas"
# Top bar only: no app entry, and clean up the dash pin from older versions.
gs_list remove favorite-apps supernova.desktop || true
rm -f "$APPS/supernova.desktop"
# Corner popup is off (open with F3 or the top bar star); it can be re-enabled in Settings.
GSETTINGS_SCHEMA_DIR="$EXT/schemas" gsettings set org.gnome.shell.extensions.supernova hot-corner false || true
gs_list remove disabled-extensions "$UUID" || true
gs_list add enabled-extensions "$UUID"
gsettings set org.gnome.shell disable-user-extensions false

echo
say "Done!"
say "1. LOG OUT and log back in (Wayland needs this once)."
say "2. Put your model .gguf (and its mmproj .gguf, for vision) in: $HOME/Supernova/models"
say "3. Press F3 or click the star in the top bar."
exit 0
__PAYLOAD__
