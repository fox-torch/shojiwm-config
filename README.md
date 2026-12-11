# shojiwm-config

Custom Liquid Glass desktop configuration for [ShojiWM](https://github.com/bea4dev/ShojiWM) with zero-padding maximize, XWayland drag handle bar, and unified GTK3/GTK4 caption buttons.

## Highlights

- **Refractive Liquid Glass Shaders**: Custom GLSL shaders (`src/effect/*.frag`) with configurable tint/transparency (`liquid-glass.json`, `launcher-glass.json`), dark theme + orange accent, and no drag-wobble animation.
- **Zero-Padding Maximize**: `MAXIMIZED_WINDOW_PADDING = 0` so maximized windows snap cleanly flush to screen edges while respecting the taskbar usable area.
- **XWayland CSD Slicer Support (`src/md3e/decoration.tsx`)**: Prevents `xwayland-satellite` fallback white bars and double caption buttons on apps like Bambu Studio / OrcaSlicer / PrusaSlicer / Steam / Spotify, while adding a seamless 22px drag handle bar (`DragHandleBar`) so X11 wxWidgets windows can be dragged naturally on Wayland.
- **Unified GTK3/GTK4 Caption Buttons (`gtk/`)**: Aligns GTK3/GTK4 headerbar window controls (`:minimize,maximize,close`) with ShojiWM's circular hover / rounded-square active bubble style.

## Install

```bash
./install.sh
```

## License

MIT License
