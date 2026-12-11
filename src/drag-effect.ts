/**
 * Drag effect: while a window is being moved, it turns translucent and
 * shows a liquid-glass backdrop (see ./effect/liquid-glass.frag). The old
 * jelly deformation — squash & stretch, positional lag, and the in-shader
 * wobble — was removed on the owner's request (2026-11-21): the window now
 * stays rigid throughout the drag and on release.
 *
 * Pieces:
 *  - `WINDOW_STATE_MOVE_DRAGGING` (set in window-manager.ts) says the
 *    window is in an interactive move drag; tile drags count too.
 *  - `installDragEffect` runs a per-window spring simulation on the
 *    window's frame poll and publishes the results as window state.
 *  - window-composition.tsx feeds those states into `window.transform`.
 *  - `dragWobbleEffect` is the `COMPOSITOR.effect.window` factory: it
 *    returns only the liquid-glass `behind` effect. The translucency is
 *    the window transform's opacity (window-composition.tsx reads
 *    DRAG_FX_OPACITY); there is no shader over the window's own texture.
 *  - The physics poll runs only while a drag is live: a standing
 *    per-window poll keeps requesting frames, which kept every effect
 *    pipeline spinning at rest and pegged the compositor (2026-11-22).
 */
import {
  backdropSource,
  compileWindowEffect,
  computed,
  createPoll,
  effect,
  loadShader,
  shaderStage,
  windowSource,
  type WaylandWindow,
  type WindowEffectAssignment,
  type WindowEffectHandle,
  type WindowSourceHandle,
} from "shoji_wm";
import {
  DRAG_FX_ACTIVE,
  DRAG_FX_ENERGY,
  DRAG_FX_OPACITY,
  DRAG_FX_SCALE_X,
  DRAG_FX_SCALE_Y,
  DRAG_FX_TRANSLATE_X,
  DRAG_FX_TRANSLATE_Y,
  DRAG_FX_WOBBLE_X,
  DRAG_FX_WOBBLE_Y,
  WINDOW_STATE_MOVE_DRAGGING,
  WINDOW_STATE_TILE_DRAGGING,
} from "./window-manager";

export {
  DRAG_FX_ACTIVE,
  DRAG_FX_ENERGY,
  DRAG_FX_OPACITY,
  DRAG_FX_SCALE_X,
  DRAG_FX_SCALE_Y,
  DRAG_FX_TRANSLATE_X,
  DRAG_FX_TRANSLATE_Y,
  DRAG_FX_WOBBLE_X,
  DRAG_FX_WOBBLE_Y,
} from "./window-manager";



import { LIQUID_GLASS_CONFIG } from "./liquid-glass-config";

/** Opacity of a window held in a drag — configurable via Settings (`shoji-settings` -> 個人用設定). */
const DRAG_OPACITY = clamp(LIQUID_GLASS_CONFIG.windowOpacity, 0.05, 0.85);
/** Scale stretch per px/s of window velocity, before clamping. */
const STRETCH_PER_VELOCITY = 0.000045;
const MAX_STRETCH = 0.11;
/** How far the window trails its rect, per px/s of velocity. */
const LAG_PER_VELOCITY = 0.008;
const MAX_LAG_PX = 16;
/** Peak shader displacement per px/s of velocity. */
const WOBBLE_PER_VELOCITY = 0.014;
const MAX_WOBBLE_PX = 26;

type PollHandle = ReturnType<WaylandWindow["createPoll"]>;

interface Spring {
  value: number;
  velocity: number;
}

interface DragPhysics {
  poll: PollHandle | null;
  lastNowMs: number | null;
  prevCenterX: number;
  prevCenterY: number;
  /** Smoothed window velocity, px/s. */
  velX: number;
  velY: number;
  /** Previous smoothed velocity for acceleration/inertia slosh. */
  prevVelX: number;
  prevVelY: number;
  opacity: Spring;
  scaleX: Spring;
  scaleY: Spring;
  translateX: Spring;
  translateY: Spring;
  wobbleX: Spring;
  wobbleY: Spring;
  energy: number;
  wasDragging: boolean;
  /** True once rest values have been written and nothing is moving. */
  resting: boolean;
}

const physicsByWindow = new WeakMap<WaylandWindow, DragPhysics>();
const watchByWindow = new WeakMap<WaylandWindow, () => void>();

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function stepSpring(
  spring: Spring,
  target: number,
  stiffness: number,
  damping: number,
  dt: number,
): void {
  const acceleration =
    (target - spring.value) * stiffness - spring.velocity * damping;
  spring.velocity += acceleration * dt;
  spring.value += spring.velocity * dt;
}

function springSettled(spring: Spring, target: number): boolean {
  return (
    Math.abs(spring.value - target) < 0.002 &&
    Math.abs(spring.velocity) < 0.03
  );
}

function stepDragPhysics(
  window: WaylandWindow,
  physics: DragPhysics,
  nowMs: number,
): void {
  const position = window.position;
  const centerX = position.x + position.width / 2;
  const centerY = position.y + position.height / 2;

  let dt: number;
  if (physics.lastNowMs === null) {
    physics.lastNowMs = nowMs;
    physics.prevCenterX = centerX;
    physics.prevCenterY = centerY;
    dt = 0.016;
  } else {
    dt = (nowMs - physics.lastNowMs) / 1000;
    physics.lastNowMs = nowMs;
    if (dt <= 0) {
      return;
    }
    dt = Math.min(dt, 0.05);
  }

  const dragging =
    window.state[WINDOW_STATE_MOVE_DRAGGING]() ||
    window.state[WINDOW_STATE_TILE_DRAGGING]();

  if (dragging && !physics.wasDragging) {
    // The drag just started; there is no meaningful velocity yet.
    physics.velX = 0;
    physics.velY = 0;
    physics.prevVelX = 0;
    physics.prevVelY = 0;
  } else if (dragging) {
    physics.prevVelX = physics.velX;
    physics.prevVelY = physics.velY;
    const blend = Math.min(1, dt * 18);
    physics.velX += ((centerX - physics.prevCenterX) / dt - physics.velX) * blend;
    physics.velY += ((centerY - physics.prevCenterY) / dt - physics.velY) * blend;
  } else {
    physics.prevVelX = physics.velX;
    physics.prevVelY = physics.velY;
    const decay = Math.min(1, dt * 10);
    physics.velX += (0 - physics.velX) * decay;
    physics.velY += (0 - physics.velY) * decay;
  }
  const accX = (physics.velX - physics.prevVelX) / dt;
  const accY = (physics.velY - physics.prevVelY) / dt;
  physics.prevCenterX = centerX;
  physics.prevCenterY = centerY;
  physics.wasDragging = dragging;

  let targetOpacity = 1;
  if (dragging) {
    // Window geometry and glass optical orientation stay completely steady (no wobble/slosh).
    targetOpacity = DRAG_OPACITY;
  }

  stepSpring(physics.opacity, targetOpacity, 380, 28, dt);
  const currentStrength = clamp(
    (1 - physics.opacity.value) / (1 - DRAG_OPACITY),
    0,
    1,
  );
  physics.energy = currentStrength;

  const settledAtRest = !dragging && springSettled(physics.opacity, 1);
  const settledAtDrag = dragging && springSettled(physics.opacity, DRAG_OPACITY);

  if (settledAtRest && physics.resting) {
    return; // Fully at rest: nothing to publish.
  }
  physics.resting = settledAtRest;

  window.state[DRAG_FX_ACTIVE].set(!settledAtRest);
  window.state[DRAG_FX_OPACITY].set(clamp(physics.opacity.value, 0.05, 1));
  window.state[DRAG_FX_ENERGY].set(clamp(physics.energy, 0, 1));

  if (settledAtRest || settledAtDrag) {
    // Fade-in or fade-out finished: stop the JS poll until dragging state flips.
    stopDragPoll(physics);
  }
}

function stopDragPoll(physics: DragPhysics): void {
  if (physics.poll) {
    physics.poll.cancel();
    physics.poll = null;
  }
}

/** Arm the per-window spring simulation. Call once per window (onOpen).
 * The poll itself is created on drag start and cancelled when the fade
 * back settles, so an idle window costs nothing. */
export function installDragEffect(window: WaylandWindow): void {
  if (physicsByWindow.has(window)) {
    return;
  }
  const physics: DragPhysics = {
    poll: null,
    lastNowMs: null,
    prevCenterX: 0,
    prevCenterY: 0,
    velX: 0,
    velY: 0,
    prevVelX: 0,
    prevVelY: 0,
    opacity: { value: 1, velocity: 0 },
    scaleX: { value: 1, velocity: 0 },
    scaleY: { value: 1, velocity: 0 },
    translateX: { value: 0, velocity: 0 },
    translateY: { value: 0, velocity: 0 },
    wobbleX: { value: 0, velocity: 0 },
    wobbleY: { value: 0, velocity: 0 },
    energy: 0,
    wasDragging: false,
    resting: true,
  };
  physicsByWindow.set(window, physics);
  const stopWatching = effect(() => {
    const dragging =
      window.state[WINDOW_STATE_MOVE_DRAGGING]() ||
      window.state[WINDOW_STATE_TILE_DRAGGING]();
    const needsFade = dragging || !physics.resting;
    if (needsFade && !physics.poll) {
      physics.lastNowMs = null;
      physics.poll = createPoll(
        1,
        (handle) => stepDragPhysics(window, physics, handle.nowMs),
        { output: window.output },
      );
    }
  });
  watchByWindow.set(window, stopWatching);
  // Eagerly pre-compile both effect handles on window open / reload so
  // grabbing the titlebar never triggers disk I/O or pipeline compilation.
  dragGlassEffect(window);
  dragGlassSurfaceEffect(window);
}

/** Stop the simulation. Call when the window closes. */
export function uninstallDragEffect(window: WaylandWindow): void {
  const stopWatching = watchByWindow.get(window);
  if (stopWatching) {
    stopWatching();
    watchByWindow.delete(window);
  }
  const physics = physicsByWindow.get(window);
  if (physics) {
    stopDragPoll(physics);
    physicsByWindow.delete(window);
  }
  frostHandleByWindow.delete(window);
  surfaceHandleByWindow.delete(window);
}

const LIQUID_GLASS_SHADER = loadShader("./src/effect/liquid-glass.frag");
const LIQUID_GLASS_SURFACE_SHADER = loadShader("./src/effect/liquid-glass-surface.frag");
const frostHandleByWindow = new WeakMap<WaylandWindow, WindowEffectHandle>();
const surfaceHandleByWindow = new WeakMap<WaylandWindow, WindowEffectHandle>();

function dragGlassEffect(window: WaylandWindow): WindowEffectHandle {
  let handle = frostHandleByWindow.get(window);
  if (!handle) {
    const strength = window.state[DRAG_FX_ENERGY];
    const lightTilt = [
      window.state[DRAG_FX_WOBBLE_X],
      window.state[DRAG_FX_WOBBLE_Y],
    ] as const;
    handle = compileWindowEffect({
      input: backdropSource() as unknown as WindowSourceHandle,
      capturePadding: 48,
      invalidate: { kind: "on-source-damage-box", damagePadding: 48 },
      alpha: "preserve",
      pipeline: [
        shaderStage(LIQUID_GLASS_SHADER, {
          uniforms: {
            glass_width_px: 0.0,
            glass_height_px: 0.0,
            glass_radius_px: LIQUID_GLASS_CONFIG.cornerRadiusPx,
            distortion_depth: LIQUID_GLASS_CONFIG.bezelDepth,
            distortion_strength: LIQUID_GLASS_CONFIG.thickness,
            chromatic_shift_px: LIQUID_GLASS_CONFIG.chromaticShift,
            glass_zoom: LIQUID_GLASS_CONFIG.zoom,
            strength,
            light_tilt: lightTilt,
          },
        }),
      ],
    });
    frostHandleByWindow.set(window, handle);
  }
  return handle;
}

function dragGlassSurfaceEffect(window: WaylandWindow): WindowEffectHandle {
  let handle = surfaceHandleByWindow.get(window);
  if (!handle) {
    const strength = window.state[DRAG_FX_ENERGY];
    const lightTilt = [
      window.state[DRAG_FX_WOBBLE_X],
      window.state[DRAG_FX_WOBBLE_Y],
    ] as const;
    handle = compileWindowEffect({
      input: windowSource(),
      invalidate: { kind: "on-source-damage-box", damagePadding: 0 },
      alpha: "preserve",
      pipeline: [
        shaderStage(LIQUID_GLASS_SURFACE_SHADER, {
          uniforms: {
            glass_width_px: 0.0,
            glass_height_px: 0.0,
            glass_radius_px: LIQUID_GLASS_CONFIG.cornerRadiusPx,
            distortion_depth: LIQUID_GLASS_CONFIG.bezelDepth,
            window_opacity: DRAG_OPACITY,
            strength,
            light_tilt: lightTilt,
          },
        }),
      ],
    });
    surfaceHandleByWindow.set(window, handle);
  }
  return handle;
}

/**
 * `COMPOSITOR.effect.window` factory: Pre-compiled 2-layer Apple Liquid Glass
 * ONLY while a window is actively dragged/settling (`null` at rest for 0% GPU cost).
 */
export function dragWobbleEffect(
  window: WaylandWindow,
): WindowEffectAssignment | null {
  if (window.isFullscreen()) {
    return null;
  }
  installDragEffect(window);
  if (!window.state[DRAG_FX_ACTIVE]()) {
    return null;
  }
  return {
    behind: dragGlassEffect(window),
    replace: dragGlassSurfaceEffect(window),
  };
}
