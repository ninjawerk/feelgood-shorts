/**
 * ParallaxPanel — workflow-wide + per-scene parallax controls, batch render,
 * and a WebGL live preview (depth-aware Ken Burns done in the browser using
 * the same depth math as the server renderer).
 *
 * Three sections:
 *   1. "Workflow default" — type / movement / preset / duration, applied to
 *      every scene that doesn't have a per-scene override.
 *   2. "Scenes" — grid of thumbs, each with a per-scene preset dropdown.
 *      Click a thumb to open the WebGL preview overlay.
 *   3. WebGL preview overlay — shader-based playback using the scene image
 *      + its depth map; drag the start/end camera handles directly on the
 *      image to author a custom path.
 *
 * The shader is intentionally tiny — the heavy lifting is the depth map
 * generated server-side in Phase 1. Once the depth PNG and the source PNG
 * are uploaded as textures, the parallax displacement is a few lines of
 * fragment shader, so playback is instant at any output resolution.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';

const MOVEMENTS = [
  { id: 'dolly-in',   label: 'Dolly in' },
  { id: 'dolly-out',  label: 'Dolly out' },
  { id: 'pan-left',   label: 'Pan left' },
  { id: 'pan-right',  label: 'Pan right' },
  { id: 'tilt-up',    label: 'Tilt up' },
  { id: 'tilt-down',  label: 'Tilt down' },
  { id: 'orbit',      label: 'Orbit' },
];

const PRESETS = [
  { id: 'subtle',   label: 'Subtle',   description: '4% movement — contemplative' },
  { id: 'medium',   label: 'Medium',   description: '8% movement — cinematic but calm' },
  { id: 'dramatic', label: 'Dramatic', description: '15% movement — hero shots' },
  { id: 'custom',   label: 'Custom',   description: 'Author your own camera path' },
];

const TYPES = [
  { id: 'parallax3d', label: '3D parallax (AI depth)' },
  { id: 'classic',    label: 'Classic 2D pan-zoom' },
  { id: 'none',       label: 'No motion (still)' },
];

export default function ParallaxPanel({ workflow, onChange }) {
  const wid = workflow.id;
  const scenes = workflow.storyScenes || [];

  // Workflow-wide default. Read from the workflow record; persisted via
  // PATCH /api/workflows/:id with { animationDefaults }.
  const [defaults, setDefaults] = useState(() =>
    workflow.animationDefaults || {
      type: 'parallax3d', movement: 'dolly-in', preset: 'subtle', durationSec: 4,
    }
  );

  // Track per-scene overrides locally to keep dropdown changes snappy
  // (PATCH happens on blur/commit, not every keystroke).
  const [sceneOverrides, setSceneOverrides] = useState(() => {
    const out = {};
    scenes.forEach((s, i) => {
      if (s.animation) out[i] = s.animation;
    });
    return out;
  });

  // Batch render state.
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchSummary, setBatchSummary] = useState(workflow.parallaxBatchSummary || null);
  const [progress, setProgress] = useState(workflow.progress || null);

  // Live preview state.
  const [previewSceneIdx, setPreviewSceneIdx] = useState(null);

  // Poll progress while batch is running.
  useEffect(() => {
    if (!batchRunning) return;
    const t = setInterval(async () => {
      try {
        const r = await fetch(`/api/workflows/${wid}`);
        if (!r.ok) return;
        const w = await r.json();
        setProgress(w.progress || null);
        if (w.parallaxBatchSummary && w.parallaxBatchSummary !== batchSummary) {
          setBatchSummary(w.parallaxBatchSummary);
        }
        // Batch is over when progress clears AND the summary has been
        // written. Both signals together avoid a flicker where progress
        // briefly clears between scenes.
        if (!w.progress && w.parallaxBatchSummary) {
          setBatchRunning(false);
        }
      } catch {}
    }, 1500);
    return () => clearInterval(t);
  }, [batchRunning, wid, batchSummary]);

  async function patchDefaults(next) {
    setDefaults(next);
    try {
      await fetch(`/api/workflows/${wid}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ animationDefaults: next }),
      });
      if (onChange) onChange();
    } catch (err) {
      console.warn('animationDefaults patch failed:', err);
    }
  }

  async function patchSceneAnimation(idx, next) {
    setSceneOverrides((s) => ({ ...s, [idx]: next }));
    try {
      const nextScenes = scenes.map((s, i) =>
        i === idx ? { ...s, animation: next } : s
      );
      await fetch(`/api/workflows/${wid}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ storyScenes: nextScenes }),
      });
      if (onChange) onChange();
    } catch (err) {
      console.warn('scene animation patch failed:', err);
    }
  }

  async function renderOne(idx, force = false) {
    const anim = sceneOverrides[idx] || defaults;
    const duration = anim.durationSec || defaults.durationSec || 4;
    try {
      const r = await fetch(`/api/workflows/${wid}/scenes/${idx}/parallax`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ animation: anim, durationSec: duration, force }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      console.log(`scene ${idx} rendered in ${j.renderMs}ms`);
      // Bust the cached video URL so the <video> reloads.
      const el = document.getElementById(`parallax-clip-${idx}`);
      if (el) el.src = `/api/workflows/${wid}/scenes/${idx}/parallax-clip?v=${Date.now()}`;
    } catch (err) {
      alert(`Render scene ${idx} failed: ${err.message}`);
    }
  }

  async function renderBatch(force = false) {
    if (batchRunning) return;
    setBatchRunning(true);
    setBatchSummary(null);
    try {
      await fetch(`/api/workflows/${wid}/parallax/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ force }),
      });
    } catch (err) {
      alert(`Batch failed: ${err.message}`);
      setBatchRunning(false);
    }
  }

  // Helper — read a per-scene animation that falls back to defaults for display.
  function effectiveAnimation(idx) {
    return sceneOverrides[idx] || defaults;
  }

  return (
    <div style={panelStyle}>
      <h2 style={headerStyle}>Parallax · 3D motion</h2>
      <p style={subtitleStyle}>
        AI-depth-aware camera moves applied to every scene. Renders a per-scene
        clip mp4 you can drop into DaVinci or use as the polish input.
      </p>

      {/* --- Workflow-wide default --- */}
      <div style={sectionStyle}>
        <div style={sectionHeaderStyle}>Workflow default</div>
        <div style={controlsRowStyle}>
          <label style={controlLabelStyle}>
            Type
            <select
              value={defaults.type}
              onChange={(e) => patchDefaults({ ...defaults, type: e.target.value })}
              style={selectStyle}
            >
              {TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
          </label>
          <label style={controlLabelStyle}>
            Movement
            <select
              value={defaults.movement}
              onChange={(e) => patchDefaults({ ...defaults, movement: e.target.value })}
              style={selectStyle}
              disabled={defaults.type !== 'parallax3d'}
            >
              {MOVEMENTS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
          </label>
          <label style={controlLabelStyle}>
            Preset
            <select
              value={defaults.preset}
              onChange={(e) => patchDefaults({ ...defaults, preset: e.target.value })}
              style={selectStyle}
              disabled={defaults.type === 'none'}
            >
              {PRESETS.filter((p) => p.id !== 'custom').map((p) => (
                <option key={p.id} value={p.id} title={p.description}>{p.label}</option>
              ))}
            </select>
          </label>
          <label style={controlLabelStyle}>
            Duration
            <select
              value={defaults.durationSec ?? 4}
              onChange={(e) => patchDefaults({ ...defaults, durationSec: Number(e.target.value) })}
              style={selectStyle}
            >
              {[2,3,4,5,6,8].map((d) => <option key={d} value={d}>{d}s</option>)}
            </select>
          </label>
        </div>
      </div>

      {/* --- Batch render --- */}
      <div style={sectionStyle}>
        <div style={sectionHeaderStyle}>Batch</div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button
            onClick={() => renderBatch(false)}
            disabled={batchRunning}
            style={primaryButtonStyle}
          >
            {batchRunning ? 'Rendering…' : 'Render parallax for all scenes'}
          </button>
          <button
            onClick={() => renderBatch(true)}
            disabled={batchRunning}
            style={secondaryButtonStyle}
            title="Re-render even scenes whose mp4 already exists"
          >
            Force re-render all
          </button>
          {progress && (
            <span style={{ fontSize: 12, color: '#64748b' }}>
              {progress.label} · {progress.percent}%
            </span>
          )}
          {batchSummary && (
            <span style={{ fontSize: 12, color: '#065f46' }}>
              ✓ {batchSummary.ok} rendered, {batchSummary.skipped} skipped,{' '}
              {batchSummary.failed} failed in{' '}
              {Math.round(batchSummary.totalMs / 1000)}s
            </span>
          )}
        </div>
      </div>

      {/* --- Scene grid --- */}
      <div style={sectionStyle}>
        <div style={sectionHeaderStyle}>Scenes</div>
        <div style={sceneGridStyle}>
          {scenes.map((s, i) => {
            const anim = effectiveAnimation(i);
            const hasOverride = !!sceneOverrides[i];
            const thumb =
              typeof s.pickedVariantIdx === 'number'
                ? `/api/workflows/${wid}/scene-variant/${i}/${s.pickedVariantIdx}?v=${s.pickedAt || ''}`
                : `/api/workflows/${wid}/scene-image/${i}?v=${s.imagesUpdatedAt || ''}`;
            return (
              <div key={i} style={sceneTileStyle}>
                <div
                  style={{ ...sceneThumbStyle, backgroundImage: `url(${thumb})` }}
                  onClick={() => setPreviewSceneIdx(i)}
                  title="Click to open WebGL live preview"
                />
                <div style={sceneIndexStyle}>
                  Scene {i + 1}
                  {hasOverride && (
                    <span style={overrideBadgeStyle} title="Per-scene override active">
                      ↺
                    </span>
                  )}
                </div>
                <select
                  value={anim.movement}
                  onChange={(e) =>
                    patchSceneAnimation(i, { ...anim, movement: e.target.value })
                  }
                  style={tinySelectStyle}
                >
                  {MOVEMENTS.map((m) => (
                    <option key={m.id} value={m.id}>{m.label}</option>
                  ))}
                </select>
                <select
                  value={anim.preset}
                  onChange={(e) =>
                    patchSceneAnimation(i, { ...anim, preset: e.target.value })
                  }
                  style={tinySelectStyle}
                >
                  {PRESETS.filter((p) => p.id !== 'custom').map((p) => (
                    <option key={p.id} value={p.id}>{p.label}</option>
                  ))}
                </select>
                <div style={{ display: 'flex', gap: 4 }}>
                  <button
                    onClick={() => renderOne(i)}
                    style={tinyButtonStyle}
                    title="Render this scene's parallax mp4 only"
                  >
                    Render
                  </button>
                  <button
                    onClick={() => setPreviewSceneIdx(i)}
                    style={tinyButtonStyle}
                    title="Open WebGL live preview"
                  >
                    Preview
                  </button>
                </div>
                <video
                  id={`parallax-clip-${i}`}
                  src={`/api/workflows/${wid}/scenes/${i}/parallax-clip`}
                  controls
                  loop
                  muted
                  style={previewVideoStyle}
                  onError={(e) => { e.target.style.display = 'none'; }}
                  onLoadedData={(e) => { e.target.style.display = 'block'; }}
                />
              </div>
            );
          })}
        </div>
      </div>

      {/* --- WebGL live preview overlay (Phase 3) --- */}
      {previewSceneIdx !== null && (
        <WebGLParallaxPreview
          workflowId={wid}
          sceneIdx={previewSceneIdx}
          animation={effectiveAnimation(previewSceneIdx)}
          defaults={defaults}
          onClose={() => setPreviewSceneIdx(null)}
          onSave={(next) => {
            patchSceneAnimation(previewSceneIdx, next);
            setPreviewSceneIdx(null);
          }}
        />
      )}
    </div>
  );
}

// ============================================================================
// PHASE 3 — WebGL live preview + camera path editor
// ============================================================================

const VERT = `
  attribute vec2 a_pos;
  varying vec2 v_uv;
  void main() {
    v_uv = vec2(a_pos.x * 0.5 + 0.5, 1.0 - (a_pos.y * 0.5 + 0.5));
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }
`;

// Fragment shader — mirrors the math in src/parallax/render.js so the
// preview is pixel-faithful to what the server renderer will output.
// u_showDepth toggles raw depth-map view for Phase 4 debugging / depth-paint
// usage. When 1.0, we skip parallax entirely and show the depth channel.
const FRAG = `
  precision mediump float;
  varying vec2 v_uv;
  uniform sampler2D u_img;
  uniform sampler2D u_depth;
  uniform float u_cx, u_cy, u_cz;
  uniform float u_strength;
  uniform float u_showDepth;
  void main() {
    vec2 uv = v_uv;
    float d = texture2D(u_depth, uv).r;
    if (u_showDepth > 0.5) {
      gl_FragColor = vec4(d, d, d, 1.0);
      return;
    }
    float depthZoom = (1.0 + abs(u_cz)) * (1.0 + (d - 0.5) * 0.15);
    vec2 centered = uv - vec2(0.5);
    vec2 zoomed = centered / depthZoom + vec2(0.5);
    float dxn = u_cx * (0.3 + d * 0.7) * 0.22 * u_strength;
    float dyn = u_cy * (0.3 + d * 0.7) * 0.22 * u_strength;
    vec2 sampled = zoomed + vec2(dxn, dyn);
    sampled = clamp(sampled, vec2(0.001), vec2(0.999));
    gl_FragColor = texture2D(u_img, sampled);
  }
`;

function compileShader(gl, src, type) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    throw new Error(`shader compile: ${log}`);
  }
  return sh;
}

function loadTexture(gl, url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      resolve({ tex, width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = reject;
    img.src = url;
  });
}

function WebGLParallaxPreview({ workflowId, sceneIdx, animation, defaults, onClose, onSave }) {
  const canvasRef = useRef(null);
  const [glState, setGlState] = useState({ loading: true, error: null });
  const [playing, setPlaying] = useState(true);
  const [t, setT] = useState(0);
  const rafRef = useRef(null);
  const startTimeRef = useRef(0);

  // Live-editable animation config in the modal (committed to workflow on Save).
  const [draft, setDraft] = useState(() => ({
    movement: animation.movement || 'dolly-in',
    preset: animation.preset || 'subtle',
    durationSec: animation.durationSec || defaults.durationSec || 4,
    type: animation.type || 'parallax3d',
    custom: animation.custom || {
      startX: 0, startY: 0, startZ: 0.05,
      endX: 0,   endY: 0,   endZ: 0,
      strength: 1.0, easing: 'ease-in-out',
    },
  }));
  const [showDepth, setShowDepth] = useState(false);

  // Setup WebGL once. Texture load is async.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext('webgl');
    if (!gl) {
      setGlState({ loading: false, error: 'WebGL not supported' });
      return;
    }
    let alive = true;
    (async () => {
      try {
        // Trigger depth gen first (idempotent if cached).
        await fetch(`/api/workflows/${workflowId}/scenes/${sceneIdx}/depth`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });

        const wf = await (await fetch(`/api/workflows/${workflowId}`)).json();
        const s = (wf.storyScenes || [])[sceneIdx];
        const imgUrl =
          typeof s?.pickedVariantIdx === 'number'
            ? `/api/workflows/${workflowId}/scene-variant/${sceneIdx}/${s.pickedVariantIdx}?v=${s.pickedAt || ''}`
            : `/api/workflows/${workflowId}/scene-image/${sceneIdx}?v=${wf.imagesUpdatedAt || ''}`;
        const depthUrl = `/api/workflows/${workflowId}/scenes/${sceneIdx}/depth-image?v=${Date.now()}`;

        const [img, depth] = await Promise.all([
          loadTexture(gl, imgUrl),
          loadTexture(gl, depthUrl),
        ]);
        if (!alive) return;

        // Match canvas aspect to image so the preview doesn't stretch.
        canvas.width = img.width;
        canvas.height = img.height;
        gl.viewport(0, 0, img.width, img.height);

        const prog = gl.createProgram();
        gl.attachShader(prog, compileShader(gl, VERT, gl.VERTEX_SHADER));
        gl.attachShader(prog, compileShader(gl, FRAG, gl.FRAGMENT_SHADER));
        gl.linkProgram(prog);
        gl.useProgram(prog);

        const buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER,
          new Float32Array([-1,-1, 1,-1, -1,1, -1,1, 1,-1, 1,1]),
          gl.STATIC_DRAW);
        const loc = gl.getAttribLocation(prog, 'a_pos');
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, img.tex);
        gl.uniform1i(gl.getUniformLocation(prog, 'u_img'), 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, depth.tex);
        gl.uniform1i(gl.getUniformLocation(prog, 'u_depth'), 1);

        const u_cx = gl.getUniformLocation(prog, 'u_cx');
        const u_cy = gl.getUniformLocation(prog, 'u_cy');
        const u_cz = gl.getUniformLocation(prog, 'u_cz');
        const u_strength = gl.getUniformLocation(prog, 'u_strength');
        const u_showDepth = gl.getUniformLocation(prog, 'u_showDepth');

        setGlState({ loading: false, error: null, render: (cx, cy, cz, strength, showDepth = 0) => {
          gl.uniform1f(u_cx, cx);
          gl.uniform1f(u_cy, cy);
          gl.uniform1f(u_cz, cz);
          gl.uniform1f(u_strength, strength);
          gl.uniform1f(u_showDepth, showDepth);
          gl.drawArrays(gl.TRIANGLES, 0, 6);
        }});
      } catch (err) {
        if (alive) setGlState({ loading: false, error: err.message });
      }
    })();
    return () => { alive = false; };
  }, [workflowId, sceneIdx]);

  // Playback loop. Computes camera position at current `t` and renders.
  useEffect(() => {
    if (!glState.render || !playing) return;
    const path = computeCameraPath(draft);
    startTimeRef.current = performance.now() - t * 1000;
    function frame(now) {
      const elapsed = (now - startTimeRef.current) / 1000;
      const nt = Math.min(elapsed / draft.durationSec, 1);
      setT(nt);
      const tEased = easeInOut(nt);
      const cx = lerp(path.start.x, path.end.x, tEased) * path.strength;
      const cy = lerp(path.start.y, path.end.y, tEased) * path.strength;
      const cz = lerp(path.start.z, path.end.z, tEased);
      glState.render(cx, cy, cz, path.strength, showDepth ? 1 : 0);
      if (nt < 1) rafRef.current = requestAnimationFrame(frame);
      else if (playing) {
        // Loop.
        startTimeRef.current = performance.now();
        rafRef.current = requestAnimationFrame(frame);
      }
    }
    rafRef.current = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(rafRef.current);
  }, [glState.render, playing, draft]);

  // Re-render single frame when paused + scrubbing.
  useEffect(() => {
    if (!glState.render || playing) return;
    const path = computeCameraPath(draft);
    const tEased = easeInOut(t);
    const cx = lerp(path.start.x, path.end.x, tEased) * path.strength;
    const cy = lerp(path.start.y, path.end.y, tEased) * path.strength;
    const cz = lerp(path.start.z, path.end.z, tEased);
    glState.render(cx, cy, cz, path.strength, showDepth ? 1 : 0);
  }, [t, draft, playing, glState.render, showDepth]);

  return (
    <div style={modalBackdropStyle} onClick={onClose}>
      <div style={modalCardStyle} onClick={(e) => e.stopPropagation()}>
        <header style={modalHeaderStyle}>
          <strong>Scene {sceneIdx + 1} · live preview</strong>
          <button style={closeButtonStyle} onClick={onClose}>×</button>
        </header>

        <div style={{ position: 'relative', background: '#000', borderRadius: 6 }}>
          {glState.loading && (
            <div style={overlayMessageStyle}>Loading depth + image…</div>
          )}
          {glState.error && (
            <div style={{ ...overlayMessageStyle, color: '#f87171' }}>
              {glState.error}
            </div>
          )}
          <canvas ref={canvasRef} style={{ width: '100%', display: 'block', borderRadius: 6 }} />
        </div>

        <div style={{ marginTop: 12 }}>
          <input
            type="range"
            min="0" max="1" step="0.001"
            value={t}
            onChange={(e) => { setPlaying(false); setT(Number(e.target.value)); }}
            style={{ width: '100%' }}
          />
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
          <button onClick={() => setPlaying((p) => !p)} style={primaryButtonStyle}>
            {playing ? 'Pause' : 'Play'}
          </button>
          <button
            onClick={() => setShowDepth((s) => !s)}
            style={showDepth ? primaryButtonStyle : secondaryButtonStyle}
            title="Toggle raw depth-map view — useful to verify the AI got the foreground/background right"
          >
            {showDepth ? '🖼 Show image' : '🌊 Show depth'}
          </button>
          <label style={controlLabelStyle}>
            Movement
            <select
              value={draft.movement}
              onChange={(e) => setDraft({ ...draft, movement: e.target.value })}
              style={selectStyle}
              disabled={draft.preset === 'custom'}
            >
              {MOVEMENTS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
          </label>
          <label style={controlLabelStyle}>
            Preset
            <select
              value={draft.preset}
              onChange={(e) => setDraft({ ...draft, preset: e.target.value })}
              style={selectStyle}
            >
              {PRESETS.map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
            </select>
          </label>
          <label style={controlLabelStyle}>
            Duration
            <select
              value={draft.durationSec}
              onChange={(e) => setDraft({ ...draft, durationSec: Number(e.target.value) })}
              style={selectStyle}
            >
              {[2,3,4,5,6,8].map((d) => <option key={d} value={d}>{d}s</option>)}
            </select>
          </label>
          <button onClick={() => onSave(draft)} style={primaryButtonStyle}>
            Save to scene
          </button>
        </div>

        {/* Custom-path editor — per-axis sliders revealed when preset === 'custom'.
            Camera coordinates are in normalized image-space: 1 = full pan to the
            edge, z 0..1 = dolly distance, strength is the global multiplier. */}
        {draft.preset === 'custom' && (
          <div style={{ marginTop: 14, padding: 12, background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 6 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: '#475569', marginBottom: 8 }}>
              Custom camera path · live preview reflects changes immediately
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 12 }}>
              {[
                ['startX', 'Start X (pan)',   -1, 1, 0.01],
                ['endX',   'End X (pan)',     -1, 1, 0.01],
                ['startY', 'Start Y (tilt)',  -1, 1, 0.01],
                ['endY',   'End Y (tilt)',    -1, 1, 0.01],
                ['startZ', 'Start Z (dolly)', -0.5, 0.5, 0.01],
                ['endZ',   'End Z (dolly)',   -0.5, 0.5, 0.01],
                ['strength', 'Strength',       0, 2, 0.05],
              ].map(([key, label, lo, hi, step]) => (
                <label key={key} style={{ fontSize: 11, color: '#475569' }}>
                  {label}: <code style={{ color: '#0f172a' }}>{draft.custom[key].toFixed(2)}</code>
                  <input
                    type="range" min={lo} max={hi} step={step}
                    value={draft.custom[key]}
                    onChange={(e) => setDraft({
                      ...draft,
                      custom: { ...draft.custom, [key]: Number(e.target.value) },
                    })}
                    style={{ width: '100%' }}
                  />
                </label>
              ))}
              <label style={{ fontSize: 11, color: '#475569' }}>
                Easing
                <select
                  value={draft.custom.easing}
                  onChange={(e) => setDraft({
                    ...draft,
                    custom: { ...draft.custom, easing: e.target.value },
                  })}
                  style={selectStyle}
                >
                  <option value="linear">Linear</option>
                  <option value="ease-in">Ease in</option>
                  <option value="ease-out">Ease out</option>
                  <option value="ease-in-out">Ease in-out</option>
                </select>
              </label>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ----- helpers -----

function lerp(a, b, t) { return a + (b - a) * t; }
function easeInOut(t) {
  t = Math.max(0, Math.min(1, t));
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

const MOVEMENT_PATHS = {
  'dolly-in':  { start: { x: 0, y: 0, z: 0.10 }, end: { x: 0, y: 0, z: 0    } },
  'dolly-out': { start: { x: 0, y: 0, z: 0    }, end: { x: 0, y: 0, z: 0.10 } },
  'pan-left':  { start: { x:  0.10, y: 0, z: 0.04 }, end: { x: -0.10, y: 0, z: 0.04 } },
  'pan-right': { start: { x: -0.10, y: 0, z: 0.04 }, end: { x:  0.10, y: 0, z: 0.04 } },
  'tilt-up':   { start: { x: 0, y:  0.08, z: 0.04 }, end: { x: 0, y: -0.08, z: 0.04 } },
  'tilt-down': { start: { x: 0, y: -0.08, z: 0.04 }, end: { x: 0, y:  0.08, z: 0.04 } },
  'orbit':     { start: { x: -0.06, y: 0, z: 0.08 }, end: { x:  0.06, y: 0, z: 0    } },
};
const STRENGTH_BY_PRESET = { subtle: 0.4, medium: 1.0, dramatic: 1.6 };

function computeCameraPath(anim) {
  if (anim.preset === 'custom' && anim.custom) {
    const c = anim.custom;
    return {
      start: { x: c.startX, y: c.startY, z: c.startZ },
      end:   { x: c.endX,   y: c.endY,   z: c.endZ },
      strength: c.strength ?? 1,
    };
  }
  const p = MOVEMENT_PATHS[anim.movement] || MOVEMENT_PATHS['dolly-in'];
  return {
    ...p,
    strength: STRENGTH_BY_PRESET[anim.preset] ?? 1,
  };
}

// ----- styles -----

const panelStyle = { marginTop: 28, padding: 18, border: '1px solid #cbd5e1', background: '#f8fafc', borderRadius: 8 };
const headerStyle = { margin: '0 0 4px', fontSize: 17, fontWeight: 600, color: '#0f172a' };
const subtitleStyle = { margin: '0 0 16px', fontSize: 12, color: '#64748b', lineHeight: 1.5 };
const sectionStyle = { marginBottom: 16, padding: 12, background: '#fff', border: '1px solid #e2e8f0', borderRadius: 6 };
const sectionHeaderStyle = { fontSize: 12, fontWeight: 600, color: '#475569', textTransform: 'uppercase', letterSpacing: 0.4, marginBottom: 10 };
const controlsRowStyle = { display: 'flex', gap: 12, flexWrap: 'wrap' };
const controlLabelStyle = { display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11, color: '#475569' };
const selectStyle = { padding: '4px 6px', fontSize: 13, border: '1px solid #cbd5e1', borderRadius: 4, background: '#fff' };
const tinySelectStyle = { padding: '2px 4px', fontSize: 11, border: '1px solid #cbd5e1', borderRadius: 4, background: '#fff', marginTop: 4 };
const primaryButtonStyle = { background: '#0f172a', color: '#fff', border: 'none', padding: '8px 14px', borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: 'pointer' };
const secondaryButtonStyle = { background: '#fff', color: '#0f172a', border: '1px solid #cbd5e1', padding: '8px 14px', borderRadius: 6, fontSize: 12, fontWeight: 500, cursor: 'pointer' };
const tinyButtonStyle = { background: '#1e40af', color: '#fff', border: 'none', padding: '3px 8px', borderRadius: 4, fontSize: 11, cursor: 'pointer', marginTop: 4 };
const sceneGridStyle = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 12 };
const sceneTileStyle = { display: 'flex', flexDirection: 'column', gap: 2, padding: 6, background: '#f1f5f9', borderRadius: 6 };
const sceneThumbStyle = { width: '100%', aspectRatio: '16/9', backgroundSize: 'cover', backgroundPosition: 'center', backgroundColor: '#1e293b', borderRadius: 4, cursor: 'pointer' };
const sceneIndexStyle = { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: '#475569', marginTop: 4 };
const overrideBadgeStyle = { fontSize: 10, color: '#7c2d12', background: '#fed7aa', borderRadius: 3, padding: '0 4px' };
const previewVideoStyle = { width: '100%', borderRadius: 4, background: '#000', display: 'none' };
const modalBackdropStyle = { position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.7)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 9999, padding: 20 };
const modalCardStyle = { width: '95vw', maxWidth: 1100, background: '#fff', borderRadius: 8, padding: 16, maxHeight: '95vh', overflow: 'auto' };
const modalHeaderStyle = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 };
const closeButtonStyle = { background: 'none', border: 'none', fontSize: 22, cursor: 'pointer', color: '#64748b' };
const overlayMessageStyle = { position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 13, background: 'rgba(0,0,0,0.5)' };
