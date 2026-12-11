import {
  COMPOSITOR,
  backdropSource,
  beginKeyBindingRegistration,
  beginPointerConfigRegistration,
  commitKeyBindingRegistration,
  commitPointerConfigRegistration,
  compileEffect,
  compileLayerEffect,
  dualKawaseBlur,
  computed,
  effect,
  signal,
  shaderStage,
  loadShader,
  layerSource,
  type DisplayConfigDraft,
  type OutputTransform,
  compilePopupEffect,
  popupSource,
  DefaultComposition,
} from "shoji_wm";
import { createIpcServer } from "shoji_wm/ipc";
import {
  HybridWindowManager,
  WINDOW_STATE_MINIMIZED,
  WINDOW_STATE_MINIMIZE_VISUAL_IDLE,
} from "./window-manager";
import { createWindowGrid } from "./window-grid";
import { createFlip3D } from "./flip-3d";
import { installDragAndDrop } from "./drag-and-drop";
import { createWindowComposition, windowStackOrder } from "./window-composition";
import {
  DRAG_FX_ACTIVE,
  dragWobbleEffect,
  installDragEffect,
  uninstallDragEffect,
} from "./drag-effect";
import {
  captionButtonAt,
  decorationPolicy,
  installFocusFade,
  naturalRootRect,
} from "./md3e/decoration";
import { currentScheme, schemeFrom, setTheme, type Scheme } from "./md3e/theme";

COMPOSITOR.env.apply({
  QT_QPA_PLATFORM: "wayland;xcb",
  QT_QPA_PLATFORMTHEME: "qt6ct",
  QT_IM_MODULE: "fcitx",
  XMODIFIERS: "@im=fcitx",
  SDL_IM_MODULE: "fcitx",
  GLFW_IM_MODULE: "ibus",
  ELECTRON_OZONE_PLATFORM_HINT: "wayland",
});
COMPOSITOR.env.publish();

COMPOSITOR.cursor.configure({
  theme: "Adwaita",
  size: 24,
});

// The lid belongs to systemd-logind, not to this config: a config-side
// policy acting on switch events both slept on phantom closes and missed a
// real one (2026-11-26, battery drained to the UPower cutoff). logind.conf.d
// sets HandleLidSwitch* to suspend, including Docked: the kernel-forced
// phantom HDMI output makes this machine always look docked to logind.

COMPOSITOR.process.once("GTK-CSD-control-buttons", {
  command: "gsettings set org.gnome.desktop.wm.preferences button-layout ':minimize,maximize,close'",
  runPolicy: "once-per-session",
});

// Material 3 Expressive frames (./md3e) for clients that want server-side
// decorations; the rest keep their own and get our corners and shadow.
COMPOSITOR.window.decoration.configure(decorationPolicy);
installFocusFade();

// Legacy KDE decoration protocol (GTK 3 / wxWidgets apps such as Bambu Studio):
// default to "client" so apps with custom titlebars/headerbars never end up with
// duplicate minimize/maximize/close buttons; apps that explicitly request SSD
// still get our Liquid Glass frame.
COMPOSITOR.window.decoration.kdeDefaultMode(() => "client");

// low-latency: render each frame only once the previous is on screen (was throughput = +1 frame of input latency)
COMPOSITOR.rendering.framePacing = (output) => output.name === "HDMI-A-1" ? "throughput" : "low-latency";

// select your GPU
COMPOSITOR.gpu.selectRender(gpus => gpus.find(gpu => gpu.outputs && gpu.outputs.length > 0));

const HYBRID_WINDOW_MANAGER = new HybridWindowManager(naturalRootRect);

// Window switcher (Super+Tab): "flip-3d" stacks the windows in 3D
// (./flip-3d.tsx), "grid" lays them out side by side (./window-grid.tsx).
const WINDOW_SWITCHER_STYLE = "grid" as "flip-3d" | "grid";
const WINDOW_SWITCHER = (
  WINDOW_SWITCHER_STYLE === "grid" ? createWindowGrid : createFlip3D
)({
  windowManager: HYBRID_WINDOW_MANAGER,
  stackOrder: (window) => windowStackOrder(HYBRID_WINDOW_MANAGER, window),
  // The grid's selected card: its title bar buttons work.
  titlebarButtonAt: captionButtonAt,
});

// Drag and drop: the dragged image on a card with the action and the kind of
// data, flying back when a drop is refused (./drag-and-drop.tsx).
installDragAndDrop();
COMPOSITOR.rendering.composition = (output) =>
  WINDOW_SWITCHER.compose(output) ?? <DefaultComposition />;

// Window backdrop effects end with this stage so they can fade back in after
// the switcher closes.
const backdropFade = () =>
  shaderStage(loadShader("./src/effect/backdrop-fade.frag"), {
    uniforms: { strength: WINDOW_SWITCHER.backdropStrength },
  });
const HOT_RELOAD_WINDOW_MANAGER_STATE = "config.hybrid-window-manager";
const HOT_RELOAD_THEME = "config.md3e-theme";

COMPOSITOR.onDisable((event) => {
  disposeRemotePassthroughEffect();
  if (event.isReloading) {
    const snapshot = HYBRID_WINDOW_MANAGER.snapshot();
    event.persist(HOT_RELOAD_WINDOW_MANAGER_STATE, snapshot);
    event.persist(HOT_RELOAD_THEME, currentScheme.peek());
  }
  HYBRID_WINDOW_MANAGER.dispose();
});

COMPOSITOR.onEnable((event) => {
  if (event.isReloading) {
    const theme = event.restore<Scheme>(HOT_RELOAD_THEME);
    if (theme) {
      setTheme(theme);
    }
    const snapshot = event.restore<
      ReturnType<typeof HYBRID_WINDOW_MANAGER.snapshot>
    >(HOT_RELOAD_WINDOW_MANAGER_STATE);
    if (snapshot) {
      HYBRID_WINDOW_MANAGER.restore(snapshot);
    }
  }
  const initialFocused = HYBRID_WINDOW_MANAGER.listWindows().find((w) =>
    w.isFocused(),
  );
  if (initialFocused) {
    remotePassthroughPausedSignal.value = false;
    focusedWindowSignal.value = initialFocused;
  }
});

// ---------------------------------------------------------------------------
// External IPC: expose the workspace layout to clients such as the bar.
//   workspaces.get           -> WorkspacesView                     (request/response)
//   workspaces.switch        { direction: -1 | 1 }                 (command)
//   workspaces.activate      { monitor: string, index: number }    (command)
//   workspaces.toggleTiling  { monitor?: string }                  (command)
//   workspaces.changed       -> WorkspacesView                     (broadcast)
//   windows.activate         { windowId: string }                  (command)
//   windows.kill             { identifier: string }                (command)
//   dock.proximity           { monitor: string, inside: bool }    (broadcast)
//   theme.set                { dark, primary, surface, ... }       (command)
//   outputs.setHdmiMode      { mode: "ipad"|"presentation"|"none" } (command)
// ---------------------------------------------------------------------------
const WORKSPACE_IPC = createIpcServer();
let lastWorkspacesJson = "";
let workspaceBroadcastQueued = false;

function broadcastWorkspaces() {
  const view = HYBRID_WINDOW_MANAGER.viewForIpc();
  const json = JSON.stringify(view);
  if (json === lastWorkspacesJson) {
    return;
  }
  lastWorkspacesJson = json;
  WORKSPACE_IPC.broadcast("workspaces.changed", view);
}

function reconfigureProtocolWorkspaces() {
  COMPOSITOR.workspace.reconfigure();
}

// Coalesce many state mutations within one tick into a single diffed broadcast.
function scheduleWorkspaceBroadcast() {
  // Protocol state must be staged before the current runtime response is
  // written; otherwise key bindings/Waybar activations only reach external
  // bars on a later, unrelated runtime request.
  reconfigureProtocolWorkspaces();
  if (workspaceBroadcastQueued) {
    return;
  }
  workspaceBroadcastQueued = true;
  void Promise.resolve().then(() => {
    workspaceBroadcastQueued = false;
    broadcastWorkspaces();
  });
}

// Workspaces a bar asked to create (by number). The view lists only
// workspaces with windows plus the active one, so these are listed as well
// until they show up there on their own.
const requestedWorkspaces = new Map<string, Set<number>>();

COMPOSITOR.workspace.configure(() => {
  const view = HYBRID_WINDOW_MANAGER.viewForIpc();
  return {
    groups: view.monitors.map((monitor) => {
      const listed = new Set(monitor.workspaces.map((workspace) => workspace.index));
      const requested = requestedWorkspaces.get(monitor.name) ?? new Set();
      for (const index of requested) {
        if (listed.has(index)) {
          requested.delete(index);
        }
      }
      const workspaces = [
        ...monitor.workspaces,
        ...[...requested].map((index) => ({ index, active: false, windowCount: 0 })),
      ].sort((a, b) => a.index - b.index);
      return {
        id: monitor.name,
        outputs: [monitor.name],
        workspaces: workspaces.map((workspace) => ({
          id: `${monitor.name}:${workspace.index}`,
          name: String(workspace.index),
          coordinates: [Math.max(0, workspace.index - 1)],
          active: workspace.active,
          hidden:
            !workspace.active &&
            workspace.windowCount === 0 &&
            !requested.has(workspace.index),
        })),
      };
    }),
  };
});

// ext-workspace `create_workspace`: the name is the workspace number.
COMPOSITOR.workspace.event.onCreate((event) => {
  const index = Number(event.name);
  if (!event.groupId || !Number.isInteger(index) || index < 1) {
    return;
  }
  const requested = requestedWorkspaces.get(event.groupId) ?? new Set<number>();
  requested.add(index);
  requestedWorkspaces.set(event.groupId, requested);
  scheduleWorkspaceBroadcast();
});

COMPOSITOR.workspace.event.onActivate((event) => {
  const [monitor, rawIndex] = event.workspaceId.split(":");
  const index = Number(rawIndex);
  if (!monitor || !Number.isInteger(index) || index < 1) {
    return;
  }
  HYBRID_WINDOW_MANAGER.activate(monitor, index);
  scheduleWorkspaceBroadcast();
});

// The color scheme of the frames, sent by shoji-bar-4 (./md3e/theme.ts).
WORKSPACE_IPC.handle("theme.set", (params) => {
  const scheme = schemeFrom(params);
  if (scheme) {
    setTheme(scheme);
  }
});

// HDMI-A-1's personality. The connector is kernel-forced for the
// iPad phantom, so what is actually attached is sensed outside the
// kernel (hdmi-mode-detect: udev events + a slow timer) and reported
// here. The output factory below reads hdmiMode; applying a new mode
// just re-runs that factory — no config reload, no state file.
type HdmiMode = "ipad" | "presentation" | "none";
// Start from the layout actually in effect, not a fixed guess: a config
// reload that re-decides the mode from scratch flaps the outputs (the
// phantom appears, eDP jumps +1920, then the sensor corrects it back) and
// every flap throws the open windows somewhere else. The sensor remains
// the authority and corrects this on the next device event or timer run.
function initialHdmiMode(): HdmiMode {
  const outputs = COMPOSITOR.output.outputs;
  const hdmi = outputs.find((output) => output.name === "HDMI-A-1");
  if (!hdmi?.enabled) {
    return "none";
  }
  const edp = outputs.find((output) => output.name === "eDP-1");
  return edp !== undefined && edp.position.x >= 1920 ? "ipad" : "presentation";
}
let hdmiMode: HdmiMode = initialHdmiMode();
let hdmiModeTimer: ReturnType<typeof setTimeout> | undefined;
let tabletSide: "left" | "right" | "top" = "left";
let tabletScale: number = 1.0;

function applyHdmiMode(mode: HdmiMode) {
  hdmiMode = mode;
  COMPOSITOR.output.reconfigure();
  const action = mode === "ipad" ? "start" : "stop";
  for (const unit of ["shoji-ipad-od.service", "iproxy-ipad.service"]) {
    COMPOSITOR.process.spawn({
      command: ["systemctl", "--user", action, unit],
    });
  }
}

WORKSPACE_IPC.handle("outputs.setHdmiMode", (params) => {
  const req = params as
    | { mode?: string; side?: string; scale?: number; immediate?: boolean }
    | undefined;
  let layoutChanged = false;
  if (req?.side === "left" || req?.side === "right" || req?.side === "top") {
    if (req.side !== tabletSide) {
      tabletSide = req.side;
      layoutChanged = true;
    }
  }
  if (typeof req?.scale === "number" && req.scale >= 0.75 && req.scale <= 2.5) {
    if (Math.abs(req.scale - tabletScale) > 0.001) {
      tabletScale = req.scale;
      layoutChanged = true;
    }
  }
  const mode = req?.mode;
  const validMode = mode === "ipad" || mode === "presentation" || mode === "none";
  if (!validMode) {
    if (layoutChanged) {
      COMPOSITOR.output.reconfigure();
    }
    return { ok: true, hdmiMode, tabletSide, tabletScale };
  }
  if (mode === hdmiMode && !layoutChanged) {
    return { ok: true, hdmiMode, tabletSide, tabletScale };
  }
  if (req?.immediate) {
    if (hdmiModeTimer !== undefined) {
      clearTimeout(hdmiModeTimer);
      hdmiModeTimer = undefined;
    }
    applyHdmiMode(mode);
    return { ok: true, hdmiMode, tabletSide, tabletScale };
  }
  // Coalesce bursts: a flapping cable must not reconfigure the
  // outputs in a loop. The latest mode wins after a short settle.
  if (hdmiModeTimer !== undefined) {
    clearTimeout(hdmiModeTimer);
  }
  hdmiModeTimer = setTimeout(() => {
    hdmiModeTimer = undefined;
    applyHdmiMode(mode);
  }, 400);
  return { ok: true, scheduled: mode };
});

interface UserDisplayOverride {
  enabled?: boolean;
  resolution?: { width: number; height: number; refreshRate?: number } | "best";
  position?: { x: number; y: number } | "auto";
  scale?: number;
  transform?: OutputTransform;
}

let userDisplayOverrides: Record<string, UserDisplayOverride> = {};

WORKSPACE_IPC.handle("outputs.list", () => {
  return {
    outputs: COMPOSITOR.output.outputs.map((o) => ({
      name: o.name,
      description: o.description ?? "",
      make: o.make ?? "",
      model: o.model ?? "",
      enabled: o.enabled,
      resolution: o.resolution ?? null,
      position: o.position,
      scale: o.scale,
      transform: o.transform ?? "normal",
      availableModes: o.availableModes ?? [],
      hdrSupported: o.hdrSupported,
    })),
    overrides: userDisplayOverrides,
    hdmiMode,
    tabletSide,
    tabletScale,
  };
});

WORKSPACE_IPC.handle("outputs.set", (params) => {
  const req = params as
    | { overrides?: Record<string, UserDisplayOverride | null>; reset?: boolean }
    | undefined;
  if (req?.reset) {
    userDisplayOverrides = {};
  } else if (req?.overrides && typeof req.overrides === "object") {
    for (const [name, entry] of Object.entries(req.overrides)) {
      if (entry === null) {
        delete userDisplayOverrides[name];
      } else {
        userDisplayOverrides[name] = {
          ...(userDisplayOverrides[name] ?? {}),
          ...entry,
        };
      }
    }
  }
  COMPOSITOR.output.reconfigure();
  return { ok: true, overrides: userDisplayOverrides };
});

WORKSPACE_IPC.handle("workspaces.get", () =>
  HYBRID_WINDOW_MANAGER.viewForIpc(),
);
WORKSPACE_IPC.handle("workspaces.switch", (params) => {
  const direction = (params as { direction?: number } | undefined)?.direction;
  HYBRID_WINDOW_MANAGER.switchWorkspace(direction === -1 ? -1 : 1);
  scheduleWorkspaceBroadcast();
});
WORKSPACE_IPC.handle("workspaces.activate", (params) => {
  const request = params as { monitor?: string; index?: number } | undefined;
  if (request?.monitor && typeof request.index === "number") {
    HYBRID_WINDOW_MANAGER.activate(request.monitor, request.index);
    scheduleWorkspaceBroadcast();
  }
});
WORKSPACE_IPC.handle("workspaces.toggleTiling", (params) => {
  const monitor = (params as { monitor?: string } | undefined)?.monitor;
  if (monitor) {
    HYBRID_WINDOW_MANAGER.toggleWorkspaceTilingForMonitor(monitor);
  } else {
    HYBRID_WINDOW_MANAGER.toggleCurrentWorkspaceTiling();
  }
  scheduleWorkspaceBroadcast();
});
WORKSPACE_IPC.handle("windows.activate", (params) => {
  const windowId = (params as { windowId?: string } | undefined)?.windowId;
  if (typeof windowId === "string") {
    HYBRID_WINDOW_MANAGER.activateWindowById(windowId);
    scheduleWorkspaceBroadcast();
  }
});

// Force-kill a window's process, for the taskbar's context menu. The bar
// names the window by its ext-foreign-toplevel identifier, the key the
// capture clients use; the pid comes from the window's socket credentials.
WORKSPACE_IPC.handle("windows.kill", (params) => {
  const identifier = (params as { identifier?: string } | undefined)
    ?.identifier;
  if (typeof identifier !== "string" || identifier.length === 0) {
    return;
  }
  const windows = HYBRID_WINDOW_MANAGER.listWindows();
  const win = windows.find((w) => {
    const ftid: unknown = (w as { foreignToplevelId?: unknown })
      .foreignToplevelId;
    const value =
      typeof ftid === "function"
        ? (ftid as () => unknown).call(w)
        : ftid;
    return value === identifier;
  });
  const pid = win?.pid;
  if (typeof pid !== "number" || pid <= 0) {
    return;
  }
  // The pid belongs to the whole client process, and one process
  // often hosts many windows (Dolphin, Edge, ...). Force-killing
  // it would take every one of those windows down with the target,
  // so only force-kill when the process owns this window alone.
  // When it owns more, close just the target window instead.
  const siblings = windows.filter((w) => w.pid === pid).length;
  if (siblings <= 1) {
    COMPOSITOR.process.spawn({ command: ["kill", "-9", String(pid)] });
    return;
  }
  const close = (win as { close?: unknown }).close;
  if (typeof close === "function") {
    (close as () => void).call(win);
  }
});

// ---------------------------------------------------------------------------
// Dock proximity: watch the pointer and broadcast enter/leave for the bottom
// strip of each monitor. The bar uses this in place of a layer-shell trigger
// surface (which would otherwise capture clicks meant for the windows below).
// ---------------------------------------------------------------------------
// Two thresholds with hysteresis:
//   - SHOW: pointer must be in the bottom 10px to trigger reveal
//   - HIDE: once visible, pointer must leave the bottom 120px to dismiss
// This gives a precise "reach for the dock" trigger while keeping the dock
// stable once the user is interacting with it (so brushing the cursor a few
// dozen pixels above the dock body does not flicker it away).
const DOCK_SHOW_ZONE_PX = 10;
const DOCK_HIDE_ZONE_PX = 120;
const dockProximityByMonitor = new Map<string, boolean>();

function pointerInBottomStrip(
  monitor: string,
  pointerX: number,
  pointerY: number,
  stripPx: number,
): boolean {
  const output = COMPOSITOR.output.get(monitor);
  if (!output || !output.resolution) {
    return false;
  }
  const width = output.resolution.width / output.scale;
  const height = output.resolution.height / output.scale;
  const left = output.position.x;
  const top = output.position.y;
  const right = left + width;
  const bottom = top + height;
  return (
    pointerX >= left &&
    pointerX < right &&
    pointerY >= bottom - stripPx &&
    pointerY < bottom
  );
}

function nextDockProximity(
  monitor: string,
  pointerX: number,
  pointerY: number,
  onTrackedMonitor: boolean,
): boolean {
  if (!onTrackedMonitor) return false;
  const wasInside = dockProximityByMonitor.get(monitor) === true;
  // While outside, only the narrow show-zone counts (10px).
  // While inside, the wide hide-zone keeps it open (120px).
  return pointerInBottomStrip(
    monitor,
    pointerX,
    pointerY,
    wasInside ? DOCK_HIDE_ZONE_PX : DOCK_SHOW_ZONE_PX,
  );
}

function updateDockProximity(monitor: string, inside: boolean) {
  if (dockProximityByMonitor.get(monitor) === inside) {
    return;
  }
  dockProximityByMonitor.set(monitor, inside);
  WORKSPACE_IPC.broadcast("dock.proximity", { monitor, inside });
}

// Snap-zone preview: broadcast the active snap rect (floating edge zones, or the
// opened tiling slot) to the bar, which renders the rounded preview overlay.
//   snap.preview  { monitor, rect: {x,y,w,h} | null, kind: "floating"|"tiling" }
let lastSnapJson = "";
HYBRID_WINDOW_MANAGER.setSnapPreviewBroadcaster((preview) => {
  const json = JSON.stringify(preview);
  if (json === lastSnapJson) {
    return;
  }
  lastSnapJson = json;
  WORKSPACE_IPC.broadcast("snap.preview", preview);
});

HYBRID_WINDOW_MANAGER.setWorkspaceChangeBroadcaster(() => {
  scheduleWorkspaceBroadcast();
});

COMPOSITOR.onDisable(() => {
  WORKSPACE_IPC.close();
});

COMPOSITOR.process.once("fcitx5", {
  command: "fcitx5 -d",
  runPolicy: "once-per-session",
});

// The session's shell: shoji-bar-4 (~/.config/shoji-bar-4), the bar, dock,
// panels, launcher, notifications and wallpaper, in the same Material 3
// Expressive style. It sends its color scheme here (`theme.set`).
const SHELL = `${process.env.HOME}/.local/bin/shoji-bar-4`;
// Run the shell as a managed service (the same pattern as the cliphist
// watchers and the polkit agent below): if the bar ever exits, the
// compositor restarts it instead of leaving the session without a
// shell until the next login. (2026-12-01: the bar died silently
// mid-session with no log anywhere; a one-shot spawn has no way back.)
COMPOSITOR.process.service("shell", {
  command: `mkdir -p ~/.local/state/shoji-bar-4 && exec ${SHELL} 2>>~/.local/state/shoji-bar-4/shell.log`,
  restart: "on-exit",
});
// cliphist clipboard history watchers. Text and image need separate watchers;
// run as services so they are restarted if they ever exit.
COMPOSITOR.process.service("cliphist-text", {
  command: ["wl-paste", "--type", "text", "--watch", "cliphist", "store"],
  restart: "on-exit",
});
COMPOSITOR.process.service("cliphist-image", {
  command: ["wl-paste", "--type", "image", "--watch", "cliphist", "store"],
  restart: "on-exit",
});

// polkit authentication agent: without it, GUI privilege prompts (disks,
// software, system settings) fail silently in this session.
COMPOSITOR.process.service("polkit-agent", {
  command: ["/usr/lib/policykit-1-gnome/polkit-gnome-authentication-agent-1"],
  restart: "on-exit",
});


// ---------------------------------------------------------------------------
// Remote desktop / VM shortcut passthrough:
// When a remote-control session window (RustDesk remote desktop, Remmina,
// Moonlight, virt-viewer, etc.) is focused, dynamically unbind OS/WM shortcuts
// (Super tap, Super+*, Alt+Tab, Shift+Kana, Super+drag/resize) so every key
// reaches the remote PC instead of triggering Ubuntu's launcher or WM actions.
// Press Super+Escape to temporarily toggle passthrough OFF/ON while staying in
// the remote window; leaving the window restores Ubuntu shortcuts automatically.
// ---------------------------------------------------------------------------
type TrackedWindow = {
  id: string;
  appId: () => string | undefined;
  title: () => string;
  isFocused: () => boolean;
};

const REMOTE_DESKTOP_APP_IDS = new Set([
  "org.remmina.remmina",
  "remmina",
  "virt-viewer",
  "remote-viewer",
  "qemu",
  "looking-glass-client",
  "com.moonlight_stream.moonlight",
  "moonlight",
  "parsec",
  "parsecd",
  "xfreerdp",
  "wlfreerdp",
  "sdl-freerdp",
  "tigervnc",
  "vncviewer",
  "realvnc",
  "anydesk",
  "krdc",
  "vinagre",
  "virtualbox",
  "virtualboxvm",
  "vmware",
  "org.gnome.connections",
  "org.gnome.boxes",
]);

function isRemoteControlWindow(win: TrackedWindow | null): boolean {
  if (!win) {
    return false;
  }
  const appId = (win.appId() ?? "").toLowerCase();
  const title = (win.title() ?? "").toLowerCase();
  if (appId.includes("rustdesk")) {
    // Engage passthrough on active remote session windows (e.g.
    // "user@host - Remote Desktop - RustDesk"), leaving the main lobby
    // window ("rustdesk") with normal Ubuntu shortcuts.
    return title !== "" && title !== "rustdesk";
  }
  if (REMOTE_DESKTOP_APP_IDS.has(appId)) {
    return true;
  }
  return (
    appId.includes("virt-viewer") ||
    appId.includes("remote-viewer") ||
    appId.includes("freerdp") ||
    appId.includes("vncviewer") ||
    appId.includes("moonlight")
  );
}

const focusedWindowSignal = signal<TrackedWindow | null>(null);
const remotePassthroughPausedSignal = signal<boolean>(false);
let currentPassthroughActive = false;

let fpsCounter = false;
let profileEnabled = false;

// shoji-bar-4's launcher and panels, on the monitor under the cursor
// (`shoji-bar-4 msg ...`, see ~/.config/shoji-bar-4/src/ipc.rs).
function toggleOnCurrentMonitor(panel: string) {
  const monitor = HYBRID_WINDOW_MANAGER.getCurrentMonitorName();
  COMPOSITOR.process.spawn({ command: `${SHELL} msg toggle ${panel} "${monitor}"` });
}

function notifyRemotePassthrough(enabled: boolean) {
  COMPOSITOR.process.spawn({
    command: [
      "notify-send",
      "-a",
      "ShojiWM",
      "-t",
      "1800",
      "-h",
      "string:x-canonical-private-synchronous:shoji-remote-passthrough",
      enabled ? "リモートキー透過: ON" : "リモートキー透過: OFF",
      enabled
        ? "Win / Alt+Tab などのキーをリモートPCへ送信中 (Super+Esc で切替)"
        : "Ubuntu側のショートカットを有効化中 (Super+Esc で透過再開)",
    ],
  });
}

function toggleRemotePassthrough() {
  const focused = focusedWindowSignal.peek();
  if (!isRemoteControlWindow(focused)) {
    return;
  }
  const nextPaused = !remotePassthroughPausedSignal.peek();
  remotePassthroughPausedSignal.value = nextPaused;
  notifyRemotePassthrough(!nextPaused);
}

function registerMediaKeyBindings() {
  COMPOSITOR.key.bind("play", "XF86AudioPlay", () => {
    COMPOSITOR.process.spawn({ command: "playerctl play-pause" });
  });
  COMPOSITOR.key.bind("pause", "XF86AudioPause", () => {
    COMPOSITOR.process.spawn({ command: "playerctl play-pause" });
  });
  COMPOSITOR.key.bind("next", "XF86AudioNext", () => {
    COMPOSITOR.process.spawn({ command: "playerctl next" });
  });
  COMPOSITOR.key.bind("prev", "XF86AudioPrev", () => {
    COMPOSITOR.process.spawn({ command: "playerctl previous" });
  });
}

function registerRemotePassthroughKeyBindings() {
  registerMediaKeyBindings();
  COMPOSITOR.key.bind("remote-passthrough-toggle", "Super+Escape", toggleRemotePassthrough);
}

function registerNormalKeyBindings() {
  COMPOSITOR.key.bind("terminal", "Super+T", () => {
    COMPOSITOR.process.spawn({ command: ["foot"] });
  });

  // if kwallet6 is used as the password store, be sure to add the --password-store=kwallet6 flag
  COMPOSITOR.key.bind("chrome", "Super+B", () => {
    COMPOSITOR.process.spawn({
      command:
        "microsoft-edge-stable",
    });
  });

  COMPOSITOR.key.bind("discord", "Super+D", () => {
    COMPOSITOR.process.spawn({
      command:
        "discord --ozone-platform=wayland --enable-wayland-ime --enable-features=UseOzonePlatform,AcceleratedVideoDecodeLinuxGL,AcceleratedVideoDecodeLinuxZeroCopyGL,VaapiIgnoreDriverChecks --ignore-gpu-blocklist",
    });
  });

  COMPOSITOR.key.bind("dolphin", "Super+E", () => {
    COMPOSITOR.process.spawn({ command: "env QT_QPA_PLATFORM=wayland QT_QPA_PLATFORMTHEME=kde dolphin" });
  });

  registerMediaKeyBindings();
  COMPOSITOR.key.bind("remote-passthrough-toggle", "Super+Escape", toggleRemotePassthrough);

  COMPOSITOR.key.bind("launcher", "Super+A", () => toggleOnCurrentMonitor("launcher"));
  // Super tap: fires on a quick release (within 300 ms) with no other key/button pressed in between.
  COMPOSITOR.key.bind("launcher-tap", "Super", () => toggleOnCurrentMonitor("launcher"), {
    on: "release",
    within: 300,
  });
  COMPOSITOR.key.bind("quick-settings", "Super+N", () => toggleOnCurrentMonitor("quick-settings"));
  COMPOSITOR.key.bind("calendar", "Super+C", () => toggleOnCurrentMonitor("calendar"));
  // The clipboard's history, as the cliphist watchers above keep it.
  COMPOSITOR.key.bind("clipboard", "Super+V", () => toggleOnCurrentMonitor("clipboard"));
  // Lock the session. No monitor argument: a lock covers every screen there is,
  // and the shell refuses to expose an unlock over the same socket.
  COMPOSITOR.key.bind("lock", "Super+L", () => {
    COMPOSITOR.process.spawn({ command: `${SHELL} msg lock` });
  });

  COMPOSITOR.key.bind("screenshot", "Super+P", () => {
    COMPOSITOR.process.spawn({
      command: `${process.env.HOME}/.local/bin/shoji-shot.sh`,
    });
  });
  COMPOSITOR.key.bind("screenshot-freeze", "Super+Ctrl+P", () => {
    COMPOSITOR.process.spawn({
      command: `${process.env.HOME}/.local/bin/shoji-shot.sh`,
    });
  });
  // Win+Shift+S-style snip: copy to clipboard immediately + notification with Edit/Save.
  COMPOSITOR.key.bind("screenshot-snip", "Super+Shift+S", () => {
    COMPOSITOR.process.spawn({
      command: `${process.env.HOME}/.local/bin/shoji-snip.sh`,
    });
  });
  // Open the most recent screenshot in Shoji Snap editor on demand.
  COMPOSITOR.key.bind("screenshot-edit-last", "Super+Shift+E", () => {
    COMPOSITOR.process.spawn({
      command: `${process.env.HOME}/.local/bin/shoji-snap`,
    });
  });
  // Toggle region MP4 screen recording (wf-recorder).
  COMPOSITOR.key.bind("screen-record-toggle", "Super+Shift+R", () => {
    COMPOSITOR.process.spawn({
      command: `${process.env.HOME}/.local/bin/shoji-record.sh mp4`,
    });
  });
  // Kana toggle: physical Shift+Hiragana_Katakana (HKTG, xkb keycode 101) is
  // consumed here before fcitx5; the helper injects the mode-select key so Mozc
  // switches hiragana<->katakana like the owner's Windows IME.
  COMPOSITOR.key.bind("kana-toggle", "Shift+code:101", () => {
    COMPOSITOR.process.spawn({
      command: `${process.env.HOME}/.local/bin/shoji-kana-toggle.sh`,
    });
  });

  COMPOSITOR.key.bind("toggle-tiling-mode", "Super+S", () => {
    HYBRID_WINDOW_MANAGER.toggleCurrentWorkspaceTiling();
    scheduleWorkspaceBroadcast();
  });
  COMPOSITOR.key.bind("window-switcher", "Super+Tab", () => {
    WINDOW_SWITCHER.open(HYBRID_WINDOW_MANAGER.getCurrentMonitorName());
  });
  COMPOSITOR.key.bind("window-switcher-alt", "Alt+Tab", () => {
    WINDOW_SWITCHER.open(HYBRID_WINDOW_MANAGER.getCurrentMonitorName());
  });
  COMPOSITOR.key.bind("window-switcher-alt-back", "Alt+Shift+Tab", () => {
    WINDOW_SWITCHER.open(HYBRID_WINDOW_MANAGER.getCurrentMonitorName());
  });
  COMPOSITOR.key.bind("close-focused-window", "Super+Q", () => {
    HYBRID_WINDOW_MANAGER.closeFocusedWindow();
  });
  COMPOSITOR.key.bind("toggle-focused-window-maximize", "Super+M", () => {
    HYBRID_WINDOW_MANAGER.toggleFocusedWindowMaximize();
  });
  COMPOSITOR.key.bind("toggle-focused-window-fullscreen", "Super+F", () => {
    HYBRID_WINDOW_MANAGER.toggleFocusedWindowFullscreen();
  });
  COMPOSITOR.key.bind("tile-focus-left-quick", "Super+Left", () => {
    HYBRID_WINDOW_MANAGER.focusTile(-1);
  });
  COMPOSITOR.key.bind("tile-focus-right-quick", "Super+Right", () => {
    HYBRID_WINDOW_MANAGER.focusTile(1);
  });
  COMPOSITOR.key.bind("tile-focus-left", "Super+Ctrl+Left", () => {
    HYBRID_WINDOW_MANAGER.focusTile(-1);
  });
  COMPOSITOR.key.bind("tile-focus-right", "Super+Ctrl+Right", () => {
    HYBRID_WINDOW_MANAGER.focusTile(1);
  });
  COMPOSITOR.key.bind("tile-move-left", "Super+Shift+Left", () => {
    HYBRID_WINDOW_MANAGER.moveFocusedTile(-1);
    scheduleWorkspaceBroadcast();
  });
  COMPOSITOR.key.bind("tile-move-right", "Super+Shift+Right", () => {
    HYBRID_WINDOW_MANAGER.moveFocusedTile(1);
    scheduleWorkspaceBroadcast();
  });
  COMPOSITOR.key.bind("window-move-workspace-prev", "Super+Shift+Up", () => {
    HYBRID_WINDOW_MANAGER.moveFocusedWindowToWorkspace(-1);
    scheduleWorkspaceBroadcast();
  });
  COMPOSITOR.key.bind("window-move-workspace-next", "Super+Shift+Down", () => {
    HYBRID_WINDOW_MANAGER.moveFocusedWindowToWorkspace(1);
    scheduleWorkspaceBroadcast();
  });
  COMPOSITOR.key.bind("workspace-prev", "Super+Ctrl+Up", () => {
    HYBRID_WINDOW_MANAGER.switchWorkspace(-1);
    scheduleWorkspaceBroadcast();
  });
  COMPOSITOR.key.bind("workspace-next", "Super+Ctrl+Down", () => {
    HYBRID_WINDOW_MANAGER.switchWorkspace(1);
    scheduleWorkspaceBroadcast();
  });

  COMPOSITOR.key.bind("fps", "Super+Shift+F", () => {
    fpsCounter = !fpsCounter;
    COMPOSITOR.debug.fpsCounter = fpsCounter;
  });

  COMPOSITOR.key.bind("profile", "Super+Shift+T", () => {
    profileEnabled = !profileEnabled;
    COMPOSITOR.debug.enableProfile(profileEnabled);
  });
}

function registerNormalPointerConfig() {
  COMPOSITOR.pointer.bindWindowMoveModifier("Super");
  COMPOSITOR.pointer.bindWindowResizeModifier("Super");
  COMPOSITOR.cursor.bindAppLockIgnoreModifier("Super");
}

function applyRemotePassthrough(active: boolean) {
  if (active === currentPassthroughActive) {
    return;
  }
  currentPassthroughActive = active;

  beginKeyBindingRegistration();
  if (active) {
    registerRemotePassthroughKeyBindings();
  } else {
    registerNormalKeyBindings();
  }
  commitKeyBindingRegistration();

  beginPointerConfigRegistration();
  if (active) {
    // Keep app-lock escape available, but stop intercepting Super+drag/resize.
    COMPOSITOR.cursor.bindAppLockIgnoreModifier("Super");
  } else {
    registerNormalPointerConfig();
  }
  commitPointerConfigRegistration();
}

const disposeRemotePassthroughEffect = effect(() => {
  const focused = focusedWindowSignal.value;
  const paused = remotePassthroughPausedSignal.value;
  const shouldPassthrough = isRemoteControlWindow(focused) && !paused;
  applyRemotePassthrough(shouldPassthrough);
});

registerNormalKeyBindings();

COMPOSITOR.output.configure((context) => {
  const display: DisplayConfigDraft = {};

  const tabletLogicalW = Math.round(1920 / tabletScale);
  const tabletLogicalH = Math.round(1440 / tabletScale);
  const edpScale = userDisplayOverrides["eDP-1"]?.scale ?? 1.0;
  const edpPhysW = context.current["eDP-1"]?.resolution?.width ?? 1920;
  const edpLogicalW = Math.round(edpPhysW / edpScale);

  const edpPos =
    hdmiMode === "ipad"
      ? tabletSide === "left"
        ? { x: tabletLogicalW, y: 0 }
        : tabletSide === "top"
          ? { x: 0, y: tabletLogicalH }
          : { x: 0, y: 0 }
      : { x: 0, y: 0 };

  display["eDP-1"] = {
    mode: "extend",
    resolution: "best",
    position: edpPos,
    scale: 1.0,
    transform: "normal",
    hdr: false,
    vrr: false,
  };
  display["eDP-2"] = {
    mode: "extend",
    resolution: "best",
    position: "auto",
    scale: 1.0,
    hdr: false,
  };
  if (hdmiMode === "ipad") {
    const tabletPos =
      tabletSide === "right"
        ? { x: edpLogicalW, y: 0 }
        : { x: 0, y: 0 };
    display["HDMI-A-1"] = {
      mode: "extend",
      resolution: { width: 1920, height: 1440, refreshRate: 50 },
      position: tabletPos,
      scale: tabletScale,
    };
  } else if (hdmiMode === "presentation") {
    // Windows-like external HDMI behavior: native best resolution/refresh rate,
    // extend cleanly to the right of eDP-1 (keeping eDP-1 anchored at 0,0),
    // and auto-scale 4K/HiDPI monitors to 150% while keeping 1080p/1440p at 100%.
    const modes = context.current["HDMI-A-1"]?.availableModes ?? [];
    const maxWidth = modes.reduce((acc, m) => Math.max(acc, m.width), 0);
    const autoScale = maxWidth >= 3200 ? 1.5 : 1.0;
    display["HDMI-A-1"] = {
      mode: "extend",
      resolution: "best",
      position: { x: edpLogicalW, y: 0 },
      scale: autoScale,
    };
  } else {
    display["HDMI-A-1"] = { mode: "disabled" };
  }
  display["DP-1"] = {
    mode: "extend",
    resolution: "best",
    position: "auto",
    scale: 1.5,
  };
  display["DP-4"] = {
    mode: "extend",
    resolution: "best",
    position: "auto",
    scale: 1.5,
  };
  display["DP-2"] = {
    mode: "extend",
    resolution: "best",
    position: "auto",
    scale: 1.6,
  };

  // Multi-monitor (2026-11-22): the former docked-mode block that
  // disabled eDP-1/eDP-2 whenever HDMI-A-1 was connected was removed,
  // so HDMI-A-1 now extends the desktop instead of replacing the panel.

  // Apply user display overrides configured via Settings (outputs.set IPC)
  for (const [name, ov] of Object.entries(userDisplayOverrides)) {
    if (name === "HDMI-A-1" && hdmiMode === "none" && ov.enabled !== true) {
      // Unplugged HDMI must stay disabled rather than being resurrected by stale scale/position overrides.
      continue;
    }
    if (ov.enabled === false) {
      display[name] = { mode: "disabled" };
      continue;
    }
    const prev = display[name];
    const base =
      prev && "mode" in prev && prev.mode === "extend"
        ? prev
        : { mode: "extend" as const, resolution: "best" as const, position: "auto" as const, scale: 1.0 };
    display[name] = {
      ...base,
      mode: "extend",
      resolution: ov.resolution ?? base.resolution ?? "best",
      position: ov.position ?? base.position ?? "auto",
      scale: ov.scale ?? base.scale ?? 1.0,
      transform: ov.transform ?? base.transform ?? "normal",
    };
  }

  return display;
});

COMPOSITOR.input.configure((input, _context) => {
  input.global = {
    touchpad: {
      tapToClick: true,
      naturalScroll: true,
      scrollMethod: "twoFinger",
      disableWhileTyping: true,
      scrollFactor: 0.3,
    },
    pointer: {
      pointerAccel: 0.0,
      accelProfile: "flat",
      motionSpace: "logical",
    },
    keyboard: {
      layout: "jp_kana94",
      options: "caps:ctrl_modifier",
      repeatRate: 60,
      repeatDelay: 250,
    },
  };

  input.device["Razer Razer Blade Keyboard"] = {
    keyboard: {
      layout: "us",
    },
  };
});

HYBRID_WINDOW_MANAGER.configureWorkspaceGestureSpeed({
  workspaceScrollFactor: 1.5,
  workspaceScrollKineticFactor: 1,
  workspaceSwitchFactor: 1,
  workspaceSwitchVelocityFactor: 1,
  // At or below this scroll speed (logical px/s) the workspace scroll
  // catches on tile snap positions (fully-on-screen edges; center for
  // maximized tiles). 0 disables snapping.
  workspaceScrollSnapMaxVelocity: 600,
  // Finger travel (logical px) needed to break out of a caught position.
  workspaceScrollSnapBreakoutPx: 48,
});

// Blur behind the regions clients ask for (ext-background-effect). Off while
// the window switcher is shown, then faded back in like the window backdrops.
const BACKGROUND_BLUR = compileEffect({
  input: backdropSource(),
  capturePadding: 24,
  invalidate: { kind: "on-source-damage-box", damagePadding: 8 },
  alpha: "preserve",
  pipeline: [dualKawaseBlur({ radius: 4, passes: 2 }), backdropFade()],
});
COMPOSITOR.effect.background_effect = computed(() =>
  WINDOW_SWITCHER.blurSuspended() ? null : BACKGROUND_BLUR,
);

const LAYER_BLUR_MASK = compileLayerEffect({
  input: backdropSource(),
  capturePadding: 24,
  invalidate: { kind: "on-source-damage-box", damagePadding: 8 },
  // The mask stage intentionally outputs transparency (the blur is clipped
  // to the layer's own alpha), so the pipeline's alpha must survive the
  // finish/display passes instead of being forced opaque.
  alpha: "preserve",
  pipeline: [
    dualKawaseBlur({ radius: 4, passes: 2 }),
    shaderStage(loadShader("./src/effect/layer-blur-mask.frag"), {
      textures: {
        layer_mask: layerSource(),
      },
      uniforms: {
        opacity_threshold: 0.25,
        mask_feather: 0.04,
      },
    }),
  ],
});

import { LAUNCHER_GLASS_CONFIG } from "./launcher-glass-config";
const launcherBlurRadius = Math.max(0, Math.round(LAUNCHER_GLASS_CONFIG.blurRadius ?? 0));
const glassBlurStage =
  launcherBlurRadius > 0
    ? [dualKawaseBlur({ radius: launcherBlurRadius, passes: launcherBlurRadius >= 4 ? 2 : 1 })]
    : [];

const PANEL_LIQUID_GLASS = compileLayerEffect({
  input: backdropSource(),
  capturePadding: 28,
  invalidate: { kind: "on-source-damage-box", damagePadding: 16 },
  alpha: "preserve",
  pipeline: [
    ...glassBlurStage,
    shaderStage(loadShader("./src/effect/layer-liquid-glass.frag"), {
      textures: {
        layer_mask: layerSource(),
      },
      uniforms: {
        opacity_threshold: 0.22,
        mask_feather: 0.04,
        bezel_px: 26.0,
        distortion_strength: LAUNCHER_GLASS_CONFIG.thickness * 0.68,
        chromatic_shift_px: LAUNCHER_GLASS_CONFIG.chromaticShift * 0.72,
        rim_strength: LAUNCHER_GLASS_CONFIG.rimStrength,
        tint_r: LAUNCHER_GLASS_CONFIG.tintR,
        tint_g: LAUNCHER_GLASS_CONFIG.tintG,
        tint_b: LAUNCHER_GLASS_CONFIG.tintB,
        tint_opacity: LAUNCHER_GLASS_CONFIG.tintOpacity,
      },
    }),
  ],
});

const BAR_LIQUID_GLASS = compileLayerEffect({
  input: backdropSource(),
  capturePadding: 16,
  invalidate: { kind: "on-source-damage-box", damagePadding: 8 },
  alpha: "preserve",
  pipeline: [
    ...glassBlurStage,
    shaderStage(loadShader("./src/effect/bar-liquid-glass.frag"), {
      textures: {
        layer_mask: layerSource(),
      },
      uniforms: {
        opacity_threshold: 0.22,
        mask_feather: 0.04,
        bezel_px: 14.0,
        distortion_strength: LAUNCHER_GLASS_CONFIG.thickness * 0.45,
        chromatic_shift_px: LAUNCHER_GLASS_CONFIG.chromaticShift * 0.50,
        rim_strength: LAUNCHER_GLASS_CONFIG.rimStrength * 0.85,
        tint_r: LAUNCHER_GLASS_CONFIG.tintR,
        tint_g: LAUNCHER_GLASS_CONFIG.tintG,
        tint_b: LAUNCHER_GLASS_CONFIG.tintB,
        tint_opacity: LAUNCHER_GLASS_CONFIG.tintOpacity,
      },
    }),
  ],
});

const LAUNCHER_LIQUID_GLASS = compileLayerEffect({
  input: backdropSource(),
  capturePadding: 36,
  invalidate: { kind: "on-source-damage-box", damagePadding: 24 },
  alpha: "preserve",
  pipeline: [
    ...glassBlurStage,
    shaderStage(loadShader("./src/effect/launcher-liquid-glass.frag"), {
      textures: {
        layer_mask: layerSource(),
      },
      uniforms: {
        opacity_threshold: 0.24,
        mask_feather: 0.04,
        glass_width_px: 620.0,
        glass_height_px: 560.0,
        glass_radius_px: LAUNCHER_GLASS_CONFIG.cornerRadiusPx,
        distortion_depth: LAUNCHER_GLASS_CONFIG.bezelDepth,
        distortion_strength: LAUNCHER_GLASS_CONFIG.thickness,
        chromatic_shift_px: LAUNCHER_GLASS_CONFIG.chromaticShift,
        glass_zoom: LAUNCHER_GLASS_CONFIG.zoom,
        strength: 1.0,
        rim_strength: LAUNCHER_GLASS_CONFIG.rimStrength,
        tint_r: LAUNCHER_GLASS_CONFIG.tintR,
        tint_g: LAUNCHER_GLASS_CONFIG.tintG,
        tint_b: LAUNCHER_GLASS_CONFIG.tintB,
        tint_opacity: LAUNCHER_GLASS_CONFIG.tintOpacity,
      },
    }),
  ],
});

COMPOSITOR.effect.layer = (layer) => {
  const namespace = layer.namespace();
  // Nothing is behind the wallpaper; the clock overlay sits directly on top of
  // the bar's already-frosted surface so it needs zero extra blur passes.
  if (
    namespace === "shoji-bar-4-wallpaper" ||
    namespace === "shoji-bar-4-clock" ||
    namespace === "no_blur"
  ) {
    return {};
  }
  if (namespace === "shoji-bar-4-launcher") {
    return {
      behind: LAUNCHER_LIQUID_GLASS,
    };
  }
  if (namespace === "shoji-bar-4-bar") {
    return {
      behind: BAR_LIQUID_GLASS,
    };
  }

  return {
    behind: PANEL_LIQUID_GLASS,
  };
};

const POPUP_BLUR = compilePopupEffect({
  input: backdropSource(),
  capturePadding: 4 * 2 * 2 + 24 + 32,
  invalidate: { kind: "on-source-damage-box", damagePadding: 12 },
  alpha: "preserve",
  pipeline: [
    ...glassBlurStage,
    shaderStage(loadShader("./src/effect/layer-liquid-glass.frag"), {
      textures: {
        layer_mask: popupSource(),
      },
      uniforms: {
        opacity_threshold: 0.22,
        mask_feather: 0.04,
        bezel_px: 16.0,
        distortion_strength: LAUNCHER_GLASS_CONFIG.thickness * 0.55,
        chromatic_shift_px: LAUNCHER_GLASS_CONFIG.chromaticShift * 0.55,
        rim_strength: LAUNCHER_GLASS_CONFIG.rimStrength * 0.9,
        tint_r: LAUNCHER_GLASS_CONFIG.tintR,
        tint_g: LAUNCHER_GLASS_CONFIG.tintG,
        tint_b: LAUNCHER_GLASS_CONFIG.tintB,
        tint_opacity: LAUNCHER_GLASS_CONFIG.tintOpacity,
      },
    }),
  ],
});

COMPOSITOR.effect.popup = (popup) => {
  if (popup.parentKind === "window") {
    return {};
  }

  return {
    behind: POPUP_BLUR,
  };
};

// Liquid glass while a window is dragged (see ./drag-effect): the
// window turns translucent and the scene behind it shows through
// frosted. The pipeline is parked unless a drag is live.
COMPOSITOR.effect.window = (window) => dragWobbleEffect(window);

// Chromium-family clients repaint their CSD shadow margins as transparent
// black — while still declaring the whole surface opaque — the moment they
// send set_minimized, assuming the surface will never be shown again. Honoring
// that declaration skips blending and paints the margins as a solid black
// ring during the minimize animation.
const isChromiumFamily = (appId: string): boolean => {
  const id = appId.toLowerCase();
  return (
    id.includes("chrome") || id.includes("chromium") || id.includes("electron")
  );
};

// GTK3 tooltips (waybar) declare their whole rect opaque despite transparent
// rounded corners, which paints the corners as a solid fill and culls the
// behind-blur. Ignore the declaration for layer-shell popups.
COMPOSITOR.rendering.surfacePolicy = (surface) => {
  if (surface.kind === "popup" && surface.parentKind === "layer") {
    return { opaqueRegion: "ignore" };
  }
  if (surface.kind === "toplevel") {
    const window = surface.window;
    // While Liquid Glass drag effect is active, compositor opacity stays 1.0
    // and translucency is applied inside the `replace` shader, so honor
    // alpha blending and never cull the `behind` refraction pass on opaque
    // client surfaces (Edge, Dolphin, RustDesk, etc.).
    if (window.state[DRAG_FX_ACTIVE]()) {
      return { opaqueRegion: "ignore" };
    }
    // Minimized only: the restore animation fades in from opacity 0, so the
    // few frames where a stale black-margin buffer could still be on screen
    // after unminimize are effectively invisible.
    if (
      isChromiumFamily(window.appId() ?? "") &&
      (window.state[WINDOW_STATE_MINIMIZED]() ||
        window.state[WINDOW_STATE_MINIMIZE_VISUAL_IDLE]())
    ) {
      return { opaqueRegion: "ignore" };
    }
  }
  return null;
};

COMPOSITOR.event.onOpen((window) => {
  HYBRID_WINDOW_MANAGER.onOpen(window);
  installDragEffect(window);
});

COMPOSITOR.event.onInitialConfigure((window) => {
  HYBRID_WINDOW_MANAGER.onInitialConfigure(window);
});

COMPOSITOR.event.onFirstCommit((window) => {
  HYBRID_WINDOW_MANAGER.onFirstCommit(window);
  scheduleWorkspaceBroadcast();
});

COMPOSITOR.event.onStartClose((window) => {
  HYBRID_WINDOW_MANAGER.onStartClose(window);
  scheduleWorkspaceBroadcast();
});

COMPOSITOR.event.onClose((window) => {
  if (focusedWindowSignal.peek()?.id === window.id) {
    remotePassthroughPausedSignal.value = false;
    focusedWindowSignal.value = null;
  }
  HYBRID_WINDOW_MANAGER.onClose(window);
  uninstallDragEffect(window);
  scheduleWorkspaceBroadcast();
});

COMPOSITOR.event.onFocus((window, focused) => {
  HYBRID_WINDOW_MANAGER.onFocus(window, focused);
  if (focused) {
    if (focusedWindowSignal.peek()?.id !== window.id) {
      remotePassthroughPausedSignal.value = false;
    }
    focusedWindowSignal.value = window;
    HYBRID_WINDOW_MANAGER.recordFocus(window.id);
    scheduleWorkspaceBroadcast();
  } else if (focusedWindowSignal.peek()?.id === window.id) {
    remotePassthroughPausedSignal.value = false;
    focusedWindowSignal.value = null;
  }
});

COMPOSITOR.event.onPointerMove((event) => {
  HYBRID_WINDOW_MANAGER.onPointerMove(event);

  // Dock proximity disabled: shoji-bar-4 now uses an integrated bottom taskbar
  // instead of an auto-hide dock, so per-frame pointer polling is unnecessary.
});

COMPOSITOR.event.onGestureSwipe((event) => {
  HYBRID_WINDOW_MANAGER.onGestureSwipe(event);
  scheduleWorkspaceBroadcast();
});

COMPOSITOR.event.onOutputChange((event) => {
  HYBRID_WINDOW_MANAGER.onOutputChange(event);
  scheduleWorkspaceBroadcast();
});

let lastUsableAreasKey = "";
function refreshUsableAreaIfChanged() {
  const key = COMPOSITOR.output.list
    .map((name) => `${name}:${JSON.stringify(COMPOSITOR.layer.usableArea(name) ?? null)}`)
    .join("|");
  if (key === lastUsableAreasKey) {
    return;
  }
  lastUsableAreasKey = key;
  HYBRID_WINDOW_MANAGER.refreshUsableAreaLayouts();
}

COMPOSITOR.event.onCreateLayer(() => {
  refreshUsableAreaIfChanged();
});

COMPOSITOR.event.onUpdateLayer(() => {
  refreshUsableAreaIfChanged();
});

COMPOSITOR.event.onDestroyLayer(() => {
  refreshUsableAreaIfChanged();
});

COMPOSITOR.event.onWindowResize((event) => {
  HYBRID_WINDOW_MANAGER.onWindowResize(event);
});

registerNormalPointerConfig();

COMPOSITOR.event.onWindowMove((event) => {
  HYBRID_WINDOW_MANAGER.onWindowMove(event);
});

COMPOSITOR.event.onWindowMaximizeRequest((event) => {
  HYBRID_WINDOW_MANAGER.onWindowMaximizeRequest(event);
});

COMPOSITOR.event.onWindowMinimizeRequest((event) => {
  HYBRID_WINDOW_MANAGER.onWindowMinimizeRequest(event);
});

COMPOSITOR.event.onWindowFullscreenRequest((event) => {
  HYBRID_WINDOW_MANAGER.onWindowFullscreenRequest(event);
});

COMPOSITOR.event.onWindowActivateRequest((event) => {
  HYBRID_WINDOW_MANAGER.onWindowActivateRequest(event);
  scheduleWorkspaceBroadcast();
});

COMPOSITOR.window.composition = createWindowComposition(
  HYBRID_WINDOW_MANAGER,
  WINDOW_SWITCHER,
);

export default COMPOSITOR;
