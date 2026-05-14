import React, { useEffect, useRef, useState } from 'react';
import { api } from '../../api.js';
import StageNav from '../StageNav.jsx';
import { isNarrationStale } from '../../stages.js';

/**
 * Wizard stage 3: review and edit the narration transcript. Voice and
 * speed live here too. Per-scene audio preview by clicking ▶. Re-narrate
 * regenerates TTS for all scenes (using pronunciation glossary), then
 * forces a recompile on the next stage.
 */
export default function NarrationStage({ workflow: w, onBack, onChange, onNavigate }) {
  const [scenes, setScenes] = useState(() => [...(w.storyScenes || [])]);
  const [voice, setVoice] = useState(w.voiceSettings?.voice || '');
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
    setSpeed(w.voiceSettings?.speed || 1.0);
  }, [w.id, (w.storyScenes || []).length]);

  useEffect(() => {
    api.listVoices().then((r) => {
      setVoices(r.voices || []);
      setProvider(r.provider || '');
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
        voiceSettings: { voice: voice || null, speed: speed || null },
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
            Speed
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
              <span className="speed-value">{speed.toFixed(2)}×</span>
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
                  >
                    {playingSceneIdx === i ? '◼ Stop' : '▶ Play audio'}
                  </button>
                </div>
                <div className="scene-row-body">
                  <div className="scene-row-head">
                    <span className="story-scene-num">{i + 1}</span>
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
