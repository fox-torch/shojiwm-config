#!/usr/bin/env bash
set -euo pipefail
mkdir -p "${HOME}/.config/shojiwm"
cp -r src package.json tsconfig.json .editorconfig liquid-glass.json launcher-glass.json "${HOME}/.config/shojiwm/"
echo "Copied ShojiWM config to ${HOME}/.config/shojiwm"
echo "Optional: append gtk/gtk-4.0/caption-buttons.css and gtk/gtk-3.0/caption-buttons.css to your ~/.config/gtk-{3,4}.0/gtk.css"
