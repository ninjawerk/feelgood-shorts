// Curated set of frei0r plugins surfaced in the Polishing UI.
//
// frei0r is a portable open-source video-effect plugin standard
// (https://frei0r.dyne.org). FFmpeg has native support via the
// `frei0r=<name>:<param1>:<param2>:...` filter; on macOS install with
// `brew install frei0r`. We pick ~12 plugins that map cleanly to
// useful documentary/short-form video effects and skip the more
// experimental ones (light_graffiti, baltan, etc.).
//
// Each entry declares:
//   id       — short slug used in the visualEffects schema
//   plugin   — frei0r plugin name passed to ffmpeg
//   name     — display label
//   icon     — sidebar emoji
//   category — sidebar grouping
//   compileOnly — true means no browser CSS-filter equivalent exists;
//     the live preview just shows a "preview at compile" badge.
//   params[] — ordered ffmpeg arg list. Each param has:
//     name        — param key in the saved effect
//     label       — UI label
//     min/max/step/default — slider range. All frei0r params are 0..1.
//     toFfmpeg    — optional transform from saved value to ffmpeg arg
//     cssFilter(value) — optional fn returning a CSS filter string for
//       the browser preview (e.g. 'brightness(1.5)'). When the registry
//       entry has cssFilter at the top level, it composes from params.

export const FREI0R_PLUGINS = [
  // ─── Color grade ────────────────────────────────────────────
  {
    id: 'brightness',
    plugin: 'brightness',
    name: 'Brightness',
    icon: '☀',
    category: 'Color',
    params: [
      { name: 'amount', label: 'Brightness', min: 0, max: 1, step: 0.01, default: 0.5 },
    ],
    cssFilter: (p) => `brightness(${(p.amount * 2).toFixed(2)})`, // 0..1 → 0..2x
  },
  {
    id: 'saturat0r',
    plugin: 'saturat0r',
    name: 'Saturation',
    icon: '🎨',
    category: 'Color',
    params: [
      { name: 'amount', label: 'Saturation', min: 0, max: 1, step: 0.01, default: 0.6 },
    ],
    cssFilter: (p) => `saturate(${(p.amount * 4).toFixed(2)})`, // 0..1 → 0..4x
  },
  {
    id: 'hueshift0r',
    plugin: 'hueshift0r',
    name: 'Hue shift',
    icon: '🌈',
    category: 'Color',
    params: [
      { name: 'amount', label: 'Hue shift', min: 0, max: 1, step: 0.01, default: 0.5 },
    ],
    cssFilter: (p) => `hue-rotate(${Math.round(p.amount * 360)}deg)`,
  },
  {
    id: 'invert0r',
    plugin: 'invert0r',
    name: 'Invert',
    icon: '◐',
    category: 'Color',
    params: [],
    cssFilter: () => 'invert(1)',
  },
  {
    id: 'threshold',
    plugin: 'threshold0r',
    name: 'Threshold (B&W)',
    icon: '⚫',
    category: 'Color',
    params: [
      { name: 'threshold', label: 'Threshold', min: 0, max: 1, step: 0.01, default: 0.5 },
    ],
    cssFilter: (p) => `grayscale(1) contrast(${Math.round(2 + p.threshold * 8)})`, // approx
  },

  // ─── Distortion ─────────────────────────────────────────────
  {
    id: 'pixeliz0r',
    plugin: 'pixeliz0r',
    name: 'Pixelate',
    icon: '🟦',
    category: 'Distortion',
    params: [
      { name: 'blockW', label: 'Block width', min: 0.001, max: 0.2, step: 0.005, default: 0.04 },
      { name: 'blockH', label: 'Block height', min: 0.001, max: 0.2, step: 0.005, default: 0.04 },
    ],
    compileOnly: true,
  },
  {
    id: 'nervous',
    plugin: 'nervous',
    name: 'Nervous shake',
    icon: '📳',
    category: 'Distortion',
    params: [],
    compileOnly: true,
  },
  {
    id: 'nosync0r',
    plugin: 'nosync0r',
    name: 'Chroma tear',
    icon: '📺',
    category: 'Distortion',
    params: [
      { name: 'amount', label: 'Tear amount', min: 0, max: 1, step: 0.01, default: 0.2 },
    ],
    compileOnly: true,
  },
  {
    id: 'vertigo',
    plugin: 'vertigo',
    name: 'Vertigo zoom',
    icon: '🌀',
    category: 'Distortion',
    params: [
      { name: 'phase', label: 'Phase', min: 0, max: 1, step: 0.01, default: 0 },
      { name: 'zoom', label: 'Zoom rate', min: 0, max: 1, step: 0.01, default: 0.3 },
    ],
    compileOnly: true,
  },
  {
    id: 'ripple0r',
    plugin: 'ripple0r',
    name: 'Ripple',
    icon: '🌊',
    category: 'Distortion',
    params: [],
    compileOnly: true,
  },

  // ─── Light / glow ───────────────────────────────────────────
  {
    id: 'glow',
    plugin: 'glow',
    name: 'Glow',
    icon: '✨',
    category: 'Light',
    params: [
      { name: 'blur', label: 'Glow blur', min: 0, max: 1, step: 0.01, default: 0.5 },
    ],
    compileOnly: true, // CSS approximation would just be box-shadow; bad fit
  },
  {
    id: 'edgeglow',
    plugin: 'edgeglow',
    name: 'Edge glow',
    icon: '⚡',
    category: 'Light',
    params: [
      { name: 'lthresh', label: 'Lower threshold', min: 0, max: 1, step: 0.01, default: 0.0 },
      { name: 'mix', label: 'Mix', min: 0, max: 1, step: 0.01, default: 0.6 },
    ],
    compileOnly: true,
  },
];

export const FREI0R_BY_ID = Object.fromEntries(FREI0R_PLUGINS.map((p) => [p.id, p]));

/**
 * Build the ffmpeg `frei0r=name:p1:p2:...` filter string for a saved
 * effect entry. Returns null if the plugin id is unknown.
 */
export function frei0rFilterString(effect) {
  const def = FREI0R_BY_ID[effect.plugin];
  if (!def) return null;
  const args = def.params.map((p) => {
    const v = effect.params?.[p.name];
    return (typeof v === 'number' ? v : p.default).toString();
  });
  return args.length
    ? `frei0r=${def.plugin}:${args.join(':')}`
    : `frei0r=${def.plugin}`;
}

/**
 * Where the user's frei0r plugin .so/.dylib files live. ffmpeg only
 * checks /usr/local/lib/frei0r-1/ and /usr/lib/frei0r-1/ by default,
 * which miss Homebrew's Apple Silicon install at /opt/homebrew/. We
 * probe a few common locations and export the first one that contains
 * any .so or .dylib. The server passes this to every ffmpeg spawn via
 * `FREI0R_PATH`.
 */
import fs from 'node:fs';

const FREI0R_CANDIDATE_DIRS = [
  '/opt/homebrew/lib/frei0r-1',  // Apple Silicon brew
  '/usr/local/lib/frei0r-1',     // Intel brew + Linux default
  '/usr/lib/frei0r-1',           // Linux fallback
  `${process.env.HOME || ''}/.frei0r-1/lib`,
];

function detectFrei0rDir() {
  for (const dir of FREI0R_CANDIDATE_DIRS) {
    try {
      const entries = fs.readdirSync(dir);
      if (entries.some((e) => e.endsWith('.so') || e.endsWith('.dylib'))) {
        return dir;
      }
    } catch {}
  }
  return null;
}

export const FREI0R_PLUGIN_DIR = detectFrei0rDir();

/**
 * Detect frei0r availability — runs once at server import time.
 * Cached because the check spawns ffmpeg and we don't want to hit it
 * on every timeline render. Returns a promise (resolves to bool).
 *
 * Two-step probe:
 *   1. ffmpeg must have the frei0r filter compiled in.
 *   2. The plugin .so/.dylib files must exist somewhere the runtime
 *      can find them (we set FREI0R_PATH for our own spawns, but if
 *      no directory has any plugins there's nothing to point at).
 */
let _availabilityPromise = null;
export function frei0rAvailable() {
  if (_availabilityPromise) return _availabilityPromise;
  _availabilityPromise = new Promise((resolve) => {
    if (!FREI0R_PLUGIN_DIR) { resolve(false); return; }
    import('node:child_process').then(({ spawn }) => {
      const child = spawn('ffmpeg', ['-hide_banner', '-filters'], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('close', () => {
        resolve(/\bfrei0r\b/i.test(out));
      });
      child.on('error', () => resolve(false));
    }).catch(() => resolve(false));
  });
  return _availabilityPromise;
}

/**
 * Returns an env object suitable for spawning ffmpeg so it can locate
 * the frei0r plugins regardless of how the binary was built. Callers
 * should pass this to `spawn(cmd, args, { env: frei0rSpawnEnv() })`.
 * Safe to call even when frei0r is unavailable — just no-ops.
 */
export function frei0rSpawnEnv(baseEnv = process.env) {
  if (!FREI0R_PLUGIN_DIR) return baseEnv;
  const existing = baseEnv.FREI0R_PATH;
  // Respect a user-supplied FREI0R_PATH but make sure ours is in there.
  const merged = existing && !existing.includes(FREI0R_PLUGIN_DIR)
    ? `${FREI0R_PLUGIN_DIR}:${existing}`
    : (existing || FREI0R_PLUGIN_DIR);
  return { ...baseEnv, FREI0R_PATH: merged };
}
