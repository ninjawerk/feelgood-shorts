import React, { useEffect, useRef, useState } from 'react';

/**
 * Live preview of narration + background-music mix.
 *
 * Props:
 *   narrationUrl  URL returning the concatenated narration as an mp3
 *                 (ffmpeg-side-built; see /api/workflows/:id/narration-audio)
 *   musicUrl      URL of the chosen music track
 *   curve         array of breakpoints [{t, db}]
 *   durationSec   total video length
 *
 * Approach:
 *   - <audio> element for narration plays at fixed gain — it's the
 *     "timeline" the user hears
 *   - <audio> for music routed through a Web Audio GainNode whose value
 *     is updated each animation frame from the curve, sampled at the
 *     narration audio's currentTime
 *   - Play / pause / seek on the narration drives the music
 *
 * Limitations:
 *   - Doesn't account for compile-time SFX
 *   - Audio context auto-suspends until first user gesture (handled by
 *     resume() in the play handler)
 */
export default function MusicMixPreview({
  narrationUrl,
  musicUrl,
  curve,
  durationSec = 30,
}) {
  const narrationRef = useRef(null);
  const musicRef = useRef(null);
  const ctxRef = useRef(null);
  const gainRef = useRef(null);
  const rafRef = useRef(null);
  const sourceConnectedRef = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);

  // Build the WebAudio graph once both audio elements are mounted.
  useEffect(() => {
    if (!narrationRef.current || !musicRef.current) return;
    if (sourceConnectedRef.current) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const src = ctx.createMediaElementSource(musicRef.current);
      const gain = ctx.createGain();
      gain.gain.value = 0.0316; // -30 dB default
      src.connect(gain);
      gain.connect(ctx.destination);
      ctxRef.current = ctx;
      gainRef.current = gain;
      sourceConnectedRef.current = true;
    } catch (err) {
      // Likely happens if the source has already been bound to a previous
      // context (HMR reload). Safe to swallow — the user can refresh.
      console.warn('WebAudio init failed:', err.message);
    }
  }, [narrationUrl, musicUrl]);

  // Tear down RAF on unmount.
  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      if (ctxRef.current) ctxRef.current.close().catch(() => {});
    };
  }, []);

  // Compute gain (linear amplitude) from the curve at time t.
  const sampleCurve = (t) => {
    const pts = [...(curve || [])].sort((a, b) => a.t - b.t);
    if (!pts.length) return 0.0316; // -30 dB fallback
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
  };

  const tickGain = () => {
    const n = narrationRef.current;
    const g = gainRef.current;
    if (n && g) {
      const target = sampleCurve(n.currentTime);
      // Glide ~50ms to avoid clicks on sudden curve changes
      g.gain.setTargetAtTime(target, ctxRef.current.currentTime, 0.02);
    }
    rafRef.current = requestAnimationFrame(tickGain);
  };

  const play = async () => {
    const n = narrationRef.current;
    const m = musicRef.current;
    const ctx = ctxRef.current;
    if (!n || !m || !ctx) return;
    if (ctx.state === 'suspended') await ctx.resume();
    // Sync music to narration's current time
    try {
      m.currentTime = n.currentTime % Math.max(1, m.duration || durationSec);
    } catch {}
    await Promise.all([n.play(), m.play()]).catch(() => {});
    setPlaying(true);
    rafRef.current = requestAnimationFrame(tickGain);
  };
  const pause = () => {
    narrationRef.current?.pause();
    musicRef.current?.pause();
    setPlaying(false);
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
  };
  const onSeek = () => {
    // When user scrubs narration, jump music to match.
    const n = narrationRef.current;
    const m = musicRef.current;
    if (!n || !m) return;
    try {
      m.currentTime = n.currentTime % Math.max(1, m.duration || durationSec);
    } catch {}
  };

  return (
    <div className="music-preview">
      <div className="music-preview-row">
        <button
          type="button"
          className={playing ? 'secondary' : ''}
          onClick={playing ? pause : play}
          disabled={!ready}
          style={{ minWidth: 130 }}
        >
          {playing ? '⏸ Pause preview' : '▶ Play preview'}
        </button>
        <span className="hint">
          Narration + music with your curve, live. (Doesn't include SFX.)
        </span>
      </div>
      <audio
        ref={narrationRef}
        src={narrationUrl}
        controls
        onCanPlay={() => setReady(true)}
        onSeeked={onSeek}
        onPause={() => setPlaying(false)}
        onEnded={pause}
        className="music-preview-track"
      />
      <audio
        ref={musicRef}
        src={musicUrl}
        loop
        crossOrigin="anonymous"
        preload="auto"
      />
    </div>
  );
}
