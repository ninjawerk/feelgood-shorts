import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import ClipTile from './ClipTile.jsx';

const STATUS_EMOJI = {
  preparing: '🔍',
  'script-ready': '📝',
  'variants-ready': '✨',
  ready: '✨',
  rendering: '🎬',
  done: '🎉',
  failed: '⚠️',
};

export default function WorkflowCard({ workflow: w, profiles, onChange, onOpenUploader }) {
  const ytConnected = profiles.length > 0;
  const assignedProfile = profiles.find((p) => p.id === w.profileId) || null;
  const uploadedProfile = profiles.find((p) => p.id === w.youtube?.profileId) || null;

  const [style, setStyle] = useState(w.storyContext?.style || '');
  const [character, setCharacter] = useState(w.storyContext?.character || '');
  const [qualityHints, setQualityHints] = useState(w.storyContext?.qualityHints || '');
  const [scenes, setScenes] = useState(() => [...(w.storyScenes || [])]);
  const [voice, setVoice] = useState(w.voiceSettings?.voice || '');
  const [baseSpeed, setBaseSpeed] = useState(1.0);
  const [speed, setSpeed] = useState(w.voiceSettings?.speed || 1.0);
  const [voices, setVoices] = useState([]);
  const [provider, setProvider] = useState('');
  const [previewVoice, setPreviewVoice] = useState(null);
  const previewAudioRef = useRef(null);

  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState(null);

  // Resync local editor state when the workflow object identity/status changes
  // (e.g. after server-side regeneration). Don't resync on every poll — that
  // would clobber in-progress typing.
  const lastSyncKey = useRef('');
  useEffect(() => {
    const key = `${w.id}|${w.status}|${(w.storyScenes || []).length}`;
    if (key === lastSyncKey.current) return;
    lastSyncKey.current = key;
    setStyle(w.storyContext?.style || '');
    setCharacter(w.storyContext?.character || '');
    setQualityHints(w.storyContext?.qualityHints || '');
    setScenes([...(w.storyScenes || [])]);
    setVoice(w.voiceSettings?.voice || '');
    // Show the effective speed: per-workflow override if set, else global default.
    setSpeed(w.voiceSettings?.speed || baseSpeed);
  }, [w.id, w.status, (w.storyScenes || []).length, baseSpeed]);

  useEffect(() => {
    api
      .listVoices()
      .then((r) => {
        setVoices(r.voices || []);
        setProvider(r.provider || '');
        if (typeof r.baseSpeed === 'number' && r.baseSpeed > 0) {
          setBaseSpeed(r.baseSpeed);
          if (!w.voiceSettings?.speed) setSpeed(r.baseSpeed);
        }
      })
      .catch(() => {});
  }, []);

  const saveDraft = async (next) => {
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      await api.patchWorkflow(w.id, {
        storyContext: {
          style: next.style,
          character: next.character,
          qualityHints: next.qualityHints,
        },
        storyScenes: next.scenes,
        // Slider matching the global baseSpeed (or 1.0) means "inherit
        // global default", not "lock to that exact value as an override".
        voiceSettings: {
          voice: next.voice || null,
          speed:
            !next.speed ||
            Math.abs(next.speed - baseSpeed) < 0.001 ||
            Math.abs(next.speed - 1.0) < 0.001
              ? null
              : next.speed,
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

  const onBlurSave = () =>
    saveDraft({ style, character, qualityHints, scenes, voice, speed });

  const onSceneChange = (i, patch) => {
    setScenes((prev) => prev.map((s, idx) => (idx === i ? { ...s, ...patch } : s)));
  };

  const wrap = (fn) => async () => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await onChange();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const onProfileChange = async (e) => {
    await api.patchWorkflow(w.id, { profileId: e.target.value || null });
    onChange();
  };

  const onRegenerateScene = async (i) => {
    try {
      await api.regenerateScene(w.id, i);
      await onChange();
    } catch (err) {
      setError(err.message);
    }
  };

  const onRerenderScene = async (i) => {
    try {
      await api.rerenderScene(w.id, i);
      await onChange();
    } catch (err) {
      setError(err.message);
    }
  };

  const onPreviewVoice = (voiceId) => {
    if (!voiceId) return;
    // Stop any currently-playing preview
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current = null;
    }
    if (previewVoice === voiceId) {
      // Toggle off if same voice clicked twice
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

  const onRerenderAudio = async () => {
    if (
      !confirm(
        'Re-narrate every scene with the current voice + pronunciations? Images are kept, only audio + scene clips + final video are rebuilt. Takes ~5 min.'
      )
    )
      return;
    try {
      // Save voice selection first so the rerender picks it up
      await saveDraft({ style, character, qualityHints, scenes, voice, speed });
      await api.rerenderAudio(w.id);
      await onChange();
    } catch (err) {
      setError(err.message);
    }
  };

  const onAnimateScene = async (i) => {
    if (!confirm(`Animate scene ${i + 1} with the Wan video model? This takes ~2-5 min.`)) return;
    try {
      await api.animateScene(w.id, i);
      await onChange();
    } catch (err) {
      setError(err.message);
    }
  };

  const isFirstRun = w.status === 'script-ready';
  const generateLabel = isFirstRun
    ? '🎬 Generate images & narration'
    : '🔄 Apply changes & regenerate';

  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      await saveDraft({ style, character, qualityHints, scenes, voice, speed });
      if (isFirstRun) {
        await api.startStoryGeneration(w.id);
      } else {
        await api.regenerateAssets(w.id);
      }
      await onChange();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const canApprove = w.status === 'ready';
  const canUpload = w.status === 'done' && (!w.youtube || w.youtube.status === 'failed');
  const showEditor = w.sourceMode === 'story' || (scenes && scenes.length > 0);

  const sceneRows = scenes.length
    ? scenes
    : Array.from({ length: 10 }, () => ({ imagePrompt: '', narration: '', composedPrompt: '', durationSec: 5 }));

  return (
    <article className="card story-card">
      <div className="card-head">
        <span className={`status ${w.status}`}>
          {STATUS_EMOJI[w.status] || ''} {w.status}
        </span>
        <span className="created">{new Date(w.createdAt).toLocaleString()}</span>
      </div>

      {w.progress && (
        <div className="workflow-progress">
          <div className="progress-track">
            <div
              className="progress-fill"
              style={{ width: `${Math.max(2, w.progress.percent)}%` }}
            />
          </div>
          <div className="progress-label">
            {w.progress.label}{' '}
            <span className="progress-percent">{Math.round(w.progress.percent)}%</span>
          </div>
        </div>
      )}

      {w.status === 'done' && w.outputUrl && (
        <video className="preview" controls src={w.outputUrl} />
      )}

      {w.prompt && (
        <section className="script-section">
          <h2>📖 Story prompt</h2>
          <div className="story-prompt-readonly">"{w.prompt}"</div>
        </section>
      )}

      {showEditor && (
        <>
          <section className="script-section">
            <h2>🌍 World building</h2>
            <p className="settings-hint">
              Style + character are prepended to every scene's image prompt so all scenes
              share one look.
            </p>
            <label className="block-label">
              🎨 Style
              <textarea
                rows={2}
                value={style}
                onChange={(e) => setStyle(e.target.value)}
                onBlur={onBlurSave}
                placeholder="e.g. soft watercolor storybook, warm afternoon light"
              />
            </label>
            <label className="block-label">
              👤 Character
              <textarea
                rows={2}
                value={character}
                onChange={(e) => setCharacter(e.target.value)}
                onBlur={onBlurSave}
                placeholder="e.g. a single small red fox with a blue knitted scarf and amber eyes"
              />
            </label>
            <label className="block-label">
              🧪 Image suffix <span className="hint">(appended to every image prompt)</span>
              <textarea
                rows={2}
                value={qualityHints}
                onChange={(e) => setQualityHints(e.target.value)}
                onBlur={onBlurSave}
                placeholder="e.g. anatomically correct, single clear subject"
              />
            </label>
          </section>

          <section className="script-section">
            <h2>🎬 Scenes</h2>
            <p className="settings-hint">
              Each row pairs the rendered clip with the prompts and narration that produced it.
              Edits save on blur. Use 🎲 to re-roll a single scene's image.
            </p>
            <div className="scene-rows">
              {sceneRows.map((s, i) => {
                const clip = w.clips?.find((x) => x.index === i);
                return (
                  <div key={i} className="scene-row">
                    <div className="scene-row-media">
                      <ClipTile
                        clip={clip}
                        index={i}
                        onCaptionChange={() => {}}
                        onSwap={() => {}}
                        swapEnabled={false}
                        onRegenerate={clip ? onRegenerateScene : undefined}
                      />
                    </div>
                    <div className="scene-row-body">
                      <div className="scene-row-head">
                        <span className="story-scene-num">{i + 1}</span>
                        <label className="story-scene-duration">
                          ⏱
                          <input
                            type="number"
                            min="2"
                            max="15"
                            step="0.5"
                            value={s.durationSec ?? 5}
                            onChange={(e) =>
                              onSceneChange(i, {
                                durationSec: parseFloat(e.target.value) || 5,
                              })
                            }
                            onBlur={onBlurSave}
                          />
                          sec
                        </label>
                        {clip && (
                          <>
                            <button
                              type="button"
                              className="secondary scene-rerender-btn"
                              onClick={() => onRerenderScene(i)}
                              title="Re-render this scene's video with fresh random parallax motion (no image regen)"
                            >
                              🎥 Re-render
                            </button>
                            <button
                              type="button"
                              className="secondary scene-animate-btn"
                              onClick={() => onAnimateScene(i)}
                              title="Animate this scene with the Wan/LTX video model loaded in Draw Things (slow, ~2-5 min)"
                            >
                              ✨ Animate{clip.animated ? ' again' : ''}
                            </button>
                          </>
                        )}
                        {!clip && isFirstRun === false && (
                          <span className="hint">(image pending)</span>
                        )}
                      </div>
                      <label className="block-label">
                        🖼 Image prompt
                        <textarea
                          rows={2}
                          value={s.imagePrompt || ''}
                          onChange={(e) => onSceneChange(i, { imagePrompt: e.target.value })}
                          onBlur={onBlurSave}
                        />
                      </label>
                      <label className="block-label">
                        🔍 Final prompt to image model{' '}
                        <span className="hint">(SDXL tag-style; edited directly)</span>
                        <textarea
                          rows={3}
                          value={s.composedPrompt || ''}
                          onChange={(e) =>
                            onSceneChange(i, { composedPrompt: e.target.value })
                          }
                          onBlur={onBlurSave}
                          placeholder="Falls back to style + character + image prompt joined with periods."
                          style={{
                            fontFamily:
                              'ui-monospace, SFMono-Regular, Menlo, monospace',
                            fontSize: 12,
                          }}
                        />
                      </label>
                      <label className="block-label">
                        🎤 Narration
                        <textarea
                          rows={3}
                          value={s.narration || ''}
                          onChange={(e) => onSceneChange(i, { narration: e.target.value })}
                          onBlur={onBlurSave}
                        />
                      </label>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="script-section">
            <h2>🎙 Voice</h2>
            <p className="settings-hint">
              {provider === 'kokoro'
                ? 'Kokoro voice + speed. Falls back to the .env default if blank.'
                : provider === 'say'
                  ? 'macOS `say` voice.'
                  : 'Depends on TTS_PROVIDER in .env.'}
            </p>
            <div className="voice-row">
              <label className="block-label">
                Voice
                <div className="voice-select-row">
                  <select
                    value={voice}
                    onChange={(e) => {
                      setVoice(e.target.value);
                      saveDraft({
                        style,
                        character,
                        qualityHints,
                        scenes,
                        voice: e.target.value,
                        speed,
                      });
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
                    title={voice ? `Preview ${voice}` : 'Pick a voice first'}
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
                          saveDraft({
                            style,
                            character,
                            qualityHints,
                            scenes,
                            voice: v.id,
                            speed,
                          });
                          onPreviewVoice(v.id);
                        }}
                        title={`Pick + preview ${v.label}`}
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
                    onMouseUp={() =>
                      saveDraft({ style, character, qualityHints, scenes, voice, speed })
                    }
                  />
                  <span className="speed-value">{speed.toFixed(2)}×</span>
                </div>
              </label>
            </div>
            {(w.status === 'ready' || w.status === 'done') && (
              <div className="voice-rerender-row">
                <button
                  type="button"
                  onClick={onRerenderAudio}
                  disabled={busy || saving}
                  title="Re-narrate every scene with the current voice + pronunciation glossary. Images are kept; only audio + scene mp4s + final video are rebuilt."
                >
                  🎤 Re-narrate with this voice
                </button>
                <span className="hint">
                  Keeps images, regenerates audio + scene clips. ~5 min.
                </span>
              </div>
            )}
          </section>
        </>
      )}

      {w.error && <div className="error">{w.error}</div>}
      {error && <div className="error">{error}</div>}

      {w.youtube?.status === 'uploaded' && (
        <a className="yt-badge" href={w.youtube.watchUrl} target="_blank" rel="noreferrer">
          ▶ {uploadedProfile?.channelTitle || 'YouTube'} — {w.youtube.privacyStatus} —{' '}
          {w.youtube.videoId}
        </a>
      )}
      {w.youtube?.status === 'uploading' && (
        <span className="yt-badge uploading">Uploading to YouTube…</span>
      )}
      {w.youtube?.status === 'failed' && (
        <span className="yt-badge failed">Upload failed: {w.youtube.error}</span>
      )}

      {w.status === 'done' && w.youtube?.status !== 'uploaded' && onOpenUploader && (
        <div className="cta-banner">
          <div>
            <strong>📺 Ready to upload</strong>
            <div className="hint">
              Edit title, description, tags, and privacy on the upload page, then publish to
              YouTube.
            </div>
          </div>
          <button onClick={() => onOpenUploader(w.id)}>📺 Edit metadata & upload</button>
        </div>
      )}

      {w.youtube?.status !== 'uploaded' && profiles.length > 0 && (
        <label className="profile-picker">
          📺 Channel:
          <select value={w.profileId || ''} onChange={onProfileChange}>
            <option value="">(none — pick a channel)</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.channelTitle}
              </option>
            ))}
          </select>
        </label>
      )}

      <section className="script-section">
        <h2>🎯 Actions</h2>
        <div className="story-editor-actions">
          <span className="story-editor-status">
            {saving ? 'Saving…' : saved ? '✓ Draft saved' : ' '}
          </span>
          {showEditor && (
            <button
              className="secondary"
              disabled={busy || saving}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  await saveDraft({ style, character, qualityHints, scenes, voice, speed });
                  await api.rebuildPrompts(w.id);
                  await onChange();
                } catch (err) {
                  setError(err.message);
                } finally {
                  setBusy(false);
                }
              }}
              title="Re-run Gemini on style+character+scene to refresh all composedPrompts"
            >
              🔄 Rebuild prompts
            </button>
          )}
          {(isFirstRun || w.status === 'ready' || w.status === 'done') && (
            <button onClick={generate} disabled={busy || saving}>
              {busy ? 'Starting…' : generateLabel}
            </button>
          )}
          {canApprove && (
            <button disabled={busy} onClick={wrap(() => api.approveWorkflow(w.id))}>
              ✨ Approve & render
            </button>
          )}
          {w.status === 'failed' && (
            <button disabled={busy} onClick={wrap(() => api.retryWorkflow(w.id))}>
              🔄 Retry
            </button>
          )}
          {canUpload && onOpenUploader && (
            <button
              disabled={busy}
              onClick={() => onOpenUploader(w.id)}
              title="Open the upload page to edit metadata and publish"
            >
              📺 Edit & upload to YouTube
            </button>
          )}
          {w.status === 'done' && (
            <button
              className="secondary"
              disabled={busy}
              onClick={wrap(() => api.rerenderWorkflow(w.id))}
              title="Re-render the video with the current scenes"
            >
              🔄 Re-render
            </button>
          )}
          {w.status === 'done' && (
            <a className="btn-link" href={w.outputUrl} download={`${w.id}.mp4`}>
              ⬇ Download mp4
            </a>
          )}
          <button
            className="secondary"
            disabled={busy}
            onClick={() => {
              if (confirm('Discard this workflow?')) wrap(() => api.rejectWorkflow(w.id))();
            }}
          >
            🗑 Delete
          </button>
        </div>
        {!isFirstRun && showEditor && (
          <p className="settings-hint" style={{ marginTop: 8 }}>
            ⚠ "Apply changes & regenerate" wipes all cached images, narration, and scene mp4s
            and rebuilds from the current script.
          </p>
        )}
      </section>
    </article>
  );
}
