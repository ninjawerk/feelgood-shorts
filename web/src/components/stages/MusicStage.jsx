import React, { useEffect, useRef, useState } from 'react';
import { api } from '../../api.js';
import StageNav from '../StageNav.jsx';
import MusicCurveEditor from '../MusicCurveEditor.jsx';
import { isCompileDone } from '../../stages.js';

/**
 * Wizard stage 5: pick + shape the background music.
 *
 * The rendered video plays MUTED on the left — it's the visual reference
 * + scrub bar. Narration audio plays from a separate concat'd mp3 (clean,
 * doesn't have old music baked in). Music plays through a Web Audio gain
 * node whose value follows the curve sampled at video.currentTime.
 *
 * Net effect: you can scrub through the video, see exactly what's happening
 * on screen at each moment, and shape the music's volume to match the
 * narrative beats — all without recompiling.
 *
 * "Re-mix music" applies the current curve to the compiled output (fast —
 * only re-runs the audio mix step, not the whole pipeline).
 */
export default function MusicStage({ workflow: w, onBack, onChange, onNavigate }) {
  const scenes = w.storyScenes || [];
  const totalDurationSec = scenes.reduce(
    (sum, s) => sum + (Number(s.durationSec) || 5),
    0
  );

  const bgm = w.backgroundMusic || null;
  const [musicLibrary, setMusicLibrary] = useState([]);
  const [musicPath, setMusicPath] = useState(bgm?.path || '');
  const [curve, setCurve] = useState(
    bgm?.curve?.length
      ? bgm.curve
      : [{ t: 0, db: -30 }, { t: totalDurationSec, db: -30 }]
  );
  const [musicSavedAt, setMusicSavedAt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // Actual length of the compiled mp4 — overrides the scene-sum estimate
  // once the video metadata loads. Scenes can default to 5s each in the
  // estimate, and the real compiled length sometimes differs by a few
  // seconds, so we always prefer the video's own reported duration.
  const [videoDurationSec, setVideoDurationSec] = useState(0);
  const effectiveDuration = videoDurationSec || totalDurationSec || 30;

  // Refs for sync engine
  const videoRef = useRef(null);
  const narrationRef = useRef(null);
  const musicRef = useRef(null);
  const audioCtxRef = useRef(null);
  const gainRef = useRef(null);
  const rafRef = useRef(null);
  // Tracks which audio element is currently wired through WebAudio so we
  // can rebuild the graph when React swaps in a fresh <audio> (which it
  // does whenever the music src changes).
  const wiredElementRef = useRef(null);
  const [previewReady, setPreviewReady] = useState(false);
  const debounceRef = useRef(null);

  /**
   * Callback ref on the music <audio>. React calls this with the DOM
   * element on mount and with `null` on unmount. We rebuild the WebAudio
   * graph the first time we see a non-null element OR when the element
   * changes (different src after a track switch).
   */
  const musicElRef = (el) => {
    musicRef.current = el;
    if (!el) return;
    if (wiredElementRef.current === el) return; // already wired
    try {
      // Tear down previous graph (one context per element).
      if (audioCtxRef.current) {
        try { audioCtxRef.current.close(); } catch {}
        audioCtxRef.current = null;
        gainRef.current = null;
      }
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const src = ctx.createMediaElementSource(el);
      const gain = ctx.createGain();
      // Initial gain matches the current curve so we don't blast through
      // the speakers on the very first frame.
      gain.gain.value = sampleGain(curve, 0);
      src.connect(gain);
      gain.connect(ctx.destination);
      audioCtxRef.current = ctx;
      gainRef.current = gain;
      wiredElementRef.current = el;
    } catch (err) {
      console.warn('WebAudio init failed:', err.message);
    }
  };

  // Load music library + sync from server.
  useEffect(() => {
    api.listMusic().then(setMusicLibrary).catch(() => {});
  }, []);
  useEffect(() => {
    const b = w.backgroundMusic;
    setMusicPath(b?.path || '');
    setCurve(
      b?.curve?.length
        ? b.curve
        : [{ t: 0, db: -30 }, { t: totalDurationSec, db: -30 }]
    );
  }, [w.id]);

  // Persist changes (debounced).
  const saveBgm = (next) => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(async () => {
      try {
        await api.patchWorkflow(w.id, {
          backgroundMusic: next.path
            ? { path: next.path, curve: next.curve, loop: true, offsetSec: 0 }
            : null,
        });
        await onChange();
        setMusicSavedAt(Date.now());
      } catch (err) {
        setError('save: ' + err.message);
      }
    }, 400);
  };

  // Tear down the WebAudio graph on unmount. The graph itself is built by
  // the `musicElRef` callback ref whenever a fresh <audio> element mounts.
  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (audioCtxRef.current) audioCtxRef.current.close().catch(() => {});
    };
  }, []);

  const tickSync = () => {
    const video = videoRef.current;
    const narration = narrationRef.current;
    const music = musicRef.current;
    const gain = gainRef.current;
    const ctx = audioCtxRef.current;
    if (video && gain && ctx) {
      const t = video.currentTime;
      const target = sampleGain(curve, t);
      gain.gain.setTargetAtTime(target, ctx.currentTime, 0.02);
      // Keep narration glued to video — they should both be at the same
      // timeline position. setting currentTime mid-play is cheap.
      if (narration && Math.abs(narration.currentTime - t) > 0.15) {
        narration.currentTime = t;
      }
      // Keep music looping under the video, jump if drifted by more than
      // half a second from where it should be.
      if (music && music.duration > 0) {
        const expected = t % music.duration;
        if (Math.abs(music.currentTime - expected) > 0.5) {
          music.currentTime = expected;
        }
      }
    }
    rafRef.current = requestAnimationFrame(tickSync);
  };

  const onVideoPlay = async () => {
    const ctx = audioCtxRef.current;
    if (ctx?.state === 'suspended') await ctx.resume();
    const t = videoRef.current?.currentTime || 0;
    const narration = narrationRef.current;
    const music = musicRef.current;
    if (narration) {
      narration.currentTime = t;
      narration.play().catch(() => {});
    }
    if (music && music.duration > 0) {
      music.currentTime = t % music.duration;
      music.play().catch(() => {});
    } else if (music) {
      music.play().catch(() => {});
    }
    if (!rafRef.current) rafRef.current = requestAnimationFrame(tickSync);
  };
  const onVideoPause = () => {
    narrationRef.current?.pause();
    musicRef.current?.pause();
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  };
  const onVideoSeek = () => {
    const t = videoRef.current?.currentTime || 0;
    if (narrationRef.current) narrationRef.current.currentTime = t;
    if (musicRef.current && musicRef.current.duration > 0) {
      musicRef.current.currentTime = t % musicRef.current.duration;
    }
  };

  const onPickMusic = (newPath) => {
    setMusicPath(newPath);
    // If the user hasn't shaped a curve yet, seed with the standard template
    // so each new video gets the Genghis-style mix automatically.
    const nextCurve = isFlatPlaceholder(curve)
      ? buildStandardCurve(effectiveDuration)
      : curve;
    if (nextCurve !== curve) setCurve(nextCurve);
    saveBgm({ path: newPath, curve: nextCurve });
  };
  const onResetStandard = () => {
    const next = buildStandardCurve(effectiveDuration);
    setCurve(next);
    if (musicPath) saveBgm({ path: musicPath, curve: next });
  };
  const onCurveChange = (newCurve) => {
    setCurve(newCurve);
    if (musicPath) saveBgm({ path: musicPath, curve: newCurve });
  };
  const onClearMusic = () => {
    setMusicPath('');
    setCurve([{ t: 0, db: -30 }, { t: effectiveDuration, db: -30 }]);
    saveBgm({ path: '', curve: [] });
  };

  // Once we know the real video length, stretch the curve's last breakpoint
  // out to that length if it's currently shorter (so the editor doesn't
  // render a dead zone past the last point) — but only if the user hasn't
  // explicitly placed a point past it.
  useEffect(() => {
    if (!videoDurationSec || !curve?.length) return;
    // If the curve is still the flat placeholder, swap it for the standard
    // template (now that we know the real video length).
    if (isFlatPlaceholder(curve)) {
      const next = buildStandardCurve(videoDurationSec);
      setCurve(next);
      if (musicPath) saveBgm({ path: musicPath, curve: next });
      return;
    }
    const last = curve[curve.length - 1];
    if (last.t < videoDurationSec - 0.5) {
      const next = [...curve.slice(0, -1), { ...last, t: videoDurationSec }];
      setCurve(next);
      if (musicPath) saveBgm({ path: musicPath, curve: next });
    }
  }, [videoDurationSec]);
  const onUploadMusic = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const m = await api.uploadMusic(file);
      const lib = await api.listMusic();
      setMusicLibrary(lib);
      onPickMusic(m.path);
    } catch (err) {
      setError('upload: ' + err.message);
    }
    e.target.value = '';
  };

  // Fast path: re-mix audio (SFX + music + curve) over the existing
  // silent-with-VFX baseline. Runs in ~10-30s vs the 5-15min full
  // recompile. For visual-effect changes the user still uses the
  // Compile stage's Re-compile button.
  const onApply = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.applySfx(w.id);
      await onChange();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const currentTrack = musicLibrary.find((m) => m.path === musicPath);
  const isRendering = w.status === 'rendering';

  if (!isCompileDone(w)) {
    return (
      <div className="detail-page">
        <button className="back-link" onClick={onBack}>← Back to list</button>
        <StageNav workflow={w} current="music" onNavigate={onNavigate} />
        <section className="script-section">
          <h2>🎵 Background music</h2>
          <p className="settings-hint">
            Compile the video first — this stage lets you shape music on top of the rendered video.
          </p>
        </section>
      </div>
    );
  }

  return (
    <div className="detail-page">
      <button className="back-link" onClick={onBack}>← Back to list</button>
      <StageNav workflow={w} current="music" onNavigate={onNavigate} />

      <section className="script-section">
        <h2>🎵 Background music</h2>
        <p className="settings-hint">
          Optional. Plays a track under the narration with a per-time volume
          envelope. Watch the video while you shape the curve — narration
          and music stay synced live. Apply when happy.
        </p>

        <div className="music-stage-layout">
          {/* Left: video preview */}
          <div className="music-stage-video">
            {w.outputUrl ? (
              <video
                ref={videoRef}
                src={w.outputUrl}
                controls
                muted
                preload="metadata"
                onPlay={onVideoPlay}
                onPause={onVideoPause}
                onSeeked={onVideoSeek}
                onLoadedData={() => setPreviewReady(true)}
                onLoadedMetadata={(e) => {
                  const d = e.target.duration;
                  if (Number.isFinite(d) && d > 0) setVideoDurationSec(d);
                }}
                onDurationChange={(e) => {
                  const d = e.target.duration;
                  if (Number.isFinite(d) && d > 0) setVideoDurationSec(d);
                }}
                className="music-video-player"
              />
            ) : (
              <div className="list-empty">No compiled video yet.</div>
            )}
            <p className="hint" style={{ marginTop: 8, lineHeight: 1.5 }}>
              The video is muted on purpose — the audio you hear comes from
              the clean narration track + your music with the live envelope
              applied. (The compiled mp4's bundled audio may have an older
              music mix baked in.)
            </p>
          </div>

          {/* Right: music controls + curve */}
          <div className="music-stage-controls">
            <div className="music-controls">
              <label className="block-label" style={{ flex: 1 }}>
                Track
                <select
                  value={musicPath}
                  onChange={(e) => onPickMusic(e.target.value)}
                  className="text-input"
                >
                  <option value="">— no music —</option>
                  {musicLibrary.map((m) => (
                    <option key={m.path} value={m.path}>
                      {m.name} ({m.sizeKb} KB)
                    </option>
                  ))}
                </select>
              </label>
              <label className="secondary music-upload-btn">
                ⬆ Upload
                <input
                  type="file"
                  accept="audio/*"
                  onChange={onUploadMusic}
                  style={{ display: 'none' }}
                />
              </label>
              {musicPath && (
                <button
                  type="button"
                  className="secondary"
                  onClick={onResetStandard}
                  title="Replace the curve with the standard template, scaled to this video's length"
                >
                  ↺ Standard
                </button>
              )}
              {musicPath && (
                <button type="button" className="secondary" onClick={onClearMusic}>
                  ✕
                </button>
              )}
            </div>

            {musicPath && (
              <MusicCurveEditor
                durationSec={Math.max(5, effectiveDuration)}
                curve={curve}
                onChange={onCurveChange}
                audioUrl={currentTrack?.url}
              />
            )}
          </div>
        </div>

        {/* Hidden audio sources that the sync engine drives */}
        <audio
          ref={narrationRef}
          src={`/api/workflows/${w.id}/narration-audio?v=${encodeURIComponent(w.narrationUpdatedAt || '')}`}
          preload="auto"
          style={{ display: 'none' }}
        />
        {musicPath && currentTrack?.url && (
          <audio
            ref={musicElRef}
            src={currentTrack.url}
            preload="auto"
            crossOrigin="anonymous"
            loop
            style={{ display: 'none' }}
          />
        )}
      </section>

      {error && <div className="error">{error}</div>}

      <div className="stage-actions">
        <span className="story-editor-status">
          {isRendering
            ? 'Applying music to video…'
            : musicSavedAt
              ? '✓ Curve saved — click Apply to bake it into the video'
              : musicPath
                ? 'Shape the curve, then click Apply'
                : 'Pick a track to begin (optional)'}
        </span>
        <div className="stage-actions-right">
          <button
            className="secondary"
            disabled={busy || isRendering}
            onClick={() => onNavigate('compile')}
          >
            ← Back to compile
          </button>
          <button
            disabled={busy || isRendering || !musicPath}
            onClick={onApply}
            title={
              !musicPath
                ? 'Pick a track first'
                : 'Re-mixes the audio (SFX + music + curve) over the existing video — ~10-30s, no full recompile. For visual-effect changes, use the Compile stage instead.'
            }
          >
            {busy || isRendering ? 'Re-mixing audio…' : '🎵 Apply music (fast re-mix)'}
          </button>
          <button
            className="secondary"
            disabled={busy || isRendering}
            onClick={() => onNavigate('upload')}
          >
            Next: Upload →
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Standard music-bed curve, scaled to any video length.
 *
 * Extracted from the Genghis Khan workflow (the one that sounded right):
 *   • Loud sting at t=0 → drops to bed by t=1.3s
 *   • Bed at ~-10dB through the body
 *   • Bumps back up to ~-5dB near the very end (the punch line)
 *   • Hard fade to -41dB at the exact end
 *
 * The head (intro sting) and tail (final bump + fade) are anchored to
 * absolute offsets — they should feel the same length regardless of the
 * video — and the body stretches to fill whatever's left in between.
 */
export function buildStandardCurve(durationSec) {
  const D = Math.max(2, durationSec || 30);
  const HEAD_SEC = 1.3;            // length of the intro sting
  const BED_END_FROM_END = 3.66;   // where the body ends before the bump
  const BUMP_FROM_END = 1.63;      // bump just before the fade
  // Short videos: collapse to a simpler shape so the segments don't overlap.
  if (D < HEAD_SEC + BED_END_FROM_END + 1) {
    return [
      { t: 0, db: 0.6 },
      { t: Math.min(HEAD_SEC, D * 0.1), db: -10.5 },
      { t: Math.max(D * 0.5, D - 0.5), db: -10.5 },
      { t: D, db: -41 },
    ];
  }
  return [
    { t: 0,                       db: 0.6 },
    { t: HEAD_SEC,                db: -10.8 },
    { t: D - BED_END_FROM_END,    db: -10.2 },
    { t: D - BUMP_FROM_END,       db: -5.1 },
    { t: D,                       db: -41 },
  ];
}

/** Heuristic — has the user actually shaped this curve, or is it the flat
 *  placeholder we seed when a workflow first lands on this stage? */
function isFlatPlaceholder(curve) {
  if (!curve || curve.length === 0) return true;
  if (curve.length > 2) return false;
  const dbs = curve.map((p) => p.db);
  const flat = dbs.every((db) => Math.abs(db - dbs[0]) < 0.01);
  return flat;
}

function sampleGain(curve, t) {
  const pts = [...(curve || [])].sort((a, b) => a.t - b.t);
  if (!pts.length) return 0.0316;
  if (t <= pts[0].t) return Math.pow(10, pts[0].db / 20);
  if (t >= pts[pts.length - 1].t)
    return Math.pow(10, pts[pts.length - 1].db / 20);
  for (let i = 1; i < pts.length; i++) {
    if (t < pts[i].t) {
      const a = pts[i - 1];
      const b = pts[i];
      const f = (t - a.t) / Math.max(1e-6, b.t - a.t);
      const db = a.db + (b.db - a.db) * f;
      return Math.pow(10, db / 20);
    }
  }
  return Math.pow(10, pts[pts.length - 1].db / 20);
}
