// Interactive compile-timeline view.
//
// Two paths to rendering:
//   1. createTimelineLog(...) + renderTimelineHtml(log) — kept for the
//      compile-time snapshot dumped next to the output mp4 (offline QA).
//      Read-only.
//   2. buildLiveTimelineLog(workflow, helpers) + renderTimelineHtml(log,
//      {interactive: true}) — used by GET /api/workflows/:id/timeline.
//      The page binds to a <video> element, shows a seeker cursor, and
//      lets the user drag SFX hits and music-curve points around then
//      PATCH the workflow.
//
// Tracks (top to bottom):
//   video       — scene clip spans (read-only)
//   narration   — per-scene narration mp3 spans (read-only)
//   roomtone    — continuous low-level ambient bed if applied (read-only)
//   music       — background music + envelope curve points (curve is editable)
//   sfx         — discrete sound-effect drops (editable: drag time, edit volume, delete)
//   captions    — burned drawtext chunks (read-only — only known post-compile)

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { probe } from './downloader.js';
import { getSfx } from './sfx.js';
import { FREI0R_PLUGINS, FREI0R_BY_ID, frei0rAvailable } from './frei0r-registry.js';

const TRACK_DEFS = [
  { id: 'video', label: 'Video clips', color: '#3b82f6', editable: false },
  { id: 'narration', label: 'Narration', color: '#22c55e', editable: false },
  { id: 'roomtone', label: 'Room tone', color: '#a78bfa', editable: false },
  { id: 'music', label: 'Music', color: '#f59e0b', editable: 'curve' },
  { id: 'sfx', label: 'SFX', color: '#ef4444', editable: 'drag' },
  { id: 'visuals', label: 'Visuals', color: '#c084fc', editable: 'drag' },
  { id: 'captions', label: 'Captions', color: '#94a3b8', editable: false },
];

export function createTimelineLog({ workflowId, videoMode, contentTone }) {
  const log = {
    workflowId,
    videoMode,
    contentTone,
    durationSec: 0,
    events: [],
    notes: [],
    interactive: false,
    videoUrl: null,
    add(trackId, evt) {
      const end = typeof evt.end === 'number' ? evt.end : evt.start + (evt.duration || 0);
      log.events.push({
        trackId,
        start: Math.max(0, Number(evt.start) || 0),
        end: Math.max(Number(evt.start) || 0, end),
        label: String(evt.label || ''),
        color: evt.color || null,
        meta: evt.meta || null,
        id: evt.id || null, // for editable events (sfx, music curve points)
        editable: evt.editable || false,
      });
      if (end > log.durationSec) log.durationSec = end;
    },
    note(text) {
      log.notes.push(String(text || ''));
    },
  };
  return log;
}

// Build a live timeline from current workflow state. Reads on-disk mp3/mp4
// durations to get actual spans. Used by the live editor route — reflects
// CURRENT settings, not the snapshot from last compile.
export async function buildLiveTimelineLog(workflow, { workflowDir } = {}) {
  const log = createTimelineLog({
    workflowId: workflow.id,
    videoMode: workflow.videoMode || 'short',
    contentTone: workflow.contentTone || 'sleep',
  });
  log.interactive = true;
  if (workflow.outputPath) {
    const ts = workflow.renderedAt ? `?v=${encodeURIComponent(String(workflow.renderedAt))}` : '';
    log.videoUrl = `/output/${path.basename(workflow.outputPath)}${ts}`;
  }

  const dir = workflowDir || path.dirname(workflow.outputPathBase || workflow.outputPath || '');
  const scenes = workflow.storyScenes || [];
  const isSleepLong = workflow.videoMode === 'long' && workflow.contentTone === 'sleep';
  const audioTailPadSec = isSleepLong ? 2.0 : 0;

  // Video + narration spans. The timeline boundaries MUST match what's
  // actually in the playing compiled mp4 — not the current files on
  // disk, which may have drifted (user re-narrated or re-rendered
  // scenes without re-compiling).
  //
  // Resolution order for per-scene duration:
  //   1. workflow.compiledClipDurations[i]   — snapshot from last compile
  //   2. probe(clip-i.mp4)                   — current on-disk fallback
  //   3. probe(scene-i.mp3) + tailPad        — pre-compile fallback
  //
  // If we fall back to (2) or (3) and the compiled mp4 exists, the
  // boundaries may be off — surface this as a warning in the timeline
  // notes so the user knows to re-compile.
  // Single source of truth: the snapshot. If it doesn't exist (legacy
  // workflow), boundaries stay empty and the notes section tells the
  // user to re-compile. No proportional scaling, no probing current
  // files, no scene-detect heuristics — each of those had a way of
  // showing wrong information confidently. Empty + clear prompt beats
  // wrong + plausible.
  const snapshot = Array.isArray(workflow.compiledClipDurations) ? workflow.compiledClipDurations : null;
  let vCursor = 0;
  let nCursor = 0;
  for (let i = 0; i < scenes.length; i++) {
    const audioPath = path.join(dir, `scene-${i}.mp3`);
    const aDur = (await probe(audioPath).catch(() => ({ duration: 0 }))).duration || 0;
    const vDur = snapshot && typeof snapshot[i] === 'number' && snapshot[i] > 0
      ? snapshot[i]
      : aDur + audioTailPadSec; // pre-compile estimate from narration
    log.add('video', {
      start: vCursor,
      end: vCursor + vDur,
      label: `S${i + 1}`,
      meta: { durationSec: +vDur.toFixed(2) },
    });
    log.add('narration', {
      start: nCursor,
      end: nCursor + aDur,
      label: `S${i + 1}`,
      meta: { durationSec: +aDur.toFixed(2) },
    });
    vCursor += vDur;
    nCursor += aDur + audioTailPadSec;
  }
  const totalDur = Math.max(vCursor, nCursor);
  if (snapshot) {
    log.note('Scene boundaries from compile-time snapshot (frame-accurate to the playing mp4).');
  } else if (workflow.outputPath) {
    log.note('No compile-time snapshot exists for this workflow. The boundaries above use the current narration-mp3 durations and may not match the playing mp4. RE-COMPILE this workflow to capture an accurate snapshot.');
  } else {
    log.note('No compiled video yet. Boundaries above use the current narration-mp3 durations.');
  }

  // Room tone bed — always-on under narration if data/ambient/room-tone.mp3
  // exists. We don't probe here; just note its presence.
  try {
    await fs.access(path.resolve('data/ambient/room-tone.mp3'));
    log.add('roomtone', {
      start: 0,
      end: nCursor,
      label: 'Ambient bed (-38 dB)',
      meta: { source: 'data/ambient/room-tone.mp3' },
    });
  } catch {
    log.note('No data/ambient/room-tone.mp3 present — ambient bed will be skipped on next compile.');
  }

  // Music: a single span + an editable point per envelope breakpoint.
  if (workflow.backgroundMusic?.path) {
    const bgm = workflow.backgroundMusic;
    log.add('music', {
      start: Number(bgm.offsetSec) || 0,
      end: totalDur,
      label: path.basename(bgm.path),
      meta: { loop: bgm.loop !== false },
    });
    (bgm.curve || []).forEach((pt, idx) => {
      log.add('music', {
        start: pt.t,
        end: pt.t,
        label: `${pt.db.toFixed(0)} dB`,
        color: '#fb923c',
        id: `bgm-curve-${idx}`,
        editable: 'curve',
        meta: { db: pt.db, idx },
      });
    });
  }

  // SFX: drag-editable hits. Width = actual SFX duration resolved from
  // the local sfx library (cached per id). Layer comes from the workflow
  // record; client recomputes layer assignments on add (greedy non-overlap).
  // Block label includes the resolved name when available — much friendlier
  // than the bare UUID-ish sfxId we previously showed.
  const sfxCache = new Map();
  for (const sfx of workflow.soundEffects || []) {
    if (!sfxCache.has(sfx.sfxId)) {
      const rec = await getSfx(sfx.sfxId).catch(() => null);
      sfxCache.set(sfx.sfxId, rec);
    }
  }
  (workflow.soundEffects || []).forEach((sfx, idx) => {
    const t = Number(sfx.atSeconds) || 0;
    const rec = sfxCache.get(sfx.sfxId);
    // Clamp to 0.3s .. 30s so deleted / missing SFX still get a draggable
    // block, and very long ambience files don't blow out the timeline.
    const dur = Math.max(0.3, Math.min(30, Number(rec?.duration) || 1.0));
    log.add('sfx', {
      start: t,
      end: t + dur,
      label: rec?.name || sfx.sfxId || `sfx-${idx}`,
      id: `sfx-${idx}`,
      editable: 'drag',
      meta: {
        sfxId: sfx.sfxId,
        name: rec?.name || null,
        volumeDb: Number(sfx.volumeDb) || 0,
        layer: Math.max(0, Math.min(7, Math.round(Number(sfx.layer) || 0))),
        durationSec: +dur.toFixed(3),
        idx,
      },
    });
  });

  // Visual effects — text overlays (Phase 1) + light effects (Phase 3).
  // Block width = duration; the user explicitly controls duration so the
  // block reflects real on-screen time.
  const SIMPLE_FX_DISPLAY = {
    vignette: 'Vignette', colorFlash: 'Flash', screenShake: 'Shake',
    colorTint: 'Tint', selectiveDesaturate: 'Desat',
    rain: 'Rain', snow: 'Snow', fog: 'Fog',
  };
  const SIMPLE_FX_COLOR = {
    vignette: '#a78bfa', colorFlash: '#ef4444', screenShake: '#fb923c',
    colorTint: '#06b6d4', selectiveDesaturate: '#94a3b8',
    rain: '#38bdf8', snow: '#e2e8f0', fog: '#9ca3af',
  };
  (workflow.visualEffects || []).forEach((v, idx) => {
    const t = Number(v.atSeconds) || 0;
    const d = Number(v.durationSec) || 3;
    const isLight = v.type === 'lightEffect';
    const isFrei0r = v.type === 'frei0r';
    const frei0rDef = isFrei0r ? FREI0R_BY_ID[v.plugin] : null;
    const isSimpleFx = !!SIMPLE_FX_DISPLAY[v.type];
    log.add('visuals', {
      start: t,
      end: t + d,
      label: isLight
        ? `Sc${(v.targetSceneIdx ?? 0) + 1} · ${v.pattern || 'breathe'}`
        : isFrei0r
          ? (frei0rDef ? frei0rDef.name : 'frei0r')
          : isSimpleFx
            ? SIMPLE_FX_DISPLAY[v.type]
            : (v.text || 'text').slice(0, 24),
      id: v.id || (isLight ? `lfx-${idx}` : (isFrei0r ? `fr-${idx}` : `vfx-${idx}`)),
      editable: 'drag',
      color: isLight ? '#fbbf24' : (isFrei0r ? '#a3e635' : (isSimpleFx ? SIMPLE_FX_COLOR[v.type] : undefined)),
      meta: isFrei0r
        ? {
            type: 'frei0r',
            plugin: v.plugin,
            params: v.params || {},
            pattern: v.pattern,
            intensity: v.intensity,
            speed: v.speed ?? 1,
            durationSec: d,
            layer: Math.max(0, Math.min(7, Math.round(Number(v.layer) || 0))),
            idx,
          }
        : isLight
        ? {
            type: 'lightEffect',
            targetSceneIdx: v.targetSceneIdx,
            maskRect: v.maskRect,
            maskPolygon: v.maskPolygon || [],
            maskImagePath: v.maskImagePath || '',
            feather: v.feather,
            brightness: v.brightness,
            saturation: v.saturation,
            warmth: v.warmth,
            spill: v.spill,
            pattern: v.pattern,
            intensity: v.intensity,
            speed: v.speed ?? 1,
            glowImagePath: v.glowImagePath,
            durationSec: d,
            layer: Math.max(0, Math.min(7, Math.round(Number(v.layer) || 0))),
            idx,
          }
        : isSimpleFx
        ? {
            type: v.type,
            pattern: v.pattern,
            intensity: v.intensity,
            // Vignette
            radius: v.radius,
            darkness: v.darkness,
            // Flash / atmospherics
            color: v.color,
            // Shake
            magnitude: v.magnitude,
            frequency: v.frequency,
            // Atmospherics
            density: v.density,
            speed: v.speed,
            assetPath: v.assetPath || '',
            // Tint
            hue: v.hue,
            satBoost: v.satBoost,
            tintImagePath: v.tintImagePath,
            // Desat
            amount: v.amount,
            desatImagePath: v.desatImagePath,
            // Region (tint + desat)
            targetSceneIdx: v.targetSceneIdx,
            maskRect: v.maskRect,
            maskImagePath: v.maskImagePath,
            feather: v.feather,
            durationSec: d,
            layer: Math.max(0, Math.min(7, Math.round(Number(v.layer) || 0))),
            idx,
          }
        : {
            type: 'text',
            text: v.text,
            fontSize: v.fontSize,
            xPct: v.xPct,
            yPct: v.yPct,
            color: v.color,
            fontWeight: v.fontWeight,
            bg: !!v.bg,
            durationSec: d,
            layer: Math.max(0, Math.min(7, Math.round(Number(v.layer) || 0))),
            idx,
          },
    });
  });

  if (totalDur > log.durationSec) log.durationSec = totalDur;

  // frei0r plugin availability + registry. We check once at log-build
  // time so the timeline page can show/hide the frei0r sidebar tiles
  // based on whether the user actually has frei0r installed. The
  // registry is bundled so the client can render param sliders from
  // the same source the server uses.
  try {
    log.frei0r = {
      available: await frei0rAvailable(),
      plugins: FREI0R_PLUGINS.map((p) => ({
        id: p.id,
        plugin: p.plugin,
        name: p.name,
        icon: p.icon,
        category: p.category,
        params: p.params,
        compileOnly: !!p.compileOnly,
        // cssFilter() can't survive JSON serialization, so we store a
        // tag the client uses to look it up in a parallel map below.
        cssFilterTag: p.cssFilter ? p.id : null,
      })),
    };
  } catch {
    log.frei0r = { available: false, plugins: [] };
  }

  return log;
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtTime(t) {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return m > 0 ? `${m}:${s.toFixed(1).padStart(4, '0')}` : `${s.toFixed(2)}s`;
}

export function renderTimelineHtml(log) {
  const interactive = !!log.interactive;
  const labelW = 130;
  const padX = 16;
  const padY = 12;
  const rulerH = 28;
  const trackH = 56;
  const trackGap = 6;
  const totalDur = Math.max(1, log.durationSec);
  const tracks = TRACK_DEFS.map((d) => ({
    ...d,
    events: log.events.filter((e) => e.trackId === d.id),
  }));

  // SFX + Visuals tracks grow taller with their max persisted layer index
  // so simultaneous events don't visually collide. Per-event layer comes
  // from the workflow record (added by the client when placing the
  // event). Other tracks keep the base height. Cap at 8 layers (matches
  // server validation).
  const SFX_LAYER_STEP = 22; // px per sub-row inside a layered lane
  const SFX_LAYER_TOP_PAD = 6;
  function layersUsedFor(trackId) {
    const trk = tracks.find((t) => t.id === trackId);
    if (!trk) return 1;
    return Math.min(8, 1 + Math.max(0, ...trk.events.map((e) => Number(e.meta?.layer) || 0)));
  }
  const sfxLayersUsed = layersUsedFor('sfx');
  const visualsLayersUsed = layersUsedFor('visuals');
  const isLayered = (id) => id === 'sfx' || id === 'visuals';
  const layersFor = (id) =>
    id === 'sfx' ? sfxLayersUsed : id === 'visuals' ? visualsLayersUsed : 1;
  const heightOf = (id) =>
    isLayered(id) ? trackH + (layersFor(id) - 1) * SFX_LAYER_STEP : trackH;

  // Choose ruler tick step that gives 8-15 ticks across the full duration.
  const candidateSteps = [1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600];
  let tickStep = candidateSteps[candidateSteps.length - 1];
  for (const c of candidateSteps) {
    if (totalDur / c <= 18) { tickStep = c; break; }
  }
  const ticks = [];
  for (let t = 0; t <= totalDur; t += tickStep) ticks.push(t);

  // Per-track y origin — accumulated from the per-track heights above so
  // the SFX track can be taller than the rest without breaking layout.
  const trackY = {};
  let yCur = padY + rulerH + trackGap;
  for (const trk of tracks) {
    trackY[trk.id] = yCur;
    yCur += heightOf(trk.id) + trackGap;
  }

  // Scene boundaries — pulled from the video clip events. Render as
  // vertical guide lines spanning every track lane (sit BEHIND events
  // because they're drawn before the trackRows). Each boundary value is
  // a seconds timestamp the user can snap drags to.
  const videoEvents = (tracks.find((t) => t.id === 'video')?.events || [])
    .slice()
    .sort((a, b) => a.start - b.start);
  const sceneBoundariesSet = new Set();
  for (const ev of videoEvents) {
    sceneBoundariesSet.add(+ev.start.toFixed(3));
    sceneBoundariesSet.add(+ev.end.toFixed(3));
  }
  const sceneBoundaries = [...sceneBoundariesSet].sort((a, b) => a - b);

  // The SVG height is fixed; width is fluid (responsive via viewBox + CSS).
  const W = 1400;
  const H = yCur + padY - trackGap;
  const innerW = W - padX * 2 - labelW;
  const xAtT = (t) => padX + labelW + (t / totalDur) * innerW;
  const rulerLineY = padY + rulerH - 16;

  // STATIC SVG markup (server-rendered). Interactive bits get layered on
  // top by client-side JS — see the inline <script> below.
  // Server-rendered ruler — wrapped in a group with id="ruler-static"
  // so the client can remove it once when it takes over (applyViewport
  // installs its own #ruler-dynamic that handles zoom/pan).
  const ruler = `
    <line x1="${padX + labelW}" x2="${padX + labelW + innerW}" y1="${rulerLineY}" y2="${rulerLineY}" stroke="#475569" stroke-width="1"/>
    <g id="ruler-static">
    ${ticks.map((t) => `
      <line x1="${xAtT(t)}" x2="${xAtT(t)}" y1="${rulerLineY - 4}" y2="${rulerLineY + 4}" stroke="#94a3b8"/>
      <text x="${xAtT(t)}" y="${padY + rulerH - 2}" fill="#cbd5e1" font-size="11" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">${fmtTime(t)}</text>`).join('')}
    </g>
  `;

  // Scene-boundary vertical guides — full-height dashed lines that
  // give a constant visual reference across every track. Drawn BEFORE
  // trackRows so events render on top. Also rendered on the ruler row
  // with a small "Sc N" label so the user can see which scene is which.
  const guidesY1 = padY + rulerH - 2;
  const guidesY2 = yCur - trackGap;
  const sceneGuides = sceneBoundaries.map((t) => {
    const x = xAtT(t);
    const isStart = videoEvents.some((ev) => Math.abs(ev.start - t) < 0.01);
    const sceneNum = isStart ? (videoEvents.findIndex((ev) => Math.abs(ev.start - t) < 0.01) + 1) : null;
    return `
      <line class="scene-guide" x1="${x}" x2="${x}" y1="${guidesY1}" y2="${guidesY2}" stroke="#fbbf24" stroke-width="1" stroke-opacity="0.35" stroke-dasharray="4 4" pointer-events="none"/>
      ${sceneNum !== null ? `<text x="${x + 3}" y="${guidesY1 + 10}" fill="#fbbf24" fill-opacity="0.6" font-size="9" font-family="ui-monospace, monospace" pointer-events="none">Sc${sceneNum}</text>` : ''}
    `;
  }).join('');

  const trackRows = tracks.map((trk) => {
    const y = trackY[trk.id];
    const thisH = heightOf(trk.id);
    const layered = isLayered(trk.id);
    const layers = layersFor(trk.id);
    const labelGroup = `
      <rect x="${padX}" y="${y}" width="${labelW - 8}" height="${thisH}" fill="#1e293b" rx="6"/>
      <text x="${padX + 10}" y="${y + thisH / 2 + 1}" dominant-baseline="middle" fill="#e2e8f0" font-size="12" font-family="ui-sans-serif, system-ui">${esc(trk.label)}</text>
      <text x="${padX + labelW - 18}" y="${y + thisH - 6}" fill="#64748b" font-size="10" font-family="ui-monospace, monospace" text-anchor="end">${trk.events.length}${layered && layers > 1 ? ` · ${layers}L` : ''}</text>
    `;
    const laneBg = `<rect class="lane" data-track="${trk.id}" data-y="${y}" data-h="${thisH}" data-layer-step="${SFX_LAYER_STEP}" x="${padX + labelW}" y="${y}" width="${innerW}" height="${thisH}" fill="#0f172a" stroke="#334155" stroke-width="1" rx="4"/>`;
    // Faint horizontal separators inside layered lanes to delineate layers.
    const layerSeparators = layered && layers > 1
      ? Array.from({ length: layers - 1 }, (_, i) => {
          const sy = y + SFX_LAYER_TOP_PAD + (i + 1) * SFX_LAYER_STEP;
          return `<line x1="${padX + labelW}" x2="${padX + labelW + innerW}" y1="${sy}" y2="${sy}" stroke="#1e293b" stroke-width="1" pointer-events="none"/>`;
        }).join('')
      : '';
    const blocks = trk.events.map((e) => {
      const x = xAtT(e.start);
      const w = Math.max(2, xAtT(e.end) - x);
      const color = e.color || trk.color;
      const isPoint = e.end === e.start;
      const layer = layered ? Math.max(0, Math.min(7, Number(e.meta?.layer) || 0)) : 0;
      const blockY = layered ? y + SFX_LAYER_TOP_PAD + layer * SFX_LAYER_STEP : y + 6;
      const blockH = layered ? SFX_LAYER_STEP - 4 : thisH - 12;
      const showLabel = w > 30 && blockH > 12;
      const tip = `${e.label}${e.meta ? '\n' + JSON.stringify(e.meta) : ''}\nstart=${fmtTime(e.start)}  end=${fmtTime(e.end)}${layered ? `\nlayer ${layer}` : ''}`;
      // All blocks (editable AND read-only) carry data-start/data-end so
      // the client-side viewport (zoom + pan) can reposition them on
      // zoom change. Only editable ones get the interaction attributes.
      const editableAttrs = e.editable && interactive
        ? ` class="evt editable evt-${e.editable}" data-evt-id="${e.id || ''}" data-track="${trk.id}" data-start="${e.start}" data-end="${e.end}" data-layer="${layer}" tabindex="0" role="button" aria-label="${esc(e.label)}"`
        : ` class="evt" data-track="${trk.id}" data-start="${e.start}" data-end="${e.end}"`;
      if (isPoint) {
        // Diamond marker for zero-width events (music curve points).
        const cy = y + thisH / 2;
        const s = 10;
        return `<polygon${editableAttrs} points="${x},${cy - s} ${x + s},${cy} ${x},${cy + s} ${x - s},${cy}" fill="${color}" stroke="#0b1220" stroke-width="1"><title>${esc(tip)}</title></polygon>
          <text x="${x}" y="${cy + s + 10}" fill="#fb923c" font-size="10" text-anchor="middle" font-family="ui-monospace, monospace">${esc(e.label)}</text>`;
      }
      return `
        <g${editableAttrs}>
          <rect x="${x}" y="${blockY}" width="${w}" height="${blockH}" fill="${color}" fill-opacity="0.85" stroke="${color}" stroke-width="1" rx="3"><title>${esc(tip)}</title></rect>
          ${showLabel ? `<text x="${x + 6}" y="${blockY + blockH / 2 + 1}" dominant-baseline="middle" fill="#0b1220" font-size="11" font-weight="600" font-family="ui-sans-serif, system-ui">${esc(e.label).slice(0, Math.floor(w / 6))}</text>` : ''}
        </g>`;
    }).join('');
    return `${labelGroup}${laneBg}${layerSeparators}${blocks}`;
  }).join('\n');

  // Seeker cursor (only rendered when there's a video player attached).
  const seeker = interactive && log.videoUrl
    ? `<line id="seeker" x1="${padX + labelW}" x2="${padX + labelW}" y1="${padY}" y2="${H - padY}" stroke="#fb7185" stroke-width="2" pointer-events="none"/>
       <polygon id="seeker-head" points="${padX + labelW - 6},${padY} ${padX + labelW + 6},${padY} ${padX + labelW},${padY + 10}" fill="#fb7185" pointer-events="none"/>`
    : '';

  const summary = `
    <div class="meta">
      <span><b>${esc(log.workflowId)}</b></span>
      <span>mode=<code>${esc(log.videoMode)}</code></span>
      <span>tone=<code>${esc(log.contentTone)}</code></span>
      <span>duration=<code>${fmtTime(log.durationSec)}</code></span>
      <span>events=<code>${log.events.length}</code></span>
    </div>
    ${log.notes.length ? `<ul class="notes">${log.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
  `;

  const videoPlayer = interactive && log.videoUrl
    ? `<div class="player-wrap">
         <video id="player" src="${esc(log.videoUrl)}" controls preload="metadata" playsinline></video>
         <div id="light-overlay-layer" class="light-overlay-layer"></div>
         <div id="simplefx-overlay-layer" class="simplefx-overlay-layer"></div>
         <div id="vfx-overlay-layer" class="vfx-overlay-layer"></div>
       </div>
       <div class="player-meta">
         <span id="time-display">0:00.00 / ${fmtTime(log.durationSec)}</span>
         <span class="hint">Click timeline to seek. Drag SFX / Text blocks to reposition. Drag the on-video text preview to reposition it. Click to edit.</span>
       </div>`
    : interactive
      ? `<div class="no-video"><b>No compiled video yet.</b> Compile the workflow first, then refresh to enable the player + seeker.</div>`
      : '';

  // Right-hand sidebar — After Effects-style panel that holds every
  // editing tool (effect adders + save/apply actions + status).
  // Replaces the bottom save bar.
  const sidebar = interactive
    ? `<aside class="sidebar">
         <section class="sb-section">
           <h3 class="sb-h">Checklist</h3>
           <ul class="sb-check" id="sb-checklist">
             <li><label><input type="checkbox" data-check="lighting"/> <span>Add lighting to all scenes</span></label></li>
             <li><label><input type="checkbox" data-check="sfx"/> <span>Add sound effects to all scenes</span></label></li>
             <li><label><input type="checkbox" data-check="vfx"/> <span>Add VFX based on narration</span></label></li>
           </ul>
         </section>
         <section class="sb-section">
           <h3 class="sb-h">Effects</h3>
           <div class="sb-tiles">
             <button class="sb-tile" data-effect="sfx"><span class="sb-icon">🔊</span><span class="sb-name">Sound effect</span></button>
             <button class="sb-tile" data-effect="text"><span class="sb-icon">𝐀</span><span class="sb-name">Text overlay</span></button>
             <button class="sb-tile" data-effect="lightEffect"><span class="sb-icon">💡</span><span class="sb-name">Light flicker</span></button>
             <button class="sb-tile" data-effect="vignette"><span class="sb-icon">⚫</span><span class="sb-name">Vignette</span></button>
             <button class="sb-tile" data-effect="colorTint"><span class="sb-icon">🎨</span><span class="sb-name">Color tint</span></button>
             <button class="sb-tile" data-effect="selectiveDesaturate"><span class="sb-icon">⚪</span><span class="sb-name">Selective desat</span></button>
             <button class="sb-tile" data-effect="colorFlash"><span class="sb-icon">⚡</span><span class="sb-name">Color flash</span></button>
             <button class="sb-tile" data-effect="screenShake"><span class="sb-icon">📳</span><span class="sb-name">Screen shake</span></button>
             <button class="sb-tile" data-effect="rain"><span class="sb-icon">🌧</span><span class="sb-name">Rain</span></button>
             <button class="sb-tile" data-effect="snow"><span class="sb-icon">❄</span><span class="sb-name">Snow</span></button>
             <button class="sb-tile" data-effect="fog"><span class="sb-icon">🌫</span><span class="sb-name">Fog</span></button>
           </div>
         </section>
         ${(log.frei0r && log.frei0r.available && log.frei0r.plugins.length)
           ? `<section class="sb-section">
                <h3 class="sb-h">frei0r plugins</h3>
                <div class="sb-tiles">
                  ${log.frei0r.plugins.map((p) => `
                    <button class="sb-tile" data-effect="frei0r" data-frei0r-id="${esc(p.id)}" title="${esc(p.category)} · ${esc(p.plugin)}${p.compileOnly ? ' (compile-only preview)' : ''}">
                      <span class="sb-icon">${esc(p.icon || '⚙')}</span>
                      <span class="sb-name">${esc(p.name)}</span>
                    </button>
                  `).join('')}
                </div>
              </section>`
           : (log.frei0r && !log.frei0r.available
              ? `<section class="sb-section">
                   <h3 class="sb-h">frei0r plugins</h3>
                   <div class="hint" style="font-size:11px;color:#94a3b8;line-height:1.4">
                     Not detected on this system. Install with <code>brew install frei0r</code>, then restart the server.
                   </div>
                 </section>`
              : '')}
         <section class="sb-section">
           <h3 class="sb-h">Actions</h3>
           <button id="save-btn" class="btn primary sb-btn" disabled>Save changes</button>
           <button id="record-preview-btn" class="btn sb-btn primary" title="Play the polishing video at 1× realtime and record what you see (video + light overlays + SFX + music) as a WebM file. No ffmpeg, no waiting on filter renders.">🎥 Record live preview</button>
           <label class="sb-check-inline" title="Record only scene 1 instead of the whole video. Cuts iteration time from minutes to seconds."><input id="preview-first-scene-toggle" type="checkbox"/> <span>First scene only (fast)</span></label>
           <label class="sb-check-inline" title="Bump recording bitrate to ~12 Mbps video / 320 kbps audio and use a higher-quality re-encode (CRF 20) for the MP4. Output looks nearly identical to the source mp4. Off = 4 Mbps draft quality."><input id="preview-full-quality-toggle" type="checkbox"/> <span>Full quality (higher bitrate)</span></label>
           <button id="suggest-vfx-btn" class="btn sb-btn" title="Use Gemini to add a batch of effects keyed to the narration">✨ AI suggest VFX</button>
           <button id="reveal-mp4-btn" class="btn sb-btn" title="Reveal the compiled mp4 in Finder so you can drag it into CapCut / DaVinci Resolve / etc for polish work outside this pipeline">📂 Reveal mp4 in Finder</button>
           <button id="reset-timeline-btn" class="btn sb-btn danger" title="Wipe all SFX, visual effects, and the BGM volume curve">Reset timeline</button>
           <!-- Hidden buttons retained because legacy event listeners + the
                "compile from polishing" / "apply sfx" flows are still wired
                in JS; we just don't expose them in the sidebar anymore.
                Click handlers no-op when hidden. -->
           <button id="preview-effects-btn" style="display:none"></button>
           <button id="compile-effects-btn" style="display:none"></button>
           <button id="apply-sfx-btn" style="display:none"></button>
           <div id="status" class="status sb-status"></div>
           <div id="preview-progress" class="preview-progress" style="display:none">
             <div class="preview-progress-label">
               <span id="preview-progress-text">Starting…</span>
               <span id="preview-progress-pct" class="preview-progress-pct">0%</span>
             </div>
             <div class="preview-progress-track">
               <div id="preview-progress-fill" class="preview-progress-fill"></div>
             </div>
             <div id="preview-scene-dots" class="preview-scene-dots"></div>
           </div>
         </section>
         <!-- Hidden anchors so the existing modal openers stay reachable -->
         <button id="add-sfx-btn" style="display:none"></button>
         <button id="add-vfx-btn" style="display:none"></button>
         <button id="add-light-btn" style="display:none"></button>
         <button id="add-effect-btn" style="display:none"></button>
       </aside>`
    : '';
  // Legacy ID — kept empty so any references don't break.
  const saveBar = '';

  // Effect-picker modal — first step of the unified "+ Add Effect" flow.
  // User picks a tile, picker closes and the appropriate type-specific
  // modal opens (or a stub for full-frame effects we handle inline).
  const effectPickerModal = interactive
    ? `<div id="effect-picker" class="modal hidden" role="dialog" aria-modal="true">
         <div class="modal-card" style="max-width:720px">
           <header>
             <b>Add an effect</b>
             <span class="hint">at playhead <code id="effect-picker-time">0.00s</code></span>
             <button id="effect-picker-close" class="close" aria-label="Close">×</button>
           </header>
           <div class="effect-grid">
             <div class="effect-cat-label">Audio</div>
             <button class="effect-tile" data-effect="sfx"><span class="emoji">🔊</span><span class="tname">Sound effect</span><span class="tdesc">Drop a Freesound clip at the playhead</span></button>

             <div class="effect-cat-label">Text</div>
             <button class="effect-tile" data-effect="text"><span class="emoji">𝐀</span><span class="tname">Text overlay</span><span class="tdesc">Number, quote, lower-third</span></button>

             <div class="effect-cat-label">Lighting</div>
             <button class="effect-tile" data-effect="lightEffect"><span class="emoji">💡</span><span class="tname">Light flicker</span><span class="tdesc">Brighten a region with a flicker pattern</span></button>
             <button class="effect-tile" data-effect="vignette"><span class="emoji">⚫</span><span class="tname">Vignette breathe</span><span class="tdesc">Pulse-darken the edges of the frame</span></button>

             <div class="effect-cat-label">Color</div>
             <button class="effect-tile" data-effect="colorTint"><span class="emoji">🎨</span><span class="tname">Color tint</span><span class="tdesc">Hue-shift a region of the scene</span></button>
             <button class="effect-tile" data-effect="selectiveDesaturate"><span class="emoji">⚪</span><span class="tname">Selective desaturate</span><span class="tdesc">Region keeps color; everything else greys out</span></button>

             <div class="effect-cat-label">Motion</div>
             <button class="effect-tile" data-effect="colorFlash"><span class="emoji">⚡</span><span class="tname">Color flash</span><span class="tdesc">Red/white burst for shock beats</span></button>
             <button class="effect-tile" data-effect="screenShake"><span class="emoji">📳</span><span class="tname">Screen shake</span><span class="tdesc">Earthquake / impact moment</span></button>
           </div>
         </div>
       </div>`
    : '';

  const sfxModal = interactive
    ? `<div id="sfx-modal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="sfx-modal-title">
         <div class="modal-card">
           <header>
             <b id="sfx-modal-title">Add sound effect</b>
             <span class="hint">Will be placed at <code id="sfx-modal-time">0.00s</code></span>
             <button id="sfx-modal-close" class="close" aria-label="Close">×</button>
           </header>
           <div class="modal-tabs">
             <button class="tab active" data-tab="search">Search Freesound</button>
             <button class="tab" data-tab="library">My library</button>
           </div>
           <div class="tab-pane" data-pane="search">
             <div class="search-row">
               <input id="sfx-search-input" type="text" placeholder="e.g. phone ring, vault clank, paper rustle" autofocus/>
               <select id="sfx-search-dur" title="Duration cap on search results">
                 <option value="8">Short (≤8s)</option>
                 <option value="30" selected>Medium (≤30s)</option>
                 <option value="120">Long (≤120s)</option>
                 <option value="0">Any</option>
               </select>
               <button id="sfx-search-btn" class="btn">Search</button>
             </div>
             <div id="sfx-search-status" class="search-status"></div>
             <ul id="sfx-search-results" class="results"></ul>
           </div>
           <div class="tab-pane hidden" data-pane="library">
             <div id="sfx-library-status" class="search-status">Loading library…</div>
             <ul id="sfx-library-results" class="results"></ul>
           </div>
           <audio id="sfx-preview" preload="none"></audio>
         </div>
       </div>`
    : '';

  // Generic "simple effect" modal for full-frame effects that don't need
  // a target scene or a mask (vignette, colorFlash, screenShake). Shows
  // pattern, intensity, duration, and an effect-specific control row
  // that the JS populates based on which effect tile was chosen.
  const simpleEffectModal = interactive
    ? `<div id="simple-effect-modal" class="modal hidden" role="dialog" aria-modal="true">
         <div class="modal-card" style="max-width:560px">
           <header>
             <b id="simple-effect-title">Add effect</b>
             <span class="hint">at <code id="simple-effect-time">0.00s</code></span>
             <button id="simple-effect-close" class="close" aria-label="Close">×</button>
           </header>
           <div class="vfx-form">
             <div class="vfx-row">
               <label class="vfx-label">Start (s)
                 <input id="simple-effect-start" type="number" min="0" step="0.1" value="0"/>
               </label>
               <label class="vfx-label">Duration (s)
                 <input id="simple-effect-duration" type="number" min="0.1" max="30" step="0.1" value="3"/>
               </label>
               <label class="vfx-label">Pattern
                 <select id="simple-effect-pattern">
                   <option value="steady">Steady</option>
                   <option value="breathe" selected>Breathe (slow pulse)</option>
                   <option value="pulse">Pulse (rhythmic)</option>
                   <option value="candle">Candle (organic flicker)</option>
                   <option value="crt">CRT (subtle scanline)</option>
                   <option value="fluorescent-stutter">Fluorescent stutter</option>
                   <option value="lightning">Lightning (sparse flashes)</option>
                 </select>
               </label>
             </div>
             <div class="vfx-row">
               <label class="vfx-label">Intensity <span id="simple-effect-intensity-ro" class="db-readout">1.00</span>
                 <input id="simple-effect-intensity" type="range" min="0" max="1.5" step="0.05" value="1"/>
               </label>
               <label class="vfx-label" title="Time multiplier on the pattern. 1× = default tempo. 2× makes everything (lightning strikes, breathe cycles, candle flickers) happen twice as fast. 0.5× = half speed (slow, lingering pulses).">Speed <span id="simple-effect-speed-ro" class="db-readout">1.0×</span>
                 <input id="simple-effect-speed" type="range" min="0.2" max="3" step="0.1" value="1"/>
               </label>
             </div>
             <!-- Effect-specific controls injected here by JS -->
             <div id="simple-effect-extras"></div>
             <div id="simple-effect-status" class="search-status"></div>
             <div class="vfx-row" style="justify-content:space-between;align-items:center;">
               <button id="simple-effect-delete" class="btn danger" style="display:none;">Delete</button>
               <button id="simple-effect-add" class="add" style="margin-left:auto;">+ Add to timeline</button>
             </div>
           </div>
         </div>
       </div>`
    : '';

  // Pexels atmospheric-loop browser. Opens when the user clicks
  // "Browse Pexels…" in the simple-effect modal for rain/snow/fog.
  const atmPickerModal = interactive
    ? `<div id="atm-picker" class="modal hidden" role="dialog" aria-modal="true">
         <div class="modal-card" style="max-width:780px">
           <header>
             <b id="atm-picker-title">Browse Pexels loops</b>
             <span class="hint">Free CC0 video loops. Imported assets are saved to your library and re-usable across workflows.</span>
             <button id="atm-picker-close" class="close" aria-label="Close">×</button>
           </header>
           <div class="search-row">
             <input id="atm-search-input" type="text" placeholder="e.g. heavy rain, snowfall, fog overlay" autofocus/>
             <button id="atm-search-btn" class="btn">Search</button>
           </div>
           <div id="atm-search-status" class="search-status"></div>
           <ul id="atm-results" class="results atm-results"></ul>
         </div>
       </div>`
    : '';

  const lightModal = interactive
    ? `<div id="light-modal" class="modal hidden" role="dialog" aria-modal="true">
         <div class="modal-card" style="max-width: 760px;">
           <header>
             <b id="light-modal-title">Add light effect</b>
             <span id="light-modal-hint" class="hint">Lights up a region of a scene with an animated flicker pattern.</span>
             <button id="light-modal-close" class="close" aria-label="Close">×</button>
           </header>
           <div class="vfx-form">
             <div class="vfx-row">
               <label class="vfx-label">Target scene
                 <select id="light-scene"></select>
               </label>
               <div class="vfx-label">Mask mode
                 <div style="display:flex;gap:6px;">
                   <button id="light-mode-rect" class="btn" style="font-size:11px;padding:6px 10px;">Rectangle (auto)</button>
                   <button id="light-mode-brush" class="btn" style="font-size:11px;padding:6px 10px;">Brush (paint)</button>
                 </div>
               </div>
               <button id="light-autodetect" class="add" style="background:#f59e0b;border-color:#f59e0b;">Auto-detect</button>
               <button id="light-brush-clear" class="btn" style="display:none;">Clear brush</button>
             </div>
             <div id="light-brush-controls" style="display:none;align-items:center;gap:12px;margin:6px 0;font-size:11px;color:#cbd5e1;flex-wrap:wrap;">
               <label style="display:flex;align-items:center;gap:6px;">Size
                 <input id="light-brush-size" type="range" min="10" max="200" step="2" value="60" style="width:110px;"/>
                 <span id="light-brush-size-ro" class="db-readout">60</span>
               </label>
               <label style="display:flex;align-items:center;gap:6px;">Edge feather
                 <input id="light-brush-feather" type="range" min="0" max="100" step="2" value="60" style="width:110px;"/>
                 <span id="light-brush-feather-ro" class="db-readout">60%</span>
               </label>
               <button id="light-brush-paint-btn" class="btn primary" style="font-size:11px;padding:6px 10px;">Paint</button>
               <button id="light-brush-erase-btn" class="btn" style="font-size:11px;padding:6px 10px;">Erase</button>
               <span style="color:#64748b;">Click + drag to paint.</span>
             </div>
             <div id="light-preview-wrap" style="display:none;position:relative;background:#020617;border-radius:6px;overflow:hidden;cursor:default;min-height:240px;">
               <img id="light-base-img" style="display:block;width:100%;height:auto;position:relative;z-index:1;" alt=""/>
               <img id="light-glow-img" style="display:none;position:absolute;inset:0;width:100%;height:100%;mix-blend-mode:screen;pointer-events:none;z-index:2;" alt=""/>
               <div id="light-mask-box" style="display:none;position:absolute;border:2px dashed #fbbf24;box-sizing:border-box;pointer-events:none;z-index:3;"></div>
               <!-- Brush canvas — same natural dimensions as the scene image,
                    sized to 100% via CSS. Painted in white with screen
                    blend-mode so the user sees their strokes glow over the
                    dark scene image. Encoded to base64 PNG on Regenerate. -->
               <canvas id="light-brush-canvas" style="display:none;position:absolute;inset:0;width:100%;height:100%;pointer-events:none;mix-blend-mode:screen;opacity:0.75;z-index:4;"></canvas>
               <!-- Pointer capture overlay for brush mode — drags get bound
                    here, no chance of bubbling through the canvas/image. -->
               <div id="light-brush-capture" style="display:none;position:absolute;inset:0;cursor:crosshair;background:transparent;touch-action:none;z-index:5;"></div>
             </div>
             <div class="vfx-row">
               <label class="vfx-label">Pattern
                 <select id="light-pattern">
                   <option value="steady">Steady (light comes on, stays on)</option>
                   <option value="breathe" selected>Breathe (slow pulse)</option>
                   <option value="pulse">Pulse (rhythmic)</option>
                   <option value="candle">Candle (organic flicker)</option>
                   <option value="crt">CRT screen (subtle scanline)</option>
                   <option value="fluorescent-stutter">Fluorescent (faulty stutter)</option>
                   <option value="lightning">Lightning (sparse flashes)</option>
                 </select>
               </label>
               <label class="vfx-label">Start at (s)
                 <input id="light-start" type="number" min="0" step="0.1" value="0"/>
               </label>
               <label class="vfx-label">Duration (s)
                 <input id="light-duration" type="number" min="0.3" max="30" step="0.1" value="3"/>
               </label>
             </div>
             <div class="vfx-row">
               <label class="vfx-label">Intensity <span id="light-intensity-ro" class="db-readout">1.0</span>
                 <input id="light-intensity" type="range" min="0" max="1.5" step="0.05" value="1.0"/>
               </label>
               <label class="vfx-label">Feather (px) <span id="light-feather-ro" class="db-readout">24</span>
                 <input id="light-feather" type="range" min="0" max="120" step="2" value="24"/>
               </label>
               <label class="vfx-label" title="Time multiplier on the pattern. 1× = default tempo. 2× makes lightning strike twice as often, breathe pulse twice as fast, candle flicker faster, etc. 0.5× = half speed (slow, lingering pulses).">Speed <span id="light-speed-ro" class="db-readout">1.0×</span>
                 <input id="light-speed" type="range" min="0.2" max="3" step="0.1" value="1"/>
               </label>
             </div>
             <!-- lightEffect-only params: brightness / warmth / spill control the
                  glow's color + halo. Hidden when this modal is rendering a tint
                  or selective-desaturate effect. -->
             <div id="light-params-row" class="vfx-row">
               <label class="vfx-label">Brightness <span id="light-brightness-ro" class="db-readout">0.35</span>
                 <input id="light-brightness" type="range" min="-0.3" max="1.0" step="0.05" value="0.35"/>
               </label>
               <label class="vfx-label">Warmth <span id="light-warmth-ro" class="db-readout">0.0</span>
                 <input id="light-warmth" type="range" min="-1" max="1" step="0.05" value="0"/>
               </label>
               <label class="vfx-label">Spill (halo around source) <span id="light-spill-ro" class="db-readout">30%</span>
                 <input id="light-spill" type="range" min="0" max="1" step="0.05" value="0.3"/>
               </label>
             </div>
             <!-- colorTint-only params: shift the masked region's hue and
                  optionally boost saturation. -->
             <div id="tint-params-row" class="vfx-row" style="display:none">
               <label class="vfx-label">Hue shift (deg) <span id="tint-hue-ro" class="db-readout">0</span>
                 <input id="tint-hue" type="range" min="-180" max="180" step="1" value="0"/>
               </label>
               <label class="vfx-label">Saturation boost <span id="tint-satboost-ro" class="db-readout">+0.30</span>
                 <input id="tint-satboost" type="range" min="-1" max="1" step="0.05" value="0.3"/>
               </label>
             </div>
             <!-- selectiveDesaturate-only param: how much the OUTSIDE of the
                  mask drains to grey (1.0 = full B&W outside, 0.0 = no-op). -->
             <div id="desat-params-row" class="vfx-row" style="display:none">
               <label class="vfx-label">Desaturation amount <span id="desat-amount-ro" class="db-readout">1.00</span>
                 <input id="desat-amount" type="range" min="0" max="1" step="0.05" value="1.0"/>
               </label>
             </div>
             <div id="light-status" class="search-status">Pick a scene and click Auto-detect to get started.</div>
             <div class="vfx-row">
               <button id="light-add-btn" class="add" disabled>+ Add to timeline</button>
             </div>
           </div>
         </div>
       </div>`
    : '';

  const vfxModal = interactive
    ? `<div id="vfx-modal" class="modal hidden" role="dialog" aria-modal="true">
         <div class="modal-card">
           <header>
             <b>Add text overlay</b>
             <span class="hint">Will appear at <code id="vfx-modal-time">0.00s</code> for <code id="vfx-dur-readout">3.0s</code></span>
             <button id="vfx-modal-close" class="close" aria-label="Close">×</button>
           </header>
           <div class="vfx-form">
             <label class="vfx-label">Text<textarea id="vfx-text" rows="2" placeholder="e.g. $827 MILLION"></textarea></label>
             <div class="vfx-row">
               <label class="vfx-label">Preset
                 <select id="vfx-preset">
                   <option value="custom">Custom</option>
                   <option value="big-number">Big Number (centered, huge bold)</option>
                   <option value="lower-third">Lower Third (bottom-left, with box)</option>
                   <option value="date-stamp">Date Stamp (top-left, small)</option>
                   <option value="quote">Quote (centered, medium)</option>
                 </select>
               </label>
             </div>
             <div class="vfx-row">
               <label class="vfx-label">Font size
                 <input id="vfx-fontsize" type="number" min="16" max="300" step="4" value="96"/>
               </label>
               <label class="vfx-label">Duration (s)
                 <input id="vfx-duration" type="number" min="0.5" max="30" step="0.1" value="3"/>
               </label>
               <label class="vfx-label">Color
                 <input id="vfx-color" type="color" value="#ffffff"/>
               </label>
               <label class="vfx-label">
                 <input id="vfx-bg" type="checkbox"/> Background box
               </label>
             </div>
             <div class="vfx-row">
               <button id="vfx-add-btn" class="add">+ Add to timeline</button>
             </div>
           </div>
         </div>
       </div>`
    : '';

  const inspector = interactive
    ? `<div id="inspector" class="inspector hidden">
         <header><b id="ins-title">Edit</b><button id="ins-close" class="close">×</button></header>
         <div class="row"><label>Time (s)</label><input id="ins-time" type="number" step="0.05" min="0"/></div>
         <div class="row" id="ins-db-row">
           <label>Volume (dB)</label>
           <input id="ins-db" type="number" step="0.5" min="-30" max="12"/>
         </div>
         <div class="row" id="ins-db-slider-row">
           <input id="ins-db-slider" type="range" min="-30" max="12" step="0.5" value="0"/>
           <span id="ins-db-readout" class="db-readout">0 dB</span>
         </div>
         <div class="row" id="ins-layer-row">
           <label>Layer</label>
           <input id="ins-layer" type="number" step="1" min="0" max="7" style="width: 60px; flex: 0 0 auto;"/>
           <span class="settings-hint" style="font-size: 10px; color: #64748b;">Audio plays all layers together. Layer is for visual stacking.</span>
         </div>
         <div class="row actions"><button id="ins-delete" class="btn danger">Delete</button></div>
       </div>`
    : '';

  // The page itself.
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Compile timeline · ${esc(log.workflowId)}</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #020617; color: #e2e8f0; font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif; padding: 0; }
  /* Two-column page layout: main content scrolls; sidebar is a
     fixed-height column flush against the right edge of the viewport. */
  .page-layout { display: flex; gap: 0; align-items: stretch; min-height: 100vh; }
  .page-main { flex: 1; min-width: 0; padding: 18px; }
  .sidebar {
    width: 260px;
    flex: 0 0 260px;
    position: sticky;
    top: 0;
    align-self: flex-start;
    height: 100vh;
    background: #0f172a;
    border-left: 1px solid #1e293b;
    border-radius: 0;
    padding: 18px 14px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 18px;
    box-sizing: border-box;
  }
  .sb-section { display: flex; flex-direction: column; gap: 8px; }
  .sb-h { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #64748b; margin: 0 0 4px; font-weight: 600; }
  .sb-tiles { display: flex; flex-direction: column; gap: 4px; }
  /* Manual checklist -- progress reminders the user ticks off themselves.
     State persists in localStorage keyed by workflow id (see init block
     below) so refreshing the page doesn't wipe progress. */
  .sb-check { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; font-size: 12px; }
  .sb-check li { display: flex; }
  .sb-check label { display: flex; align-items: center; gap: 8px; cursor: pointer; color: #cbd5e1; padding: 4px 2px; user-select: none; flex: 1; }
  .sb-check label:hover { color: #f1f5f9; }
  .sb-check input[type="checkbox"] { width: 14px; height: 14px; accent-color: #22c55e; flex-shrink: 0; }
  .sb-check label:has(input:checked) { color: #64748b; }
  .sb-check label:has(input:checked) span { text-decoration: line-through; text-decoration-color: #475569; }
  .sb-tile {
    display: flex; align-items: center; gap: 10px;
    padding: 8px 10px;
    background: #0b1220;
    border: 1px solid #1e293b;
    border-radius: 6px;
    color: #e2e8f0;
    cursor: pointer;
    font-family: inherit;
    text-align: left;
    transition: background 80ms, border-color 80ms, transform 60ms;
  }
  .sb-tile:hover { background: #1e293b; border-color: #475569; }
  .sb-tile:active { transform: translateY(1px); }
  .sb-tile .sb-icon { font-size: 16px; width: 20px; text-align: center; }
  .sb-tile .sb-name { font-size: 12px; }
  .sb-btn { width: 100%; padding: 9px 12px; }
  .sb-status { font-size: 11px; color: #94a3b8; margin-top: 4px; min-height: 14px; }
  .sb-status.ok { color: #4ade80; }
  .sb-status.err { color: #f87171; }
  /* Inline checkbox under the Preview button, for the "first scene only"
     fast-iteration toggle. Same look as the manual checklist items but
     more compact so it sits flush under the button. */
  .sb-check-inline { display: flex; align-items: center; gap: 6px; font-size: 11px; color: #94a3b8; cursor: pointer; padding: 2px 2px 4px; user-select: none; }
  .sb-check-inline:hover { color: #cbd5e1; }
  .sb-check-inline input[type="checkbox"] { width: 12px; height: 12px; accent-color: #fbbf24; flex-shrink: 0; }
  .sb-check-inline:has(input:checked) { color: #fbbf24; }
  /* ───── Preview progress panel ───── */
  .preview-progress { margin-top: 8px; padding: 8px 10px; background: #0a0c11; border: 1px solid #1e293b; border-radius: 6px; display: flex; flex-direction: column; gap: 6px; }
  .preview-progress-label { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; font-size: 11px; color: #cbd5e1; }
  .preview-progress-pct { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #fbbf24; font-weight: 600; }
  .preview-progress-track { width: 100%; height: 6px; background: #1e293b; border-radius: 3px; overflow: hidden; }
  .preview-progress-fill { height: 100%; width: 0%; background: linear-gradient(90deg, #fbbf24, #f59e0b); border-radius: 3px; transition: width 0.4s ease-out; }
  .preview-scene-dots { display: flex; gap: 3px; flex-wrap: wrap; margin-top: 2px; }
  .preview-scene-dots .dot { flex: 1; min-width: 10px; height: 4px; background: #1e293b; border-radius: 2px; transition: background 0.2s; }
  .preview-scene-dots .dot.done { background: #4ade80; }
  .preview-scene-dots .dot.active { background: #fbbf24; animation: pulse 1.5s ease-in-out infinite; }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
  @media (max-width: 900px) {
    .page-layout { flex-direction: column; }
    .sidebar { position: static; width: 100%; flex: none; height: auto; max-height: none; border-left: none; border-top: 1px solid #1e293b; }
  }
  h1 { font-size: 16px; font-weight: 600; margin: 0 0 6px; }
  .meta { display: flex; gap: 14px; flex-wrap: wrap; color: #94a3b8; font-size: 12px; margin-bottom: 10px; }
  .meta code { color: #f1f5f9; background: #1e293b; padding: 1px 6px; border-radius: 4px; font-size: 11px; }
  video { display: block; width: 100%; max-width: 1100px; background: #000; border-radius: 8px; margin-bottom: 6px; }
  .player-meta { display: flex; gap: 14px; font-size: 11px; color: #94a3b8; margin-bottom: 14px; font-family: ui-monospace, monospace; align-items: center; flex-wrap: wrap; }
  .player-meta .hint { font-family: ui-sans-serif, system-ui; color: #64748b; }
  .no-video { background: #1e293b; border: 1px dashed #475569; padding: 14px; border-radius: 6px; margin-bottom: 14px; font-size: 12px; color: #cbd5e1; }
  svg { display: block; background: #020617; border: 1px solid #1e293b; border-radius: 8px; width: 100%; height: auto; }
  .lane { cursor: ${interactive && log.videoUrl ? 'crosshair' : 'default'}; }
  .scene-guide { transition: stroke-opacity 120ms; }
  svg:hover .scene-guide { stroke-opacity: 0.6; }
  .evt rect, .evt polygon { transition: filter 120ms; }
  .evt.editable rect, .evt.editable polygon { cursor: move; }
  .evt.editable:hover rect, .evt.editable:hover polygon, .evt.editable:focus rect, .evt.editable:focus polygon { filter: brightness(1.25); outline: none; }
  .evt.selected rect, .evt.selected polygon { stroke: #fb7185; stroke-width: 2; }
  .notes { font-size: 12px; color: #cbd5e1; margin: 14px 0 0; padding-left: 18px; }
  .notes li { margin: 3px 0; }
  .legend { display: flex; gap: 14px; margin-top: 12px; font-size: 11px; color: #94a3b8; flex-wrap: wrap; }
  .legend .dot { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 5px; vertical-align: middle; }
  .save-bar { display: flex; gap: 10px; margin-top: 14px; align-items: center; flex-wrap: wrap; }
  .timeline-wrap { position: relative; }
  /* Strip above the timeline SVG — holds zoom controls on the left,
     legend on the right. Same dark theme as the rest of the surface. */
  .timeline-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 8px 12px;
    background: #0f172a;
    border: 1px solid #1e293b;
    border-bottom: none;
    border-radius: 8px 8px 0 0;
    flex-wrap: wrap;
  }
  .zoom-controls { display: inline-flex; gap: 4px; align-items: center; }
  .zoom-controls .btn { padding: 4px 9px; font-size: 12px; min-width: 28px; line-height: 1.1; }
  .zoom-controls #zoom-level { min-width: 36px; text-align: center; font-family: ui-monospace, monospace; font-size: 11px; color: #cbd5e1; padding: 0 4px; }
  /* Top-strip legend — small, no own top margin (the strip handles spacing). */
  .timeline-toolbar .legend { margin-top: 0; font-size: 10px; }
  /* Make the timeline SVG flush with the toolbar — no double border. */
  .timeline-wrap svg { border-top-left-radius: 0; border-top-right-radius: 0; border-top: none; }
  .btn { background: #1e293b; color: #e2e8f0; border: 1px solid #334155; border-radius: 6px; padding: 7px 14px; font-size: 12px; cursor: pointer; font-family: inherit; }
  .btn:hover { background: #334155; }
  .btn.primary { background: #2563eb; border-color: #2563eb; }
  .btn.primary:hover { background: #1d4ed8; }
  .btn.primary:disabled { background: #1e293b; border-color: #334155; color: #475569; cursor: not-allowed; }
  .btn.danger { background: #7f1d1d; border-color: #991b1b; }
  .btn.danger:hover { background: #991b1b; }
  .status { font-size: 11px; color: #94a3b8; }
  .status.ok { color: #4ade80; }
  .status.err { color: #f87171; }
  .inspector { position: fixed; top: 20px; right: 20px; width: 260px; background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 14px; z-index: 100; box-shadow: 0 6px 24px rgba(0,0,0,.5); }
  .inspector.hidden { display: none; }
  .inspector header { display: flex; justify-content: space-between; align-items: center; margin: 0 0 10px; font-size: 13px; }
  .inspector .close { background: transparent; border: 0; color: #94a3b8; font-size: 18px; cursor: pointer; padding: 0 4px; }
  .inspector .row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 11px; color: #cbd5e1; }
  .inspector .row label { width: 90px; }
  .inspector .row input { flex: 1; background: #1e293b; border: 1px solid #334155; color: #e2e8f0; border-radius: 4px; padding: 4px 6px; font-family: ui-monospace, monospace; font-size: 12px; }
  .inspector .actions { justify-content: flex-end; }
  /* Volume slider — full-width, dark theme, big draggable thumb */
  #ins-db-slider-row { gap: 10px; }
  #ins-db-slider { flex: 1; -webkit-appearance: none; appearance: none; height: 4px; background: linear-gradient(to right, #475569 0%, #475569 100%); border-radius: 2px; outline: none; cursor: pointer; }
  #ins-db-slider::-webkit-slider-thumb { -webkit-appearance: none; width: 16px; height: 16px; border-radius: 50%; background: #2563eb; border: 2px solid #e2e8f0; cursor: grab; box-shadow: 0 1px 4px rgba(0,0,0,.5); }
  #ins-db-slider::-webkit-slider-thumb:active { cursor: grabbing; background: #1d4ed8; }
  #ins-db-slider::-moz-range-thumb { width: 16px; height: 16px; border-radius: 50%; background: #2563eb; border: 2px solid #e2e8f0; cursor: grab; }
  .db-readout { color: #f1f5f9; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; min-width: 56px; text-align: right; background: #1e293b; padding: 3px 6px; border-radius: 4px; }
  /* SFX-picker modal */
  /* Modal overlay scrolls itself. We force the scrollbar visible
     (instead of macOS's default overlay-style hidden one) so it's
     obvious the modal can scroll. overscroll-behavior:contain stops
     wheel events from leaking through to the page underneath -- a
     common cause of "the modal won't scroll" on trackpads. */
  .modal { position: fixed; inset: 0; background: rgba(2, 6, 23, 0.7); z-index: 200; overflow-y: scroll; padding: 40px 20px 20px; overscroll-behavior: contain; }
  .modal::-webkit-scrollbar { width: 10px; }
  .modal::-webkit-scrollbar-track { background: rgba(2, 6, 23, 0.4); }
  .modal::-webkit-scrollbar-thumb { background: #334155; border-radius: 5px; }
  .modal::-webkit-scrollbar-thumb:hover { background: #475569; }
  .modal.hidden { display: none; }
  .modal-card { width: 100%; max-width: 640px; margin: 0 auto; background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 18px; box-shadow: 0 20px 60px rgba(0,0,0,.6); }
  /* While any modal is visible, lock body scroll so trackpad / wheel
     events go to the modal overlay instead of the page underneath. */
  body.modal-open { overflow: hidden; }
  .modal-card header { display: flex; align-items: center; gap: 12px; margin-bottom: 14px; }
  .modal-card header b { font-size: 14px; }
  .modal-card header .hint { font-size: 11px; color: #64748b; flex: 1; }
  .modal-card header .hint code { color: #f1f5f9; background: #1e293b; padding: 1px 6px; border-radius: 4px; font-family: ui-monospace, monospace; }
  .modal-card .close { background: transparent; border: 0; color: #94a3b8; font-size: 20px; cursor: pointer; padding: 0 4px; }
  .modal-tabs { display: flex; gap: 6px; border-bottom: 1px solid #1e293b; margin-bottom: 12px; }
  .modal-tabs .tab { background: transparent; border: 0; color: #94a3b8; padding: 8px 12px; font-size: 12px; cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; font-family: inherit; }
  .modal-tabs .tab.active { color: #e2e8f0; border-bottom-color: #2563eb; }
  .tab-pane.hidden { display: none; }
  .search-row { display: flex; gap: 8px; margin-bottom: 10px; }
  .search-row input { flex: 1; background: #1e293b; border: 1px solid #334155; color: #e2e8f0; border-radius: 6px; padding: 7px 10px; font-size: 13px; font-family: inherit; }
  .search-row select { background: #1e293b; border: 1px solid #334155; color: #e2e8f0; border-radius: 6px; padding: 7px 10px; font-size: 12px; font-family: inherit; cursor: pointer; }
  .search-status { font-size: 11px; color: #64748b; margin-bottom: 8px; min-height: 14px; }
  .search-status.err { color: #f87171; }
  .results { list-style: none; margin: 0; padding: 0; max-height: 50vh; overflow-y: auto; }
  .results li { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border: 1px solid transparent; border-radius: 6px; margin-bottom: 4px; font-size: 12px; background: #0b1220; }
  .results li:hover { background: #1e293b; border-color: #334155; }
  .results li .name { flex: 1; min-width: 0; }
  .results li .name b { display: block; color: #e2e8f0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 12px; }
  .results li .name span { color: #64748b; font-size: 10px; }
  .results li .dur { color: #94a3b8; font-family: ui-monospace, monospace; font-size: 10px; }
  .results li .preview, .results li .add { background: #1e293b; color: #cbd5e1; border: 1px solid #334155; border-radius: 4px; padding: 4px 8px; font-size: 11px; cursor: pointer; font-family: inherit; }
  .results li .preview:hover { background: #334155; }
  .results li .add { background: #2563eb; border-color: #2563eb; color: white; }
  .results li .add:hover { background: #1d4ed8; }
  .results li .add:disabled { background: #1e293b; border-color: #334155; color: #475569; cursor: not-allowed; }
  /* Video player + on-video text-overlay preview layer */
  .player-wrap { position: relative; width: 100%; max-width: 1100px; margin-bottom: 6px; }
  .player-wrap video { display: block; width: 100%; background: #000; border-radius: 8px; margin: 0; }
  .vfx-overlay-layer { position: absolute; inset: 0; pointer-events: none; overflow: hidden; border-radius: 8px; }
  /* Light-effect overlay layer — sits between video and text overlays.
     Each glow image is positioned to fill the player exactly (the alpha
     mask inside the PNG handles which pixels show through). Blend mode
     'screen' matches how ffmpeg's overlay treats brighter pixels at
     compile time, so the live preview approximates the burned-in result. */
  .light-overlay-layer { position: absolute; inset: 0; pointer-events: none; overflow: hidden; border-radius: 8px; }
  .light-overlay-glow { position: absolute; inset: 0; width: 100%; height: 100%; mix-blend-mode: screen; opacity: 0; will-change: opacity; transition: none; }
  /* Simple-effect overlay layer — vignette, colorFlash, colorTint, etc.
     each render a child div with the appropriate background style and
     animated opacity. Screen-shake takes a different path (CSS transform
     applied directly to the video element). */
  .simplefx-overlay-layer { position: absolute; inset: 0; pointer-events: none; overflow: hidden; border-radius: 8px; }
  .simplefx-overlay { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; will-change: opacity; transition: none; }
  /* Shake-aware video — preview translates the video element by the
     pattern-modulated shake offsets each frame. */
  .player-wrap video { will-change: transform, filter; transition: none; }
  .vfx-overlay-text { position: absolute; transform: translate(-50%, -50%); white-space: pre-wrap; text-align: center; line-height: 1.15; pointer-events: auto; cursor: move; user-select: none; text-shadow: 0 0 4px rgba(0,0,0,0.9), 0 2px 6px rgba(0,0,0,0.7); }
  .vfx-overlay-text.with-bg { background: rgba(0, 0, 0, 0.55); padding: 0.2em 0.6em; border-radius: 4px; }
  .vfx-overlay-text.selected { outline: 2px dashed #c084fc; outline-offset: 2px; }
  /* Visual-effect modal form */
  .vfx-form { display: flex; flex-direction: column; gap: 10px; }
  .vfx-label { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: #94a3b8; }
  .vfx-label input[type="number"], .vfx-label input[type="color"], .vfx-label select, .vfx-form textarea { background: #1e293b; border: 1px solid #334155; color: #e2e8f0; border-radius: 6px; padding: 6px 8px; font-size: 12px; font-family: inherit; }
  .vfx-form textarea { resize: vertical; min-height: 44px; }
  .vfx-row { display: flex; gap: 12px; flex-wrap: wrap; align-items: end; }
  .vfx-row .vfx-label { flex: 1; min-width: 110px; }
  .vfx-row .add { background: #2563eb; border: 1px solid #2563eb; color: white; border-radius: 6px; padding: 8px 16px; font-size: 13px; cursor: pointer; font-family: inherit; margin-left: auto; }
  .vfx-row .add:hover { background: #1d4ed8; }
  .vfx-label input[type="color"] { width: 50px; height: 30px; padding: 2px; cursor: pointer; }
  .vfx-label input[type="checkbox"] { width: 16px; height: 16px; margin-right: 6px; vertical-align: middle; }
  /* Pexels atmospheric loop browser — grid of preview thumbnails. */
  .atm-results { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; max-height: 55vh; }
  .atm-results li { flex-direction: column; align-items: stretch; padding: 6px; gap: 4px; }
  .atm-results .thumb { position: relative; width: 100%; aspect-ratio: 16/9; background: #020617; border-radius: 4px; overflow: hidden; }
  .atm-results .thumb img, .atm-results .thumb video { width: 100%; height: 100%; object-fit: cover; display: block; }
  .atm-results .meta { font-size: 10px; color: #94a3b8; display: flex; justify-content: space-between; align-items: center; }
  .atm-results .meta b { color: #f1f5f9; font-size: 11px; }
  .atm-results .row-import { background: #2563eb; color: white; border: 1px solid #2563eb; border-radius: 4px; padding: 4px 8px; font-size: 11px; cursor: pointer; font-family: inherit; }
  .atm-results .row-import:hover { background: #1d4ed8; }
  .atm-results .row-import:disabled { background: #1e293b; border-color: #334155; color: #475569; cursor: not-allowed; }
  /* Effect-picker grid — tile per effect, grouped by category. */
  .effect-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .effect-cat-label { grid-column: 1 / -1; font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; color: #64748b; margin: 8px 0 -2px; font-weight: 600; }
  .effect-tile { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; padding: 12px 14px; background: #0b1220; border: 1px solid #1e293b; border-radius: 8px; cursor: pointer; text-align: left; transition: background 100ms, border-color 100ms, transform 60ms; font-family: inherit; color: #e2e8f0; }
  .effect-tile:hover { background: #1e293b; border-color: #475569; }
  .effect-tile:active { transform: translateY(1px); }
  .effect-tile .emoji { font-size: 20px; line-height: 1; }
  .effect-tile .tname { font-size: 13px; font-weight: 600; color: #f1f5f9; }
  .effect-tile .tdesc { font-size: 11px; color: #94a3b8; }
</style></head><body>
<div class="page-layout">
<div class="page-main">
<h1>Compile timeline${interactive ? ' · live' : ''}</h1>
${summary}
${videoPlayer}
<div class="timeline-wrap">
  ${interactive ? `<div class="timeline-toolbar">
    <div class="zoom-controls" title="Zoom — horizontal scroll also pans">
      <button id="zoom-out-btn" class="btn" title="Zoom out">−</button>
      <span id="zoom-level">1×</span>
      <button id="zoom-in-btn" class="btn" title="Zoom in">+</button>
      <button id="zoom-reset-btn" class="btn" title="Fit whole timeline">Fit</button>
    </div>
    <div class="legend">
      ${TRACK_DEFS.map((t) => `<span><span class="dot" style="background:${t.color}"></span>${esc(t.label)}</span>`).join('')}
    </div>
  </div>` : ''}
  <svg id="timeline" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="none" data-width="${W}" data-padX="${padX}" data-labelW="${labelW}" data-dur="${totalDur}" data-scene-boundaries="${esc(JSON.stringify(sceneBoundaries))}">
    ${ruler}
    ${trackRows}
    ${sceneGuides}
    ${seeker}
  </svg>
</div>
</div>
${sidebar}
</div>
${inspector}
${effectPickerModal}
${simpleEffectModal}
${atmPickerModal}
${sfxModal}
${vfxModal}
${lightModal}
${log.notes.length && interactive ? '' /* notes already rendered above */ : ''}

${interactive ? `<script>
(() => {
  const SVG_W = ${W};
  const PAD_X = ${padX};
  const LABEL_W = ${labelW};
  const DUR = ${totalDur};
  const innerW = SVG_W - PAD_X * 2 - LABEL_W;

  const svg = document.getElementById('timeline');
  const player = document.getElementById('player');
  const seeker = document.getElementById('seeker');
  const seekerHead = document.getElementById('seeker-head');
  const timeDisplay = document.getElementById('time-display');
  const saveBtn = document.getElementById('save-btn');
  const applyBtn = document.getElementById('apply-sfx-btn');
  const status = document.getElementById('status');
  const inspector = document.getElementById('inspector');

  // Timeline viewport — zoom (multiplier) and scrollT (seconds at the
  // left edge of the visible area). zoom=1 shows the entire video.
  // zoom=4 shows 1/4 of the video; user pans by changing scrollT.
  const VIEW = { zoom: 1, scrollT: 0 };
  function effectiveDur() { return DUR / VIEW.zoom; }
  const xAtT = (t) => PAD_X + LABEL_W + ((t - VIEW.scrollT) / effectiveDur()) * innerW;

  // Convert a clientX on the page to a time on the timeline. Honours
  // the viewport zoom + scroll. Clamped to the full duration so clicks
  // off the visible area still produce a sensible time.
  function clientXToTime(clientX) {
    const rect = svg.getBoundingClientRect();
    const ratio = SVG_W / rect.width;
    const svgX = (clientX - rect.left) * ratio;
    const t = ((svgX - PAD_X - LABEL_W) / innerW) * effectiveDur() + VIEW.scrollT;
    return Math.max(0, Math.min(DUR, t));
  }
  function timeToSvgX(t) { return xAtT(t); }

  // Repaint everything that depends on the time-axis: every editable
  // event block, every diamond curve point, scene-guide lines, and the
  // ruler ticks/labels. Lane backgrounds and labels stay fixed because
  // they don't depend on time. Called after any zoom/pan change.
  function applyViewport() {
    // Remove the server-rendered static ruler the first time we apply
    // a client-side viewport (otherwise we have two sets of tick marks
    // stacked on the timeline header).
    const staticRuler = svg.querySelector('#ruler-static');
    if (staticRuler) staticRuler.remove();

    const laneLeft = PAD_X + LABEL_W;
    const laneRight = PAD_X + LABEL_W + innerW;

    // Move event blocks (g elements containing a rect). Clip blocks
    // that extend outside the visible viewport so they don't render
    // over the left-side lane labels or off the right edge.
    svg.querySelectorAll('g.evt').forEach((g) => {
      const start = +g.getAttribute('data-start');
      const end = +g.getAttribute('data-end');
      if (!Number.isFinite(start)) return;
      const rect = g.querySelector('rect');
      if (!rect) return;
      const rawX = timeToSvgX(start);
      const rawEnd = timeToSvgX(end);
      // Entirely off-screen → hide.
      if (rawEnd <= laneLeft || rawX >= laneRight) {
        g.style.display = 'none';
        return;
      }
      g.style.display = '';
      const clipX = Math.max(laneLeft, rawX);
      const clipEnd = Math.min(laneRight, rawEnd);
      const newW = Math.max(2, clipEnd - clipX);
      rect.setAttribute('x', clipX);
      rect.setAttribute('width', newW);
      const txt = g.querySelector('text');
      if (txt) {
        // Anchor the label to the (visible) left edge of the block.
        txt.setAttribute('x', clipX + 6);
        txt.style.display = newW > 30 ? '' : 'none';
      }
    });
    // Move curve-point diamonds (polygons + their dB-label texts)
    svg.querySelectorAll('polygon.evt').forEach((poly) => {
      const start = +poly.getAttribute('data-start');
      if (!Number.isFinite(start)) return;
      const pts = poly.getAttribute('points').split(' ');
      const cy = +pts[0].split(',')[1] + 10;
      const s = 10;
      const newX = timeToSvgX(start);
      poly.setAttribute('points', newX + ',' + (cy - s) + ' ' + (newX + s) + ',' + cy + ' ' + newX + ',' + (cy + s) + ' ' + (newX - s) + ',' + cy);
      const label = poly.nextElementSibling;
      if (label && label.tagName === 'text') label.setAttribute('x', newX);
    });
    // Move scene-boundary guide lines + their "Sc N" labels. Hide when
    // the boundary is outside the visible viewport so dashed lines and
    // "Sc1" labels never spill onto the left-side track labels.
    const guides = svg.querySelectorAll('line.scene-guide');
    guides.forEach((line, idx) => {
      const t = SCENE_BOUNDARIES[idx];
      if (typeof t !== 'number') return;
      const newX = timeToSvgX(t);
      const onScreen = newX >= laneLeft && newX <= laneRight;
      line.style.display = onScreen ? '' : 'none';
      if (onScreen) {
        line.setAttribute('x1', newX);
        line.setAttribute('x2', newX);
      }
    });
    let guideIdx = 0;
    svg.querySelectorAll('text').forEach((txt) => {
      if (txt.getAttribute('fill') === '#fbbf24') {
        const t = SCENE_BOUNDARIES[guideIdx++];
        if (typeof t === 'number') {
          const x = timeToSvgX(t);
          const onScreen = x >= laneLeft && x <= laneRight;
          txt.style.display = onScreen ? '' : 'none';
          if (onScreen) txt.setAttribute('x', x + 3);
        }
      }
    });
    // Redraw the ruler: clear existing ticks/labels and add new ones
    // sized to the current viewport.
    const oldRuler = svg.querySelector('#ruler-dynamic');
    if (oldRuler) oldRuler.remove();
    const visDur = effectiveDur();
    const stepCandidates = [0.5, 1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600];
    let tickStep = stepCandidates[stepCandidates.length - 1];
    for (const c of stepCandidates) { if (visDur / c <= 18) { tickStep = c; break; } }
    const first = Math.ceil(VIEW.scrollT / tickStep) * tickStep;
    const ns = 'http://www.w3.org/2000/svg';
    const g = document.createElementNS(ns, 'g');
    g.setAttribute('id', 'ruler-dynamic');
    g.setAttribute('pointer-events', 'none');
    for (let t = first; t <= VIEW.scrollT + visDur + 0.01; t += tickStep) {
      const x = timeToSvgX(t);
      if (x < PAD_X + LABEL_W) continue;
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', x); line.setAttribute('x2', x);
      line.setAttribute('y1', PAD_Y_RULER - 4); line.setAttribute('y2', PAD_Y_RULER + 4);
      line.setAttribute('stroke', '#94a3b8');
      g.appendChild(line);
      const txt = document.createElementNS(ns, 'text');
      txt.setAttribute('x', x);
      txt.setAttribute('y', PAD_Y_RULER + 12);
      txt.setAttribute('fill', '#cbd5e1');
      txt.setAttribute('font-size', '11');
      txt.setAttribute('text-anchor', 'middle');
      txt.setAttribute('font-family', 'ui-monospace, SFMono-Regular, Menlo, monospace');
      const mins = Math.floor(t / 60);
      const secs = t - mins * 60;
      txt.textContent = mins > 0 ? mins + ':' + secs.toFixed(1).padStart(4, '0') : secs.toFixed(2) + 's';
      g.appendChild(txt);
    }
    svg.appendChild(g);

    // ── Fine grid (barely visible). Step adapts to zoom so we get a
    // 25ms grid at extreme zoom and 1-5s spacing at low zoom. Lines
    // span the full lane area (below the ruler). Rendered after the
    // ruler so it paints on top -- the opacity is so low that events
    // still read clearly through it.
    const oldGrid = svg.querySelector('#grid-dynamic');
    if (oldGrid) oldGrid.remove();
    const gridG = document.createElementNS(ns, 'g');
    gridG.setAttribute('id', 'grid-dynamic');
    gridG.setAttribute('pointer-events', 'none');
    const step = gridStep();
    // Y range: just below the ruler ticks down to the bottom of the
    // last lane. We sample the existing scene-guide for these Ys --
    // they already span the right vertical region.
    const guideEl = svg.querySelector('line.scene-guide');
    const gridY1 = guideEl ? +guideEl.getAttribute('y1') : (PAD_Y_RULER + 6);
    // Fall back to the SVG's full height when no scene-guide is present.
    const vbHeight = (() => {
      const vb = (svg.getAttribute('viewBox') || '').split(/\s+/);
      return +vb[3] || 600;
    })();
    const gridY2 = guideEl ? +guideEl.getAttribute('y2') : vbHeight;
    const visStart = VIEW.scrollT;
    const visEnd = visStart + visDur;
    const firstGridT = Math.ceil(visStart / step) * step;
    // Belt-and-braces cap: never spam more than 400 lines in one frame,
    // even if the math says we should.
    let drawn = 0;
    for (let t = firstGridT; t <= visEnd + 1e-6 && drawn < 400; t += step) {
      const x = timeToSvgX(t);
      if (x < PAD_X + LABEL_W || x > PAD_X + LABEL_W + innerW) continue;
      const ln = document.createElementNS(ns, 'line');
      ln.setAttribute('x1', x);
      ln.setAttribute('x2', x);
      ln.setAttribute('y1', gridY1);
      ln.setAttribute('y2', gridY2);
      ln.setAttribute('stroke', '#94a3b8');
      // Major lines (whole seconds) slightly stronger than the rest.
      const isMajor = Math.abs(t - Math.round(t)) < 1e-4;
      ln.setAttribute('stroke-opacity', isMajor ? '0.16' : '0.07');
      ln.setAttribute('stroke-width', '0.5');
      gridG.appendChild(ln);
      drawn++;
    }
    svg.appendChild(gridG);

    // Move the seeker line
    if (player) moveSeeker(player.currentTime);
  }
  // PAD_Y for the ruler — derived from the SVG layout constants the server
  // used. They aren't exposed individually so we read from a guide line.
  const PAD_Y_RULER = (() => {
    const firstGuide = svg.querySelector('line.scene-guide');
    return firstGuide ? +firstGuide.getAttribute('y1') - 2 : 30;
  })();

  // Public viewport controls.
  function setZoom(newZoom, pivotT) {
    const oldZoom = VIEW.zoom;
    const z = Math.max(1, Math.min(64, newZoom));
    if (z === oldZoom) return;
    // Pivot the zoom around pivotT so the time under the cursor (or
    // playhead) stays under the same screen x position.
    const pivot = typeof pivotT === 'number' ? pivotT : (VIEW.scrollT + effectiveDur() / 2);
    VIEW.zoom = z;
    const newVisDur = DUR / z;
    VIEW.scrollT = Math.max(0, Math.min(DUR - newVisDur, pivot - newVisDur * ((pivot - VIEW.scrollT) / (DUR / oldZoom))));
    applyViewport();
  }
  function setScrollT(t) {
    const visDur = effectiveDur();
    VIEW.scrollT = Math.max(0, Math.min(Math.max(0, DUR - visDur), t));
    applyViewport();
  }
  // Horizontal scroll (touchpad swipe, shift+wheel) pans the timeline.
  // Pinch/Cmd-wheel zoom was removed at user request — zoom only via
  // the +/− buttons in the toolbar.
  svg.addEventListener('wheel', (e) => {
    if (e.target.closest('.evt.editable')) return;
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      e.preventDefault();
      setScrollT(VIEW.scrollT + e.deltaX * (effectiveDur() / innerW) * 4);
    }
  }, { passive: false });

  // Scene boundaries decoded from the SVG dataset (set server-side). Drags
  // snap to these whenever the mouse is within SNAP_TIME_THRESHOLD seconds
  // of a boundary — feels like a magnetic guideline. Holding Shift while
  // dragging disables snap so the user can place freely.
  const SCENE_BOUNDARIES = (() => {
    try { return JSON.parse(svg.getAttribute('data-scene-boundaries') || '[]'); }
    catch { return []; }
  })();
  // Threshold scales with display width so snap feels the same at any zoom.
  function snapTimeThreshold() {
    const rect = svg.getBoundingClientRect();
    // 8 px of mouse travel at current display width, in seconds. The
    // factor uses the CURRENT visible duration, not DUR, so the snap
    // radius shrinks proportionally as the user zooms in.
    return (8 * (SVG_W / rect.width)) / innerW * effectiveDur();
  }
  // Adaptive fine-grid step. Picks the smallest step from the candidate
  // list that still gives each grid line at least ~3px of screen-space
  // separation -- so at extreme zoom we get a 25ms grid, at 1x zoom we
  // settle for 1-5s spacing. Returns step in seconds.
  const GRID_STEP_CANDIDATES = [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30];
  function gridStep() {
    const rect = svg.getBoundingClientRect();
    const pxPerSec = (innerW / effectiveDur()) * (rect.width / SVG_W);
    for (const s of GRID_STEP_CANDIDATES) {
      if (s * pxPerSec >= 3) return s;
    }
    return GRID_STEP_CANDIDATES[GRID_STEP_CANDIDATES.length - 1];
  }
  function snapTime(t, disable) {
    if (disable) return t;
    const tol = snapTimeThreshold();
    let best = t;
    let bestD = tol;
    // Scene boundaries -- strongest snap. Keep tested first so they win
    // ties against the regular grid.
    for (const b of SCENE_BOUNDARIES) {
      const d = Math.abs(t - b);
      if (d < bestD) { bestD = d; best = b; }
    }
    // Fine grid -- snap to the nearest grid line at the current zoom's
    // chosen step. Without this, dragging in a zoomed view felt slippery.
    const step = gridStep();
    if (step > 0) {
      const gridT = Math.round(t / step) * step;
      const d = Math.abs(t - gridT);
      if (d < bestD) { bestD = d; best = gridT; }
    }
    return best;
  }

  const fmtTime = (t) => {
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return m > 0 ? \`\${m}:\${s.toFixed(2).padStart(5, '0')}\` : \`\${s.toFixed(2)}s\`;
  };

  // ───────────── seeker cursor + click-to-seek ─────────────
  function moveSeeker(t) {
    if (!seeker || !seekerHead) return;
    const x = timeToSvgX(t);
    const laneLeft = PAD_X + LABEL_W;
    const laneRight = PAD_X + LABEL_W + innerW;
    // Hide the seeker when the playhead is outside the visible viewport
    // so the red line + arrow don't sit on top of the left lane labels
    // (or off the right edge). Visible state toggles on every move so
    // the seeker reappears the moment you scrub/zoom back into range.
    if (x < laneLeft || x > laneRight) {
      seeker.style.display = 'none';
      seekerHead.style.display = 'none';
      return;
    }
    seeker.style.display = '';
    seekerHead.style.display = '';
    seeker.setAttribute('x1', x);
    seeker.setAttribute('x2', x);
    seekerHead.setAttribute('points', \`\${x - 6},${padY} \${x + 6},${padY} \${x},${padY + 10}\`);
  }
  if (player) {
    const tick = () => {
      moveSeeker(player.currentTime);
      timeDisplay.textContent = \`\${fmtTime(player.currentTime)} / \${fmtTime(DUR)}\`;
      sfxScheduler.tick(player.currentTime, !player.paused);
      if (typeof vfxScheduler !== 'undefined') vfxScheduler.tick(player.currentTime);
      if (typeof lightScheduler !== 'undefined') lightScheduler.tick(player.currentTime);
      if (typeof simpleFxScheduler !== 'undefined') simpleFxScheduler.tick(player.currentTime);
      if (!player.paused) requestAnimationFrame(tick);
    };
    player.addEventListener('play', tick);
    player.addEventListener('seeked', () => { sfxScheduler.onSeek(player.currentTime); tick(); });
    player.addEventListener('pause', () => sfxScheduler.pauseAll());
    player.addEventListener('timeupdate', tick);
  }

  // ───────────── SFX live-preview scheduler ─────────────
  // The compiled mp4 audio doesn't include unsaved SFX edits, so we layer
  // playback in the browser: each SFX gets a dedicated <audio> element
  // pre-loaded from /sfx/<filename>. While the video plays, the scheduler
  // fires any SFX whose start time the playhead just crossed (debounce ~50ms
  // to avoid double-fires from overlapping requestAnimationFrame + timeupdate).
  //
  // dB → linear gain via 10^(dB/20). Sliders/inspector edits flow into
  // state.sfx, so the next time the same SFX fires its volume reflects the
  // latest value automatically.
  const sfxRegistry = new Map(); // sfxId (string) → { filename, name, duration }
  const sfxAudioPool = new Map(); // event.id → HTMLAudioElement
  const sfxScheduler = {
    lastTickT: 0,
    firedThisRun: new Set(),
    async loadRegistry() {
      try {
        const r = await fetch('/api/sfx');
        if (!r.ok) return;
        const lib = await r.json();
        for (const s of lib) sfxRegistry.set(String(s.id), s);
        // Now build audio elements for any SFX already present in state.
        for (const evt of state.sfx) this.ensureAudioFor(evt);
      } catch {}
    },
    ensureAudioFor(evt) {
      if (sfxAudioPool.has(evt.id)) return;
      const rec = sfxRegistry.get(String(evt.sfxId));
      if (!rec) return;
      const a = new Audio(\`/sfx/\${encodeURIComponent(rec.filename)}\`);
      a.preload = 'auto';
      // Attach to a hidden container so the live-record path's
      // querySelectorAll('audio,video') can find it and wire it into
      // the Web Audio graph for recording. new Audio() alone creates
      // a detached element that nothing can discover.
      let host = document.getElementById('sfx-audio-host');
      if (!host) {
        host = document.createElement('div');
        host.id = 'sfx-audio-host';
        host.style.cssText = 'position:absolute;left:-9999px;width:0;height:0;overflow:hidden';
        document.body.appendChild(host);
      }
      host.appendChild(a);
      sfxAudioPool.set(evt.id, a);
    },
    onSeek(_t) {
      // After a seek, treat all currently-playing SFX as "needs to be
      // re-evaluated": pause them; the next tick will re-fire any that the
      // playhead is sitting on the start edge of.
      this.firedThisRun.clear();
      this.pauseAll();
    },
    pauseAll() {
      for (const a of sfxAudioPool.values()) {
        try { a.pause(); a.currentTime = 0; } catch {}
      }
    },
    tick(t, playing) {
      if (!playing) return;
      // If the playhead jumped backwards (manual seek into earlier section),
      // reset firedThisRun so SFX in the new range can fire again.
      if (t + 0.001 < this.lastTickT) this.firedThisRun.clear();
      const prevT = this.lastTickT;
      this.lastTickT = t;
      for (const evt of state.sfx) {
        this.ensureAudioFor(evt);
        const a = sfxAudioPool.get(evt.id);
        if (!a) continue;
        const start = +evt.atSeconds || 0;
        // Fire when the playhead crossed the start time since the LAST
        // tick OR we are currently sitting within the start window.
        // The old code used a fixed 0.15s window, which could miss
        // firings on slow ticks (e.g. after a long-running scheduler
        // tick or when the tab was briefly throttled). Catching the
        // actual crossing covers any gap between two ticks regardless
        // of size.
        const crossed = !this.firedThisRun.has(evt.id) && prevT <= start && t >= start;
        const insideWindow = !this.firedThisRun.has(evt.id) && t >= start && t < start + 0.25;
        if (crossed || insideWindow) {
          this.firedThisRun.add(evt.id);
          try {
            a.currentTime = Math.max(0, t - start);
            const linear = Math.pow(10, (evt.volumeDb || 0) / 20);
            a.volume = Math.max(0, Math.min(1, linear));
            // Surface play() rejections (autoplay policy, codec issues,
            // unloaded media) to the console so we can debug instead of
            // failing silently. Most common cause is a browser refusing
            // to start audio without a recent user gesture.
            a.play().catch((err) => {
              console.warn('[sfx] play failed for', evt.id, err && err.message);
            });
          } catch (err) {
            console.warn('[sfx] tick error for', evt.id, err && err.message);
          }
        }
      }
    },
  };
  sfxScheduler.loadRegistry();

  // ───────────── Light-effect live-preview scheduler ─────────────
  // Mirrors the server-side patternExpression() math. For each
  // lightEffect in state.visuals we mount an <img src="/glow/…"> over
  // the video and animate its CSS opacity by sampling the pattern at
  // the current video time. The same screen-blend-mode the modal
  // preview uses, so what you see during scrubbing approximates the
  // burned-in compile.
  const lightOverlayLayer = document.getElementById('light-overlay-layer');
  const lightNodes = new Map(); // event id → <img>
  function patternValueJs(pattern, tRel, intensity, speed) {
    const I = Math.max(0, Math.min(1.5, Number(intensity) || 1));
    // speed > 1 compresses time, < 1 elongates. Default 1.0 keeps the
    // historical behaviour for any effect saved before the slider shipped.
    const S = Math.max(0.05, Number(speed) || 1);
    const T = tRel * S;
    switch (pattern) {
      case 'steady': return I;
      case 'breathe': return I * (0.45 + 0.45 * Math.sin(T * Math.PI * 0.7));
      case 'pulse': return I * (0.35 + 0.55 * Math.sin(T * Math.PI * 2.5));
      case 'candle':
        return I * (0.55 + 0.20 * Math.sin(T * 5.0) + 0.10 * Math.sin(T * 13.7) + 0.05 * Math.sin(T * 31.3));
      case 'crt': return I * (0.78 + 0.18 * Math.sin(T * 60));
      case 'fluorescent-stutter':
        return I * ((T % 0.32) < 0.06 ? 0.10 : 0.92);
      case 'lightning': {
        // Mirrors patternExpression() in light-effects.js — short
        // razor-tip strikes with cubic-decay halo for the fade-out.
        const halo = (x) => {
          const v = Math.max(0, x - 0.86) / 0.14;
          return v * v * v * 0.45;
        };
        const strike = (x) => (x > 0.97 ? 1.0 : 0);
        const x1 = Math.sin(T * 1.618 + 1.3) * Math.sin(T * 0.7 + 2.1);
        const x2 = Math.sin(T * 2.718 + 1.7) * Math.cos(T * 0.43 + 0.9);
        const x3 = Math.sin(T * 0.314 + 0.5) * Math.sin(T * 1.13 + 3.7);
        return I * (
          (strike(x1) + halo(x1)) +
          0.85 * (strike(x2) + halo(x2)) +
          0.7 * (strike(x3) + halo(x3))
        );
      }
      default: return I;
    }
  }
  function ensureLightNode(v) {
    let node = lightNodes.get(v.id);
    if (!node) {
      node = document.createElement('img');
      node.className = 'light-overlay-glow';
      node.dataset.evtId = v.id;
      node.alt = '';
      if (lightOverlayLayer) lightOverlayLayer.appendChild(node);
      lightNodes.set(v.id, node);
    }
    // Sync src in case glowImagePath changed OR the same filename was
    // overwritten on disk (edit + regenerate reuses effectId so the
    // filename is stable, but the contents change). v.glowVersion is
    // bumped to a fresh Date.now() on every regenerate so it becomes
    // part of the URL and forces the browser past its image cache.
    const base = '/api/workflows/' + encodeURIComponent('${log.workflowId}') + '/glow/' + encodeURIComponent(v.glowImagePath);
    const wantSrc = base + (v.glowVersion ? '?v=' + v.glowVersion : '');
    if (node.dataset.lastSrc !== wantSrc) {
      node.src = wantSrc;
      node.dataset.lastSrc = wantSrc;
    }
    return node;
  }
  const lightScheduler = {
    tick(t) {
      if (!lightOverlayLayer) return;
      const seen = new Set();
      for (const v of state.visuals) {
        if (v.type !== 'lightEffect' || !v.glowImagePath) continue;
        const start = +v.atSeconds || 0;
        const end = start + (+v.durationSec || 0);
        if (t >= start && t < end) {
          seen.add(v.id);
          const node = ensureLightNode(v);
          const alpha = Math.max(0, Math.min(1, patternValueJs(v.pattern, t - start, v.intensity, v.speed)));
          node.style.opacity = alpha.toFixed(3);
        }
      }
      for (const [id, node] of lightNodes) {
        if (!seen.has(id)) node.style.opacity = '0';
      }
    },
    removeNode(id) {
      const node = lightNodes.get(id);
      if (node) { node.remove(); lightNodes.delete(id); }
    },
  };

  // ───────────── Simple-effect live preview scheduler ─────────────
  // Browser-side previews for full-frame / shake / region effects so
  // the user can see them without re-compiling.
  //   vignette          → child div with radial-gradient background
  //   colorFlash        → child div with solid colour background
  //   colorTint         → child div with hue overlay (mix-blend overlay)
  //   selectiveDesat    → CSS filter:grayscale on the whole video element
  //                       (approximate — proper version uses the mask PNG;
  //                        full-frame is good enough for preview)
  //   screenShake       → CSS transform on the video element
  // All effects honour the same patternValueJs(t) modulation as light.
  const simpleFxLayer = document.getElementById('simplefx-overlay-layer');
  const simpleFxNodes = new Map();
  const SIMPLE_FX_TYPES = new Set(['vignette', 'colorFlash', 'colorTint', 'selectiveDesaturate', 'rain', 'snow', 'fog']);
  function ensureSimpleFxNode(v) {
    let node = simpleFxNodes.get(v.id);
    if (!node) {
      node = document.createElement('div');
      node.className = 'simplefx-overlay';
      node.dataset.evtId = v.id;
      simpleFxLayer && simpleFxLayer.appendChild(node);
      simpleFxNodes.set(v.id, node);
    }
    return node;
  }
  const simpleFxScheduler = {
    tick(t) {
      if (!simpleFxLayer) return;
      const seen = new Set();
      let shakeX = 0;
      let shakeY = 0;
      let desatLevel = 0; // accumulated grayscale level for the video filter
      let frei0rCssFilters = ''; // concat of cssFilter(p) strings for active frei0r effects
      const wrapRect = simpleFxLayer.getBoundingClientRect();
      for (const v of state.visuals) {
        // -- frei0r: browser preview via CSS filter (when the plugin
        // has a cssFilter mapping). compileOnly plugins just get
        // skipped here -- the user sees them at compile time. We still
        // need to keep their meta out of the way of the SIMPLE_FX path
        // below, so they are handled with an early continue here.
        if (v.type === 'frei0r') {
          const def = FREI0R_BY_ID[v.plugin];
          if (!def || def.compileOnly || !def.cssFilterTag) continue;
          const start = +v.atSeconds || 0;
          const end = start + (+v.durationSec || 0);
          if (t < start || t >= end) continue;
          const fn = FREI0R_CSS_PREVIEW[def.cssFilterTag];
          if (fn) {
            try {
              const part = fn(v.params || {});
              if (part) frei0rCssFilters += (frei0rCssFilters ? ' ' : '') + part;
            } catch {}
          }
          continue;
        }
        if (v.type === 'screenShake') {
          const start = +v.atSeconds || 0;
          const end = start + (+v.durationSec || 0);
          if (t >= start && t < end) {
            const tRel = t - start;
            const gain = patternValueJs(v.pattern, tRel, v.intensity ?? 1, v.speed);
            const mag = (+v.magnitude || 0.025) * gain;
            const freq = +v.frequency || 18;
            shakeX += Math.sin(tRel * freq * 2 * Math.PI) * wrapRect.width * mag;
            shakeY += Math.cos(tRel * freq * 2.7 * Math.PI) * wrapRect.height * mag;
          }
          continue;
        }
        if (!SIMPLE_FX_TYPES.has(v.type)) continue;
        const start = +v.atSeconds || 0;
        const end = start + (+v.durationSec || 0);
        if (t < start || t >= end) continue;
        seen.add(v.id);
        const node = ensureSimpleFxNode(v);
        const tRel = t - start;
        const alpha = Math.max(0, Math.min(1, patternValueJs(v.pattern, tRel, v.intensity ?? 1, v.speed)));
        node.style.display = '';
        if (v.type === 'vignette') {
          const radius = +v.radius ?? 0.55;
          const darkness = +v.darkness ?? 0.55;
          // Inner transparent radius as % of frame. Loose (radius=1) ≈
          // 55% transparent core; tight (radius=0.2) ≈ 11% transparent.
          const innerPct = (radius * 55).toFixed(0);
          node.style.background = 'radial-gradient(circle at center, transparent ' + innerPct + '%, rgba(0,0,0,' + darkness.toFixed(2) + ') 100%)';
          node.style.mixBlendMode = '';
          node.style.opacity = alpha.toFixed(3);
        } else if (v.type === 'colorFlash') {
          node.style.background = v.color || '#ff2020';
          node.style.mixBlendMode = '';
          node.style.opacity = alpha.toFixed(3);
        } else if (v.type === 'colorTint') {
          // Approximate: full-frame coloured overlay in HSL with the
          // chosen hue (the real per-region tint comes after compile).
          const hue = +v.hue || 0;
          node.style.background = 'hsl(' + hue + ', 65%, 55%)';
          node.style.mixBlendMode = 'overlay';
          node.style.opacity = (alpha * 0.45).toFixed(3); // tints are subtle
        } else if (v.type === 'selectiveDesaturate') {
          // No DOM overlay — instead we accumulate a grayscale amount
          // that's applied to the video element as a CSS filter below.
          node.style.display = 'none';
          desatLevel = Math.max(desatLevel, (+v.amount || 1) * alpha);
        } else if (v.type === 'rain' || v.type === 'snow' || v.type === 'fog') {
          // Two preview modes:
          //   1. Asset attached → show the actual Pexels loop video on
          //      top of the player with screen-blend, so what you see
          //      is exactly what compile produces.
          //   2. No asset → faked tinted overlay so the user sees
          //      TIMING and rough strength while scrubbing.
          node.style.mixBlendMode = 'screen';
          if (v.assetPath) {
            // Make the overlay node host a <video loop muted> child
            // when first shown. Reuse on subsequent ticks.
            const wantSrc = '/atmospherics/' + encodeURIComponent(v.assetPath);
            let vidEl = node.firstElementChild;
            if (!vidEl || vidEl.tagName !== 'VIDEO' || vidEl.getAttribute('data-src') !== wantSrc) {
              node.innerHTML = '';
              vidEl = document.createElement('video');
              vidEl.src = wantSrc;
              vidEl.setAttribute('data-src', wantSrc);
              vidEl.muted = true;
              vidEl.loop = true;
              vidEl.autoplay = true;
              vidEl.playsInline = true;
              vidEl.style.width = '100%';
              vidEl.style.height = '100%';
              vidEl.style.objectFit = 'cover';
              node.appendChild(vidEl);
            }
            node.style.background = 'transparent';
            node.style.opacity = alpha.toFixed(3);
          } else {
            // No asset → CSS approximation (existing behaviour).
            if (node.firstElementChild) node.innerHTML = '';
            const density = +v.density ?? 0.5;
            const tint = v.color || (v.type === 'fog' ? '#cfd8dc' : '#ffffff');
            if (v.type === 'fog') {
              node.style.background = 'radial-gradient(ellipse at center, ' + tint + '88, ' + tint + '22)';
            } else {
              const stripe = v.type === 'rain' ? '2px' : '4px';
              node.style.background = 'repeating-linear-gradient(' +
                (v.type === 'rain' ? '180deg' : '160deg') +
                ', ' + tint + '88 0 ' + stripe + ', transparent ' + stripe + ' 6px)';
            }
            node.style.opacity = (alpha * (0.15 + density * 0.35)).toFixed(3);
          }
        }
      }
      // Hide overlays for events that are no longer in window.
      for (const [id, node] of simpleFxNodes) {
        if (!seen.has(id)) node.style.display = 'none';
      }
      // Apply screen-shake transform + selective-desaturate filter to
      // the video element. Reset both when their drivers are off so we
      // don't leave the player permanently shifted/greyed.
      if (player) {
        player.style.transform = (Math.abs(shakeX) > 0.1 || Math.abs(shakeY) > 0.1)
          ? 'translate(' + shakeX.toFixed(1) + 'px, ' + shakeY.toFixed(1) + 'px)'
          : '';
        // Compose the CSS filter chain only when we have something to
        // apply -- setting an empty string on every tick still forces a
        // paint update and (combined with the video's will-change:filter
        // hint) creates a stacking context that can break the
        // light-overlay mix-blend-mode: screen blend. Only touch the
        // property when it actually changes.
        const parts = [];
        if (desatLevel > 0) parts.push('grayscale(' + Math.min(1, desatLevel).toFixed(3) + ')');
        if (frei0rCssFilters) parts.push(frei0rCssFilters);
        const next = parts.join(' ');
        if (next !== (player.style.filter || '')) {
          if (next) player.style.filter = next;
          else player.style.removeProperty('filter');
        }
      }
    },
    removeNode(id) {
      const node = simpleFxNodes.get(id);
      if (node) { node.remove(); simpleFxNodes.delete(id); }
    },
    reset() {
      // Called on inspector delete / Esc / modal close to clear any
      // sticky transform/filter we set on the video element.
      if (player) {
        player.style.transform = '';
        player.style.filter = '';
      }
    },
  };

  // ───────────── Visual-effect (text overlay) scheduler ─────────────
  // Renders absolutely-positioned <div>s over the video while their
  // [atSeconds, atSeconds+durationSec] window contains the playhead. The
  // div is draggable: dropping it writes the new xPct/yPct into state and
  // marks the workflow dirty.
  const vfxLayer = document.getElementById('vfx-overlay-layer');
  const vfxNodes = new Map(); // event id → HTMLElement
  function ensureVfxNode(v) {
    let node = vfxNodes.get(v.id);
    if (!node) {
      node = document.createElement('div');
      node.className = 'vfx-overlay-text' + (v.bg ? ' with-bg' : '');
      node.dataset.evtId = v.id;
      vfxLayer && vfxLayer.appendChild(node);
      // Drag-to-reposition on the video. While dragging, update the
      // node's position locally; on pointer-up, persist xPct/yPct to
      // state and mark dirty so the user can Save.
      let dragV = null;
      node.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        const wrapRect = vfxLayer.getBoundingClientRect();
        dragV = {
          startClientX: e.clientX,
          startClientY: e.clientY,
          startXPct: v.xPct,
          startYPct: v.yPct,
          wrapW: wrapRect.width,
          wrapH: wrapRect.height,
        };
        node.setPointerCapture(e.pointerId);
        node.classList.add('selected');
      });
      node.addEventListener('pointermove', (e) => {
        if (!dragV) return;
        const dx = (e.clientX - dragV.startClientX) / dragV.wrapW;
        const dy = (e.clientY - dragV.startClientY) / dragV.wrapH;
        v.xPct = Math.max(0, Math.min(1, dragV.startXPct + dx));
        v.yPct = Math.max(0, Math.min(1, dragV.startYPct + dy));
        applyVfxNodeStyle(node, v);
        markDirty();
      });
      node.addEventListener('pointerup', (e) => {
        if (!dragV) return;
        node.releasePointerCapture(e.pointerId);
        dragV = null;
        setTimeout(() => node.classList.remove('selected'), 600);
      });
      vfxNodes.set(v.id, node);
    }
    applyVfxNodeStyle(node, v);
    return node;
  }
  function applyVfxNodeStyle(node, v) {
    node.textContent = v.text || '';
    node.style.left = (v.xPct * 100).toFixed(3) + '%';
    node.style.top = (v.yPct * 100).toFixed(3) + '%';
    // fontSize in the editor is sized for the output video (px in the
    // output frame). Scale it down to the current player display width so
    // the preview matches what the burned-in version will look like.
    const wrapRect = vfxLayer ? vfxLayer.getBoundingClientRect() : { width: 1 };
    // Output frame width: short = 1080, long = 3840. Use the metadata.
    const outW = ${log.videoMode === 'long' ? 3840 : 1080};
    const scale = wrapRect.width / outW;
    node.style.fontSize = (v.fontSize * scale).toFixed(1) + 'px';
    node.style.color = v.color || '#ffffff';
    node.style.fontWeight = v.fontWeight === 'bold' ? '700' : '500';
    node.classList.toggle('with-bg', !!v.bg);
  }
  const vfxScheduler = {
    tick(t) {
      if (!vfxLayer) return;
      const seen = new Set();
      for (const v of state.visuals) {
        const end = v.atSeconds + (v.durationSec || 3);
        if (t >= v.atSeconds && t < end) {
          seen.add(v.id);
          const node = ensureVfxNode(v);
          node.style.display = '';
        }
      }
      // Hide any nodes that should not be visible at this time.
      for (const [id, node] of vfxNodes) {
        if (!seen.has(id)) node.style.display = 'none';
      }
    },
    refreshAll() {
      // Re-apply style to every existing node (called after font/color
      // edits in the inspector so the preview reflects the change).
      for (const v of state.visuals) {
        const node = vfxNodes.get(v.id);
        if (node) applyVfxNodeStyle(node, v);
      }
    },
    removeNode(id) {
      const node = vfxNodes.get(id);
      if (node) { node.remove(); vfxNodes.delete(id); }
    },
  };

  // ───────────── Add Visual modal ─────────────
  const addVfxBtn = document.getElementById('add-vfx-btn');
  const vfxModalEl = document.getElementById('vfx-modal');
  const vfxModalTime = document.getElementById('vfx-modal-time');
  const vfxText = document.getElementById('vfx-text');
  const vfxPreset = document.getElementById('vfx-preset');
  const vfxFontSize = document.getElementById('vfx-fontsize');
  const vfxDuration = document.getElementById('vfx-duration');
  const vfxColor = document.getElementById('vfx-color');
  const vfxBg = document.getElementById('vfx-bg');
  const vfxDurReadout = document.getElementById('vfx-dur-readout');
  const vfxAddBtn = document.getElementById('vfx-add-btn');
  const vfxClose = document.getElementById('vfx-modal-close');
  let vfxModalAtSeconds = 0;

  const PRESETS = {
    'big-number': { fontSize: 180, xPct: 0.5, yPct: 0.5, color: '#ffffff', fontWeight: 'bold', bg: false, duration: 2 },
    'lower-third': { fontSize: 56, xPct: 0.5, yPct: 0.85, color: '#ffffff', fontWeight: 'bold', bg: true, duration: 3.5 },
    'date-stamp': { fontSize: 36, xPct: 0.15, yPct: 0.1, color: '#cbd5e1', fontWeight: 'normal', bg: true, duration: 2.5 },
    'quote': { fontSize: 64, xPct: 0.5, yPct: 0.5, color: '#ffffff', fontWeight: 'normal', bg: false, duration: 4 },
  };
  function applyPreset(name) {
    const p = PRESETS[name];
    if (!p) return;
    vfxFontSize.value = p.fontSize;
    vfxDuration.value = p.duration;
    vfxColor.value = p.color;
    vfxBg.checked = p.bg;
    vfxDurReadout.textContent = p.duration.toFixed(1) + 's';
  }
  vfxPreset.addEventListener('change', () => {
    if (vfxPreset.value !== 'custom') applyPreset(vfxPreset.value);
  });
  vfxDuration.addEventListener('input', () => {
    vfxDurReadout.textContent = (+vfxDuration.value || 0).toFixed(1) + 's';
  });

  function openVfxModal() {
    vfxModalAtSeconds = player ? +player.currentTime.toFixed(2) : 0;
    vfxModalTime.textContent = fmtTime(vfxModalAtSeconds);
    vfxDurReadout.textContent = (+vfxDuration.value || 0).toFixed(1) + 's';
    vfxModalEl.classList.remove('hidden');
    setTimeout(() => vfxText.focus(), 50);
  }
  function closeVfxModal() { vfxModalEl.classList.add('hidden'); }
  addVfxBtn.addEventListener('click', openVfxModal);
  vfxClose.addEventListener('click', closeVfxModal);
  vfxModalEl.addEventListener('click', (e) => { if (e.target === vfxModalEl) closeVfxModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !vfxModalEl.classList.contains('hidden')) closeVfxModal();
  });

  // Greedy layer pick for visuals — same logic as SFX.
  function pickLayerForNewVisual(start, end) {
    const windowsByLayer = new Map();
    for (const v of state.visuals) {
      const layer = v.layer || 0;
      if (!windowsByLayer.has(layer)) windowsByLayer.set(layer, []);
      windowsByLayer.get(layer).push([v.atSeconds, v.atSeconds + (v.durationSec || 3)]);
    }
    for (let layer = 0; layer <= 7; layer++) {
      const list = windowsByLayer.get(layer) || [];
      const collides = list.some(([s, e]) => !(end <= s || start >= e));
      if (!collides) return layer;
    }
    return 7;
  }

  function addVisualToTimeline(v) {
    state.visuals.push(v);
    // Append a block to the 'visuals' lane so it shows up immediately.
    const lane = svg.querySelector('.lane[data-track="visuals"]');
    if (lane) {
      const y = +lane.getAttribute('data-y');
      const x = timeToSvgX(v.atSeconds);
      const w = Math.max(2, timeToSvgX(v.atSeconds + v.durationSec) - x);
      const blockY = y + SFX_LAYER_TOP_PAD + (v.layer || 0) * SFX_LAYER_STEP;
      const blockH = SFX_LAYER_STEP - 4;
      const NS = 'http://www.w3.org/2000/svg';
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('class', 'evt editable evt-drag');
      g.setAttribute('data-evt-id', v.id);
      g.setAttribute('data-track', 'visuals');
      g.setAttribute('data-start', v.atSeconds);
      g.setAttribute('data-end', v.atSeconds + v.durationSec);
      g.setAttribute('data-layer', v.layer || 0);
      g.setAttribute('tabindex', '0');
      g.setAttribute('role', 'button');
      const rect = document.createElementNS(NS, 'rect');
      rect.setAttribute('x', x);
      rect.setAttribute('y', blockY);
      rect.setAttribute('width', w);
      rect.setAttribute('height', blockH);
      rect.setAttribute('fill', '#c084fc');
      rect.setAttribute('fill-opacity', '0.85');
      rect.setAttribute('stroke', '#c084fc');
      rect.setAttribute('stroke-width', '1');
      rect.setAttribute('rx', '3');
      const title = document.createElementNS(NS, 'title');
      title.textContent = \`\${v.text}\\nstart=\${fmtTime(v.atSeconds)}\\nlayer \${v.layer}\`;
      rect.appendChild(title);
      g.appendChild(rect);
      if (w > 30) {
        const txt = document.createElementNS(NS, 'text');
        txt.setAttribute('x', x + 6);
        txt.setAttribute('y', blockY + blockH / 2 + 1);
        txt.setAttribute('dominant-baseline', 'middle');
        txt.setAttribute('fill', '#0b1220');
        txt.setAttribute('font-size', '11');
        txt.setAttribute('font-weight', '600');
        txt.setAttribute('font-family', 'ui-sans-serif, system-ui');
        txt.textContent = v.text.slice(0, Math.floor(w / 6));
        g.appendChild(txt);
      }
      lane.parentNode.appendChild(g);
    }
    markDirty();
  }

  vfxAddBtn.addEventListener('click', () => {
    const text = vfxText.value.trim();
    if (!text) { vfxText.focus(); return; }
    const presetName = vfxPreset.value;
    const preset = PRESETS[presetName];
    const dur = Math.max(0.3, Math.min(30, +vfxDuration.value || 3));
    const start = vfxModalAtSeconds;
    const xPct = preset ? preset.xPct : 0.5;
    const yPct = preset ? preset.yPct : 0.75;
    const v = {
      id: 'vfx-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1000),
      type: 'text',
      atSeconds: start,
      durationSec: dur,
      text,
      fontSize: Math.max(16, Math.min(300, +vfxFontSize.value || 64)),
      xPct,
      yPct,
      color: vfxColor.value || '#ffffff',
      fontWeight: preset?.fontWeight || 'normal',
      bg: !!vfxBg.checked,
      layer: pickLayerForNewVisual(start, start + dur),
    };
    addVisualToTimeline(v);
    closeVfxModal();
    vfxText.value = '';
    status.textContent = \`Added text "\${text.slice(0, 24)}" at \${fmtTime(start)} (unsaved).\`;
    status.className = 'status';
  });

  // ───────────── Light Effect modal ─────────────
  // Auto-detects the brightest region on the picked scene, calls
  // /render-glow to produce the masked alpha PNG, lets the user preview
  // + tweak pattern/intensity/spill, then drops the effect onto the
  // Visuals track. The glow PNG path is persisted on the effect record
  // so compile can overlay it later. Live preview during playback
  // happens via an HTML img with CSS opacity animated to match the
  // pattern (approximate but close enough for visual confirmation).
  const lightSceneBoundaries = SCENE_BOUNDARIES;
  const lightModalEl = document.getElementById('light-modal');
  const lightBtn = document.getElementById('add-light-btn');
  const lightClose = document.getElementById('light-modal-close');
  const lightScene = document.getElementById('light-scene');
  const lightAutoDetect = document.getElementById('light-autodetect');
  const lightModeRect = document.getElementById('light-mode-rect');
  const lightModeBrush = document.getElementById('light-mode-brush');
  const lightBrushClear = document.getElementById('light-brush-clear');
  const lightBrushControls = document.getElementById('light-brush-controls');
  const lightBrushSize = document.getElementById('light-brush-size');
  const lightBrushSizeRo = document.getElementById('light-brush-size-ro');
  const lightBrushFeather = document.getElementById('light-brush-feather');
  const lightBrushFeatherRo = document.getElementById('light-brush-feather-ro');
  const lightBrushPaintBtn = document.getElementById('light-brush-paint-btn');
  const lightBrushEraseBtn = document.getElementById('light-brush-erase-btn');
  const lightBrushCanvas = document.getElementById('light-brush-canvas');
  const lightBrushCapture = document.getElementById('light-brush-capture');
  const lightPreviewWrap = document.getElementById('light-preview-wrap');
  const lightBaseImg = document.getElementById('light-base-img');
  const lightGlowImg = document.getElementById('light-glow-img');
  const lightMaskBox = document.getElementById('light-mask-box');
  const lightPattern = document.getElementById('light-pattern');
  const lightStart = document.getElementById('light-start');
  const lightDuration = document.getElementById('light-duration');
  const lightIntensity = document.getElementById('light-intensity');
  const lightBrightness = document.getElementById('light-brightness');
  const lightWarmth = document.getElementById('light-warmth');
  const lightSpill = document.getElementById('light-spill');
  const lightFeather = document.getElementById('light-feather');
  const lightSpeed = document.getElementById('light-speed');
  const lightStatus = document.getElementById('light-status');
  const lightRegen = document.getElementById('light-regen');
  const lightAddBtn = document.getElementById('light-add-btn');
  const lightIntensityRo = document.getElementById('light-intensity-ro');
  const lightSpeedRo = document.getElementById('light-speed-ro');
  const lightBrightnessRo = document.getElementById('light-brightness-ro');
  const lightWarmthRo = document.getElementById('light-warmth-ro');
  const lightSpillRo = document.getElementById('light-spill-ro');
  const lightFeatherRo = document.getElementById('light-feather-ro');

  // Populate scene dropdown from the boundaries we know about. Each
  // boundary index N is the start of scene N+1 in the list.
  for (let i = 0; i < Math.max(0, lightSceneBoundaries.length - 1); i++) {
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = 'Scene ' + (i + 1) + ' (' + fmtTime(lightSceneBoundaries[i]) + '–' + fmtTime(lightSceneBoundaries[i + 1]) + ')';
    lightScene.appendChild(opt);
  }

  // Current draft we're editing in the modal. Rebuilt on every open.
  // When editingLightId is non-null, the modal is in EDIT mode — the
  // Add button updates the existing effect instead of adding a new one.
  let lightDraft = null;
  let editingLightId = null;
  // Kind of effect this modal is currently authoring. The brush + mask
  // flow is shared, only the param rows + render endpoint differ.
  let lightModalKind = 'lightEffect'; // 'lightEffect' | 'colorTint' | 'selectiveDesaturate'

  // ── tint / desat param wiring ──
  const tintHue = document.getElementById('tint-hue');
  const tintHueRo = document.getElementById('tint-hue-ro');
  const tintSatBoost = document.getElementById('tint-satboost');
  const tintSatBoostRo = document.getElementById('tint-satboost-ro');
  const desatAmount = document.getElementById('desat-amount');
  const desatAmountRo = document.getElementById('desat-amount-ro');
  const lightParamsRow = document.getElementById('light-params-row');
  const tintParamsRow = document.getElementById('tint-params-row');
  const desatParamsRow = document.getElementById('desat-params-row');
  const lightModalTitleEl = document.getElementById('light-modal-title');
  const lightModalHintEl = document.getElementById('light-modal-hint');

  function applyModalKind(kind) {
    // Defend against truthy non-string values (e.g. a click Event
    // accidentally passed as the kind arg). Anything that isn't one of
    // the three known kinds falls back to lightEffect rather than
    // silently landing on the catch-all branch.
    if (kind !== 'lightEffect' && kind !== 'colorTint' && kind !== 'selectiveDesaturate') {
      kind = 'lightEffect';
    }
    lightModalKind = kind;
    const isLight = kind === 'lightEffect';
    const isTint = kind === 'colorTint';
    const isDesat = kind === 'selectiveDesaturate';
    if (lightModalTitleEl) {
      lightModalTitleEl.textContent = isLight
        ? 'Add light effect'
        : isTint ? 'Add color tint'
        : 'Add selective desaturate';
    }
    if (lightModalHintEl) {
      lightModalHintEl.textContent = isLight
        ? 'Lights up a region of a scene with an animated flicker pattern.'
        : isTint ? 'Pushes a region toward a target hue. Outside the mask stays untouched.'
        : 'Region keeps colour; everything outside drains to grey.';
    }
    if (lightParamsRow) lightParamsRow.style.display = isLight ? '' : 'none';
    if (tintParamsRow) tintParamsRow.style.display = isTint ? '' : 'none';
    if (desatParamsRow) desatParamsRow.style.display = isDesat ? '' : 'none';
    // Default the pattern to a sensible choice per kind.
    if (lightPattern) {
      // Don't clobber an existing edit; only set when user is in add-mode.
      if (!editingLightId) {
        lightPattern.value = isLight ? 'breathe' : 'steady';
      }
    }
  }

  function updateLightReadouts() {
    lightIntensityRo.textContent = (+lightIntensity.value).toFixed(2);
    lightBrightnessRo.textContent = (+lightBrightness.value).toFixed(2);
    lightWarmthRo.textContent = (+lightWarmth.value).toFixed(1);
    lightSpillRo.textContent = Math.round((+lightSpill.value) * 100) + '%';
    lightFeatherRo.textContent = String(+lightFeather.value);
    if (lightSpeedRo && lightSpeed) lightSpeedRo.textContent = (+lightSpeed.value).toFixed(1) + '×';
    if (tintHueRo && tintHue) tintHueRo.textContent = String(+tintHue.value);
    if (tintSatBoostRo && tintSatBoost) {
      const v = +tintSatBoost.value;
      tintSatBoostRo.textContent = (v >= 0 ? '+' : '') + v.toFixed(2);
    }
    if (desatAmountRo && desatAmount) desatAmountRo.textContent = (+desatAmount.value).toFixed(2);
  }
  for (const el of [lightIntensity, lightBrightness, lightWarmth, lightSpill, lightFeather, lightSpeed, tintHue, tintSatBoost, desatAmount]) {
    if (el) el.addEventListener('input', updateLightReadouts);
  }
  updateLightReadouts();

  function openLightModal(kind) {
    // Reset to "add new" mode. The kind arg is one of 'lightEffect',
    // 'colorTint', 'selectiveDesaturate'. Defaults to lightEffect for
    // backwards-compat with the lone "Light flicker" sidebar tile.
    editingLightId = null;
    applyModalKind(kind || 'lightEffect');
    lightAddBtn.textContent = '+ Add to timeline';
    lightScene.disabled = false;
    const sceneIdx = parseInt(lightScene.value || '0', 10) || 0;
    const sceneStart = lightSceneBoundaries[sceneIdx] || 0;
    const sceneEnd = lightSceneBoundaries[sceneIdx + 1] || (sceneStart + 5);
    lightStart.value = sceneStart.toFixed(2);
    lightDuration.value = Math.max(0.3, sceneEnd - sceneStart).toFixed(2);
    lightStatus.textContent = 'Click Auto-detect to find a region, or switch to Brush to paint one.';
    lightStatus.className = 'search-status';
    lightAddBtn.disabled = true;
    lightDraft = null;
    setLightMode('rect');
    // Pre-load the scene image immediately — the user shouldn't have to
    // click Auto-detect or switch modes just to SEE what they're working with.
    loadSceneImage(sceneIdx);
    // Fresh brush canvas for the new effect.
    if (lightBrushCanvas && lightBrushCtx) {
      lightBrushCtx.clearRect(0, 0, lightBrushCanvas.width, lightBrushCanvas.height);
      lightBrushHasStrokes = false;
    }
    lightModalEl.classList.remove('hidden');
  }

  // EDIT mode — open the modal pre-filled with an existing effect's
  // settings so the user can tweak time / duration / pattern / mask
  // intensity etc. without re-doing auto-detect or losing the existing
  // glow PNG. Add button becomes Save changes; the existing visualEffects
  // entry is mutated in place.
  function openLightModalForEdit(effectId) {
    const e = state.visuals.find((x) => x.id === effectId);
    // Now accepts all three mask-based effect kinds. The modal switches
    // its param rows + render endpoint by lightModalKind below.
    if (!e || !['lightEffect', 'colorTint', 'selectiveDesaturate'].includes(e.type)) return false;
    editingLightId = effectId;
    applyModalKind(e.type);
    lightAddBtn.textContent = 'Save changes';
    // Lock scene selector — changing scene mid-edit would mean we'd
    // have to regenerate the glow on a completely different source
    // image, which is essentially a new effect. Delete + re-add for that.
    lightScene.value = String(e.targetSceneIdx);
    lightScene.disabled = true;
    lightStart.value = (+e.atSeconds).toFixed(2);
    lightDuration.value = (+e.durationSec).toFixed(2);
    lightPattern.value = e.pattern || (e.type === 'lightEffect' ? 'breathe' : 'steady');
    lightIntensity.value = e.intensity ?? 1.0;
    lightFeather.value = e.feather ?? 24;
    if (lightSpeed) lightSpeed.value = e.speed ?? 1;
    // Per-kind param restoration.
    if (e.type === 'lightEffect') {
      lightBrightness.value = e.brightness ?? 0.35;
      lightWarmth.value = e.warmth ?? 0;
      lightSpill.value = e.spill ?? 0.3;
    } else if (e.type === 'colorTint') {
      if (tintHue) tintHue.value = e.hue ?? 0;
      if (tintSatBoost) tintSatBoost.value = e.satBoost ?? 0.3;
    } else if (e.type === 'selectiveDesaturate') {
      if (desatAmount) desatAmount.value = e.amount ?? 1.0;
    }
    updateLightReadouts();
    // The overlay PNG lives under different field names depending on
    // type; collapse all three into draft.glowImagePath for reuse.
    const savedOverlay = e.type === 'lightEffect'
      ? e.glowImagePath
      : e.type === 'colorTint'
      ? e.tintImagePath
      : e.desatImagePath;
    const hasBrushMask = !!e.maskImagePath;
    lightDraft = {
      sceneIdx: e.targetSceneIdx,
      maskRect: e.maskRect,
      maskImagePath: e.maskImagePath || '',
      effectId: e.id,
      glowImagePath: savedOverlay || '',
      glowUrl: savedOverlay
        ? '/api/workflows/' + encodeURIComponent('${log.workflowId}') + '/glow/' + encodeURIComponent(savedOverlay)
        : '',
    };
    lightBaseImg.src = '/api/workflows/' + encodeURIComponent('${log.workflowId}') + '/scene-image/' + e.targetSceneIdx + '?v=' + Date.now();
    lightPreviewWrap.style.display = '';
    if (hasBrushMask) {
      // Load saved mask into the brush canvas so further edits paint on top.
      setLightMode('brush');
      const maskImg = new Image();
      maskImg.onload = () => {
        syncBrushCanvasSize();
        lightBrushCtx.clearRect(0, 0, lightBrushCanvas.width, lightBrushCanvas.height);
        lightBrushCtx.drawImage(maskImg, 0, 0, lightBrushCanvas.width, lightBrushCanvas.height);
        lightBrushHasStrokes = true;
      };
      maskImg.src = '/api/workflows/' + encodeURIComponent('${log.workflowId}') + '/glow/' + encodeURIComponent(e.maskImagePath) + '?v=' + Date.now();
    } else {
      setLightMode('rect');
      if (e.maskRect) {
        lightMaskBox.style.display = '';
        lightMaskBox.style.left = (e.maskRect.xPct * 100).toFixed(2) + '%';
        lightMaskBox.style.top = (e.maskRect.yPct * 100).toFixed(2) + '%';
        lightMaskBox.style.width = (e.maskRect.wPct * 100).toFixed(2) + '%';
        lightMaskBox.style.height = (e.maskRect.hPct * 100).toFixed(2) + '%';
      }
    }
    if (e.glowImagePath) {
      lightGlowImg.src = lightDraft.glowUrl + '?v=' + Date.now();
      lightGlowImg.style.display = '';
    } else {
      lightGlowImg.style.display = 'none';
    }
    lightStatus.textContent = 'Editing existing light effect. Tweak settings and Regenerate to update the glow, or click Save changes.';
    lightStatus.className = 'search-status';
    lightAddBtn.disabled = false; // glow already exists
    lightModalEl.classList.remove('hidden');
    return true;
  }

  function closeLightModal() {
    lightModalEl.classList.add('hidden');
    editingLightId = null;
    lightScene.disabled = false;
    lightAddBtn.textContent = '+ Add to timeline';
  }
  // Important: wrap so the click Event object doesn't get passed as the
  // kind argument to openLightModal -- that would route every click to
  // the catch-all "selectiveDesaturate" branch in applyModalKind because
  // the Event !== any expected kind string.
  if (lightBtn) lightBtn.addEventListener('click', () => openLightModal('lightEffect'));
  if (lightClose) lightClose.addEventListener('click', closeLightModal);
  lightModalEl && lightModalEl.addEventListener('click', (e) => { if (e.target === lightModalEl) closeLightModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && lightModalEl && !lightModalEl.classList.contains('hidden')) closeLightModal();
  });

  // Scene change → load that scene's image immediately so the user can
  // see what they're working with (and draw on it in polygon mode).
  // Reset the effect window to that scene's bounds and clear any
  // in-progress polygon so each scene starts fresh.
  function loadSceneImage(sceneIdx, opts = {}) {
    const wantSrc = '/api/workflows/' + encodeURIComponent('${log.workflowId}') + '/scene-image/' + sceneIdx;
    // Only fire a fresh fetch when the scene actually changed (or opts.bust).
    // Re-setting the same src with a cache-buster on every mode-switch was
    // briefly blanking the img while the browser re-fetched.
    if (opts.bust || !lightBaseImg.src.includes('/scene-image/' + sceneIdx)) {
      lightBaseImg.src = wantSrc + (opts.bust ? '?v=' + Date.now() : '');
    }
    lightBaseImg.style.display = 'block';
    lightBaseImg.style.visibility = 'visible';
    lightPreviewWrap.style.display = '';
    if (!opts.keepGlow) lightGlowImg.style.display = 'none';
    if (!opts.keepMaskBox) lightMaskBox.style.display = 'none';
  }
  // Surface broken loads in the status line so we don't silently render
  // a blank preview area when the scene PNG fails (404, network drop, etc.).
  lightBaseImg.addEventListener('error', () => {
    lightStatus.textContent = 'Scene image failed to load (' + (lightBaseImg.src || 'no src') + ').';
    lightStatus.className = 'search-status err';
  });
  lightScene.addEventListener('change', () => {
    const sceneIdx = parseInt(lightScene.value || '0', 10) || 0;
    const sceneStart = lightSceneBoundaries[sceneIdx] || 0;
    const sceneEnd = lightSceneBoundaries[sceneIdx + 1] || (sceneStart + 5);
    lightStart.value = sceneStart.toFixed(2);
    lightDuration.value = Math.max(0.3, sceneEnd - sceneStart).toFixed(2);
    loadSceneImage(sceneIdx);
    lightAddBtn.disabled = true;
    lightDraft = null;
    // Reset the brush canvas — each scene starts with a clean mask.
    if (lightBrushCtx) {
      lightBrushCtx.clearRect(0, 0, lightBrushCanvas.width, lightBrushCanvas.height);
      lightBrushHasStrokes = false;
    }
    lightStatus.textContent = lightMaskMode === 'brush'
      ? 'Click + drag on the preview to paint the lit area.'
      : 'Click Auto-detect to find the brightest region, or switch to Brush mode to paint your own.';
    lightStatus.className = 'search-status';
  });

  async function runAutoDetect() {
    const sceneIdx = parseInt(lightScene.value || '0', 10) || 0;
    lightStatus.textContent = 'Detecting bright region in scene ' + (sceneIdx + 1) + '…';
    lightStatus.className = 'search-status';
    lightAutoDetect.disabled = true;
    try {
      const r = await fetch('/api/workflows/' + encodeURIComponent('${log.workflowId}') + '/light-effect/auto-detect', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sceneIdx }),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status + ': ' + await r.text());
      const det = await r.json();
      // Show the base image with the detected mask overlaid.
      lightBaseImg.src = '/api/workflows/' + encodeURIComponent('${log.workflowId}') + '/scene-image/' + sceneIdx + '?v=' + Date.now();
      lightPreviewWrap.style.display = '';
      lightMaskBox.style.display = '';
      lightMaskBox.style.left = (det.xPct * 100).toFixed(2) + '%';
      lightMaskBox.style.top = (det.yPct * 100).toFixed(2) + '%';
      lightMaskBox.style.width = (det.wPct * 100).toFixed(2) + '%';
      lightMaskBox.style.height = (det.hPct * 100).toFixed(2) + '%';
      // Seed brightness from detector's suggestion (dim sources get more boost).
      if (det.suggestedBrightness) {
        lightBrightness.value = det.suggestedBrightness.toFixed(2);
        updateLightReadouts();
      }
      lightStatus.textContent = det.detected
        ? 'Detected region (' + Math.round(det.wPct * 100) + '×' + Math.round(det.hPct * 100) + '% of frame). Rendering glow…'
        : 'No obvious bright region — using centred fallback. Rendering glow…';
      lightStatus.className = 'search-status';
      lightDraft = {
        sceneIdx,
        maskRect: { xPct: det.xPct, yPct: det.yPct, wPct: det.wPct, hPct: det.hPct },
        glowImagePath: '',
        glowUrl: '',
      };
      lightGlowImg.style.display = 'none';
      // Auto-render the glow immediately so the preview pops up and Add
      // is enabled. The user can then tweak sliders + click Regenerate.
      await regenerateGlow();
    } catch (err) {
      lightStatus.textContent = 'Auto-detect failed: ' + err.message;
      lightStatus.className = 'search-status err';
    } finally {
      lightAutoDetect.disabled = false;
    }
  }
  lightAutoDetect.addEventListener('click', runAutoDetect);

  // ───────────── Brush-mask painting ─────────────
  // Modes: 'rect' (auto-detect bounding box) or 'brush' (paint freehand).
  // The brush canvas is a separate <canvas> overlaid on the scene image
  // with mix-blend-mode:screen so painted white pixels glow on top of
  // the dark scene — clear visual feedback while you're working.
  // On Regenerate, the canvas is encoded as a base64 PNG and sent to
  // /render-glow as the alpha mask. White = lit, black/transparent = not.
  let lightMaskMode = 'rect';
  let lightBrushTool = 'paint'; // 'paint' or 'erase'
  let lightBrushPainting = false;
  let lightBrushLast = null; // {x, y} in canvas coords for stroke continuation
  let lightBrushHasStrokes = false;
  const lightBrushCtx = lightBrushCanvas ? lightBrushCanvas.getContext('2d') : null;

  function setBrushTool(tool) {
    lightBrushTool = tool;
    lightBrushPaintBtn.classList.toggle('primary', tool === 'paint');
    lightBrushEraseBtn.classList.toggle('primary', tool === 'erase');
    lightBrushPaintBtn.style.background = tool === 'paint' ? '#2563eb' : '';
    lightBrushPaintBtn.style.color = tool === 'paint' ? 'white' : '';
    lightBrushEraseBtn.style.background = tool === 'erase' ? '#2563eb' : '';
    lightBrushEraseBtn.style.color = tool === 'erase' ? 'white' : '';
  }
  setBrushTool('paint');
  lightBrushPaintBtn.addEventListener('click', () => setBrushTool('paint'));
  lightBrushEraseBtn.addEventListener('click', () => setBrushTool('erase'));
  lightBrushSize.addEventListener('input', () => {
    lightBrushSizeRo.textContent = lightBrushSize.value;
  });
  lightBrushFeather.addEventListener('input', () => {
    lightBrushFeatherRo.textContent = lightBrushFeather.value + '%';
  });

  // Lazy-init the canvas dimensions when the scene image loads, so the
  // canvas pixel resolution matches the image natural size — gives us
  // a high-res mask regardless of how the modal is displayed.
  function syncBrushCanvasSize() {
    if (!lightBrushCanvas) return;
    const w = lightBaseImg.naturalWidth || 1024;
    const h = lightBaseImg.naturalHeight || 768;
    if (lightBrushCanvas.width !== w || lightBrushCanvas.height !== h) {
      // Resizing a canvas wipes its contents. Preserve existing strokes
      // by snapshotting first.
      let prev = null;
      if (lightBrushHasStrokes && lightBrushCanvas.width > 0 && lightBrushCanvas.height > 0) {
        prev = document.createElement('canvas');
        prev.width = lightBrushCanvas.width;
        prev.height = lightBrushCanvas.height;
        prev.getContext('2d').drawImage(lightBrushCanvas, 0, 0);
      }
      lightBrushCanvas.width = w;
      lightBrushCanvas.height = h;
      if (prev) lightBrushCtx.drawImage(prev, 0, 0, w, h);
    }
  }
  if (lightBaseImg) {
    lightBaseImg.addEventListener('load', () => syncBrushCanvasSize());
  }

  function clearBrush() {
    if (!lightBrushCtx) return;
    lightBrushCtx.clearRect(0, 0, lightBrushCanvas.width, lightBrushCanvas.height);
    lightBrushHasStrokes = false;
    if (lightMaskMode === 'brush') {
      lightStatus.textContent = 'Brush cleared. Click + drag on the preview to paint.';
      lightStatus.className = 'search-status';
    }
  }
  lightBrushClear.addEventListener('click', clearBrush);

  function setLightMode(mode) {
    lightMaskMode = mode;
    lightModeRect.style.background = mode === 'rect' ? '#2563eb' : '';
    lightModeRect.style.borderColor = mode === 'rect' ? '#2563eb' : '';
    lightModeRect.style.color = mode === 'rect' ? 'white' : '';
    lightModeBrush.style.background = mode === 'brush' ? '#2563eb' : '';
    lightModeBrush.style.borderColor = mode === 'brush' ? '#2563eb' : '';
    lightModeBrush.style.color = mode === 'brush' ? 'white' : '';
    lightAutoDetect.style.display = mode === 'rect' ? '' : 'none';
    lightBrushClear.style.display = mode === 'brush' ? '' : 'none';
    lightBrushControls.style.display = mode === 'brush' ? 'flex' : 'none';
    lightMaskBox.style.display = mode === 'rect' && lightDraft?.maskRect ? '' : 'none';
    lightBrushCanvas.style.display = mode === 'brush' ? '' : 'none';
    lightBrushCapture.style.display = mode === 'brush' ? '' : 'none';
    if (mode === 'brush') syncBrushCanvasSize();
  }
  setLightMode('rect');
  lightModeRect.addEventListener('click', () => {
    setLightMode('rect');
    const sceneIdx = parseInt(lightScene.value || '0', 10) || 0;
    loadSceneImage(sceneIdx);
  });
  lightModeBrush.addEventListener('click', () => {
    const sceneIdx = parseInt(lightScene.value || '0', 10) || 0;
    loadSceneImage(sceneIdx);
    setLightMode('brush');
    lightBaseImg.style.display = 'block';
    lightGlowImg.style.display = 'none';
    lightPreviewWrap.style.display = '';
    lightStatus.textContent = 'Click + drag on the preview to paint the lit area. Brush size, Paint/Erase, and Clear are above.';
    lightStatus.className = 'search-status';
  });

  // ───── Brush stroke handling ─────
  function clientToCanvas(clientX, clientY) {
    const rect = lightBrushCapture.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    const scaleX = lightBrushCanvas.width / rect.width;
    const scaleY = lightBrushCanvas.height / rect.height;
    return {
      x: (clientX - rect.left) * scaleX,
      y: (clientY - rect.top) * scaleY,
    };
  }
  // Stamp ONE soft-edged brush dot at canvas coords (cx, cy). Edge falloff
  // is controlled by the feather slider: 0% = hard solid circle, 100% =
  // alpha ramp from full opacity at centre to 0 at edge. We use a radial
  // gradient so the edge falloff is smooth at any radius without
  // additional blur passes.
  function stampBrushDot(cx, cy, radius) {
    if (!lightBrushCtx) return;
    const featherPct = Math.max(0, Math.min(100, +lightBrushFeather.value)) / 100;
    // Inner radius (hard core where alpha stays at 1.0) vs outer radius
    // (where alpha hits 0). featherPct=0 → core = full radius.
    const coreStop = Math.max(0, 1 - featherPct);
    if (lightBrushTool === 'erase') {
      lightBrushCtx.globalCompositeOperation = 'destination-out';
    } else {
      lightBrushCtx.globalCompositeOperation = 'source-over';
    }
    const grad = lightBrushCtx.createRadialGradient(cx, cy, 0, cx, cy, radius);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    if (coreStop > 0) grad.addColorStop(coreStop, 'rgba(255,255,255,1)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    lightBrushCtx.fillStyle = grad;
    lightBrushCtx.beginPath();
    lightBrushCtx.arc(cx, cy, radius, 0, Math.PI * 2);
    lightBrushCtx.fill();
  }

  function paintStroke(from, to) {
    if (!lightBrushCtx) return;
    const size = +lightBrushSize.value;
    // Scale the brush radius to the canvas's natural resolution so the
    // visual size in the preview matches what was selected on the slider.
    const previewWidth = lightBrushCapture.getBoundingClientRect().width || 1;
    const radius = (size * lightBrushCanvas.width / previewWidth) / 2;
    if (!from) {
      stampBrushDot(to.x, to.y, radius);
      lightBrushHasStrokes = true;
      return;
    }
    // Interpolate stamps between from→to so a fast drag still produces a
    // continuous stroke. Spacing = radius/4 gives smooth coverage without
    // excessive overdraw at the cost of some CPU on big brushes.
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dist = Math.sqrt(dx * dx + dy * dy);
    const spacing = Math.max(1, radius / 4);
    const steps = Math.max(1, Math.ceil(dist / spacing));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      stampBrushDot(from.x + dx * t, from.y + dy * t, radius);
    }
    lightBrushHasStrokes = true;
  }
  if (lightBrushCapture) {
    lightBrushCapture.addEventListener('pointerdown', (e) => {
      if (lightMaskMode !== 'brush') return;
      e.preventDefault();
      lightBrushCapture.setPointerCapture(e.pointerId);
      lightBrushPainting = true;
      const p = clientToCanvas(e.clientX, e.clientY);
      if (!p) return;
      paintStroke(null, p);
      lightBrushLast = p;
    });
    lightBrushCapture.addEventListener('pointermove', (e) => {
      if (!lightBrushPainting) return;
      const p = clientToCanvas(e.clientX, e.clientY);
      if (!p) return;
      paintStroke(lightBrushLast, p);
      lightBrushLast = p;
    });
    const endStroke = (e) => {
      if (!lightBrushPainting) return;
      lightBrushPainting = false;
      lightBrushLast = null;
      try { lightBrushCapture.releasePointerCapture(e.pointerId); } catch {}
    };
    lightBrushCapture.addEventListener('pointerup', endStroke);
    lightBrushCapture.addEventListener('pointercancel', endStroke);
    lightBrushCapture.addEventListener('pointerleave', endStroke);
  }

  // Compute the bounding box of all painted pixels (used as the
  // fallback maskRect when sending to the server). Returns percentages
  // of the canvas natural dimensions, or null if nothing painted.
  function brushBoundingBoxPct() {
    if (!lightBrushHasStrokes || !lightBrushCtx) return null;
    const W = lightBrushCanvas.width;
    const H = lightBrushCanvas.height;
    // Scan a downsampled grayscale of the canvas to keep this cheap.
    // ImageData is the alpha-aware raw RGBA at full res — we look at
    // the alpha channel (or the R channel for paint=white) to find
    // painted pixels.
    const data = lightBrushCtx.getImageData(0, 0, W, H).data;
    let x0 = W, y0 = H, x1 = 0, y1 = 0, found = false;
    // Stride sampling for speed on large canvases.
    const stride = Math.max(1, Math.floor(W / 256));
    for (let y = 0; y < H; y += stride) {
      for (let x = 0; x < W; x += stride) {
        const i = (y * W + x) * 4;
        if (data[i + 3] > 32) { // alpha
          if (x < x0) x0 = x;
          if (y < y0) y0 = y;
          if (x > x1) x1 = x;
          if (y > y1) y1 = y;
          found = true;
        }
      }
    }
    if (!found) return null;
    return { xPct: x0 / W, yPct: y0 / H, wPct: (x1 - x0 + 1) / W, hPct: (y1 - y0 + 1) / H };
  }

  // Encode the brush canvas as base64 PNG for the server.
  function brushToBase64Mask() {
    if (!lightBrushHasStrokes) return null;
    return lightBrushCanvas.toDataURL('image/png').replace(/^data:image\\/[a-z]+;base64,/, '');
  }

  async function regenerateGlow() {
    // Brush-mode requires at least one stroke. Rect-mode requires a draft
    // populated by Auto-detect. Bail with a clear message otherwise.
    if (lightMaskMode === 'brush') {
      if (!lightBrushHasStrokes) {
        lightStatus.textContent = 'Paint at least one stroke on the preview before regenerating.';
        lightStatus.className = 'search-status err';
        return;
      }
      // Synthesise a draft on first brush-mode render — we just need
      // the scene index; the mask itself comes from the canvas.
      if (!lightDraft) {
        const sceneIdx = parseInt(lightScene.value || '0', 10) || 0;
        lightDraft = {
          sceneIdx,
          maskRect: brushBoundingBoxPct() || { xPct: 0, yPct: 0, wPct: 1, hPct: 1 },
          glowImagePath: '',
          glowUrl: '',
        };
      } else {
        lightDraft.maskRect = brushBoundingBoxPct() || lightDraft.maskRect;
      }
    } else if (!lightDraft) {
      lightStatus.textContent = 'Click Auto-detect first.';
      return;
    }

    lightStatus.textContent = 'Rendering glow pass…';
    lightStatus.className = 'search-status';
    if (lightRegen) lightRegen.disabled = true;
    lightAddBtn.disabled = true;
    try {
      // Reuse the same effectId in EDIT mode so the glow filename stays
      // stable across re-renders; in ADD mode mint a fresh one.
      const effectId = editingLightId
        ? (lightDraft.effectId || editingLightId)
        : 'lfx-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1000);
      // Per-kind body + endpoint:
      //   lightEffect    → /light-effect/render-glow      (brightness/warmth/spill)
      //   colorTint      → /effect/render-tint            (hue/satBoost)
      //   selectiveDesat → /effect/render-desaturate      (amount)
      const baseBody = {
        sceneIdx: lightDraft.sceneIdx,
        effectId,
        maskRect: lightDraft.maskRect,
        feather: +lightFeather.value,
      };
      // Brush mode → send the rasterised mask as base64 PNG (same field
      // name across all three endpoints).
      if (lightMaskMode === 'brush') {
        const maskB64 = brushToBase64Mask();
        if (!maskB64) throw new Error('failed to encode brush mask');
        baseBody.maskPngBase64 = maskB64;
      }
      let endpoint, body;
      if (lightModalKind === 'colorTint') {
        endpoint = '/api/workflows/' + encodeURIComponent('${log.workflowId}') + '/effect/render-tint';
        body = { ...baseBody, hue: +tintHue.value, satBoost: +tintSatBoost.value };
      } else if (lightModalKind === 'selectiveDesaturate') {
        endpoint = '/api/workflows/' + encodeURIComponent('${log.workflowId}') + '/effect/render-desaturate';
        body = { ...baseBody, amount: +desatAmount.value };
      } else {
        endpoint = '/api/workflows/' + encodeURIComponent('${log.workflowId}') + '/light-effect/render-glow';
        body = {
          ...baseBody,
          brightness: +lightBrightness.value,
          saturation: 1.25,
          warmth: +lightWarmth.value,
          spill: +lightSpill.value,
        };
      }
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status + ': ' + await r.text());
      const j = await r.json();
      lightDraft.effectId = effectId;
      // Each endpoint returns its own filename field. Normalise into
      // lightDraft.glowImagePath/glowUrl so the modal preview uses the
      // same plumbing for all three kinds. At save time we map back to
      // the type-specific field (glowImagePath / tintImagePath /
      // desatImagePath).
      const filename = j.glowFilename || j.tintImagePath || j.desatImagePath || '';
      const url = j.glowUrl || j.tintUrl || j.desatUrl || '';
      lightDraft.glowImagePath = filename;
      lightDraft.glowUrl = url;
      lightDraft.maskImagePath = j.maskImagePath || '';
      lightDraft.maskPolygon = [];
      // Bump version so the timeline overlay reloads the (possibly
      // overwritten-on-disk) PNG past the browser cache after save.
      lightDraft.glowVersion = Date.now();
      if (url) {
        lightGlowImg.src = url + '?v=' + Date.now();
        lightGlowImg.style.display = '';
      }
      const kindLabel = lightModalKind === 'colorTint' ? 'Tint' : lightModalKind === 'selectiveDesaturate' ? 'Desat' : 'Glow';
      lightStatus.textContent = kindLabel + ' ready. Add to timeline or Regenerate after tweaking.';
      lightStatus.className = 'search-status';
      lightAddBtn.disabled = false;
    } catch (err) {
      lightStatus.textContent = 'Render failed: ' + err.message;
      lightStatus.className = 'search-status err';
    } finally {
      if (lightRegen) lightRegen.disabled = false;
    }
  }
  if (lightRegen) lightRegen.addEventListener('click', regenerateGlow);

  lightAddBtn.addEventListener('click', async () => {
    // Always re-render the glow PNG on save. Baked params (brightness,
    // warmth, spill for lightEffect; hue, satBoost for tint; amount for
    // desaturate; plus feather, mask shape) only affect the rendered PNG,
    // not runtime overlay math. Auto-regenerating here means the user
    // tweaks sliders, hits Save, and the visual result matches what they
    // configured — no separate Regenerate step to forget. Runtime params
    // (pattern, intensity, speed) skip the round-trip; they're applied
    // by the scheduler from state.visuals on the next tick.
    //
    // regenerateGlow() handles the input-validation messages itself:
    //   • rect mode + no draft → "Click Auto-detect first."
    //   • brush mode + no strokes → "Paint at least one stroke…"
    //   • brush mode + strokes  → synthesises a draft, then renders.
    // So we don't need an upfront lightDraft check here — letting regen
    // be the gatekeeper means brush-mode users can save in one click,
    // which is exactly what removing the Regenerate button enables.
    await regenerateGlow();
    if (!lightDraft || !lightDraft.glowImagePath) return; // gated by regen
    const start = +lightStart.value;
    const dur = +lightDuration.value;

    // Build the type-specific fields. All three kinds share the masked-
    // region + pattern + intensity scaffolding; the per-kind params and
    // the saved overlay-image field name diverge.
    const kind = lightModalKind || 'lightEffect';
    const sharedFields = {
      atSeconds: start,
      durationSec: dur,
      targetSceneIdx: lightDraft.sceneIdx,
      maskRect: lightDraft.maskRect,
      maskPolygon: lightDraft.maskPolygon || [],
      maskImagePath: lightDraft.maskImagePath || '',
      feather: +lightFeather.value,
      pattern: lightPattern.value,
      intensity: +lightIntensity.value,
      speed: lightSpeed ? +lightSpeed.value : 1,
    };
    // glowVersion travels with the effect so the scheduler can
    // cache-bust the overlay image after a regenerate.
    const glowVersion = lightDraft.glowVersion || Date.now();
    let perKind;
    if (kind === 'colorTint') {
      perKind = {
        type: 'colorTint',
        hue: +tintHue.value,
        satBoost: +tintSatBoost.value,
        tintImagePath: lightDraft.glowImagePath,
        glowVersion,
      };
    } else if (kind === 'selectiveDesaturate') {
      perKind = {
        type: 'selectiveDesaturate',
        amount: +desatAmount.value,
        desatImagePath: lightDraft.glowImagePath,
        glowVersion,
      };
    } else {
      perKind = {
        type: 'lightEffect',
        brightness: +lightBrightness.value,
        saturation: 1.25,
        warmth: +lightWarmth.value,
        spill: +lightSpill.value,
        glowImagePath: lightDraft.glowImagePath,
        glowVersion,
      };
    }
    const labelFor = (k, t) => {
      if (k === 'colorTint') return 'color tint';
      if (k === 'selectiveDesaturate') return 'desaturate';
      return 'light effect';
    };

    if (editingLightId) {
      // ────── EDIT: mutate the existing effect + refresh its block ──────
      const existing = state.visuals.find((x) => x.id === editingLightId);
      if (!existing) {
        closeLightModal();
        return;
      }
      Object.assign(existing, sharedFields, perKind);
      // Update the SVG block: position, width, label.
      const g = svg.querySelector('[data-evt-id="' + editingLightId + '"]');
      if (g) {
        const newX = timeToSvgX(start);
        const newW = Math.max(2, timeToSvgX(start + dur) - newX);
        const rect = g.querySelector('rect');
        if (rect) {
          rect.setAttribute('x', newX);
          rect.setAttribute('width', newW);
        }
        const txt = g.querySelector('text');
        if (txt) {
          txt.setAttribute('x', newX + 6);
          const label = existing.type === 'lightEffect'
            ? 'Sc' + (existing.targetSceneIdx + 1) + ' · ' + existing.pattern
            : labelFor(existing.type);
          txt.textContent = label.slice(0, Math.floor(newW / 6));
        }
        g.setAttribute('data-start', start);
        g.setAttribute('data-end', start + dur);
      }
      // Force the timeline overlay to pick up the new glow immediately
      // -- the lightScheduler only re-ticks on play/seek/timeupdate, so
      // if the user saves while paused (the common case after a brush
      // edit) the overlay would otherwise keep the old <img>.src until
      // the next playback event. Explicitly clear lastSrc and call the
      // tick now so the overlay refreshes right away.
      if (existing.type === 'lightEffect' && typeof lightScheduler !== 'undefined') {
        const node = lightNodes && lightNodes.get(editingLightId);
        if (node) node.dataset.lastSrc = '';
        if (player) lightScheduler.tick(player.currentTime);
      }
      // For tint/desat the simpleFxScheduler renders the preview;
      // poke it too so background canvases refresh.
      if ((existing.type === 'colorTint' || existing.type === 'selectiveDesaturate')
          && typeof simpleFxScheduler !== 'undefined' && player) {
        simpleFxScheduler.tick(player.currentTime);
      }
      markDirty();
      closeLightModal();
      status.textContent = 'Updated ' + labelFor(existing.type) + ' (unsaved).';
      status.className = 'status';
      return;
    }

    // ────── ADD: brand-new effect ──────
    const idPrefix = kind === 'colorTint' ? 'tnt-' : kind === 'selectiveDesaturate' ? 'dsat-' : 'lfx-';
    const v = {
      id: lightDraft.effectId || (idPrefix + Date.now().toString(36)),
      layer: 0,
      ...sharedFields,
      ...perKind,
    };
    addLightToTimeline(v);
    // Force schedulers to render the new effect immediately. Without
    // this, the user has to play/seek before the overlay appears.
    if (player) {
      if (v.type === 'lightEffect' && typeof lightScheduler !== 'undefined') {
        lightScheduler.tick(player.currentTime);
      }
      if ((v.type === 'colorTint' || v.type === 'selectiveDesaturate')
          && typeof simpleFxScheduler !== 'undefined') {
        simpleFxScheduler.tick(player.currentTime);
      }
    }
    closeLightModal();
    status.textContent = 'Added ' + labelFor(kind) + ' at ' + fmtTime(start) + ' (unsaved).';
    status.className = 'status';
  });

  function addLightToTimeline(v) {
    state.visuals.push(v);
    const lane = svg.querySelector('.lane[data-track="visuals"]');
    if (lane) {
      const y = +lane.getAttribute('data-y');
      const x = timeToSvgX(v.atSeconds);
      const w = Math.max(2, timeToSvgX(v.atSeconds + v.durationSec) - x);
      const blockY = y + SFX_LAYER_TOP_PAD + (v.layer || 0) * SFX_LAYER_STEP;
      const blockH = SFX_LAYER_STEP - 4;
      const NS = 'http://www.w3.org/2000/svg';
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('class', 'evt editable evt-drag');
      g.setAttribute('data-evt-id', v.id);
      g.setAttribute('data-track', 'visuals');
      g.setAttribute('data-start', v.atSeconds);
      g.setAttribute('data-end', v.atSeconds + v.durationSec);
      g.setAttribute('data-layer', v.layer || 0);
      g.setAttribute('tabindex', '0');
      g.setAttribute('role', 'button');
      const rect = document.createElementNS(NS, 'rect');
      rect.setAttribute('x', x);
      rect.setAttribute('y', blockY);
      rect.setAttribute('width', w);
      rect.setAttribute('height', blockH);
      // Block color per kind. lightEffect keeps the original amber;
      // colorTint = cyan, selectiveDesaturate = neutral grey.
      const blockColor = v.type === 'colorTint'
        ? '#06b6d4'
        : v.type === 'selectiveDesaturate'
        ? '#94a3b8'
        : '#fbbf24';
      rect.setAttribute('fill', blockColor);
      rect.setAttribute('fill-opacity', '0.85');
      rect.setAttribute('stroke', blockColor);
      rect.setAttribute('stroke-width', '1');
      rect.setAttribute('rx', '3');
      g.appendChild(rect);
      if (w > 30) {
        const txt = document.createElementNS(NS, 'text');
        txt.setAttribute('x', x + 6);
        txt.setAttribute('y', blockY + blockH / 2 + 1);
        txt.setAttribute('dominant-baseline', 'middle');
        txt.setAttribute('fill', '#0b1220');
        txt.setAttribute('font-size', '11');
        txt.setAttribute('font-weight', '600');
        txt.setAttribute('font-family', 'ui-sans-serif, system-ui');
        const label = v.type === 'lightEffect'
          ? 'Sc' + (v.targetSceneIdx + 1) + ' · ' + v.pattern
          : v.type === 'colorTint'
          ? 'Tint Sc' + (v.targetSceneIdx + 1)
          : 'Desat Sc' + (v.targetSceneIdx + 1);
        txt.textContent = label.slice(0, Math.floor(w / 6));
        g.appendChild(txt);
      }
      lane.parentNode.appendChild(g);
    }
    markDirty();
  }
  svg.addEventListener('click', (e) => {
    // Only seek when clicking on a lane background (not on an editable evt)
    if (e.target.classList.contains('lane') && player) {
      const t = clientXToTime(e.clientX);
      player.currentTime = t;
      moveSeeker(t);
    }
  });

  // ───────────── editable: drag + click → inspector ─────────────
  // Each editable event carries data-evt-id (sfx-N or bgm-curve-N).
  // We mutate the in-memory state, redraw on drag, mark dirty for Save.
  // frei0r registry — server-detected availability + plugin defs. The
  // client uses this to render param sliders in the simple-effect modal
  // when the user clicks a frei0r sidebar tile.
  const FREI0R_REGISTRY = ${JSON.stringify(log.frei0r || { available: false, plugins: [] })};
  const FREI0R_BY_ID = Object.fromEntries((FREI0R_REGISTRY.plugins || []).map((p) => [p.id, p]));
  // CSS-filter preview map — keyed by plugin id, matches the cssFilter
  // functions in src/frei0r-registry.js. Re-declared here because
  // functions can't survive JSON serialization.
  const FREI0R_CSS_PREVIEW = {
    brightness: (p) => 'brightness(' + (Math.max(0, Math.min(2, (p.amount ?? 0.5) * 2))).toFixed(2) + ')',
    saturat0r: (p) => 'saturate(' + (Math.max(0, Math.min(4, (p.amount ?? 0.6) * 4))).toFixed(2) + ')',
    hueshift0r: (p) => 'hue-rotate(' + Math.round((p.amount ?? 0.5) * 360) + 'deg)',
    invert0r: () => 'invert(1)',
    threshold: (p) => 'grayscale(1) contrast(' + Math.round(2 + (p.threshold ?? 0.5) * 8) + ')',
  };

  const initialSfx = ${JSON.stringify(log.events.filter(e => e.trackId === 'sfx').map(e => ({ id: e.id, sfxId: e.meta?.sfxId, atSeconds: e.start, volumeDb: e.meta?.volumeDb || 0, layer: e.meta?.layer || 0, idx: e.meta?.idx })))};
  const initialCurve = ${JSON.stringify(log.events.filter(e => e.trackId === 'music' && e.editable === 'curve').map(e => ({ id: e.id, t: e.start, db: e.meta?.db || 0, idx: e.meta?.idx })))};
  const initialVisuals = ${JSON.stringify(log.events.filter(e => e.trackId === 'visuals').map(e => {
    const t = e.meta?.type || 'text';
    const isLight = t === 'lightEffect';
    const isFrei0r = t === 'frei0r';
    const isSimple = ['vignette','colorFlash','screenShake','colorTint','selectiveDesaturate','rain','snow','fog'].includes(t);
    const common = {
      id: e.id,
      type: t,
      atSeconds: e.start,
      durationSec: (e.end - e.start) || e.meta?.durationSec || 3,
      layer: e.meta?.layer || 0,
    };
    if (isFrei0r) {
      return {
        ...common,
        plugin: e.meta?.plugin,
        params: e.meta?.params || {},
        pattern: e.meta?.pattern || 'steady',
        intensity: e.meta?.intensity ?? 1.0,
        speed: e.meta?.speed ?? 1,
      };
    }
    if (isLight) {
      return {
        ...common,
        targetSceneIdx: e.meta?.targetSceneIdx ?? 0,
        maskRect: e.meta?.maskRect || {xPct: 0.4, yPct: 0.4, wPct: 0.2, hPct: 0.2},
        maskPolygon: Array.isArray(e.meta?.maskPolygon) ? e.meta.maskPolygon : [],
        maskImagePath: e.meta?.maskImagePath || '',
        feather: e.meta?.feather ?? 24,
        brightness: e.meta?.brightness ?? 0.35,
        saturation: e.meta?.saturation ?? 1.25,
        warmth: e.meta?.warmth ?? 0,
        spill: e.meta?.spill ?? 0.3,
        pattern: e.meta?.pattern || 'breathe',
        intensity: e.meta?.intensity ?? 1.0,
        speed: e.meta?.speed ?? 1,
        glowImagePath: e.meta?.glowImagePath || '',
      };
    }
    if (isSimple) {
      return {
        ...common,
        pattern: e.meta?.pattern || 'breathe',
        intensity: e.meta?.intensity ?? 1.0,
        radius: e.meta?.radius,
        darkness: e.meta?.darkness,
        color: e.meta?.color,
        magnitude: e.meta?.magnitude,
        frequency: e.meta?.frequency,
        density: e.meta?.density,
        speed: e.meta?.speed,
        assetPath: e.meta?.assetPath || '',
        hue: e.meta?.hue,
        satBoost: e.meta?.satBoost,
        tintImagePath: e.meta?.tintImagePath || '',
        amount: e.meta?.amount,
        desatImagePath: e.meta?.desatImagePath || '',
        targetSceneIdx: e.meta?.targetSceneIdx,
        maskRect: e.meta?.maskRect,
        maskImagePath: e.meta?.maskImagePath || '',
        feather: e.meta?.feather,
      };
    }
    return {
      ...common,
      text: e.meta?.text || '',
      fontSize: e.meta?.fontSize || 64,
      xPct: e.meta?.xPct ?? 0.5,
      yPct: e.meta?.yPct ?? 0.75,
      color: e.meta?.color || '#ffffff',
      fontWeight: e.meta?.fontWeight || 'normal',
      bg: !!e.meta?.bg,
    };
  }))};
  const state = {
    sfx: JSON.parse(JSON.stringify(initialSfx)),
    curve: JSON.parse(JSON.stringify(initialCurve)),
    visuals: JSON.parse(JSON.stringify(initialVisuals)),
    dirty: false,
  };

  function markDirty() {
    state.dirty = true;
    if (saveBtn) saveBtn.disabled = false;
  }

  // SFX-lane layout helpers — keep in sync with the server-side constants.
  const SFX_LAYER_STEP = 22;
  const SFX_LAYER_TOP_PAD = 6;

  function updateEventVisuals(evtId) {
    const g = svg.querySelector(\`[data-evt-id="\${evtId}"]\`);
    if (!g) return;
    // Dispatch by membership rather than id prefix so any new effect
    // kind that lives in state.visuals works automatically.
    let newT, newDur = null, label = null, newLayer = null, trackId = null;
    const s = state.sfx.find(x => x.id === evtId);
    const v = !s && state.visuals.find(x => x.id === evtId);
    const p = !s && !v && state.curve.find(x => x.id === evtId);
    if (s) {
      newT = s.atSeconds;
      newLayer = s.layer || 0;
      label = s.sfxId || '';
      trackId = 'sfx';
    } else if (v) {
      newT = v.atSeconds;
      newDur = v.durationSec || 0;
      newLayer = v.layer || 0;
      label = v.type === 'lightEffect'
        ? 'Sc' + ((v.targetSceneIdx || 0) + 1) + ' · ' + (v.pattern || 'breathe')
        : v.type === 'text'
          ? (v.text || '')
          : effectDisplayName(v.type, v.plugin);
      trackId = 'visuals';
    } else if (p) {
      newT = p.t;
      label = \`\${p.db.toFixed(0)} dB\`;
    } else {
      return; // no matching state object — bail rather than write NaN
    }
    const newX = timeToSvgX(newT);
    if (g.tagName === 'polygon') {
      const cy = +g.getAttribute('points').split(' ')[0].split(',')[1] + 10;
      const s = 10;
      g.setAttribute('points', \`\${newX},\${cy - s} \${newX + s},\${cy} \${newX},\${cy + s} \${newX - s},\${cy}\`);
      const labelEl = g.nextElementSibling;
      if (labelEl && labelEl.tagName === 'text') {
        labelEl.setAttribute('x', newX);
        if (label) labelEl.textContent = label;
      }
    } else if (g.tagName === 'g') {
      const rect = g.querySelector('rect');
      if (rect) {
        rect.setAttribute('x', newX);
        // Width follows durationSec for resizable events (visuals + light).
        let newW = +rect.getAttribute('width');
        if (newDur !== null && newDur > 0) {
          newW = Math.max(2, timeToSvgX(newT + newDur) - newX);
          rect.setAttribute('width', newW);
          g.setAttribute('data-end', newT + newDur);
        }
        // For layered tracks (SFX, Visuals), recompute Y based on layer.
        if (newLayer !== null && trackId) {
          const lane = svg.querySelector(\`.lane[data-track="\${trackId}"]\`);
          if (lane) {
            const laneY = +lane.getAttribute('data-y');
            const newY = laneY + SFX_LAYER_TOP_PAD + newLayer * SFX_LAYER_STEP;
            rect.setAttribute('y', newY);
            const txt = g.querySelector('text');
            if (txt) {
              const blockH = +rect.getAttribute('height');
              txt.setAttribute('y', newY + blockH / 2 + 1);
            }
          }
          g.setAttribute('data-layer', newLayer);
        }
        const txt = g.querySelector('text');
        if (txt) {
          txt.setAttribute('x', newX + 6);
          // Re-truncate label to fit the new width.
          if (label !== null && newW > 0) {
            txt.textContent = label.slice(0, Math.floor(newW / 6));
            // Hide the label entirely if block got too small for any text.
            txt.style.display = newW > 30 ? '' : 'none';
          }
        }
      }
    }
    g.setAttribute('data-start', newT);
  }

  // Drag handler — attaches to any element with .evt.editable.
  // Three modes, determined at pointerdown based on where in the block
  // the cursor sits:
  //   • near the LEFT edge (≤8 px) → resize-left: drag changes both
  //     atSeconds and durationSec; right edge stays fixed
  //   • near the RIGHT edge (≤8 px) → resize-right: drag changes
  //     durationSec only; left edge stays fixed
  //   • anywhere else inside the block → move: drag changes atSeconds
  //     (and vertical drag changes layer for SFX/visuals)
  // Resize is currently only enabled for visuals (vfx-* / lfx-* events
  // both have a durationSec field). SFX width is the actual sound-file
  // duration so resize wouldn't be meaningful without adding a trim
  // parameter.
  const EDGE_PX = 8;
  function dragModeFor(node, clientX) {
    const evtId = node.getAttribute('data-evt-id');
    // Only visuals (text + light) support edge resize.
    const supportsResize = evtId && (evtId.startsWith('vfx-') || evtId.startsWith('lfx-'));
    if (!supportsResize) return 'move';
    const rect = node.getBoundingClientRect();
    if (rect.width < EDGE_PX * 2.5) return 'move'; // too narrow to safely pick an edge
    const distLeft = clientX - rect.left;
    const distRight = rect.right - clientX;
    if (distLeft < EDGE_PX) return 'resize-left';
    if (distRight < EDGE_PX) return 'resize-right';
    return 'move';
  }
  function cursorForMode(mode) {
    return mode === 'resize-left' || mode === 'resize-right' ? 'ew-resize' : 'move';
  }
  // Hover cursor — preview the resize handle so the user discovers it.
  svg.addEventListener('pointermove', (e) => {
    if (drag) return; // already dragging; cursor was set at pointerdown
    const node = e.target.closest('.evt.editable');
    if (!node) return;
    node.style.cursor = cursorForMode(dragModeFor(node, e.clientX));
  });

  let drag = null;
  svg.addEventListener('pointerdown', (e) => {
    const node = e.target.closest('.evt.editable');
    if (!node) return;
    e.preventDefault();
    const evtId = node.getAttribute('data-evt-id');
    const mode = dragModeFor(node, e.clientX);
    let startDur = 0;
    if (evtId.startsWith('vfx-') || evtId.startsWith('lfx-')) {
      const v = state.visuals.find(x => x.id === evtId);
      startDur = v ? (+v.durationSec || 0) : 0;
    }
    drag = {
      node,
      evtId,
      mode,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startT: +node.getAttribute('data-start'),
      startEnd: +node.getAttribute('data-end'),
      startLayer: +(node.getAttribute('data-layer') || 0),
      startDur,
      moved: false,
    };
    node.style.cursor = cursorForMode(mode);
    node.setPointerCapture(e.pointerId);
  });
  svg.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.startClientX;
    const dy = e.clientY - drag.startClientY;
    if (Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
    drag.moved = true;
    const rect = svg.getBoundingClientRect();
    const ratio = SVG_W / rect.width;
    // Map pixel delta to time delta using the CURRENT visible duration,
    // not the total — otherwise dragging at 4x zoom moves the segment 4x
    // faster than the cursor.
    const dT = (dx * ratio) / innerW * effectiveDur();
    // Find the target state object by id — agnostic of id prefix so the
    // new effect kinds (vignette/colorFlash/screenShake/etc) work too.
    const sfxTarget = state.sfx.find(x => x.id === drag.evtId);
    const visualTarget = state.visuals.find(x => x.id === drag.evtId);
    const curveTarget = state.curve.find(x => x.id === drag.evtId);

    if (drag.mode === 'resize-right') {
      const desiredEnd = Math.max(drag.startT + 0.3, Math.min(DUR, drag.startEnd + dT));
      const snappedEnd = snapTime(desiredEnd, e.shiftKey);
      const newDur = Math.max(0.3, snappedEnd - drag.startT);
      if (visualTarget) visualTarget.durationSec = +newDur.toFixed(3);
    } else if (drag.mode === 'resize-left') {
      const desiredStart = Math.max(0, Math.min(drag.startEnd - 0.3, drag.startT + dT));
      const snappedStart = snapTime(desiredStart, e.shiftKey);
      const newDur = Math.max(0.3, drag.startEnd - snappedStart);
      if (visualTarget) {
        visualTarget.atSeconds = +snappedStart.toFixed(3);
        visualTarget.durationSec = +newDur.toFixed(3);
      }
    } else {
      // MOVE mode
      let newT = Math.max(0, Math.min(DUR, drag.startT + dT));
      const snapped = snapTime(newT, e.shiftKey);
      const dLayer = Math.round((dy * ratio) / SFX_LAYER_STEP);
      if (sfxTarget) {
        sfxTarget.atSeconds = +snapped.toFixed(3);
        sfxTarget.layer = Math.max(0, Math.min(7, drag.startLayer + dLayer));
      } else if (visualTarget) {
        visualTarget.atSeconds = +snapped.toFixed(3);
        visualTarget.layer = Math.max(0, Math.min(7, drag.startLayer + dLayer));
      } else if (curveTarget) {
        curveTarget.t = +snapped.toFixed(3);
      }
    }
    updateEventVisuals(drag.evtId);
    markDirty();
  });
  svg.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const wasClick = !drag.moved;
    drag.node.releasePointerCapture(e.pointerId);
    drag.node.style.cursor = '';
    if (wasClick) openInspector(drag.evtId);
    drag = null;
  });

  // Inspector
  const insTitle = document.getElementById('ins-title');
  const insTime = document.getElementById('ins-time');
  const insDb = document.getElementById('ins-db');
  const insDbSlider = document.getElementById('ins-db-slider');
  const insDbReadout = document.getElementById('ins-db-readout');
  const insDelete = document.getElementById('ins-delete');
  const insClose = document.getElementById('ins-close');
  const insLayer = document.getElementById('ins-layer');
  const insLayerRow = document.getElementById('ins-layer-row');
  let currentEvtId = null;

  // Keep the slider, the number input, and the readout chip in sync.
  // Source of truth is the underlying state object; we just re-render the
  // three controls whenever any of them moves.
  function setDbControls(v) {
    insDb.value = v;
    insDbSlider.value = v;
    insDbReadout.textContent = \`\${v > 0 ? '+' : ''}\${(+v).toFixed(1)} dB\`;
  }

  function openInspector(evtId) {
    // Mask-based effects (lightEffect / colorTint / selectiveDesaturate)
    // open in the full light modal — it has the scene picker, brush
    // canvas, glow preview, all sliders. The small top-right inspector
    // is too narrow for that. We dispatch by state type, not id prefix,
    // so any of the three kinds reaches the modal regardless of how it
    // was originally created.
    const vis = state.visuals.find((x) => x.id === evtId);
    if (vis && ['lightEffect', 'colorTint', 'selectiveDesaturate'].includes(vis.type)) {
      if (openLightModalForEdit(evtId)) return;
    }
    // Simple-fx types (vignette / colorFlash / screenShake / atmospherics
    // / frei0r) open the simple-effect modal in edit mode. frei0r doesn't
    // appear in SIMPLE_DEFAULTS but the modal builds its UI dynamically
    // from FREI0R_BY_ID.
    const v = vis;
    if (v && (v.type === 'frei0r' || (typeof SIMPLE_DEFAULTS !== 'undefined' && SIMPLE_DEFAULTS[v.type]))) {
      if (openSimpleEffectModalForEdit(evtId)) return;
    }
    currentEvtId = evtId;
    if (evtId.startsWith('sfx-')) {
      const s = state.sfx.find(x => x.id === evtId);
      if (!s) return;
      insTitle.textContent = \`SFX · \${s.sfxId || evtId}\`;
      insTime.value = s.atSeconds.toFixed(2);
      setDbControls(s.volumeDb);
      insLayer.value = s.layer || 0;
      document.getElementById('ins-db-row').style.display = '';
      document.getElementById('ins-db-slider-row').style.display = '';
      insLayerRow.style.display = '';
    } else if (evtId.startsWith('vfx-')) {
      const v = state.visuals.find(x => x.id === evtId);
      if (!v) return;
      insTitle.textContent = \`Text · \${(v.text || '').slice(0, 24)}\`;
      insTime.value = v.atSeconds.toFixed(2);
      insLayer.value = v.layer || 0;
      // Hide dB controls for visuals — they don't apply.
      document.getElementById('ins-db-row').style.display = 'none';
      document.getElementById('ins-db-slider-row').style.display = 'none';
      insLayerRow.style.display = '';
    } else if (evtId.startsWith('bgm-curve-')) {
      const p = state.curve.find(x => x.id === evtId);
      if (!p) return;
      insTitle.textContent = \`Music curve point #\${p.idx}\`;
      insTime.value = p.t.toFixed(2);
      setDbControls(p.db);
      document.getElementById('ins-db-row').style.display = '';
      document.getElementById('ins-db-slider-row').style.display = '';
      insLayerRow.style.display = 'none'; // music points don't have layers
    }
    inspector.classList.remove('hidden');
    document.querySelectorAll('.evt.selected').forEach(n => n.classList.remove('selected'));
    const g = svg.querySelector(\`[data-evt-id="\${evtId}"]\`);
    if (g) g.classList.add('selected');
  }
  insClose.addEventListener('click', () => {
    inspector.classList.add('hidden');
    document.querySelectorAll('.evt.selected').forEach(n => n.classList.remove('selected'));
  });
  insTime.addEventListener('input', () => {
    const v = +insTime.value;
    if (!Number.isFinite(v)) return;
    if (currentEvtId.startsWith('sfx-')) {
      const s = state.sfx.find(x => x.id === currentEvtId);
      if (s) s.atSeconds = +v.toFixed(3);
    } else if (currentEvtId.startsWith('vfx-')) {
      const vfx = state.visuals.find(x => x.id === currentEvtId);
      if (vfx) vfx.atSeconds = +v.toFixed(3);
    } else if (currentEvtId.startsWith('bgm-curve-')) {
      const p = state.curve.find(x => x.id === currentEvtId);
      if (p) p.t = +v.toFixed(3);
    }
    updateEventVisuals(currentEvtId);
    markDirty();
  });
  // Apply a dB change from EITHER the number input or the slider.
  // Clamps to [-30, +12] (matches server-side validation), updates the
  // backing state, re-renders timeline visuals where relevant, and mirrors
  // back to the other controls so they stay in sync.
  function applyDbChange(rawV) {
    if (!currentEvtId) return;
    const v = Math.max(-30, Math.min(12, +rawV));
    if (!Number.isFinite(v)) return;
    if (currentEvtId.startsWith('sfx-')) {
      const s = state.sfx.find(x => x.id === currentEvtId);
      if (s) s.volumeDb = v;
    } else if (currentEvtId.startsWith('bgm-curve-')) {
      const p = state.curve.find(x => x.id === currentEvtId);
      if (p) p.db = v;
      updateEventVisuals(currentEvtId);
    }
    setDbControls(v);
    markDirty();
  }
  insDb.addEventListener('input', () => applyDbChange(insDb.value));
  insDbSlider.addEventListener('input', () => applyDbChange(insDbSlider.value));
  insLayer.addEventListener('input', () => {
    if (!currentEvtId) return;
    const v = Math.max(0, Math.min(7, Math.round(+insLayer.value)));
    let target = null;
    if (currentEvtId.startsWith('sfx-')) target = state.sfx.find(x => x.id === currentEvtId);
    else if (currentEvtId.startsWith('vfx-')) target = state.visuals.find(x => x.id === currentEvtId);
    if (!target) return;
    target.layer = v;
    insLayer.value = v;
    updateEventVisuals(currentEvtId);
    markDirty();
  });
  insDelete.addEventListener('click', () => {
    if (!currentEvtId) return;
    if (!confirm('Delete this event?')) return;
    if (currentEvtId.startsWith('sfx-')) {
      state.sfx = state.sfx.filter(x => x.id !== currentEvtId);
    } else if (state.visuals.some(x => x.id === currentEvtId)) {
      // Generic visuals-track delete — works for any effect type that
      // lives in state.visuals (text, light, vignette, flash, shake,
      // tint, desat). Each scheduler ignores ids it doesn't own.
      state.visuals = state.visuals.filter(x => x.id !== currentEvtId);
      if (typeof vfxScheduler !== 'undefined') vfxScheduler.removeNode(currentEvtId);
      if (typeof lightScheduler !== 'undefined') lightScheduler.removeNode(currentEvtId);
      if (typeof simpleFxScheduler !== 'undefined') {
        simpleFxScheduler.removeNode(currentEvtId);
        simpleFxScheduler.reset();
      }
    } else if (currentEvtId.startsWith('bgm-curve-')) {
      state.curve = state.curve.filter(x => x.id !== currentEvtId);
    }
    const g = svg.querySelector(\`[data-evt-id="\${currentEvtId}"]\`);
    if (g) g.remove();
    inspector.classList.add('hidden');
    markDirty();
    status.textContent = 'Event removed (unsaved).';
    status.className = 'status';
  });

  // ───────────── add SFX (Freesound search + import) ─────────────
  const addBtn = document.getElementById('add-sfx-btn');
  const modal = document.getElementById('sfx-modal');
  const modalClose = document.getElementById('sfx-modal-close');
  const modalTime = document.getElementById('sfx-modal-time');
  const searchInput = document.getElementById('sfx-search-input');
  const searchDur = document.getElementById('sfx-search-dur');
  const searchBtn = document.getElementById('sfx-search-btn');
  const searchStatus = document.getElementById('sfx-search-status');
  const searchResults = document.getElementById('sfx-search-results');
  const libStatus = document.getElementById('sfx-library-status');
  const libResults = document.getElementById('sfx-library-results');
  const preview = document.getElementById('sfx-preview');
  let modalAtSeconds = 0;

  function openModal() {
    modalAtSeconds = player ? +player.currentTime.toFixed(2) : 0;
    modalTime.textContent = fmtTime(modalAtSeconds);
    modal.classList.remove('hidden');
    searchInput.focus();
    if (!libResults.children.length) loadLibrary();
  }
  function closeModal() {
    modal.classList.add('hidden');
    if (preview) { preview.pause(); preview.src = ''; }
  }
  addBtn.addEventListener('click', openModal);
  modalClose.addEventListener('click', closeModal);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeModal();
  });

  // Tab switching
  document.querySelectorAll('.modal-tabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.modal-tabs .tab').forEach(t => t.classList.toggle('active', t === tab));
      const name = tab.dataset.tab;
      document.querySelectorAll('.tab-pane').forEach(p => p.classList.toggle('hidden', p.dataset.pane !== name));
    });
  });

  function playPreview(url) {
    if (!preview) return;
    if (preview.src === url && !preview.paused) { preview.pause(); return; }
    preview.src = url;
    preview.play().catch(() => {});
  }

  async function runSearch() {
    const q = searchInput.value.trim();
    if (!q) { searchStatus.textContent = 'Type something to search.'; return; }
    const maxDur = searchDur ? Number(searchDur.value) : 30;
    const durLabel = maxDur > 0 ? \`≤ \${maxDur}s\` : 'any length';
    searchStatus.textContent = \`Searching Freesound (\${durLabel})…\`;
    searchStatus.className = 'search-status';
    searchResults.innerHTML = '';
    try {
      const r = await fetch(\`/api/sfx/search?q=\${encodeURIComponent(q)}&maxDur=\${maxDur}\`);
      if (!r.ok) throw new Error(\`HTTP \${r.status}\`);
      const results = await r.json();
      searchStatus.textContent = \`\${results.length} result\${results.length === 1 ? '' : 's'} (\${durLabel}, rating-sorted).\`;
      for (const item of results) {
        const li = document.createElement('li');
        li.innerHTML = \`
          <div class="name"><b></b><span></span></div>
          <span class="dur"></span>
          <button class="preview">▶</button>
          <button class="add">+ Add</button>
        \`;
        li.querySelector('.name b').textContent = item.name;
        li.querySelector('.name span').textContent = \`by \${item.username} · \${item.license} · #\${item.id}\`;
        li.querySelector('.dur').textContent = \`\${item.duration.toFixed(1)}s\`;
        li.querySelector('.preview').addEventListener('click', () => playPreview(item.previewUrl));
        const addEl = li.querySelector('.add');
        addEl.addEventListener('click', async () => {
          addEl.disabled = true;
          addEl.textContent = 'Importing…';
          try {
            const r2 = await fetch('/api/sfx/import-freesound', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ freesoundId: item.id }),
            });
            if (!r2.ok) throw new Error(\`import HTTP \${r2.status}: \${await r2.text()}\`);
            const sfxRecord = await r2.json();
            // Make the imported SFX immediately playable in-page (no compile
            // needed) by registering it with the live-preview scheduler.
            sfxRegistry.set(String(sfxRecord.id), sfxRecord);
            addSfxToTimeline(sfxRecord, modalAtSeconds);
            closeModal();
            status.textContent = \`Added "\${sfxRecord.name}" at \${fmtTime(modalAtSeconds)} (unsaved — click Save).\`;
            status.className = 'status';
          } catch (err) {
            addEl.disabled = false;
            addEl.textContent = '+ Add';
            alert(\`Import failed: \${err.message}\`);
          }
        });
        searchResults.appendChild(li);
      }
    } catch (err) {
      searchStatus.textContent = \`Search failed: \${err.message}\`;
      searchStatus.className = 'search-status err';
    }
  }
  searchBtn.addEventListener('click', runSearch);
  searchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearch(); });

  async function loadLibrary() {
    libStatus.textContent = 'Loading library…';
    libResults.innerHTML = '';
    try {
      const r = await fetch('/api/sfx');
      if (!r.ok) throw new Error(\`HTTP \${r.status}\`);
      const lib = await r.json();
      libStatus.textContent = \`\${lib.length} sound\${lib.length === 1 ? '' : 's'} in your library.\`;
      for (const sfx of lib) {
        const li = document.createElement('li');
        li.innerHTML = \`
          <div class="name"><b></b><span></span></div>
          <span class="dur"></span>
          <button class="preview" title="Preview">▶</button>
          <button class="add">+ Add</button>
        \`;
        li.querySelector('.name b').textContent = sfx.name || sfx.id;
        li.querySelector('.name span').textContent = \`\${sfx.source || 'local'} · \${sfx.license || 'unknown'}\`;
        li.querySelector('.dur').textContent = sfx.duration ? \`\${sfx.duration.toFixed(1)}s\` : '';
        // Preview the local file via the existing /sfx/<filename> static route.
        const previewBtn = li.querySelector('.preview');
        previewBtn.addEventListener('click', () => {
          if (sfx.filename) playPreview(\`/sfx/\${encodeURIComponent(sfx.filename)}\`);
        });
        li.querySelector('.add').addEventListener('click', () => {
          // Ensure the scheduler knows about this SFX so it can fire during playback.
          sfxRegistry.set(String(sfx.id), sfx);
          addSfxToTimeline(sfx, modalAtSeconds);
          closeModal();
          status.textContent = \`Added "\${sfx.name || sfx.id}" at \${fmtTime(modalAtSeconds)} (unsaved — click Save).\`;
          status.className = 'status';
        });
        libResults.appendChild(li);
      }
    } catch (err) {
      libStatus.textContent = \`Library load failed: \${err.message}\`;
      libStatus.className = 'search-status err';
    }
  }

  // Append a new SFX block to the SFX track lane without a full page
  // reload. Mirrors the server-side renderTimelineHtml SFX block layout
  // (the lane y/h is read from the existing lane bg rect).
  // Greedy: find the lowest layer index whose existing SFX don't overlap
  // the [start, end] window of the new SFX. Returns 0..7. Saturates at 7
  // (stacking more than 8 layers is already extreme).
  function pickLayerForNewSfx(start, end) {
    const windowsByLayer = new Map();
    for (const s of state.sfx) {
      const w = (sfxRegistry.get(String(s.sfxId))?.duration) || 1.0;
      const layer = s.layer || 0;
      if (!windowsByLayer.has(layer)) windowsByLayer.set(layer, []);
      windowsByLayer.get(layer).push([s.atSeconds, s.atSeconds + w]);
    }
    for (let layer = 0; layer <= 7; layer++) {
      const list = windowsByLayer.get(layer) || [];
      const collides = list.some(([s, e]) => !(end <= s || start >= e));
      if (!collides) return layer;
    }
    return 7;
  }

  function addSfxToTimeline(sfxRecord, atSeconds) {
    const newId = \`sfx-\${state.sfx.length}-\${Date.now().toString(36)}\`;
    // Same clamp the saved-state renderer uses (0.3 – 30s). Old code
    // capped at 8s which was wrong now that Medium/Long Freesound bucket
    // search can import 30s+ ambience beds.
    const dur = Math.max(0.3, Math.min(30, Number(sfxRecord.duration) || 1.0));
    const layer = pickLayerForNewSfx(atSeconds, atSeconds + dur);
    state.sfx.push({
      id: newId,
      sfxId: sfxRecord.id,
      atSeconds: atSeconds,
      volumeDb: 0,
      layer,
      idx: state.sfx.length,
    });
    const lane = svg.querySelector('.lane[data-track="sfx"]');
    if (lane) {
      const y = +lane.getAttribute('data-y');
      const x = timeToSvgX(atSeconds);
      const w = Math.max(2, timeToSvgX(atSeconds + dur) - x);
      // Place at correct layer sub-row inside the lane. We don't resize
      // the lane bg here — if the layer count grows, the next page reload
      // will pick it up server-side. Clamping to layer 7 means we never
      // exceed the planned-max 8 layers.
      const blockY = y + SFX_LAYER_TOP_PAD + layer * SFX_LAYER_STEP;
      const blockH = SFX_LAYER_STEP - 4;
      const NS = 'http://www.w3.org/2000/svg';
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('class', 'evt editable evt-drag');
      g.setAttribute('data-evt-id', newId);
      g.setAttribute('data-track', 'sfx');
      g.setAttribute('data-start', atSeconds);
      g.setAttribute('data-end', atSeconds + dur);
      g.setAttribute('data-layer', layer);
      g.setAttribute('tabindex', '0');
      g.setAttribute('role', 'button');
      const rect = document.createElementNS(NS, 'rect');
      rect.setAttribute('x', x);
      rect.setAttribute('y', blockY);
      rect.setAttribute('width', w);
      rect.setAttribute('height', blockH);
      rect.setAttribute('fill', '#ef4444');
      rect.setAttribute('fill-opacity', '0.85');
      rect.setAttribute('stroke', '#ef4444');
      rect.setAttribute('stroke-width', '1');
      rect.setAttribute('rx', '3');
      const title = document.createElementNS(NS, 'title');
      title.textContent = \`\${sfxRecord.name || sfxRecord.id}\nstart=\${fmtTime(atSeconds)}\nlayer \${layer}\`;
      rect.appendChild(title);
      g.appendChild(rect);
      if (w > 30) {
        const txt = document.createElementNS(NS, 'text');
        txt.setAttribute('x', x + 6);
        txt.setAttribute('y', blockY + blockH / 2 + 1);
        txt.setAttribute('dominant-baseline', 'middle');
        txt.setAttribute('fill', '#0b1220');
        txt.setAttribute('font-size', '11');
        txt.setAttribute('font-weight', '600');
        txt.setAttribute('font-family', 'ui-sans-serif, system-ui');
        txt.textContent = (sfxRecord.name || newId).slice(0, Math.floor(w / 6));
        g.appendChild(txt);
      }
      lane.parentNode.appendChild(g);
    }
    markDirty();
  }

  // ───────────── save (PATCH workflow) ─────────────
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    status.textContent = 'Saving…';
    status.className = 'status';
    try {
      const patch = {
        soundEffects: state.sfx.map(s => ({
          sfxId: s.sfxId,
          atSeconds: s.atSeconds,
          volumeDb: s.volumeDb,
          layer: s.layer || 0,
        })),
        visualEffects: state.visuals.map(v => {
          const base = {
            id: v.id,
            type: v.type || 'text',
            atSeconds: v.atSeconds,
            durationSec: v.durationSec,
            layer: v.layer || 0,
          };
          if (v.type === 'lightEffect') {
            return {
              ...base,
              targetSceneIdx: v.targetSceneIdx,
              maskRect: v.maskRect,
              maskPolygon: v.maskPolygon || [],
              maskImagePath: v.maskImagePath || '',
              feather: v.feather,
              brightness: v.brightness,
              saturation: v.saturation,
              warmth: v.warmth,
              spill: v.spill,
              pattern: v.pattern,
              intensity: v.intensity,
              speed: v.speed ?? 1,
              glowImagePath: v.glowImagePath,
            };
          }
          if (v.type === 'vignette') {
            return { ...base, pattern: v.pattern, intensity: v.intensity, speed: v.speed ?? 1, radius: v.radius, darkness: v.darkness };
          }
          if (v.type === 'colorFlash') {
            return { ...base, pattern: v.pattern, intensity: v.intensity, speed: v.speed ?? 1, color: v.color };
          }
          if (v.type === 'screenShake') {
            return { ...base, pattern: v.pattern, intensity: v.intensity, speed: v.speed ?? 1, magnitude: v.magnitude, frequency: v.frequency };
          }
          if (v.type === 'rain' || v.type === 'snow' || v.type === 'fog') {
            // Atmospherics' speed field controls particle motion (its own
            // dedicated slider) — independent of the general pattern-speed
            // field added for other effects. Keep using the atmospherics
            // value here verbatim.
            return { ...base, pattern: v.pattern, intensity: v.intensity, density: v.density, speed: v.speed, color: v.color, assetPath: v.assetPath || '' };
          }
          if (v.type === 'colorTint') {
            return { ...base, pattern: v.pattern, intensity: v.intensity, speed: v.speed ?? 1, targetSceneIdx: v.targetSceneIdx, maskRect: v.maskRect, maskImagePath: v.maskImagePath || '', feather: v.feather, hue: v.hue, satBoost: v.satBoost, tintImagePath: v.tintImagePath };
          }
          if (v.type === 'selectiveDesaturate') {
            return { ...base, pattern: v.pattern, intensity: v.intensity, speed: v.speed ?? 1, targetSceneIdx: v.targetSceneIdx, maskRect: v.maskRect, maskImagePath: v.maskImagePath || '', feather: v.feather, amount: v.amount, desatImagePath: v.desatImagePath };
          }
          if (v.type === 'frei0r') {
            return { ...base, pattern: v.pattern, intensity: v.intensity, speed: v.speed ?? 1, plugin: v.plugin, params: v.params || {} };
          }
          return {
            ...base,
            text: v.text,
            fontSize: v.fontSize,
            xPct: v.xPct,
            yPct: v.yPct,
            color: v.color,
            fontWeight: v.fontWeight,
            bg: !!v.bg,
          };
        }),
      };
      // Music curve goes nested under backgroundMusic; only patch if we
      // have curve edits to send. Re-construct as { t, db } points.
      if (state.curve.length) {
        patch.backgroundMusic = {
          // Server merges with existing backgroundMusic when other fields
          // are absent — see handlers below.
          curve: state.curve.map(p => ({ t: p.t, db: p.db })),
        };
      }
      const r = await fetch(\`/api/workflows/${log.workflowId}\`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!r.ok) throw new Error(\`HTTP \${r.status}: \${await r.text()}\`);
      state.dirty = false;
      status.textContent = 'Saved. Click "Apply SFX" to re-mix without re-compiling, or trigger a full recompile from the UI.';
      status.className = 'status ok';
    } catch (err) {
      status.textContent = \`Save failed: \${err.message}\`;
      status.className = 'status err';
      saveBtn.disabled = false;
    }
  });

  // ───────────── Auto-save every 5 minutes ─────────────
  // Cheapest possible wiring: poll state.dirty on an interval, click
  // the existing save button when there's something to save. Reuses
  // all the validation/PATCH logic above without a refactor. We skip
  // ticks while the tab is hidden (Page Visibility API) so a backgrounded
  // tab doesn't burn server PATCHes for no good reason.
  setInterval(() => {
    if (document.visibilityState !== 'visible') return;
    if (!state.dirty) return;
    if (saveBtn.disabled) return; // a save is already in flight
    const now = new Date();
    const stamp = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    saveBtn.click();
    // The click handler overwrites status on success; we briefly stamp
    // "auto-saved" alongside so the user can see it's running. Done
    // after a tick so we don't clobber the in-flight "Saving…" message.
    setTimeout(() => {
      if (!state.dirty && status.classList.contains('ok')) {
        status.textContent = 'Auto-saved at ' + stamp + '.';
      }
    }, 2000);
  }, 5 * 60 * 1000);

  applyBtn.addEventListener('click', async () => {
    if (state.dirty) {
      if (!confirm('You have unsaved changes. Apply will re-mix the saved sfx list (not your unsaved edits). Continue?')) return;
    }
    applyBtn.disabled = true;
    status.textContent = 'Applying SFX…';
    status.className = 'status';
    try {
      const r = await fetch(\`/api/workflows/${log.workflowId}/apply-sfx\`, { method: 'POST' });
      if (!r.ok) throw new Error(\`HTTP \${r.status}: \${await r.text()}\`);
      status.textContent = 'SFX re-mixed. Reload to see the updated video.';
      status.className = 'status ok';
    } catch (err) {
      status.textContent = \`Apply failed: \${err.message}\`;
      status.className = 'status err';
    } finally {
      applyBtn.disabled = false;
    }
  });

  // ───────────── Compile with effects ─────────────
  // Triggers the FULL recompile (compileStoryFinal) so all visual
  // effects -- light flickers, color tints, vignettes, frei0r, etc.
  // -- get baked into the final mp4. This is the button to press
  // when you're done polishing and ready to upload. Same endpoint
  // the Compile stage's "Re-compile now" button uses, just exposed
  // here so you don't have to navigate away. Takes minutes (live
  // progress is reported on the Compile stage's progress bar; the
  // status here just confirms the kickoff).
  // ───────────── Preview with effects (fast 720p) ─────────────
  // Renders <id>-preview.mp4 with ALL polish effects on. Background job;
  // we poll workflow.progress and pop a modal with the preview video
  // when it's ready. Separate file from the production compile, so
  // running this never touches the upload-ready mp4.
  const previewEffectsBtn = document.getElementById('preview-effects-btn');
  const previewProgressPanel = document.getElementById('preview-progress');
  const previewProgressText = document.getElementById('preview-progress-text');
  const previewProgressPct = document.getElementById('preview-progress-pct');
  const previewProgressFill = document.getElementById('preview-progress-fill');
  const previewSceneDots = document.getElementById('preview-scene-dots');

  // Update progress panel: bar fill, label, percent, per-scene dots.
  // The per-scene "N / M rendered" message from the server is parsed
  // so we can mark dots as done. Active dot blinks during the
  // "rendering N scenes" stage.
  function updatePreviewProgress(label, percent, totalScenes) {
    if (!previewProgressPanel) return;
    previewProgressPanel.style.display = '';
    previewProgressText.textContent = label || '';
    const pct = Math.max(0, Math.min(100, percent || 0));
    previewProgressPct.textContent = pct + '%';
    previewProgressFill.style.width = pct + '%';
    // Build the dots row if we know the scene count and it differs.
    if (totalScenes && previewSceneDots.childElementCount !== totalScenes) {
      previewSceneDots.innerHTML = '';
      for (let i = 0; i < totalScenes; i++) {
        const d = document.createElement('div');
        d.className = 'dot';
        previewSceneDots.appendChild(d);
      }
    }
    // Parse "Preview: scene N / M rendered" to update dot states.
    const m = (label || '').match(/scene\\s+(\\d+)\\s*\\/\\s*(\\d+)/i);
    if (m) {
      const done = parseInt(m[1], 10);
      const total = parseInt(m[2], 10);
      if (previewSceneDots.childElementCount !== total) {
        previewSceneDots.innerHTML = '';
        for (let i = 0; i < total; i++) {
          const d = document.createElement('div');
          d.className = 'dot';
          previewSceneDots.appendChild(d);
        }
      }
      [...previewSceneDots.children].forEach((dot, i) => {
        dot.classList.toggle('done', i < done);
        dot.classList.toggle('active', i === done);
      });
    }
  }
  function hidePreviewProgress() {
    if (previewProgressPanel) previewProgressPanel.style.display = 'none';
  }

  if (previewEffectsBtn) {
    previewEffectsBtn.addEventListener('click', async () => {
      if (state.dirty) {
        if (!confirm('You have unsaved changes -- save them first so they show up in the preview?')) return;
        saveBtn.click();
        return;
      }
      // Read the "first scene only" toggle. When checked, the server
      // slices clipsWithPaths to [0] and filters visualEffects to those
      // whose window overlaps scene 0 -- 10x faster, perfect for tweak-
      // and-iterate loops.
      const firstSceneToggle = document.getElementById('preview-first-scene-toggle');
      const firstSceneOnly = !!(firstSceneToggle && firstSceneToggle.checked);
      previewEffectsBtn.disabled = true;
      status.textContent = firstSceneOnly
        ? 'Starting preview render (first scene only)…'
        : 'Starting preview render…';
      status.className = 'status';
      updatePreviewProgress(status.textContent, 0);
      try {
        const r = await fetch(\`/api/workflows/${log.workflowId}/preview\`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(firstSceneOnly ? { sceneLimit: 1 } : {}),
        });
        if (!r.ok) throw new Error(\`HTTP \${r.status}: \${await r.text()}\`);
        status.textContent = firstSceneOnly
          ? 'Preview rendering scene 1 only…'
          : 'Preview rendering at 480p with all effects…';
        status.className = 'status ok';
        const t0 = Date.now();
        const poll = async () => {
          try {
            const wr = await fetch(\`/api/workflows/${log.workflowId}\`);
            if (!wr.ok) throw new Error('HTTP ' + wr.status);
            const w = await wr.json();
            if (w.progress && w.progress.label) {
              updatePreviewProgress(w.progress.label, w.progress.percent);
            }
            const labelLower = (w.progress && w.progress.label || '').toLowerCase();
            const failed = labelLower.startsWith('preview failed');
            const done = labelLower === 'preview ready' || (w.progress && w.progress.percent >= 100 && labelLower.includes('ready'));
            if (failed) {
              status.textContent = w.progress.label;
              status.className = 'status err';
              hidePreviewProgress();
              previewEffectsBtn.disabled = false;
              return;
            }
            if (done) {
              const ur = await fetch(\`/api/workflows/${log.workflowId}/preview/url\`);
              if (!ur.ok) throw new Error('preview URL not ready');
              const { url } = await ur.json();
              showPreviewModal(url);
              status.textContent = 'Preview ready -- opened in modal. Production mp4 unchanged.';
              status.className = 'status ok';
              // Brief delay so user sees 100% before the bar fades out.
              setTimeout(hidePreviewProgress, 1500);
              previewEffectsBtn.disabled = false;
              return;
            }
            // No client-side timeout -- the server's preview lock prevents
            // runaway double-runs and the first-time cache build can
            // legitimately take many minutes on slow hardware. The user
            // can refresh the page if they want to bail out.
            setTimeout(poll, 1000);
          } catch (err) {
            status.textContent = 'Preview poll error: ' + err.message;
            status.className = 'status err';
            hidePreviewProgress();
            previewEffectsBtn.disabled = false;
          }
        };
        setTimeout(poll, 800);
      } catch (err) {
        status.textContent = \`Preview failed to start: \${err.message}\`;
        status.className = 'status err';
        hidePreviewProgress();
        previewEffectsBtn.disabled = false;
      }
    });
  }

  // Pop a modal with the preview video. Simple inline DOM rather than a
  // ───────────── Live-record preview (MediaRecorder) ─────────────
  // Plays the video at 1x realtime and records what the BROWSER paints:
  // video frame + light overlays + simple-fx overlays + text overlays,
  // plus audio (video element's narration+music track). MediaRecorder
  // produces a WebM blob we POST to the server, which saves it next to
  // the production mp4 and surfaces it via the existing preview modal.
  //
  // Wall time = video duration (browser can't play faster than 1x while
  // recording faithfully). Trade-off: no ffmpeg filter work at all.
  // This is the right tool when the live polishing player already shows
  // what you want -- you're literally recording the screen.
  //
  // Audio limitations: we capture video.captureStream() which includes
  // the muxed narration + music from the compiled mp4. SFX played by
  // the live SFX scheduler (separate <audio> elements) are NOT yet
  // mixed in here -- v2.
  const recordPreviewBtn = document.getElementById('record-preview-btn');
  if (recordPreviewBtn) {
    recordPreviewBtn.addEventListener('click', async () => {
      const player = document.getElementById('player');
      if (!player) {
        status.textContent = 'No video player on the page to record.';
        status.className = 'status err';
        return;
      }
      if (!window.MediaRecorder || !player.captureStream) {
        status.textContent = 'Your browser does not support MediaRecorder + captureStream.';
        status.className = 'status err';
        return;
      }
      // Honour the existing "First scene only" toggle. When checked,
      // we cut the recording at the end of scene 1 so the user can
      // iterate without paying the full video duration each time.
      const firstSceneToggleEl = document.getElementById('preview-first-scene-toggle');
      const firstSceneOnly = !!(firstSceneToggleEl && firstSceneToggleEl.checked);
      // Full-quality toggle: bumps MediaRecorder bitrates + tells the
      // server-side convert to use CRF 20 instead of 24.
      const fullQualityToggleEl = document.getElementById('preview-full-quality-toggle');
      const fullQuality = !!(fullQualityToggleEl && fullQualityToggleEl.checked);
      const fullDur = isFinite(player.duration) ? player.duration : 0;
      // Scene 1's end = the second entry in SCENE_BOUNDARIES (the first
      // is t=0). Fall back to full duration if we don't have boundaries.
      const scene1End = firstSceneOnly && SCENE_BOUNDARIES.length >= 2
        ? SCENE_BOUNDARIES[1]
        : fullDur;
      const stopAt = firstSceneOnly ? scene1End : fullDur;
      const mins = Math.floor(stopAt / 60);
      const secs = Math.round(stopAt % 60);
      const durStr = mins > 0 ? \`\${mins}m \${secs}s\` : \`\${secs}s\`;
      if (!confirm(
        (firstSceneOnly ? 'Record live preview (scene 1 only)?\\n\\n' : 'Record live preview?\\n\\n') +
        'The video will play from the start at 1× realtime (' + durStr + ').\\n' +
        'Keep this tab focused -- background tabs throttle.\\n' +
        'Light + vignette overlays + SFX + atmospherics will be captured.'
      )) return;
      recordPreviewBtn.disabled = true;
      status.textContent = 'Setting up recording…';
      status.className = 'status';
      updatePreviewProgress('Setting up MediaRecorder…', 0);

      // Hoisted so the catch handler can clean it up if setup throws
      // after the interval has been started.
      let audioScanTimer = null;
      try {
        // Canvas always at 1440p ("2K"). Width preserves the source's
        // aspect ratio (rounded to even for h264 compatibility). If the
        // source mp4 is below 1440p the canvas upscales; above 1440p it
        // downscales. Single fixed resolution keeps the recording UX
        // simple — for true 4K detail recompile with STORY_LONG_FORM_RES=4k.
        const srcW = player.videoWidth || 1280;
        const srcH = player.videoHeight || 720;
        const srcAspect = srcW / srcH;
        const H = 1440;
        const W = Math.round(1440 * srcAspect / 2) * 2;
        const canvas = document.createElement('canvas');
        canvas.width = W; canvas.height = H;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';

        // ── Audio: mix video + SFX scheduler + atmospheric loops ──
        //
        // Two-source strategy:
        //
        //   <video> player ──captureStream()──> audio track ─┐
        //                                                    ├─> recorder
        //   <audio> sfx-N    ─┐                              │
        //   <atm-video> rain  ├─Web Audio─> MediaStreamDest ─┘
        //   ...               ┘                ↓
        //                                   audioCtx.destination ─> speakers
        //
        // Why split it:
        //   • createMediaElementSource() permanently binds an element to
        //     the AudioContext that wrapped it. The previous version created
        //     a fresh AudioContext per recording and wrapped the player —
        //     so the second click silently failed (InvalidStateError swallowed
        //     by the catch) and the recording came out silent. captureStream()
        //     pulls audio off the player without touching its routing, so the
        //     user keeps hearing it normally AND the recorder gets a live
        //     audio track every time.
        //   • SFX/atmospheric elements are spawned fresh per scheduler tick
        //     so they don't hit the re-wrap problem; Web Audio is still the
        //     right tool there because we need to mix many of them.
        //
        // We surface (not swallow) any wrap error so future regressions show
        // up in the console instead of silent-recording mystery.
        const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        const audioDest = audioCtx.createMediaStreamDestination();
        const wrapped = new WeakSet();
        function wireMediaElement(el) {
          if (!el || el === player || wrapped.has(el)) return;
          try {
            const src = audioCtx.createMediaElementSource(el);
            src.connect(audioDest);
            src.connect(audioCtx.destination);
            wrapped.add(el);
          } catch (err) {
            console.warn('[record] could not wire audio for', el, err && err.message);
            wrapped.add(el); // don't retry every 250 ms
          }
        }
        // Pull the player's audio via captureStream — never touch its
        // Web Audio routing. Wire everything else (SFX, atmospherics) via
        // MediaElementAudioSource into the same destination.
        let playerAudioTracks = [];
        try {
          const ps = player.captureStream ? player.captureStream() : null;
          if (ps) playerAudioTracks = ps.getAudioTracks();
        } catch (err) {
          console.warn('[record] player.captureStream() failed:', err.message);
        }
        document.querySelectorAll('audio, video').forEach((el) => wireMediaElement(el));
        // SFX scheduler creates <audio> elements lazily as SFX trigger
        // during playback. Re-scan every 250 ms while recording so we
        // catch them just before they actually emit sound.
        audioScanTimer = setInterval(() => {
          document.querySelectorAll('audio, video').forEach((el) => wireMediaElement(el));
        }, 250);

        // Canvas video stream at 30 fps (matches typical playback rate).
        const canvasStream = canvas.captureStream(30);

        const combined = new MediaStream([
          ...canvasStream.getVideoTracks(),
          ...playerAudioTracks,
          ...audioDest.stream.getAudioTracks(),
        ]);

        // Codec preference: VP9 + Opus where supported (Chrome / Edge),
        // fall back to VP8 + Opus (Safari may want a different mime).
        let mimeType = 'video/webm;codecs=vp9,opus';
        if (!MediaRecorder.isTypeSupported(mimeType)) {
          mimeType = 'video/webm;codecs=vp8,opus';
        }
        if (!MediaRecorder.isTypeSupported(mimeType)) {
          mimeType = 'video/webm';
        }
        // Bitrates: draft 4 Mbps / 160 kbps, full quality 12 Mbps / 320
        // kbps. Full mode produces a much larger WebM (and a heavier
        // re-encode pass) but the final mp4 looks nearly identical to
        // the source compiled video, which is what "full quality"
        // means for this workflow.
        // Bitrate tuned for 1440p: 12 Mbps "full" / 4 Mbps "draft" both
        // sit at or above YouTube's recommended floors for 2K H.264.
        const recorder = new MediaRecorder(combined, {
          mimeType,
          videoBitsPerSecond: fullQuality ? 12_000_000 : 4_000_000,
          audioBitsPerSecond: fullQuality ? 320_000 : 160_000,
        });
        const chunks = [];
        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) chunks.push(e.data);
        };
        const stopPromise = new Promise((resolve, reject) => {
          recorder.onstop = () => resolve();
          recorder.onerror = (e) => reject(new Error('MediaRecorder error: ' + (e.error?.message || 'unknown')));
        });

        // Chrome's autoplay policy keeps AudioContext suspended until
        // a user gesture. We're in a click handler so resume() works.
        if (audioCtx.state === 'suspended') {
          try { await audioCtx.resume(); } catch {}
        }

        // Reset and start playback.
        player.currentTime = 0;
        await new Promise((r) => {
          const onSeeked = () => { player.removeEventListener('seeked', onSeeked); r(); };
          player.addEventListener('seeked', onSeeked);
        });
        recorder.start(1000); // emit chunks every 1s for memory safety
        const t0 = Date.now();
        let rafId = null;

        // Draw loop: copy video + overlays to canvas. Sync to the
        // existing schedulers by reading their DOM state each frame
        // -- they already update opacity / transform per playback tick.
        function draw() {
          // Read the screen-shake transform applied to the video element
          // (simpleFxScheduler writes "translate(Xpx, Ypx)" each tick).
          // Apply the same offset to the canvas's drawImage so the shake
          // ends up in the recording. Black bars on the edges where the
          // video was translated out of view -- matches what the user
          // sees on screen.
          let shakeX = 0, shakeY = 0;
          const tr = player.style.transform || '';
          const m = tr.match(/translate\\(\\s*(-?\\d+(?:\\.\\d+)?)px\\s*,\\s*(-?\\d+(?:\\.\\d+)?)px/);
          if (m) {
            // CSS transform is in display px; player video is at video px.
            // Scale by the natural-to-displayed ratio so the offset
            // matches what the user perceives.
            const rect = player.getBoundingClientRect();
            const scaleX = rect.width > 0 ? W / rect.width : 1;
            const scaleY = rect.height > 0 ? H / rect.height : 1;
            shakeX = parseFloat(m[1]) * scaleX;
            shakeY = parseFloat(m[2]) * scaleY;
          }
          // Clear to black so untouched edges from the shake show as
          // letterbox instead of garbage from the previous frame.
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, W, H);
          ctx.drawImage(player, shakeX, shakeY, W, H);

          // Light overlays: <img class="light-overlay-glow"> children,
          // each with style.opacity reflecting the current pattern.
          // mix-blend-mode is 'screen' on the page — Canvas2D supports
          // 'screen' directly as a globalCompositeOperation. We previously
          // used 'lighter' (additive) which is NOT the same: additive
          // clamps the sum at 255, blowing bright highlights to pure white;
          // screen mathematically rolls off and preserves color tint.
          // The recording was visibly hotter than the live preview as a
          // result. 'screen' matches the DOM blend exactly.
          const lightImgs = document.querySelectorAll('.light-overlay-glow');
          lightImgs.forEach((img) => {
            const op = parseFloat(img.style.opacity || '0');
            if (op > 0.01 && img.complete && img.naturalWidth > 0) {
              ctx.save();
              ctx.globalCompositeOperation = 'screen';
              ctx.globalAlpha = Math.min(1, op);
              ctx.drawImage(img, 0, 0, W, H);
              ctx.restore();
            }
          });

          // Simple-fx overlays: vignette gradient div, color flash div,
          // tint overlay div, AND atmospheric <video> loops (rain/snow/
          // fog). Each is checked individually because the rendering
          // strategy differs by content type.
          const simpleFxNodes = document.querySelectorAll('.simplefx-overlay');
          simpleFxNodes.forEach((node) => {
            const cs = getComputedStyle(node);
            const op = parseFloat(cs.opacity || '0');
            if (op < 0.01) return;
            ctx.save();
            ctx.globalAlpha = Math.min(1, op);
            // Atmospheric loop: <video> child playing rain/snow/fog
            // footage with mix-blend-mode: screen on the page. Canvas2D's
            // 'screen' composite mirrors that exactly; 'lighter' (additive)
            // would blow particle highlights to white.
            const atmVideo = node.querySelector('video');
            if (atmVideo && atmVideo.readyState >= 2 && !atmVideo.paused) {
              ctx.globalCompositeOperation = 'screen';
              ctx.drawImage(atmVideo, 0, 0, W, H);
              ctx.restore();
              return;
            }
            const bg = cs.background || '';
            if (bg.includes('radial-gradient')) {
              // Vignette: dark radial gradient around edges.
              const grad = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.25, W / 2, H / 2, Math.max(W, H) * 0.7);
              grad.addColorStop(0, 'rgba(0,0,0,0)');
              grad.addColorStop(1, 'rgba(0,0,0,0.85)');
              ctx.fillStyle = grad;
              ctx.fillRect(0, 0, W, H);
            } else {
              // Color flash / tint: parse first rgb / hex from the bg
              // string and draw a flat overlay.
              const m = bg.match(/rgba?\\(([^)]+)\\)|#[0-9a-fA-F]{6}/);
              if (m) {
                ctx.fillStyle = m[0];
                ctx.fillRect(0, 0, W, H);
              }
            }
            ctx.restore();
          });

          // Text overlays: any .vfx-overlay-text child.
          //
          // fontSize from computed style is in DISPLAY pixels — what the
          // browser is actually painting. The canvas is at recording
          // resolution (e.g. 3840px wide) while the player on screen
          // may be much smaller (e.g. 800px). Painting display-pixel text
          // onto a 4K canvas would make the text look tiny in the
          // recording. Scale by canvas-width / display-width so a "32px"
          // overlay on a 800px player renders at the visually-equivalent
          // ~154px on a 3840px canvas.
          const playerRect = player.getBoundingClientRect();
          const fontScale = playerRect.width > 0 ? W / playerRect.width : 1;
          const textNodes = document.querySelectorAll('.vfx-overlay-text');
          textNodes.forEach((node) => {
            const cs = getComputedStyle(node);
            const text = node.textContent || '';
            if (!text.trim()) return;
            const displayFontSize = parseInt(cs.fontSize, 10) || 48;
            const fontSize = Math.round(displayFontSize * fontScale);
            const fontWeight = cs.fontWeight || 'normal';
            const color = cs.color || '#fff';
            ctx.save();
            ctx.font = \`\${fontWeight} \${fontSize}px ui-sans-serif, system-ui\`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillStyle = color;
            ctx.strokeStyle = 'rgba(0,0,0,0.9)';
            ctx.lineWidth = Math.max(2, Math.round(4 * fontScale));
            const left = parseFloat(node.style.left || '50%') / 100;
            const top = parseFloat(node.style.top || '75%') / 100;
            const x = W * left;
            const y = H * top;
            ctx.strokeText(text, x, y);
            ctx.fillText(text, x, y);
            ctx.restore();
          });

          // Stop conditions: video ended naturally OR we've passed the
          // first-scene cutoff (when that toggle is on). Either way we
          // pause the player, fire recorder.stop(), and the stopPromise
          // below resolves.
          const reachedCutoff = player.currentTime >= stopAt - 0.05;
          if (player.ended || reachedCutoff) {
            try { player.pause(); } catch {}
            recorder.stop();
            return;
          }
          if (!player.paused) {
            // Surface progress.
            if (stopAt > 0) {
              const pct = Math.min(99, Math.round((player.currentTime / stopAt) * 99));
              const labelPrefix = firstSceneOnly ? 'Recording scene 1' : 'Recording';
              updatePreviewProgress(labelPrefix + ' · ' + Math.round(player.currentTime) + 's / ' + Math.round(stopAt) + 's', pct);
            }
            rafId = requestAnimationFrame(draw);
          } else {
            // Paused (user paused?). Keep drawing static frame.
            rafId = requestAnimationFrame(draw);
          }
        }

        await player.play();
        draw();

        await stopPromise;
        if (rafId) cancelAnimationFrame(rafId);
        clearInterval(audioScanTimer);

        updatePreviewProgress('Uploading + converting to mp4…', 99);
        const blob = new Blob(chunks, { type: mimeType });
        const fd = new FormData();
        fd.append('file', blob, 'preview-recorded.webm');
        // Carry the quality flag as a multipart field; the server reads
        // it to decide the CRF for the WebM → mp4 conversion.
        fd.append('quality', fullQuality ? 'full' : 'draft');
        const ur = await fetch(\`/api/workflows/${log.workflowId}/preview/record\`, {
          method: 'POST',
          body: fd,
        });
        if (!ur.ok) throw new Error('Upload failed: HTTP ' + ur.status);
        const j = await ur.json();
        showPreviewModal(j.url);
        status.textContent = \`Recorded in \${Math.round((Date.now() - t0) / 1000)}s · saved as \${j.url.split('/').pop().split('?')[0]}\`;
        status.className = 'status ok';
        updatePreviewProgress('Preview ready', 100);
        setTimeout(hidePreviewProgress, 1500);
      } catch (err) {
        status.textContent = 'Record failed: ' + err.message;
        status.className = 'status err';
        hidePreviewProgress();
      } finally {
        if (audioScanTimer) clearInterval(audioScanTimer);
        recordPreviewBtn.disabled = false;
      }
    });
  }

  // dedicated modal element so we don't bloat the page for users who
  // never click Preview.
  function showPreviewModal(url) {
    let m = document.getElementById('preview-modal');
    if (!m) {
      m = document.createElement('div');
      m.id = 'preview-modal';
      m.className = 'modal';
      m.innerHTML =
        '<div class="modal-card" style="max-width:900px">' +
          '<header>' +
            '<b>Preview</b>' +
            '<span class="hint">If this is the final version, click "Use as upload target" to make it the file the Upload stage publishes.</span>' +
            '<button id="preview-modal-close" class="close" aria-label="Close">×</button>' +
          '</header>' +
          '<video id="preview-modal-video" controls autoplay style="width:100%;background:#000;border-radius:6px"></video>' +
          '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:10px">' +
            '<button id="preview-modal-promote" class="btn primary">⬆ Use as upload target</button>' +
            '<a id="preview-modal-download" class="btn" download style="text-decoration:none;display:inline-flex;align-items:center;padding:8px 14px">⬇ Download mp4</a>' +
          '</div>' +
          '<div id="preview-modal-promote-status" style="font-size:11px;color:#94a3b8;margin-top:6px;min-height:14px"></div>' +
        '</div>';
      document.body.appendChild(m);
      m.querySelector('#preview-modal-close').addEventListener('click', () => m.classList.add('hidden'));
      const promoteBtn = m.querySelector('#preview-modal-promote');
      const promoteStatus = m.querySelector('#preview-modal-promote-status');
      promoteBtn.addEventListener('click', async () => {
        promoteBtn.disabled = true;
        promoteStatus.textContent = 'Setting as upload target…';
        promoteStatus.style.color = '#94a3b8';
        try {
          const r = await fetch(\`/api/workflows/${log.workflowId}/preview/promote-to-output\`, { method: 'POST' });
          if (!r.ok) throw new Error('HTTP ' + r.status + ': ' + await r.text());
          promoteStatus.textContent = '✓ Set as upload target. Open the Upload stage to publish it.';
          promoteStatus.style.color = '#4ade80';
        } catch (err) {
          promoteStatus.textContent = 'Promote failed: ' + err.message;
          promoteStatus.style.color = '#f87171';
          promoteBtn.disabled = false;
        }
      });
      m.addEventListener('click', (e) => { if (e.target === m) m.classList.add('hidden'); });
    }
    m.querySelector('#preview-modal-video').src = url;
    const dl = m.querySelector('#preview-modal-download');
    if (dl) dl.href = url;
    // Reset promote button + status for this open.
    const promoteBtn = m.querySelector('#preview-modal-promote');
    const promoteStatus = m.querySelector('#preview-modal-promote-status');
    if (promoteBtn) promoteBtn.disabled = false;
    if (promoteStatus) promoteStatus.textContent = '';
    m.classList.remove('hidden');
  }

  const compileEffectsBtn = document.getElementById('compile-effects-btn');
  if (compileEffectsBtn) {
    compileEffectsBtn.addEventListener('click', async () => {
      if (state.dirty) {
        if (!confirm('You have unsaved changes that need to be saved before compiling. Save them first?')) return;
        // Trigger save by clicking the save button; bail and let the user
        // re-click Compile after save completes.
        saveBtn.click();
        return;
      }
      if (!confirm('Compile a new final mp4 with ALL visual effects + SFX + music baked in?\\n\\nTakes a few minutes. Watch the Compile stage for live progress.')) return;
      compileEffectsBtn.disabled = true;
      status.textContent = 'Kicking off full compile (visual effects baked in)…';
      status.className = 'status';
      try {
        const r = await fetch(\`/api/workflows/${log.workflowId}/rerender\`, { method: 'POST' });
        if (!r.ok) throw new Error(\`HTTP \${r.status}: \${await r.text()}\`);
        status.textContent = 'Compile started. Open the Compile stage to watch progress, then come back when it finishes to see the burned-in effects.';
        status.className = 'status ok';
      } catch (err) {
        status.textContent = \`Compile failed to start: \${err.message}\`;
        status.className = 'status err';
      } finally {
        compileEffectsBtn.disabled = false;
      }
    });
  }

  // ───────────── AI VFX suggest ─────────────
  // Calls /suggest-vfx, gets back a list of effects shaped like
  // visualEffects entries, PATCHes them onto the workflow, then
  // reloads the page so the new blocks render correctly via the
  // normal server-side log build (and so all the existing schedulers
  // pick them up). Reload is cheaper than trying to splice each
  // new effect into the in-memory state manually.
  const suggestVfxBtn = document.getElementById('suggest-vfx-btn');
  if (suggestVfxBtn) {
    suggestVfxBtn.addEventListener('click', async () => {
      if (state.dirty) {
        if (!confirm('You have unsaved changes — they will be discarded if you continue. Save first?')) return;
      }
      if (!confirm('Ask Gemini to suggest visual effects keyed to the narration? This adds new effects on top of any existing ones.')) return;
      suggestVfxBtn.disabled = true;
      status.textContent = 'Asking Gemini for effect ideas…';
      status.className = 'status';
      try {
        const r = await fetch(\`/api/workflows/${log.workflowId}/suggest-vfx\`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ maxEffects: 8 }),
        });
        if (!r.ok) throw new Error(\`HTTP \${r.status}: \${await r.text()}\`);
        const { effects } = await r.json();
        if (!Array.isArray(effects) || effects.length === 0) {
          status.textContent = 'Gemini returned no suggestions.';
          status.className = 'status';
          return;
        }
        // Merge with existing visualEffects and PATCH. Strip our
        // local "reason" annotations before sending — schema doesn't
        // know about them and would drop them anyway.
        const merged = [
          ...state.visuals,
          ...effects.map((e) => {
            const copy = { ...e };
            delete copy.reason;
            return copy;
          }),
        ];
        const patchRes = await fetch(\`/api/workflows/${log.workflowId}\`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ visualEffects: merged }),
        });
        if (!patchRes.ok) throw new Error(\`save failed: HTTP \${patchRes.status}\`);
        status.textContent = \`Added \${effects.length} AI-suggested effects. Reloading…\`;
        status.className = 'status ok';
        setTimeout(() => window.location.reload(), 600);
      } catch (err) {
        status.textContent = \`AI suggest failed: \${err.message}\`;
        status.className = 'status err';
        suggestVfxBtn.disabled = false;
      }
    });
  }

  // ───────────── Reveal mp4 in Finder ─────────────
  // Opens Finder with the compiled mp4 selected, so the user can drag
  // it into CapCut / DaVinci Resolve / etc to polish in a real editor.
  // Useful when the polish step's effects aren't enough or recompiles
  // are too slow for tight iteration loops.
  const revealMp4Btn = document.getElementById('reveal-mp4-btn');
  if (revealMp4Btn) {
    revealMp4Btn.addEventListener('click', async () => {
      revealMp4Btn.disabled = true;
      status.textContent = 'Opening Finder…';
      status.className = 'status';
      try {
        const r = await fetch(\`/api/workflows/${log.workflowId}/reveal-mp4\`, { method: 'POST' });
        if (!r.ok) throw new Error(\`HTTP \${r.status}: \${await r.text()}\`);
        status.textContent = 'Revealed in Finder. Drag the mp4 onto CapCut/Resolve.';
        status.className = 'status ok';
      } catch (err) {
        status.textContent = \`Reveal failed: \${err.message}\`;
        status.className = 'status err';
      } finally {
        revealMp4Btn.disabled = false;
      }
    });
  }

  // ───────────── Reset timeline ─────────────
  // Wipes SFX, visual effects, and the BGM volume curve via the
  // dedicated /reset-timeline endpoint, then reloads the page so the
  // editor reflects the cleared state. Confirms twice because this
  // is destructive and can't be undone from the UI.
  const resetTimelineBtn = document.getElementById('reset-timeline-btn');
  if (resetTimelineBtn) {
    resetTimelineBtn.addEventListener('click', async () => {
      if (!confirm('Reset the timeline? This deletes ALL sound effects, visual effects, and the BGM volume curve for this workflow. The video file itself is not touched.')) return;
      resetTimelineBtn.disabled = true;
      status.textContent = 'Resetting timeline…';
      status.className = 'status';
      try {
        const r = await fetch(\`/api/workflows/${log.workflowId}/reset-timeline\`, { method: 'POST' });
        if (!r.ok) throw new Error(\`HTTP \${r.status}: \${await r.text()}\`);
        status.textContent = 'Timeline cleared. Reloading…';
        status.className = 'status ok';
        setTimeout(() => window.location.reload(), 400);
      } catch (err) {
        status.textContent = \`Reset failed: \${err.message}\`;
        status.className = 'status err';
        resetTimelineBtn.disabled = false;
      }
    });
  }

  // ───────────── Unified Effect picker ─────────────
  // Single "+ Add Effect" button → picker grid → routes to the existing
  // SFX/Text/Light modals or to the simple-effect modal for full-frame
  // effects (vignette, colorFlash, screenShake). Picker shows at the
  // current playhead so any time the user goes "add something here" the
  // resulting effect lands at that point.
  const addEffectBtn = document.getElementById('add-effect-btn');
  const effectPickerEl = document.getElementById('effect-picker');
  const effectPickerCloseBtn = document.getElementById('effect-picker-close');
  const effectPickerTime = document.getElementById('effect-picker-time');
  function openEffectPicker() {
    const t = player ? +player.currentTime.toFixed(2) : 0;
    effectPickerTime.textContent = fmtTime(t);
    effectPickerEl.classList.remove('hidden');
  }
  function closeEffectPicker() { effectPickerEl.classList.add('hidden'); }
  addEffectBtn && addEffectBtn.addEventListener('click', openEffectPicker);
  effectPickerCloseBtn && effectPickerCloseBtn.addEventListener('click', closeEffectPicker);
  effectPickerEl && effectPickerEl.addEventListener('click', (e) => { if (e.target === effectPickerEl) closeEffectPicker(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && effectPickerEl && !effectPickerEl.classList.contains('hidden')) closeEffectPicker();
  });

  // Shared tile dispatch — used by both the legacy picker modal tiles
  // AND the new sidebar tiles. Routes the chosen effect kind to its
  // type-specific modal.
  function dispatchAddEffect(kind) {
    switch (kind) {
      case 'sfx': document.getElementById('add-sfx-btn').click(); break;
      case 'text': document.getElementById('add-vfx-btn').click(); break;
      case 'lightEffect': document.getElementById('add-light-btn').click(); break;
      case 'vignette':
      case 'colorFlash':
      case 'screenShake':
      case 'rain':
      case 'snow':
      case 'fog':
        openSimpleEffectModal(kind);
        break;
      case 'colorTint':
      case 'selectiveDesaturate':
        openLightModalForType(kind);
        break;
    }
  }
  document.querySelectorAll('.effect-tile').forEach((tile) => {
    tile.addEventListener('click', () => {
      closeEffectPicker();
      dispatchAddEffect(tile.getAttribute('data-effect'));
    });
  });
  // Sidebar tiles — same dispatch, no picker modal involved. frei0r tiles
  // carry an extra data-frei0r-id so we can look up the plugin def.
  document.querySelectorAll('.sb-tile').forEach((tile) => {
    tile.addEventListener('click', () => {
      const kind = tile.getAttribute('data-effect');
      if (kind === 'frei0r') {
        openSimpleEffectModal('frei0r', tile.getAttribute('data-frei0r-id'));
        return;
      }
      dispatchAddEffect(kind);
    });
  });

  // ───────────── Simple-effect modal (vignette / flash / shake) ─────────────
  const simpleEl = document.getElementById('simple-effect-modal');
  const simpleTitle = document.getElementById('simple-effect-title');
  const simpleTime = document.getElementById('simple-effect-time');
  const simpleStart = document.getElementById('simple-effect-start');
  const simpleDuration = document.getElementById('simple-effect-duration');
  const simplePattern = document.getElementById('simple-effect-pattern');
  const simpleIntensity = document.getElementById('simple-effect-intensity');
  const simpleIntensityRo = document.getElementById('simple-effect-intensity-ro');
  const simpleSpeed = document.getElementById('simple-effect-speed');
  const simpleSpeedRo = document.getElementById('simple-effect-speed-ro');
  const simpleExtras = document.getElementById('simple-effect-extras');
  const simpleAdd = document.getElementById('simple-effect-add');
  const simpleDelete = document.getElementById('simple-effect-delete');
  const simpleStatus = document.getElementById('simple-effect-status');
  const simpleClose = document.getElementById('simple-effect-close');
  let simpleEffectKind = null;

  simpleIntensity.addEventListener('input', () => {
    simpleIntensityRo.textContent = (+simpleIntensity.value).toFixed(2);
  });
  if (simpleSpeed) {
    simpleSpeed.addEventListener('input', () => {
      simpleSpeedRo.textContent = (+simpleSpeed.value).toFixed(1) + '×';
    });
  }

  // Shared HTML factory for the rain/snow/fog extras row.
  // - Asset selector (populated from /api/atmospherics?effectType=…)
  // - Browse Pexels button (opens the search overlay)
  // - Intensity is already covered by the parent modal's slider, so
  //   density/speed/color are kept for the procedural fallback. When
  //   an asset is chosen, density/speed are ignored at compile time
  //   (blend=screen uses the loop as-is), but the controls still set
  //   the procedural look if the user clears the asset later.
  function ATM_EXTRAS_HTML(effectType) {
    return ''
      + '<div class="vfx-row">'
      +   '<label class="vfx-label" style="flex:1;min-width:200px;">Asset (Pexels loop)'
      +     '<select id="se-atm-asset" data-effect-type="' + effectType + '">'
      +       '<option value="">— Procedural (default) —</option>'
      +     '</select>'
      +   '</label>'
      +   '<button type="button" id="se-atm-browse" class="btn">Browse Pexels…</button>'
      + '</div>'
      + '<div class="vfx-row">'
      +   '<label class="vfx-label">Density <span id="se-atm-density-ro" class="db-readout">50%</span><input id="se-atm-density" type="range" min="0" max="1" step="0.05" value="0.5"/></label>'
      +   '<label class="vfx-label">Speed <span id="se-atm-speed-ro" class="db-readout">1.0×</span><input id="se-atm-speed" type="range" min="0.2" max="3" step="0.1" value="1.0"/></label>'
      +   '<label class="vfx-label">Color<input id="se-atm-color" type="color" value="' + (effectType === 'fog' ? '#cfd8dc' : '#ffffff') + '"/></label>'
      + '</div>';
  }

  // Per-kind defaults + extra control HTML. Keeps the modal generic.
  const SIMPLE_DEFAULTS = {
    vignette: {
      title: 'Vignette breathe', duration: 3.0, pattern: 'breathe', intensity: 1.0,
      extras: '<div class="vfx-row"><label class="vfx-label">Radius <span id="se-vig-radius-ro" class="db-readout">0.55</span><input id="se-vig-radius" type="range" min="0.2" max="1.0" step="0.05" value="0.55"/></label><label class="vfx-label">Darkness <span id="se-vig-darkness-ro" class="db-readout">0.55</span><input id="se-vig-darkness" type="range" min="0" max="1" step="0.05" value="0.55"/></label></div>',
    },
    colorFlash: {
      title: 'Color flash', duration: 0.5, pattern: 'lightning', intensity: 0.7,
      extras: '<div class="vfx-row"><label class="vfx-label">Color<input id="se-flash-color" type="color" value="#ff2020"/></label></div>',
    },
    screenShake: {
      title: 'Screen shake', duration: 0.6, pattern: 'steady', intensity: 1.0,
      extras: '<div class="vfx-row"><label class="vfx-label">Magnitude <span id="se-shake-mag-ro" class="db-readout">2.5%</span><input id="se-shake-mag" type="range" min="0.005" max="0.1" step="0.005" value="0.025"/></label><label class="vfx-label">Frequency (Hz) <span id="se-shake-freq-ro" class="db-readout">18</span><input id="se-shake-freq" type="range" min="2" max="40" step="1" value="18"/></label></div>',
    },
    rain: {
      title: 'Rain', duration: 5, pattern: 'steady', intensity: 0.7,
      extras: ATM_EXTRAS_HTML('rain'),
    },
    snow: {
      title: 'Snow', duration: 5, pattern: 'steady', intensity: 0.7,
      extras: ATM_EXTRAS_HTML('snow'),
    },
    fog: {
      title: 'Fog', duration: 5, pattern: 'breathe', intensity: 0.6,
      extras: ATM_EXTRAS_HTML('fog'),
    },
  };

  // Frei0r modal state — when opening for a frei0r plugin we remember
  // which plugin def is active so the Add handler knows which params to
  // collect from the dynamically-generated sliders.
  let activeFrei0rDef = null;

  // Build the extras HTML for a frei0r plugin — one slider per declared
  // param, each in the 0..1 range, plus a "compile-only" badge when the
  // plugin has no browser preview.
  function buildFrei0rExtras(def) {
    if (!def) return '';
    const sliderRows = def.params.map((p) => {
      const inputId = 'se-fr-' + p.name;
      const roId = inputId + '-ro';
      const step = p.step || 0.01;
      const min = p.min ?? 0;
      const max = p.max ?? 1;
      const def_ = p.default ?? min;
      return ''
        + '<label class="vfx-label">' + escClient(p.label || p.name)
        +   ' <span id="' + roId + '" class="db-readout">' + (+def_).toFixed(2) + '</span>'
        +   '<input id="' + inputId + '" type="range" '
        +     'min="' + min + '" max="' + max + '" step="' + step + '" value="' + def_ + '" '
        +     'data-frei0r-param="' + escClient(p.name) + '"/>'
        + '</label>';
    }).join('');
    const sliders = def.params.length
      ? '<div class="vfx-row">' + sliderRows + '</div>'
      : '<div class="hint" style="color:#94a3b8;font-size:11px">No parameters — this effect runs at its single fixed setting.</div>';
    const previewNote = def.compileOnly
      ? '<div class="hint" style="font-size:11px;color:#fbbf24;margin-top:6px">Preview shown at compile time only — the live editor can\\'t render this filter in the browser.</div>'
      : '';
    return sliders + previewNote;
  }

  // Minimal escapeHTML for client-side string building.
  function escClient(s) {
    return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function openSimpleEffectModal(kind, frei0rId) {
    editingSimpleEffectId = null; // explicit add-mode
    simpleAdd.textContent = '+ Add to timeline';
    if (simpleDelete) simpleDelete.style.display = 'none';
    simpleEffectKind = kind;
    activeFrei0rDef = (kind === 'frei0r' && frei0rId) ? (FREI0R_BY_ID[frei0rId] || null) : null;
    const defaults = kind === 'frei0r'
      ? (activeFrei0rDef
          ? { title: 'frei0r · ' + activeFrei0rDef.name, duration: 3.0, pattern: 'steady', intensity: 1.0, extras: buildFrei0rExtras(activeFrei0rDef) }
          : { title: 'frei0r (unknown)', duration: 3.0, pattern: 'steady', intensity: 1.0, extras: '' })
      : (SIMPLE_DEFAULTS[kind] || {});
    simpleTitle.textContent = defaults.title || 'Add effect';
    const t = player ? +player.currentTime.toFixed(2) : 0;
    simpleTime.textContent = fmtTime(t);
    simpleStart.value = t.toFixed(2);
    simpleDuration.value = (defaults.duration || 3).toFixed(2);
    simplePattern.value = defaults.pattern || 'breathe';
    simpleIntensity.value = defaults.intensity ?? 1;
    simpleIntensityRo.textContent = (+simpleIntensity.value).toFixed(2);
    // Hide the general Speed slider for atmospherics — they already have a
    // dedicated particle-motion Speed slider in their extras row, and two
    // controls labelled "Speed" in the same modal is just confusing.
    if (simpleSpeed) {
      const speedLabel = simpleSpeed.closest('label');
      const isAtm = kind === 'rain' || kind === 'snow' || kind === 'fog';
      if (speedLabel) speedLabel.style.display = isAtm ? 'none' : '';
      simpleSpeed.value = defaults.speed ?? 1;
      simpleSpeedRo.textContent = (+simpleSpeed.value).toFixed(1) + '×';
    }
    simpleExtras.innerHTML = defaults.extras || '';
    simpleStatus.textContent = '';
    // Wire readouts for any frei0r sliders we just injected.
    if (activeFrei0rDef) {
      activeFrei0rDef.params.forEach((p) => {
        const s = document.getElementById('se-fr-' + p.name);
        const ro = document.getElementById('se-fr-' + p.name + '-ro');
        if (s && ro) {
          s.addEventListener('input', () => { ro.textContent = (+s.value).toFixed(2); });
        }
      });
    }
    // Hook up readouts on dynamically-inserted sliders.
    const wireRo = (sliderId, roId, fmt = (v) => v) => {
      const s = document.getElementById(sliderId);
      const ro = document.getElementById(roId);
      if (s && ro) {
        ro.textContent = fmt(+s.value);
        s.addEventListener('input', () => { ro.textContent = fmt(+s.value); });
      }
    };
    wireRo('se-vig-radius', 'se-vig-radius-ro', (v) => v.toFixed(2));
    wireRo('se-vig-darkness', 'se-vig-darkness-ro', (v) => v.toFixed(2));
    wireRo('se-shake-mag', 'se-shake-mag-ro', (v) => (v * 100).toFixed(1) + '%');
    wireRo('se-shake-freq', 'se-shake-freq-ro', (v) => String(v));
    wireRo('se-atm-density', 'se-atm-density-ro', (v) => Math.round(v * 100) + '%');
    wireRo('se-atm-speed', 'se-atm-speed-ro', (v) => v.toFixed(1) + '×');
    // For atmospherics: populate the asset dropdown from the local library.
    if (kind === 'rain' || kind === 'snow' || kind === 'fog') {
      populateAtmAssetDropdown(kind, '');
    }
    simpleEl.classList.remove('hidden');
  }
  function closeSimpleEffectModal() {
    simpleEl.classList.add('hidden');
    simpleEffectKind = null;
    editingSimpleEffectId = null;
    simpleAdd.textContent = '+ Add to timeline';
    if (simpleDelete) simpleDelete.style.display = 'none';
  }
  simpleClose.addEventListener('click', closeSimpleEffectModal);
  simpleEl.addEventListener('click', (e) => { if (e.target === simpleEl) closeSimpleEffectModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !simpleEl.classList.contains('hidden')) closeSimpleEffectModal();
  });

  simpleAdd.addEventListener('click', () => {
    if (!simpleEffectKind) return;
    const start = +simpleStart.value;
    const dur = +simpleDuration.value;
    const intensity = +simpleIntensity.value;
    const speed = simpleSpeed ? +simpleSpeed.value : 1;
    const pattern = simplePattern.value;
    // Auto-pick a non-colliding layer on the Visuals track — same greedy
    // packing the SFX/text/light handlers use. Without this every effect
    // piles onto layer 0 and visually stacks behind/over the others.
    const layer = pickLayerForNewVisual(start, start + dur);
    const base = {
      id: simpleEffectKind.slice(0, 4) + '-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1000),
      atSeconds: start,
      durationSec: dur,
      pattern,
      intensity,
      speed,
      layer,
    };
    // Build the patch with the type-specific extras.
    const extras = {};
    if (simpleEffectKind === 'vignette') {
      extras.radius = +document.getElementById('se-vig-radius').value;
      extras.darkness = +document.getElementById('se-vig-darkness').value;
    } else if (simpleEffectKind === 'colorFlash') {
      extras.color = document.getElementById('se-flash-color').value;
    } else if (simpleEffectKind === 'screenShake') {
      extras.magnitude = +document.getElementById('se-shake-mag').value;
      extras.frequency = +document.getElementById('se-shake-freq').value;
    } else if (simpleEffectKind === 'rain' || simpleEffectKind === 'snow' || simpleEffectKind === 'fog') {
      extras.density = +document.getElementById('se-atm-density').value;
      extras.speed = +document.getElementById('se-atm-speed').value;
      extras.color = document.getElementById('se-atm-color').value;
      const assetSel = document.getElementById('se-atm-asset');
      extras.assetPath = assetSel ? assetSel.value : '';
    } else if (simpleEffectKind === 'frei0r' && activeFrei0rDef) {
      // Collect each declared param from the dynamically-built sliders.
      extras.plugin = activeFrei0rDef.id;
      const params = {};
      for (const p of activeFrei0rDef.params) {
        const el = document.getElementById('se-fr-' + p.name);
        params[p.name] = el ? +el.value : p.default;
      }
      extras.params = params;
    }

    if (editingSimpleEffectId) {
      // EDIT — mutate in place + update SVG block.
      const existing = state.visuals.find(x => x.id === editingSimpleEffectId);
      if (existing) {
        Object.assign(existing, { atSeconds: start, durationSec: dur, pattern, intensity, speed, ...extras });
        updateEventVisuals(editingSimpleEffectId);
        markDirty();
        status.textContent = 'Updated ' + effectDisplayName(existing.type) + ' (unsaved).';
        status.className = 'status';
      }
      closeSimpleEffectModal();
      return;
    }

    // ADD — new effect.
    const v = { ...base, type: simpleEffectKind, ...extras };
    addSimpleEffectToTimeline(v);
    closeSimpleEffectModal();
    status.textContent = 'Added ' + effectDisplayName(v.type) + ' at ' + fmtTime(start) + ' (unsaved).';
    status.className = 'status';
  });

  // ───────────── Atmospherics asset picker (rain / snow / fog) ─────────────
  // Asset dropdown is populated from /api/atmospherics?effectType=X
  // every time the simple-effect modal opens for one of these types.
  // Selecting an asset writes its filename into the saved effect; at
  // compile, ffmpeg uses the loop instead of the procedural noise.
  async function populateAtmAssetDropdown(effectType, selectedAssetPath) {
    const sel = document.getElementById('se-atm-asset');
    if (!sel) return;
    sel.disabled = true;
    sel.innerHTML = '<option value="">— Procedural (default) —</option><option value="" disabled>loading…</option>';
    try {
      const r = await fetch('/api/atmospherics?effectType=' + encodeURIComponent(effectType));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const list = await r.json();
      sel.innerHTML = '<option value="">— Procedural (default) —</option>';
      for (const a of list) {
        const opt = document.createElement('option');
        opt.value = a.filename;
        opt.textContent = (a.name || a.filename) + (a.duration ? '  (' + a.duration.toFixed(1) + 's)' : '');
        sel.appendChild(opt);
      }
      if (selectedAssetPath) sel.value = selectedAssetPath;
    } catch (err) {
      sel.innerHTML = '<option value="">— Procedural (default) —</option><option value="" disabled>load failed: ' + err.message + '</option>';
    } finally {
      sel.disabled = false;
    }
    // Wire the "Browse Pexels…" button (re-wired on every modal open
    // since the DOM element gets replaced).
    const browseBtn = document.getElementById('se-atm-browse');
    if (browseBtn) {
      browseBtn.onclick = () => openAtmPicker(effectType);
    }
  }

  // ───────────── Pexels search modal ─────────────
  const atmPickerEl = document.getElementById('atm-picker');
  const atmPickerTitle = document.getElementById('atm-picker-title');
  const atmPickerClose = document.getElementById('atm-picker-close');
  const atmSearchInput = document.getElementById('atm-search-input');
  const atmSearchBtn = document.getElementById('atm-search-btn');
  const atmSearchStatus = document.getElementById('atm-search-status');
  const atmResults = document.getElementById('atm-results');
  let atmPickerEffectType = 'rain';
  function openAtmPicker(effectType) {
    atmPickerEffectType = effectType || 'rain';
    atmPickerTitle.textContent = 'Browse Pexels loops · ' + effectDisplayName(atmPickerEffectType);
    atmSearchInput.value = atmPickerEffectType + ' overlay';
    atmSearchStatus.textContent = 'Press Search to browse Pexels.';
    atmSearchStatus.className = 'search-status';
    atmResults.innerHTML = '';
    atmPickerEl.classList.remove('hidden');
    setTimeout(() => atmSearchInput.focus(), 50);
  }
  function closeAtmPicker() { atmPickerEl.classList.add('hidden'); }
  if (atmPickerClose) atmPickerClose.addEventListener('click', closeAtmPicker);
  if (atmPickerEl) atmPickerEl.addEventListener('click', (e) => { if (e.target === atmPickerEl) closeAtmPicker(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && atmPickerEl && !atmPickerEl.classList.contains('hidden')) closeAtmPicker();
  });

  async function runAtmSearch() {
    const q = atmSearchInput.value.trim();
    if (!q) { atmSearchStatus.textContent = 'Type a query first.'; return; }
    atmSearchStatus.textContent = 'Searching Pexels…';
    atmSearchStatus.className = 'search-status';
    atmResults.innerHTML = '';
    try {
      const r = await fetch('/api/atmospherics/search?q=' + encodeURIComponent(q) + '&effectType=' + encodeURIComponent(atmPickerEffectType));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const results = await r.json();
      atmSearchStatus.textContent = results.length + ' result' + (results.length === 1 ? '' : 's') + ' from Pexels (CC0).';
      for (const item of results) {
        const li = document.createElement('li');
        li.className = '';
        const thumb = document.createElement('div');
        thumb.className = 'thumb';
        const img = document.createElement('img');
        img.src = item.previewUrl;
        img.alt = '';
        // Show video on hover for a quick taste.
        thumb.appendChild(img);
        thumb.addEventListener('mouseenter', () => {
          const v = document.createElement('video');
          v.src = item.downloadUrl;
          v.muted = true; v.loop = true; v.autoplay = true; v.playsInline = true;
          thumb.innerHTML = '';
          thumb.appendChild(v);
        });
        thumb.addEventListener('mouseleave', () => {
          thumb.innerHTML = '';
          thumb.appendChild(img);
        });
        const meta = document.createElement('div');
        meta.className = 'meta';
        const left = document.createElement('div');
        left.innerHTML = '<b>' + (item.author || 'Pexels') + '</b><br/>' + item.duration.toFixed(1) + 's';
        const imp = document.createElement('button');
        imp.className = 'row-import';
        imp.textContent = '+ Import';
        imp.addEventListener('click', async () => {
          imp.disabled = true;
          imp.textContent = 'Importing…';
          try {
            const r2 = await fetch('/api/atmospherics/import', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                pexelsId: item.pexelsId,
                downloadUrl: item.downloadUrl,
                title: item.title,
                duration: item.duration,
                author: item.author,
                sourcePage: item.sourcePage,
                effectType: atmPickerEffectType,
              }),
            });
            if (!r2.ok) throw new Error('HTTP ' + r2.status + ': ' + await r2.text());
            const asset = await r2.json();
            // Refresh the simple-modal dropdown + auto-select the new asset.
            await populateAtmAssetDropdown(atmPickerEffectType, asset.filename);
            closeAtmPicker();
            simpleStatus.textContent = 'Imported "' + (asset.name || asset.filename) + '" — selected as the asset.';
            simpleStatus.className = 'search-status';
          } catch (err) {
            imp.disabled = false;
            imp.textContent = '+ Import';
            alert('Import failed: ' + err.message);
          }
        });
        meta.appendChild(left);
        meta.appendChild(imp);
        li.appendChild(thumb);
        li.appendChild(meta);
        atmResults.appendChild(li);
      }
    } catch (err) {
      atmSearchStatus.textContent = 'Search failed: ' + err.message;
      atmSearchStatus.className = 'search-status err';
    }
  }
  if (atmSearchBtn) atmSearchBtn.addEventListener('click', runAtmSearch);
  if (atmSearchInput) atmSearchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') runAtmSearch(); });

  // Tile-color map for visual differentiation on the Visuals lane.
  const EFFECT_COLOR = {
    vignette: '#a78bfa', colorFlash: '#ef4444', screenShake: '#fb923c',
    colorTint: '#06b6d4', selectiveDesaturate: '#94a3b8',
    rain: '#38bdf8', snow: '#e2e8f0', fog: '#9ca3af',
    frei0r: '#a3e635',
  };
  // Readable display name for each effect type — shown on the timeline
  // block + as the modal title in edit mode.
  function effectDisplayName(type, plugin) {
    if (type === 'frei0r') {
      const def = plugin ? FREI0R_BY_ID[plugin] : null;
      return def ? def.name : 'frei0r';
    }
    return {
      vignette: 'Vignette',
      colorFlash: 'Flash',
      screenShake: 'Shake',
      colorTint: 'Tint',
      selectiveDesaturate: 'Desat',
      rain: 'Rain',
      snow: 'Snow',
      fog: 'Fog',
    }[type] || type || '';
  }

  // EDIT mode for simple effects — opens the same simple-effect modal
  // pre-filled with the existing event's settings. Tracks which event
  // is being edited so Save mutates in place rather than appending.
  let editingSimpleEffectId = null;
  function openSimpleEffectModalForEdit(effectId) {
    const v = state.visuals.find((x) => x.id === effectId);
    if (!v) return false;
    const isFr = v.type === 'frei0r';
    if (!isFr && !SIMPLE_DEFAULTS[v.type]) return false;
    editingSimpleEffectId = effectId;
    simpleEffectKind = v.type;
    activeFrei0rDef = isFr ? (FREI0R_BY_ID[v.plugin] || null) : null;
    const defaults = isFr
      ? (activeFrei0rDef
          ? { title: 'frei0r · ' + activeFrei0rDef.name, extras: buildFrei0rExtras(activeFrei0rDef) }
          : { title: 'frei0r (missing)', extras: '' })
      : SIMPLE_DEFAULTS[v.type];
    simpleTitle.textContent = 'Edit · ' + effectDisplayName(v.type, v.plugin);
    simpleTime.textContent = fmtTime(+v.atSeconds || 0);
    simpleStart.value = (+v.atSeconds || 0).toFixed(2);
    simpleDuration.value = (+v.durationSec || 1).toFixed(2);
    simplePattern.value = v.pattern || defaults.pattern || 'breathe';
    simpleIntensity.value = (+v.intensity ?? 1);
    simpleIntensityRo.textContent = (+simpleIntensity.value).toFixed(2);
    if (simpleSpeed) {
      const speedLabel = simpleSpeed.closest('label');
      const isAtm = v.type === 'rain' || v.type === 'snow' || v.type === 'fog';
      if (speedLabel) speedLabel.style.display = isAtm ? 'none' : '';
      simpleSpeed.value = v.speed ?? 1;
      simpleSpeedRo.textContent = (+simpleSpeed.value).toFixed(1) + '×';
    }
    simpleExtras.innerHTML = defaults.extras || '';
    // Wire dynamic readouts (same logic as openSimpleEffectModal).
    const wireRo = (sliderId, roId, fmt = (v) => v) => {
      const s = document.getElementById(sliderId);
      const ro = document.getElementById(roId);
      if (s && ro) {
        ro.textContent = fmt(+s.value);
        s.addEventListener('input', () => { ro.textContent = fmt(+s.value); });
      }
    };
    // Pre-fill effect-specific extras from the existing event.
    if (v.type === 'vignette') {
      const rad = document.getElementById('se-vig-radius'); if (rad) rad.value = v.radius ?? 0.55;
      const dk = document.getElementById('se-vig-darkness'); if (dk) dk.value = v.darkness ?? 0.55;
      wireRo('se-vig-radius', 'se-vig-radius-ro', (vv) => vv.toFixed(2));
      wireRo('se-vig-darkness', 'se-vig-darkness-ro', (vv) => vv.toFixed(2));
    } else if (v.type === 'colorFlash') {
      const c = document.getElementById('se-flash-color'); if (c) c.value = v.color || '#ff2020';
    } else if (v.type === 'screenShake') {
      const m = document.getElementById('se-shake-mag'); if (m) m.value = v.magnitude ?? 0.025;
      const f = document.getElementById('se-shake-freq'); if (f) f.value = v.frequency ?? 18;
      wireRo('se-shake-mag', 'se-shake-mag-ro', (vv) => (vv * 100).toFixed(1) + '%');
      wireRo('se-shake-freq', 'se-shake-freq-ro', (vv) => String(vv));
    } else if (v.type === 'rain' || v.type === 'snow' || v.type === 'fog') {
      const d = document.getElementById('se-atm-density'); if (d) d.value = v.density ?? 0.5;
      const s = document.getElementById('se-atm-speed'); if (s) s.value = v.speed ?? 1.0;
      const c = document.getElementById('se-atm-color'); if (c) c.value = v.color || (v.type === 'fog' ? '#cfd8dc' : '#ffffff');
      wireRo('se-atm-density', 'se-atm-density-ro', (vv) => Math.round(vv * 100) + '%');
      wireRo('se-atm-speed', 'se-atm-speed-ro', (vv) => vv.toFixed(1) + '×');
      // Pre-populate the asset dropdown + select the saved one.
      populateAtmAssetDropdown(v.type, v.assetPath || '');
    } else if (v.type === 'frei0r' && activeFrei0rDef) {
      // Restore saved param values on each declared slider + wire readouts.
      activeFrei0rDef.params.forEach((p) => {
        const el = document.getElementById('se-fr-' + p.name);
        const ro = document.getElementById('se-fr-' + p.name + '-ro');
        const saved = v.params?.[p.name];
        const val = (typeof saved === 'number') ? saved : p.default;
        if (el) el.value = val;
        if (ro) ro.textContent = (+val).toFixed(2);
        if (el && ro) el.addEventListener('input', () => { ro.textContent = (+el.value).toFixed(2); });
      });
    }
    simpleStatus.textContent = '';
    simpleAdd.textContent = 'Save changes';
    if (simpleDelete) simpleDelete.style.display = '';
    simpleEl.classList.remove('hidden');
    return true;
  }

  // Delete the effect currently being edited. Removes it from state,
  // wipes the SVG block and the live-preview overlay node, marks the
  // workflow dirty, and closes the modal.
  if (simpleDelete) {
    simpleDelete.addEventListener('click', () => {
      if (!editingSimpleEffectId) return;
      if (!confirm('Delete this effect?')) return;
      const id = editingSimpleEffectId;
      state.visuals = state.visuals.filter(x => x.id !== id);
      const g = svg.querySelector('[data-evt-id="' + id + '"]');
      if (g) g.remove();
      if (typeof simpleFxScheduler !== 'undefined') {
        simpleFxScheduler.removeNode(id);
        simpleFxScheduler.reset();
      }
      if (typeof vfxScheduler !== 'undefined') vfxScheduler.removeNode(id);
      markDirty();
      closeSimpleEffectModal();
      status.textContent = 'Effect deleted (unsaved).';
      status.className = 'status';
    });
  }

  function addSimpleEffectToTimeline(v) {
    state.visuals.push(v);
    const lane = svg.querySelector('.lane[data-track="visuals"]');
    if (!lane) { markDirty(); return; }
    const y = +lane.getAttribute('data-y');
    const x = timeToSvgX(v.atSeconds);
    const w = Math.max(2, timeToSvgX(v.atSeconds + v.durationSec) - x);
    // Lane was rendered server-side with fixed height; expand it now
    // if our new layer pushes past the rendered sub-rows so the block
    // doesn't render below the lane bg.
    const laneH = +lane.getAttribute('data-h');
    const neededH = SFX_LAYER_TOP_PAD + ((v.layer || 0) + 1) * SFX_LAYER_STEP;
    if (neededH > laneH) {
      lane.setAttribute('height', neededH);
      lane.setAttribute('data-h', neededH);
    }
    const blockY = y + SFX_LAYER_TOP_PAD + (v.layer || 0) * SFX_LAYER_STEP;
    const blockH = SFX_LAYER_STEP - 4;
    const color = EFFECT_COLOR[v.type] || '#a78bfa';
    const NS = 'http://www.w3.org/2000/svg';
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', 'evt editable evt-drag');
    g.setAttribute('data-evt-id', v.id);
    g.setAttribute('data-track', 'visuals');
    g.setAttribute('data-start', v.atSeconds);
    g.setAttribute('data-end', v.atSeconds + v.durationSec);
    g.setAttribute('data-layer', v.layer || 0);
    g.setAttribute('tabindex', '0');
    g.setAttribute('role', 'button');
    const rect = document.createElementNS(NS, 'rect');
    rect.setAttribute('x', x);
    rect.setAttribute('y', blockY);
    rect.setAttribute('width', w);
    rect.setAttribute('height', blockH);
    rect.setAttribute('fill', color);
    rect.setAttribute('fill-opacity', '0.85');
    rect.setAttribute('stroke', color);
    rect.setAttribute('stroke-width', '1');
    rect.setAttribute('rx', '3');
    g.appendChild(rect);
    if (w > 30) {
      const txt = document.createElementNS(NS, 'text');
      txt.setAttribute('x', x + 6);
      txt.setAttribute('y', blockY + blockH / 2 + 1);
      txt.setAttribute('dominant-baseline', 'middle');
      txt.setAttribute('fill', '#0b1220');
      txt.setAttribute('font-size', '11');
      txt.setAttribute('font-weight', '600');
      txt.setAttribute('font-family', 'ui-sans-serif, system-ui');
      txt.textContent = effectDisplayName(v.type, v.plugin).slice(0, Math.floor(w / 6));
      g.appendChild(txt);
    }
    lane.parentNode.appendChild(g);
    markDirty();
  }

  // Color tint + selective desaturate share the light modal's brush-mask
  // flow but expose their own params and render through their own
  // endpoints. applyModalKind handles UI switching; regenerate() and
  // the Add/Save handlers dispatch on lightModalKind.
  function openLightModalForType(kind) {
    openLightModal(kind);
  }

  // ───────────── Body scroll lock while any modal is open ─────────────
  // Each modal toggles its own .hidden class via add()/remove(). We
  // watch all .modal nodes for that mutation and toggle body.modal-open
  // accordingly -- the CSS rule then sets body{overflow:hidden} so
  // trackpad/wheel events route to the modal overlay instead of the
  // page underneath. MutationObserver is cheap (one observer total,
  // attribute-only) and works without having to instrument every
  // single open/close call site.
  (() => {
    const refresh = () => {
      const anyOpen = !!document.querySelector('.modal:not(.hidden)');
      document.body.classList.toggle('modal-open', anyOpen);
    };
    const obs = new MutationObserver(refresh);
    document.querySelectorAll('.modal').forEach((m) => {
      obs.observe(m, { attributes: true, attributeFilter: ['class'] });
    });
    refresh();
  })();

  // ───────────── Polishing checklist ─────────────
  // Three manual checkboxes the user ticks off as they work through
  // the stage. State is persisted in localStorage per-workflow so the
  // marks survive page reload but never collide between videos. We
  // deliberately don't write this to the workflow JSON -- it's a
  // personal progress tracker, not part of the video's data model.
  (() => {
    const checklistEl = document.getElementById('sb-checklist');
    if (!checklistEl) return;
    const key = 'feelgood-checklist-' + ${JSON.stringify(log.workflowId)};
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch {}
    checklistEl.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
      const slot = cb.getAttribute('data-check');
      if (saved[slot]) cb.checked = true;
      cb.addEventListener('change', () => {
        saved[slot] = cb.checked;
        try { localStorage.setItem(key, JSON.stringify(saved)); } catch {}
      });
    });
  })();

  // Apply viewport once on init — replaces the server-rendered static
  // ruler with the dynamic one (single source of truth) and clips any
  // edge blocks to the visible lane area.
  applyViewport();

  // ───────────── Zoom controls ─────────────
  const zoomInBtn = document.getElementById('zoom-in-btn');
  const zoomOutBtn = document.getElementById('zoom-out-btn');
  const zoomResetBtn = document.getElementById('zoom-reset-btn');
  const zoomLevel = document.getElementById('zoom-level');
  function refreshZoomLevel() {
    if (zoomLevel) zoomLevel.textContent = (VIEW.zoom >= 10 ? Math.round(VIEW.zoom) : VIEW.zoom.toFixed(1)) + '×';
  }
  if (zoomInBtn) zoomInBtn.addEventListener('click', () => {
    const pivot = player ? player.currentTime : VIEW.scrollT + effectiveDur() / 2;
    setZoom(VIEW.zoom * 1.5, pivot);
    refreshZoomLevel();
  });
  if (zoomOutBtn) zoomOutBtn.addEventListener('click', () => {
    const pivot = player ? player.currentTime : VIEW.scrollT + effectiveDur() / 2;
    setZoom(VIEW.zoom / 1.5, pivot);
    refreshZoomLevel();
  });
  if (zoomResetBtn) zoomResetBtn.addEventListener('click', () => {
    VIEW.zoom = 1; VIEW.scrollT = 0;
    applyViewport();
    refreshZoomLevel();
  });
  refreshZoomLevel();

  // Warn on accidental navigation away with unsaved changes.
  window.addEventListener('beforeunload', (e) => {
    if (state.dirty) { e.preventDefault(); e.returnValue = ''; }
  });
})();
</script>` : ''}
</body></html>`;
}
