// Cached two-layer preview renderer.
//
// Goal: <30s preview turnaround when iterating on polishing effects.
//
// Layer 1: base preview video (silent, scaled, fps-locked). Re-rendered
// only when the per-scene mp4s themselves change (scene re-render).
//
// Layer 2: per-effect RGBA clip. Each visualEffect renders to its own
// short ProRes 4444 .mov with alpha. Re-rendered only when that
// effect's params or mask file change.
//
// Composite stage: reads the cached base + each cached effect clip
// (offset to its global start time) and overlays them with simple
// alpha compositing. No geq, no scale, no filter math at this step --
// all the per-pixel work happened in the cached layer renders.
//
// First run pays the cost of building both caches; subsequent runs hit
// the caches and finish in seconds. The Polishing iteration loop --
// "tweak intensity, re-preview, look, tweak again" -- only invalidates
// one cache entry per loop, so it's dominated by the composite pass.

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { probe } from './downloader.js';
import { frei0rSpawnEnv } from './frei0r-registry.js';

// Low-res preview dims. Quality is "you can see the effect," not "ready
// to upload." 854×480 @ 15fps balances readability with encode speed.
const PREVIEW_W = 854;
const PREVIEW_H = 480;
const PREVIEW_FPS = 15;

// How many cached-layer renders to run at once. The base render is a
// single ffmpeg call (always serial); the per-effect renders are
// independent and can parallelise. 4 simultaneous on a 10-core M is
// the sweet spot we tuned earlier.
const PARALLEL = Math.max(2, Math.min(6, parseInt(process.env.PREVIEW_PARALLEL || '4', 10)));
const THREADS_PER_FFMPEG = '2';

function shortHash(s) {
  return createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const env = cmd === 'ffmpeg' ? frei0rSpawnEnv() : process.env;
    const p = spawn(cmd, args, { env });
    let stderr = '';
    p.stderr.on('data', (d) => (stderr += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${code}: ${stderr.slice(-500)}`));
    });
  });
}

/**
 * ffmpeg with continuous progress reporting via `-progress pipe:2`.
 * Calls onTime(seconds) as ffmpeg emits each out_time tick.
 */
function runWithProgress(cmd, args, onTime) {
  return new Promise((resolve, reject) => {
    const env = cmd === 'ffmpeg' ? frei0rSpawnEnv() : process.env;
    const fullArgs = ['-progress', 'pipe:2', ...args];
    const p = spawn(cmd, fullArgs, { env });
    let stderr = '';
    let buf = '';
    p.stderr.on('data', (d) => {
      const chunk = d.toString();
      stderr += chunk;
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        const eq = line.indexOf('=');
        if (eq === -1) continue;
        const k = line.slice(0, eq).trim();
        const v = line.slice(eq + 1).trim();
        if (k === 'out_time_us' || k === 'out_time_ms') {
          const t = Number(v) / 1e6;
          if (Number.isFinite(t) && t >= 0 && typeof onTime === 'function') onTime(t);
        }
      }
    });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${code}: ${stderr.slice(-500)}`));
    });
  });
}

// ─── Layer 1: cached base video ────────────────────────────────────

/**
 * Hash inputs: per-clip mtime + size + dims + fps. Any scene re-render
 * touches that clip's mtime → hash changes → base re-renders. Changing
 * an unrelated workflow field (effect params, music, sfx) doesn't touch
 * any clip → hash unchanged → cache hit.
 */
async function baseCacheKey(clipsWithPaths, outW, outH, fps) {
  const stats = await Promise.all(
    clipsWithPaths.map((c) => fs.stat(c.videoPath).catch(() => null))
  );
  const parts = clipsWithPaths.map((c, i) => {
    const s = stats[i];
    return `${c.index}:${s ? s.mtimeMs : 0}:${s ? s.size : 0}`;
  });
  parts.push(`dims=${outW}x${outH}@${fps}`);
  return shortHash(parts.join('|'));
}

/**
 * Build the silent base preview video if not already cached. Returns
 * the path to the cached file.
 *
 * Runs a SINGLE ffmpeg with concat-demuxer of scaled scene clips. We
 * scale-and-fps each scene inside the same filter graph so we don't
 * touch disk between scenes. -threads is set high here because this
 * is the only ffmpeg in flight at this point.
 */
async function ensureBaseCache({ clipsWithPaths, outW, outH, fps, cacheDir, onProgress }) {
  await fs.mkdir(cacheDir, { recursive: true });
  const key = await baseCacheKey(clipsWithPaths, outW, outH, fps);
  const basePath = path.join(cacheDir, `base-${key}.mp4`);
  if (existsSync(basePath)) {
    if (typeof onProgress === 'function') onProgress({ cached: true, path: basePath });
    return basePath;
  }
  // Build a per-input filter graph that scales each clip then concats.
  // Each scene gets [N:v]scale=...:fps=...,setsar=1 and we concat them.
  const inputs = [];
  const labels = [];
  const filterParts = [];
  for (let i = 0; i < clipsWithPaths.length; i++) {
    inputs.push('-i', clipsWithPaths[i].videoPath);
    filterParts.push(
      `[${i}:v]scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=bilinear,crop=${outW}:${outH},fps=${fps},setsar=1[v${i}]`
    );
    labels.push(`[v${i}]`);
  }
  filterParts.push(`${labels.join('')}concat=n=${clipsWithPaths.length}:v=1:a=0[v]`);
  const filterComplex = filterParts.join(';');
  // Total expected duration for progress mapping.
  const totalDur = (await Promise.all(
    clipsWithPaths.map((c) => probe(c.videoPath).catch(() => ({ duration: 0 })))
  )).reduce((a, p) => a + (p.duration || 0), 0);
  await runWithProgress('ffmpeg', [
    '-y', ...inputs,
    '-filter_complex', filterComplex,
    '-map', '[v]',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28',
    '-pix_fmt', 'yuv420p',
    '-an',
    '-threads', '0',
    basePath,
  ], (t) => {
    if (typeof onProgress === 'function' && totalDur > 0) {
      onProgress({ cached: false, currentSec: t, totalSec: totalDur });
    }
  });
  return basePath;
}

// ─── Layer 2: cached effect clips with alpha ───────────────────────

/**
 * Cache key for one visualEffect entry. Includes mask file's mtime+size
 * so user re-drawing a brush invalidates this effect only.
 */
async function effectCacheKey(effect, outW, outH, fps, workflowDir) {
  const bits = [
    effect.type,
    effect.pattern || 'steady',
    Number(effect.intensity ?? 1).toFixed(3),
    Number(effect.durationSec || 0).toFixed(3),
    `${outW}x${outH}@${fps}`,
  ];
  // Per-type discriminators that affect the rendered pixels.
  if (effect.glowImagePath) {
    const p = path.join(workflowDir, effect.glowImagePath);
    const s = await fs.stat(p).catch(() => null);
    bits.push(`glow:${effect.glowImagePath}:${s ? s.mtimeMs : 0}:${s ? s.size : 0}`);
  }
  if (effect.tintImagePath) {
    const p = path.join(workflowDir, effect.tintImagePath);
    const s = await fs.stat(p).catch(() => null);
    bits.push(`tint:${effect.tintImagePath}:${s ? s.mtimeMs : 0}:${s ? s.size : 0}`);
  }
  if (effect.desatImagePath) {
    const p = path.join(workflowDir, effect.desatImagePath);
    const s = await fs.stat(p).catch(() => null);
    bits.push(`desat:${effect.desatImagePath}:${s ? s.mtimeMs : 0}:${s ? s.size : 0}`);
  }
  // Full-frame effects don't have a mask but their params still affect
  // the rendered output.
  if (effect.type === 'vignette') {
    bits.push(`vig:${effect.radius ?? 0.6}:${effect.darkness ?? 0.5}`);
  } else if (effect.type === 'colorFlash') {
    bits.push(`flash:${effect.color || '#ff0000'}`);
  } else if (effect.type === 'screenShake') {
    bits.push(`shake:${effect.magnitude ?? 0.02}:${effect.frequency ?? 18}`);
  } else if (effect.type === 'colorTint') {
    bits.push(`tint:${effect.hue ?? 0}:${effect.satBoost ?? 0}`);
  } else if (effect.type === 'selectiveDesaturate') {
    bits.push(`dsat:${effect.amount ?? 1.0}`);
  }
  return shortHash(bits.join('|'));
}

/**
 * Render one effect to a cached ProRes 4444 .mov with alpha (if not
 * already cached). Returns { path, startTime, endTime, type }.
 *
 * Different effect types take different rendering paths:
 *   lightEffect / colorTint / selectiveDesaturate
 *     → loop the cached glow PNG with alpha, multiply by intensity
 *   vignette / colorFlash / screenShake
 *     → these are full-frame transforms of the BASE; they can't be
 *       pre-rendered as standalone RGBA. They're returned with
 *       type='full-frame' and applied during composite via filter args.
 */
async function ensureEffectCache({ effect, outW, outH, fps, workflowDir, cacheDir, onProgress }) {
  // Full-frame effects can't be pre-rendered as alpha clips; they're
  // handled inline by the composite stage's filter chain.
  const fullFrameTypes = ['vignette', 'colorFlash', 'screenShake', 'frei0r'];
  if (fullFrameTypes.includes(effect.type)) {
    return { path: null, kind: 'fullframe', effect };
  }
  // Only mask-based effects from here on. If there's no mask path we
  // skip (e.g. a lightEffect record with glowImagePath cleared).
  const hasMask = effect.glowImagePath || effect.tintImagePath || effect.desatImagePath;
  if (!hasMask) {
    return { path: null, kind: 'skip', effect };
  }
  await fs.mkdir(cacheDir, { recursive: true });
  const key = await effectCacheKey(effect, outW, outH, fps, workflowDir);
  const outPath = path.join(cacheDir, `${effect.type}-${key}.mov`);
  if (existsSync(outPath)) {
    if (typeof onProgress === 'function') onProgress({ effectId: effect.id, cached: true });
    return { path: outPath, kind: 'overlay', effect };
  }
  // The cached glow PNG already has the alpha mask baked into its alpha
  // channel. We need to (a) scale it to preview dims, (b) loop it for
  // the effect's duration, (c) multiply alpha by intensity.
  const maskPath = path.join(
    workflowDir,
    effect.glowImagePath || effect.tintImagePath || effect.desatImagePath
  );
  const intensity = Math.max(0, Math.min(1.5, Number(effect.intensity) || 1));
  const duration = Math.max(0.1, Number(effect.durationSec) || 1);
  const vf = [
    `scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=bilinear`,
    `crop=${outW}:${outH}`,
    'format=yuva444p10le',
    `colorchannelmixer=aa=${intensity.toFixed(3)}`,
    `fps=${fps}`,
  ].join(',');
  await runWithProgress('ffmpeg', [
    '-y',
    '-loop', '1', '-framerate', String(fps), '-i', maskPath,
    '-t', duration.toFixed(3),
    '-vf', vf,
    '-c:v', 'prores_ks', '-profile:v', '4', // ProRes 4444 (has alpha)
    '-pix_fmt', 'yuva444p10le',
    '-threads', THREADS_PER_FFMPEG,
    '-an',
    outPath,
  ], (t) => {
    if (typeof onProgress === 'function' && duration > 0) {
      onProgress({ effectId: effect.id, cached: false, currentSec: t, totalSec: duration });
    }
  });
  return { path: outPath, kind: 'overlay', effect };
}

// ─── Composite stage ───────────────────────────────────────────────

/**
 * Take the cached base + cached effect clips and composite them into
 * the silent preview output. Cheap because:
 *   - no per-pixel filter math (all done in cached layer renders)
 *   - each overlay's input is already at output dims/format
 *   - chain is mechanical: [base][ov0]overlay[t0]; [t0][ov1]overlay...
 */
async function compositeLayers({ basePath, effectClips, outPath, outW, outH, fps, onProgress }) {
  // Split into pre-rendered alpha overlays vs. full-frame inline effects.
  const overlays = effectClips.filter((e) => e.kind === 'overlay');
  const fullFrame = effectClips.filter((e) => e.kind === 'fullframe');

  // Build input args. -itsoffset shifts each overlay's PTS so it lines
  // up with its global start time on the base stream.
  const inputs = ['-i', basePath];
  for (const ov of overlays) {
    inputs.push(
      '-itsoffset', String(Number(ov.effect.atSeconds) || 0),
      '-i', ov.path
    );
  }

  // Vf chain for full-frame effects applied to the base BEFORE overlays.
  // (vignette, colorFlash, screenShake are all single-stream filters
  // with time gates via enable=between(t, start, end).)
  const vfParts = [`fps=${fps}`];
  for (const ff of fullFrame) {
    const e = ff.effect;
    const start = (Number(e.atSeconds) || 0).toFixed(3);
    const end = ((Number(e.atSeconds) || 0) + (Number(e.durationSec) || 0)).toFixed(3);
    const gate = `between(t\\,${start}\\,${end})`;
    const intensity = Math.max(0, Math.min(1.5, Number(e.intensity) || 1));
    if (e.type === 'vignette') {
      const aspect = Math.max(0, Math.min(1, Number(e.radius) ?? 0.6));
      const angle = (0.6 + (1 - aspect) * 0.4).toFixed(3);
      vfParts.push(`vignette=angle=${angle}:mode=forward:eval=frame:enable='${gate}'`);
    } else if (e.type === 'colorFlash') {
      const color = /^#[0-9a-fA-F]{6}$/.test(String(e.color || '')) ? String(e.color) : '#ff0000';
      vfParts.push(`drawbox=x=0:y=0:w=iw:h=ih:color=${color}@${(intensity * 0.5).toFixed(2)}:t=fill:enable='${gate}'`);
    } else if (e.type === 'screenShake') {
      const mag = Math.max(0.005, Math.min(0.1, Number(e.magnitude) ?? 0.02));
      const freq = Math.max(2, Math.min(40, Number(e.frequency) ?? 18));
      const padPct = Math.max(0.04, mag * 1.5);
      const dxExpr = `sin(t*${(freq * 2 * Math.PI).toFixed(3)})*iw*${mag.toFixed(4)}*(${gate})*${intensity.toFixed(3)}`;
      const dyExpr = `cos(t*${(freq * 2.7 * Math.PI).toFixed(3)})*ih*${mag.toFixed(4)}*(${gate})*${intensity.toFixed(3)}`;
      vfParts.push(`pad=iw*${(1 + 2 * padPct).toFixed(3)}:ih*${(1 + 2 * padPct).toFixed(3)}:iw*${padPct.toFixed(3)}:ih*${padPct.toFixed(3)}:color=black`);
      vfParts.push(`crop=iw/${(1 + 2 * padPct).toFixed(3)}:ih/${(1 + 2 * padPct).toFixed(3)}:(iw*${padPct.toFixed(3)})+(${dxExpr}):(ih*${padPct.toFixed(3)})+(${dyExpr})`);
    }
  }

  // Build filter_complex.
  const parts = [`[0:v]${vfParts.join(',')}[base]`];
  let cur = 'base';
  overlays.forEach((ov, i) => {
    const next = i === overlays.length - 1 ? 'v' : `t${i}`;
    const inputIdx = 1 + i;
    const e = ov.effect;
    const start = (Number(e.atSeconds) || 0).toFixed(3);
    const end = ((Number(e.atSeconds) || 0) + (Number(e.durationSec) || 0)).toFixed(3);
    parts.push(`[${cur}][${inputIdx}:v]overlay=0:0:format=auto:enable='between(t\\,${start}\\,${end})'[${next}]`);
    cur = next;
  });
  // If no overlays, the [base] label is the final video map target.
  const finalLabel = overlays.length === 0 ? 'base' : 'v';
  const filterComplex = parts.join(';');

  // Probe base duration for progress mapping.
  const baseProbe = await probe(basePath).catch(() => ({ duration: 0 }));
  const baseDur = baseProbe.duration || 0;
  await runWithProgress('ffmpeg', [
    '-y',
    ...inputs,
    '-filter_complex', filterComplex,
    '-map', `[${finalLabel}]`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28',
    '-pix_fmt', 'yuv420p',
    '-threads', '0',
    '-an',
    outPath,
  ], (t) => {
    if (typeof onProgress === 'function' && baseDur > 0) {
      onProgress({ currentSec: t, totalSec: baseDur });
    }
  });
}

// ─── Audio mux ─────────────────────────────────────────────────────

async function muxAudio({ silentPath, clipsWithPaths, workflow, outputPath, resolveSoundEffects, mixSoundEffects, mixBackgroundMusic, tmpDir }) {
  // Concat narration mp3s into one track.
  const audioListPath = path.join(tmpDir, '_audio-list.txt');
  await fs.writeFile(
    audioListPath,
    clipsWithPaths.map((c) => `file '${c.audioPath.replace(/'/g, "'\\''")}'`).join('\n') + '\n',
    'utf8'
  );
  const audioCatPath = path.join(tmpDir, '_preview-audio.mp3');
  await run('ffmpeg', [
    '-y', '-f', 'concat', '-safe', '0', '-i', audioListPath,
    '-c:a', 'libmp3lame', '-b:a', '160k', '-ar', '44100', '-ac', '2',
    audioCatPath,
  ]);

  // Mux silent video + narration.
  const muxedPath = path.join(tmpDir, '_preview-narration.mp4');
  await run('ffmpeg', [
    '-y', '-i', silentPath, '-i', audioCatPath,
    '-map', '0:v', '-map', '1:a',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k',
    '-shortest', '-movflags', '+faststart',
    muxedPath,
  ]);

  let lastPath = muxedPath;
  if (resolveSoundEffects && mixSoundEffects) {
    const sfxList = await resolveSoundEffects(workflow.soundEffects);
    if (sfxList.length > 0) {
      const sfxPath = path.join(tmpDir, '_preview-with-sfx.mp4');
      await mixSoundEffects({ basePath: lastPath, sfxList, outputPath: sfxPath });
      lastPath = sfxPath;
    }
  }
  if (mixBackgroundMusic && workflow.backgroundMusic?.path) {
    const musicPath = path.join(tmpDir, '_preview-with-music.mp4');
    await mixBackgroundMusic({
      basePath: lastPath,
      musicPath: workflow.backgroundMusic.path,
      curve: workflow.backgroundMusic.curve || [],
      offsetSec: Number(workflow.backgroundMusic.offsetSec) || 0,
      loop: workflow.backgroundMusic.loop !== false,
      outputPath: musicPath,
    });
    lastPath = musicPath;
  }
  await fs.copyFile(lastPath, outputPath);
}

// ─── Top-level orchestrator ────────────────────────────────────────

/**
 * Public entry. Drop-in replacement for the old renderParallelPreview.
 *
 * @param opts.clipsWithPaths   [{ index, videoPath, audioPath, narration }]
 * @param opts.visualEffects    workflow.visualEffects array
 * @param opts.workflowDir      data/workflows/<id>
 * @param opts.outputPath       final preview mp4 path
 * @param opts.onProgress       (label, percent) => void
 * @param opts.mixSoundEffects, mixBackgroundMusic, resolveSoundEffects
 *                              audio helpers from workflow.js
 * @param opts.workflow         full workflow record (for sfx + music)
 */
export async function renderParallelPreview({
  clipsWithPaths,
  visualEffects,
  workflowDir,
  outputPath,
  onProgress,
  mixSoundEffects,
  mixBackgroundMusic,
  resolveSoundEffects,
  workflow,
}) {
  const report = (label, percent) => {
    if (typeof onProgress === 'function') onProgress(label, percent);
  };

  // Cache dirs.
  const cacheRoot = path.join(workflowDir, '_preview-cache');
  const baseCacheDir = path.join(cacheRoot, 'base');
  const effectCacheDir = path.join(cacheRoot, 'effects');
  const tmpDir = path.join(cacheRoot, '_tmp');
  await fs.mkdir(tmpDir, { recursive: true });

  // 1. Base layer.
  report('Preview: hashing base inputs…', 2);
  let baseProgressTotal = 0;
  let baseProgressCurrent = 0;
  const basePath = await ensureBaseCache({
    clipsWithPaths,
    outW: PREVIEW_W,
    outH: PREVIEW_H,
    fps: PREVIEW_FPS,
    cacheDir: baseCacheDir,
    onProgress: (e) => {
      if (e.cached) {
        report('Preview: base cached ✓', 25);
      } else {
        baseProgressTotal = e.totalSec || baseProgressTotal;
        baseProgressCurrent = e.currentSec || baseProgressCurrent;
        const pct = baseProgressTotal > 0
          ? Math.round(5 + (baseProgressCurrent / baseProgressTotal) * 20)
          : 10;
        report(`Preview: rendering base · ${Math.round(baseProgressCurrent)}/${Math.round(baseProgressTotal)}s`, Math.min(25, pct));
      }
    },
  });

  // 2. Effect layers (parallel).
  const effects = (visualEffects || []).filter((e) => Number(e.durationSec) > 0);
  report(`Preview: rendering ${effects.length} effects (max ${PARALLEL} at a time)…`, 26);
  const effectClips = new Array(effects.length);
  let effectsDone = 0;
  const queue = effects.map((e, i) => ({ e, i }));
  async function effectWorker() {
    while (queue.length > 0) {
      const { e, i } = queue.shift();
      try {
        effectClips[i] = await ensureEffectCache({
          effect: e,
          outW: PREVIEW_W,
          outH: PREVIEW_H,
          fps: PREVIEW_FPS,
          workflowDir,
          cacheDir: effectCacheDir,
          onProgress: () => {},
        });
      } catch (err) {
        // One bad effect shouldn't kill the whole preview.
        console.warn(`[preview] effect ${e.id || i} render failed: ${err.message}`);
        effectClips[i] = { path: null, kind: 'skip', effect: e };
      }
      effectsDone += 1;
      const pct = 26 + Math.round((effectsDone / Math.max(1, effects.length)) * 50);
      report(`Preview: effects ${effectsDone}/${effects.length} ready`, pct);
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, () => effectWorker()));

  // 3. Composite.
  report('Preview: compositing layers…', 78);
  const silentOut = path.join(tmpDir, '_silent-composite.mp4');
  const usableClips = effectClips.filter((c) => c && (c.path || c.kind === 'fullframe'));
  await compositeLayers({
    basePath,
    effectClips: usableClips,
    outPath: silentOut,
    outW: PREVIEW_W,
    outH: PREVIEW_H,
    fps: PREVIEW_FPS,
    onProgress: () => {},
  });

  // 4. Audio mux.
  report('Preview: muxing audio…', 88);
  await muxAudio({
    silentPath: silentOut,
    clipsWithPaths,
    workflow,
    outputPath,
    resolveSoundEffects,
    mixSoundEffects,
    mixBackgroundMusic,
    tmpDir,
  });

  // 5. Cleanup tmp (cache dirs stay -- that's the point).
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});

  report('Preview ready', 100);
  return outputPath;
}

// ─── Cache management helpers ──────────────────────────────────────

/**
 * Wipe all cached preview artefacts for a workflow. Called from the
 * "Reset timeline" path so a fresh user doesn't see stale cache hits.
 */
export async function clearPreviewCache(workflowDir) {
  const cacheRoot = path.join(workflowDir, '_preview-cache');
  await fs.rm(cacheRoot, { recursive: true, force: true }).catch(() => {});
}
