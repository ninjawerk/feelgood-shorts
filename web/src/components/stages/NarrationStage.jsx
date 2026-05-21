import React, { useEffect, useRef, useState } from 'react';
import { api } from '../../api.js';
import StageNav from '../StageNav.jsx';
import { isNarrationStale } from '../../stages.js';

// Mood no longer affects narration speed — CosyVoice 2 handles emotional
// inflection via per-mood instruction prompts ("speak in a sad tone…"),
// so layering a speed multiplier on top was redundant and fought the
// model's own cadence. We still slow the last two beats slightly for
// narrative payoff (position-based, not mood-based).
const MOOD_BADGE = {
  sad: { color: '#7a9cd9', label: '😢 sad' },
  tender: { color: '#d99cbb', label: '🤍 tender' },
  awe: { color: '#a99cd9', label: '✨ awe' },
  tense: { color: '#d9a07a', label: '⚡ tense' },
  hopeful: { color: '#9cd9a0', label: '🌅 hopeful' },
  neutral: { color: '#a8aebb', label: '· neutral' },
  excited: { color: '#f5c542', label: '🔥 excited' },
  triumphant: { color: '#e9b04a', label: '🏆 triumphant' },
};

function effectiveSceneSpeed(_mood, sceneIdx, totalScenes, baseSpeed) {
  let posMult = 1.0;
  if (sceneIdx === totalScenes - 1) posMult = 0.88;
  else if (sceneIdx === totalScenes - 2) posMult = 0.94;
  return Math.max(0.55, Math.min(1.75, (baseSpeed || 1.0) * posMult));
}

/**
 * Wizard stage 3: review and edit the narration transcript. Voice and
 * speed live here too. Per-scene audio preview by clicking ▶. Re-narrate
 * regenerates TTS for all scenes (using pronunciation glossary), then
 * forces a recompile on the next stage.
 */
export default function NarrationStage({ workflow: w, onBack, onChange, onNavigate }) {
  const [scenes, setScenes] = useState(() => [...(w.storyScenes || [])]);
  const [voice, setVoice] = useState(w.voiceSettings?.voice || '');
  // Slider position falls back to the GLOBAL TTS_BASE_SPEED when there's
  // no per-workflow override — that way it shows the speed narration will
  // actually run at, not a misleading 1.00× while the engine uses 1.5×.
  // baseSpeed is fetched from the server below.
  const [baseSpeed, setBaseSpeed] = useState(1.0);
  const [speed, setSpeed] = useState(w.voiceSettings?.speed || 1.0);
  const [voices, setVoices] = useState([]);
  const [provider, setProvider] = useState('');
  const [previewVoice, setPreviewVoice] = useState(null);
  const previewAudioRef = useRef(null);
  const sceneAudioRef = useRef(null);
  const [playingSceneIdx, setPlayingSceneIdx] = useState(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    setScenes([...(w.storyScenes || [])]);
    setVoice(w.voiceSettings?.voice || '');
    // Show the effective speed: per-workflow override if set, else global default.
    setSpeed(w.voiceSettings?.speed || baseSpeed);
  }, [w.id, (w.storyScenes || []).length, baseSpeed]);

  useEffect(() => {
    api.listVoices().then((r) => {
      setVoices(r.voices || []);
      setProvider(r.provider || '');
      if (typeof r.baseSpeed === 'number' && r.baseSpeed > 0) {
        setBaseSpeed(r.baseSpeed);
        // If the user hasn't set an override, snap the slider to the new
        // base speed so the displayed value matches what TTS actually uses.
        if (!w.voiceSettings?.speed) setSpeed(r.baseSpeed);
      }
    }).catch(() => {});
  }, []);

  const onSceneChange = (i, patch) =>
    setScenes((prev) => prev.map((s, idx) => (idx === i ? { ...s, ...patch } : s)));

  const saveDraft = async () => {
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      await api.patchWorkflow(w.id, {
        storyScenes: scenes,
        // When the slider matches the global base speed (or is 1.0), save
        // null so this workflow inherits the global TTS_BASE_SPEED + mood
        // multipliers. Only deliberate slider drags away from the default
        // produce a per-workflow override.
        voiceSettings: {
          voice: voice || null,
          speed:
            !speed ||
            Math.abs(speed - baseSpeed) < 0.001 ||
            Math.abs(speed - 1.0) < 0.001
              ? null
              : speed,
        },
      });
      await onChange();
      setSaved(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const onPreviewVoice = (voiceId) => {
    if (!voiceId) return;
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
    }
    if (previewVoice === voiceId) {
      setPreviewVoice(null);
      return;
    }
    setPreviewVoice(voiceId);
    const audio = new Audio(`/api/tts/preview/${encodeURIComponent(voiceId)}`);
    previewAudioRef.current = audio;
    audio.onended = () => setPreviewVoice((v) => (v === voiceId ? null : v));
    audio.onerror = () => setPreviewVoice((v) => (v === voiceId ? null : v));
    audio.play().catch(() => setPreviewVoice((v) => (v === voiceId ? null : v)));
  };

  const onPlayScene = (i) => {
    // Stop whatever's currently playing
    if (sceneAudioRef.current) {
      try {
        sceneAudioRef.current.pause();
      } catch {}
      sceneAudioRef.current = null;
    }
    if (playingSceneIdx === i) {
      // Toggle off if same scene clicked twice
      setPlayingSceneIdx(null);
      return;
    }
    const url = `/api/workflows/${w.id}/scene-audio/${i}?v=${Date.now()}`;
    const a = new Audio();
    a.preload = 'auto';
    sceneAudioRef.current = a;
    a.addEventListener('ended', () => {
      setPlayingSceneIdx((cur) => (cur === i ? null : cur));
    });
    a.addEventListener('error', (e) => {
      console.error('[scene-audio]', i, 'error:', a.error, e);
      setError(
        `Couldn't play scene ${i + 1} audio (code ${a.error?.code ?? '?'}). Is the server restarted?`
      );
      setPlayingSceneIdx((cur) => (cur === i ? null : cur));
    });
    a.src = url;
    setPlayingSceneIdx(i);
    setError(null);
    a.play()
      .then(() => {
        console.log('[scene-audio]', i, 'playing');
      })
      .catch((err) => {
        console.error('[scene-audio]', i, 'play() rejected:', err);
        setError(`Couldn't start scene ${i + 1} audio: ${err.message}`);
        setPlayingSceneIdx((cur) => (cur === i ? null : cur));
      });
  };

  const reNarrate = async () => {
    if (!confirm('Re-narrate every scene with the current voice + transcript? ~5 min.')) return;
    setBusy(true);
    setError(null);
    try {
      await saveDraft();
      await api.rerenderAudio(w.id);
      await onChange();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  // Re-narrate a single scene. Faster than the full loop and lets the
  // user iterate per-scene without nuking the rest of the audio.
  const reNarrateScene = async (i) => {
    setBusy(true);
    setError(null);
    try {
      await saveDraft();
      await api.rerenderSceneAudio(w.id, i);
      await onChange();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const narrationStale = isNarrationStale(w);

  return (
    <div className="detail-page">
      <button className="back-link" onClick={onBack}>← Back to list</button>
      <StageNav workflow={w} current="narration" onNavigate={onNavigate} />

      {narrationStale && (
        <div className="stale-banner">
          <span className="stale-banner-icon">⚠</span>
          <div className="stale-banner-body">
            <div className="stale-banner-title">Images were updated</div>
            <div className="stale-banner-hint">
              Review the transcript below. If it still fits, click <strong>🎤 Re-narrate all</strong>
              {' '}to refresh audio for compile. (Or skip if narration text didn't change.)
            </div>
          </div>
          <button disabled={busy || saving} onClick={reNarrate}>
            🎤 Re-narrate all
          </button>
        </div>
      )}

      {w.progress && (
        <div className="workflow-progress">
          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${Math.max(2, w.progress.percent)}%` }} />
          </div>
          <div className="progress-label">
            {w.progress.label}{' '}
            <span className="progress-percent">{Math.round(w.progress.percent)}%</span>
          </div>
        </div>
      )}

      <section className="script-section">
        <h2>🎙 Voice</h2>
        <p className="settings-hint">
          {provider === 'kokoro'
            ? 'Pick a Kokoro voice and speed. Click any chip to hear a sample.'
            : 'Voice settings depend on TTS_PROVIDER in .env.'}
        </p>
        <div className="voice-row">
          <label className="block-label">
            Voice
            <div className="voice-select-row">
              <select
                value={voice}
                onChange={(e) => {
                  setVoice(e.target.value);
                  saveDraft();
                }}
              >
                <option value="">(use .env default)</option>
                {voices.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="secondary voice-preview-btn"
                onClick={() => onPreviewVoice(voice)}
                disabled={!voice}
              >
                {previewVoice === voice ? '⏸ Stop' : '▶ Preview'}
              </button>
            </div>
            {voices.length > 0 && (
              <div className="voice-chip-row">
                {voices.map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    className={`voice-chip ${voice === v.id ? 'active' : ''}`}
                    onClick={() => {
                      setVoice(v.id);
                      saveDraft();
                      onPreviewVoice(v.id);
                    }}
                  >
                    {previewVoice === v.id ? '◼' : '▶'} {v.label}
                  </button>
                ))}
              </div>
            )}
          </label>
          <label className="block-label">
            Speed{' '}
            <span className="hint">
              (base — mood + position multipliers stack on top per scene)
            </span>
            <div className="speed-row">
              <input
                type="range"
                min="0.5"
                max="2.0"
                step="0.05"
                value={speed}
                onChange={(e) => setSpeed(parseFloat(e.target.value))}
                onMouseUp={() => saveDraft()}
              />
              <span className="speed-value">
                {speed.toFixed(2)}×
                {Math.abs(speed - baseSpeed) < 0.001 && (
                  <span className="hint" style={{ marginLeft: 6, fontSize: 11 }}>
                    (global default)
                  </span>
                )}
              </span>
            </div>
          </label>
        </div>
      </section>

      <section className="script-section">
        <h2>📝 Transcript</h2>
        <p className="settings-hint">
          Edit any scene's narration text. Re-narrate to apply changes to the audio.
        </p>
        <div className="scene-rows">
          {scenes.map((s, i) => {
            const clip = (w.clips || []).find((c) => c.index === i);
            const mood = (s.mood || 'neutral').toLowerCase();
            const badge = MOOD_BADGE[mood] || MOOD_BADGE.neutral;
            // Use the per-workflow override if set; otherwise the global baseSpeed.
            const effBase = w.voiceSettings?.speed || baseSpeed;
            const sceneSpeed = effectiveSceneSpeed(mood, i, scenes.length, effBase);
            const isRendering = w.status === 'rendering';
            return (
              <div key={i} className="scene-row">
                <div className="scene-row-media">
                  {clip?.thumbUrl ? (
                    <img src={clip.thumbUrl} alt="" className="scene-thumb" />
                  ) : (
                    <div className="clip empty"><span>…</span></div>
                  )}
                  <button
                    type="button"
                    className="secondary scene-audio-btn"
                    onClick={() => onPlayScene(i)}
                    disabled={!s.narrated}
                    title={s.narrated ? 'Play this scene\'s narration' : 'Scene has not been narrated yet'}
                  >
                    {playingSceneIdx === i ? '◼ Stop' : '▶ Play audio'}
                  </button>
                  <button
                    type="button"
                    className="secondary scene-audio-btn"
                    onClick={() => reNarrateScene(i)}
                    disabled={busy || isRendering}
                    title={s.narrated ? 'Re-record just this scene' : 'Record narration for this scene'}
                  >
                    {s.narrated ? '🔁 Re-narrate' : '🎤 Narrate'}
                  </button>
                </div>
                <div className="scene-row-body">
                  <div className="scene-row-head">
                    <span className="story-scene-num">{i + 1}</span>
                    <span
                      className={`scene-narrated-badge ${s.narrated ? 'narrated' : 'not-narrated'}`}
                      title={s.narrated ? 'Audio file exists on disk' : 'No audio yet — click Narrate to generate'}
                    >
                      {s.narrated ? '✓ narrated' : '○ not narrated'}
                    </span>
                    <span
                      className="mood-badge"
                      style={{
                        color: badge.color,
                        borderColor: badge.color + '66',
                        background: badge.color + '14',
                      }}
                      title={`Mood: ${mood} (shapes inflection via CosyVoice instruction). Speed: ${sceneSpeed.toFixed(2)}× (position-based — last two beats slow slightly for payoff).`}
                    >
                      {badge.label}
                    </span>
                    <span className="mood-speed">{sceneSpeed.toFixed(2)}×</span>
                  </div>
                  <label className="block-label">
                    🎤 Narration
                    <textarea
                      rows={3}
                      value={s.narration || ''}
                      onChange={(e) => onSceneChange(i, { narration: e.target.value })}
                      onBlur={saveDraft}
                    />
                  </label>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {error && <div className="error">{error}</div>}

      <div className="stage-actions">
        <span className="story-editor-status">
          {saving ? 'Saving…' : saved ? '✓ Draft saved' : ' '}
        </span>
        <div className="stage-actions-right">
          <button className="secondary" disabled={busy} onClick={() => onNavigate('images')}>
            ← Back to images
          </button>
          <button className="secondary" disabled={busy || saving} onClick={reNarrate}>
            🎤 Re-narrate all
          </button>
          <button onClick={() => onNavigate('compile')} disabled={busy || saving}>
            Next: Compile →
          </button>
        </div>
      </div>
    </div>
  );
}
