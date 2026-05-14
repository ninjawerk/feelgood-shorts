import React, { useEffect, useState } from 'react';
import { api } from '../../api.js';
import StageNav from '../StageNav.jsx';

/**
 * Wizard stage 1: review and edit the generated script — title, world
 * (style/character/qualityHints), and per-scene image+composed prompts.
 * Narration text is intentionally hidden here per the wizard spec —
 * users edit narration in the dedicated NarrationStage so the mental
 * model stays clean.
 */
export default function ScriptStage({ workflow: w, onBack, onChange, onNavigate }) {
  const ctx = w.storyContext || {};
  const [title, setTitle] = useState(ctx.title || '');
  const [tagsCsv, setTagsCsv] = useState(Array.isArray(ctx.tags) ? ctx.tags.join(', ') : '');
  const [style, setStyle] = useState(ctx.style || '');
  const [character, setCharacter] = useState(ctx.character || '');
  const [qualityHints, setQualityHints] = useState(ctx.qualityHints || '');
  const [cast, setCast] = useState(() => Array.isArray(ctx.cast) ? [...ctx.cast] : []);
  const [settings, setSettings] = useState(() => Array.isArray(ctx.settings) ? [...ctx.settings] : []);
  const [scenes, setScenes] = useState(() => [...(w.storyScenes || [])]);

  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    setTitle(w.storyContext?.title || '');
    setTagsCsv(
      Array.isArray(w.storyContext?.tags) ? w.storyContext.tags.join(', ') : ''
    );
    setStyle(w.storyContext?.style || '');
    setCharacter(w.storyContext?.character || '');
    setQualityHints(w.storyContext?.qualityHints || '');
    setCast(Array.isArray(w.storyContext?.cast) ? [...w.storyContext.cast] : []);
    setSettings(Array.isArray(w.storyContext?.settings) ? [...w.storyContext.settings] : []);
    setScenes([...(w.storyScenes || [])]);
  }, [w.id, w.status, (w.storyScenes || []).length]);

  const saveDraft = async (next) => {
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      await api.patchWorkflow(w.id, {
        storyContext: {
          title: next.title,
          tags: (next.tagsCsv || '').split(',').map((t) => t.trim()).filter(Boolean),
          style: next.style,
          character: next.character,
          qualityHints: next.qualityHints,
          cast: next.cast,
          settings: next.settings,
        },
        storyScenes: next.scenes,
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
    saveDraft({ title, tagsCsv, style, character, qualityHints, cast, settings, scenes });

  const onSceneChange = (i, patch) =>
    setScenes((prev) => prev.map((s, idx) => (idx === i ? { ...s, ...patch } : s)));

  // ─── Cast registry helpers ───
  const addCastMember = () => {
    const id = `character-${cast.length + 1}`;
    setCast((prev) => [...prev, { id, name: 'New character', description: '' }]);
  };
  const updateCast = (idx, patch) => {
    setCast((prev) => prev.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  };
  const removeCast = (idx) => {
    setCast((prev) => prev.filter((_, i) => i !== idx));
  };

  // ─── Settings registry helpers ───
  const addSetting = () => {
    const id = `setting-${settings.length + 1}`;
    setSettings((prev) => [...prev, { id, name: 'New setting', description: '' }]);
  };
  const updateSetting = (idx, patch) => {
    setSettings((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  };
  const removeSetting = (idx) => {
    setSettings((prev) => prev.filter((_, i) => i !== idx));
  };

  // ─── Scene cast ref helpers (multi-select toggle) ───
  const toggleSceneCast = (sceneIdx, castId) => {
    setScenes((prev) =>
      prev.map((s, i) => {
        if (i !== sceneIdx) return s;
        const has = (s.cast || []).some((r) => (typeof r === 'string' ? r : r.id) === castId);
        const next = has
          ? (s.cast || []).filter((r) => (typeof r === 'string' ? r : r.id) !== castId)
          : [...(s.cast || []), { id: castId }];
        return { ...s, cast: next };
      })
    );
  };
  const setSceneSetting = (sceneIdx, settingId) =>
    onSceneChange(sceneIdx, { setting: settingId });

  const isFirstRun = w.status === 'script-ready';
  const hasGenerated = ['ready', 'rendering', 'done'].includes(w.status);

  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      await saveDraft({ title, tagsCsv, style, character, qualityHints, scenes });
      if (isFirstRun) {
        await api.startStoryGeneration(w.id);
      } else {
        await api.regenerateAssets(w.id);
      }
      await onChange();
      // Move to images stage to watch progress
      onNavigate('images');
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  const next = () => onNavigate('images');

  return (
    <div className="detail-page">
      <button className="back-link" onClick={onBack}>← Back to list</button>
      <StageNav workflow={w} current="script" onNavigate={onNavigate} />

      <section className="script-section">
        <h2>📖 Story prompt</h2>
        <div className="story-prompt-readonly">"{w.prompt}"</div>
      </section>

      <section className="script-section">
        <h2>📺 YouTube</h2>
        <label className="block-label">
          Title <span className="hint">{title.length}/100</span>
          <input
            type="text"
            className="text-input"
            value={title}
            maxLength={100}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={onBlurSave}
            placeholder="A punchy 50-80 char title"
          />
        </label>
        <label className="block-label">
          Tags <span className="hint">comma-separated</span>
          <input
            type="text"
            className="text-input"
            value={tagsCsv}
            onChange={(e) => setTagsCsv(e.target.value)}
            onBlur={onBlurSave}
            placeholder="shorts, mythology, storytime…"
          />
        </label>
      </section>

      <section className="script-section">
        <h2>🌍 World building</h2>
        <p className="settings-hint">
          Style is prepended to every scene. Cast + settings are registries — each scene
          picks which entries appear so descriptions stay consistent across all images.
        </p>
        <label className="block-label">
          🎨 Style
          <textarea
            rows={2}
            value={style}
            onChange={(e) => setStyle(e.target.value)}
            onBlur={onBlurSave}
          />
        </label>
        <label className="block-label">
          🧪 Image suffix <span className="hint">(appended to every image prompt)</span>
          <textarea
            rows={2}
            value={qualityHints}
            onChange={(e) => setQualityHints(e.target.value)}
            onBlur={onBlurSave}
          />
        </label>
      </section>

      <section className="script-section">
        <h2>👥 Cast ({cast.length})</h2>
        <p className="settings-hint">
          One entry per character. The description is reused verbatim in every scene that
          character appears in. Make it complete and concrete (body, hair, clothing).
        </p>
        <div className="registry-list">
          {cast.map((c, i) => (
            <div key={i} className="registry-item">
              <div className="registry-item-head">
                <input
                  className="text-input registry-name"
                  value={c.name || ''}
                  placeholder="Name"
                  onChange={(e) => updateCast(i, { name: e.target.value })}
                  onBlur={onBlurSave}
                />
                <input
                  className="text-input registry-id"
                  value={c.id || ''}
                  placeholder="id"
                  onChange={(e) => updateCast(i, { id: e.target.value.toLowerCase().replace(/[^a-z0-9-]+/g, '-') })}
                  onBlur={onBlurSave}
                />
                <button
                  type="button"
                  className="secondary registry-remove"
                  onClick={() => { removeCast(i); setTimeout(onBlurSave, 0); }}
                  title="Remove"
                >
                  ✕
                </button>
              </div>
              <textarea
                rows={2}
                value={c.description || ''}
                placeholder="One sentence: body, hair, clothes, distinguishing features. Always include a quantity hint."
                onChange={(e) => updateCast(i, { description: e.target.value })}
                onBlur={onBlurSave}
              />
            </div>
          ))}
        </div>
        <button type="button" className="secondary" onClick={addCastMember}>
          ＋ Add character
        </button>
      </section>

      <section className="script-section">
        <h2>🗺 Settings ({settings.length})</h2>
        <p className="settings-hint">
          One entry per location. Reused across every scene set there for consistent
          environment description.
        </p>
        <div className="registry-list">
          {settings.map((s, i) => (
            <div key={i} className="registry-item">
              <div className="registry-item-head">
                <input
                  className="text-input registry-name"
                  value={s.name || ''}
                  placeholder="Name"
                  onChange={(e) => updateSetting(i, { name: e.target.value })}
                  onBlur={onBlurSave}
                />
                <input
                  className="text-input registry-id"
                  value={s.id || ''}
                  placeholder="id"
                  onChange={(e) => updateSetting(i, { id: e.target.value.toLowerCase().replace(/[^a-z0-9-]+/g, '-') })}
                  onBlur={onBlurSave}
                />
                <button
                  type="button"
                  className="secondary registry-remove"
                  onClick={() => { removeSetting(i); setTimeout(onBlurSave, 0); }}
                  title="Remove"
                >
                  ✕
                </button>
              </div>
              <textarea
                rows={2}
                value={s.description || ''}
                placeholder="One sentence: architecture, materials, lighting, weather, time of day."
                onChange={(e) => updateSetting(i, { description: e.target.value })}
                onBlur={onBlurSave}
              />
            </div>
          ))}
        </div>
        <button type="button" className="secondary" onClick={addSetting}>
          ＋ Add setting
        </button>
      </section>

      <section className="script-section">
        <h2>🎬 Scenes ({scenes.length})</h2>
        <p className="settings-hint">
          Edit prompts here. Narration text is edited on the next-but-one stage.
        </p>
        <div className="scene-rows">
          {scenes.map((s, i) => (
            <div key={i} className="scene-row scene-row-compact">
              <div className="scene-row-body" style={{ width: '100%' }}>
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
                        onSceneChange(i, { durationSec: parseFloat(e.target.value) || 5 })
                      }
                      onBlur={onBlurSave}
                    />
                    sec
                  </label>
                </div>
                <label className="block-label">
                  🖼 Image prompt <span className="hint">(action / pose only — character + setting come from registries)</span>
                  <textarea
                    rows={2}
                    value={s.imagePrompt || ''}
                    onChange={(e) => onSceneChange(i, { imagePrompt: e.target.value })}
                    onBlur={onBlurSave}
                  />
                </label>

                {(cast.length > 0 || settings.length > 0) && (
                  <div className="scene-refs">
                    {cast.length > 0 && (
                      <div className="scene-refs-block">
                        <label className="block-label" style={{ marginBottom: 4 }}>
                          👥 Cast in this scene
                        </label>
                        <div className="scene-ref-chips">
                          {cast.map((c) => {
                            const checked = (s.cast || []).some(
                              (r) => (typeof r === 'string' ? r : r.id) === c.id
                            );
                            return (
                              <button
                                key={c.id}
                                type="button"
                                className={`voice-chip ${checked ? 'active' : ''}`}
                                onClick={() => { toggleSceneCast(i, c.id); setTimeout(onBlurSave, 0); }}
                                title={c.description}
                              >
                                {checked ? '✓' : '+'} {c.name}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                    {settings.length > 0 && (
                      <div className="scene-refs-block">
                        <label className="block-label" style={{ marginBottom: 4 }}>
                          🗺 Setting
                        </label>
                        <select
                          value={s.setting || ''}
                          onChange={(e) => { setSceneSetting(i, e.target.value); setTimeout(onBlurSave, 0); }}
                          className="text-input"
                        >
                          <option value="">(none — describe in image prompt)</option>
                          {settings.map((st) => (
                            <option key={st.id} value={st.id}>
                              {st.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                )}

                <details className="image-card-final">
                  <summary>🔍 Final prompt to image model (auto-built)</summary>
                  <textarea
                    rows={3}
                    value={s.composedPrompt || ''}
                    onChange={(e) => onSceneChange(i, { composedPrompt: e.target.value })}
                    onBlur={onBlurSave}
                    style={{
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                      fontSize: 12,
                    }}
                  />
                  <p className="hint" style={{ marginTop: 4 }}>
                    Auto-composed from style + cast + setting + image prompt + image suffix.
                    Edit only if you need a manual override; click <strong>🔄 Rebuild prompts</strong>
                    {' '}to regenerate from registries.
                  </p>
                </details>
              </div>
            </div>
          ))}
        </div>
      </section>

      {error && <div className="error">{error}</div>}

      <div className="stage-actions">
        <span className="story-editor-status">
          {saving ? 'Saving…' : saved ? '✓ Draft saved' : ' '}
        </span>
        <div className="stage-actions-right">
          <button
            className="secondary"
            disabled={busy || saving}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await saveDraft({ title, tagsCsv, style, character, qualityHints, scenes });
                await api.rebuildPrompts(w.id);
                await onChange();
              } catch (err) {
                setError(err.message);
              } finally {
                setBusy(false);
              }
            }}
            title="Re-run Gemini/Claude to refresh composedPrompts from style + character + scene"
          >
            🔄 Rebuild prompts
          </button>
          {!hasGenerated && (
            <button onClick={generate} disabled={busy || saving}>
              {busy ? 'Starting…' : '🎬 Generate images & narration →'}
            </button>
          )}
          {hasGenerated && (
            <button onClick={next} disabled={busy || saving}>
              Next: Images →
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
