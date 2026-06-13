/**
 * Camera-path presets for the parallax engine. Each preset describes a
 * normalized camera trajectory through 3D space relative to the image
 * plane:
 *
 *   x  ∈ [-1, 1]  → horizontal pan, 1 = right edge
 *   y  ∈ [-1, 1]  → vertical pan, 1 = bottom edge
 *   z  ∈ [0, 1]   → dolly distance, 0 = at the image plane, 1 = pulled
 *                    back to full frame
 *
 * The renderer interpolates linearly (or via the easing curve) from
 * `start` → `end` over the clip duration, and applies parallax displacement
 * per pixel based on its depth (foreground moves more than background as
 * the camera translates).
 *
 * `strength` is a single multiplier (0..1) that scales every axis at once.
 * Each preset triple here is the "medium" baseline; the Subtle / Medium /
 * Dramatic intensities just scale `strength` downstream.
 */

export const PRESETS = {
  'dolly-in': {
    label: 'Dolly in',
    description: 'Camera pushes forward into the image, foreground grows.',
    start: { x: 0, y: 0, z: 0.10 },
    end:   { x: 0, y: 0, z: 0    },
    easing: 'ease-in-out',
  },
  'dolly-out': {
    label: 'Dolly out',
    description: 'Camera pulls back, reveals scale.',
    start: { x: 0, y: 0, z: 0    },
    end:   { x: 0, y: 0, z: 0.10 },
    easing: 'ease-in-out',
  },
  'pan-left': {
    label: 'Pan left',
    description: 'Camera tracks left across the scene.',
    start: { x:  0.10, y: 0, z: 0.04 },
    end:   { x: -0.10, y: 0, z: 0.04 },
    easing: 'ease-in-out',
  },
  'pan-right': {
    label: 'Pan right',
    description: 'Camera tracks right across the scene.',
    start: { x: -0.10, y: 0, z: 0.04 },
    end:   { x:  0.10, y: 0, z: 0.04 },
    easing: 'ease-in-out',
  },
  'tilt-up': {
    label: 'Tilt up',
    description: 'Camera tilts upward, suggests revelation.',
    start: { x: 0, y:  0.08, z: 0.04 },
    end:   { x: 0, y: -0.08, z: 0.04 },
    easing: 'ease-in-out',
  },
  'tilt-down': {
    label: 'Tilt down',
    description: 'Camera tilts downward, suggests descent or weight.',
    start: { x: 0, y: -0.08, z: 0.04 },
    end:   { x: 0, y:  0.08, z: 0.04 },
    easing: 'ease-in-out',
  },
  'orbit': {
    label: 'Orbit',
    description: 'Camera arcs gently — combination of pan + dolly.',
    start: { x: -0.06, y: 0, z: 0.08 },
    end:   { x:  0.06, y: 0, z: 0    },
    easing: 'ease-in-out',
  },
};

export const STRENGTH_BY_PRESET = {
  subtle:   0.4,
  medium:   1.0,
  dramatic: 1.6,
};

/**
 * Resolve an `animation` config (the per-scene field) into a renderable
 * camera path. Returns { start, end, easing, strength } in normalized
 * units. Handles custom paths too — if config.preset === 'custom',
 * uses the per-axis values verbatim and ignores the preset table.
 */
export function resolveCameraPath(animation) {
  const presetName = animation?.preset || 'medium';
  const movement = animation?.movement || 'dolly-in';

  if (animation?.preset === 'custom' && animation?.custom) {
    const c = animation.custom;
    return {
      start: { x: c.startX ?? 0, y: c.startY ?? 0, z: c.startZ ?? 0.05 },
      end:   { x: c.endX   ?? 0, y: c.endY   ?? 0, z: c.endZ   ?? 0    },
      easing: c.easing || 'ease-in-out',
      strength: typeof c.strength === 'number' ? c.strength : 1.0,
    };
  }

  const preset = PRESETS[movement] || PRESETS['dolly-in'];
  const strength = STRENGTH_BY_PRESET[presetName] ?? STRENGTH_BY_PRESET.medium;
  return { ...preset, strength };
}

/**
 * Easing functions. We keep this list small — cubic curves cover all the
 * Bloom-tier motion shapes we want, and avoid the temptation to add
 * personality-of-motion presets that fight the contemplative register.
 */
const EASING_FUNCTIONS = {
  linear: (t) => t,
  'ease-in':     (t) => t * t * t,
  'ease-out':    (t) => 1 - Math.pow(1 - t, 3),
  'ease-in-out': (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
};

export function applyEasing(t, easing) {
  const fn = EASING_FUNCTIONS[easing] || EASING_FUNCTIONS['ease-in-out'];
  return fn(Math.max(0, Math.min(1, t)));
}
