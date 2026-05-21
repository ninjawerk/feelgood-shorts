import React, { useEffect, useRef, useState } from 'react';
import { api } from '../../api.js';
import StageNav from '../StageNav.jsx';
import ClipTile from '../ClipTile.jsx';
import { isImagesDone } from '../../stages.js';
import { buildComposedPrompt } from '../../prompt-builder.js';

/**
 * Wizard stage 2: review and tweak each scene's generated image. Per-scene
 * 🎲 re-roll keeps narration intact. No narration text shown here — it
 * lives on the NarrationStage.
 */
export default function ImagesStage({ workflow: w, onBack, onChange, onNavigate }) {
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  // Which scene's prompt editor modal is open. null = no modal.
  const [editingIdx, setEditingIdx] = useState(null);
  // Indices the user has just clicked re-roll on. We track these locally so
  // the matching scene tile can show a "regenerating…" overlay even though
  // the backend's progress label only tracks ONE scene at a time. Cleared
  // when the workflow's status returns to a settled state.
  const [pendingRegen, setPendingRegen] = useState(() => new Set());
  // Image URLs at the moment a re-roll was kicked off — used to detect
  // when the new image has landed (URL hash changes).
  const initialImageRef = useRef({});
  // Local edits to scene prompts + registries (saved on blur).
  const [scenesDraft, setScenesDraft] = useState(() => [...(w.storyScenes || [])]);
  const [cast, setCast] = useState(() =>
    Array.isArray(w.storyContext?.cast) ? [...w.storyContext.cast] : []
  );
  const [settings, setSettings] = useState(() =>
    Array.isArray(w.storyContext?.settings) ? [...w.storyContext.settings] : []
  );
  useEffect(() => {
    setScenesDraft([...(w.storyScenes || [])]);
    setCast(Array.isArray(w.storyContext?.cast) ? [...w.storyContext.cast] : []);
    setSettings(Array.isArray(w.storyContext?.settings) ? [...w.storyContext.settings] : []);
  }, [w.id, (w.storyScenes || []).length]);

  // Sync server-managed scene fields (variants, pickedVariantIdx, pickedAt,
  // imageBuiltFromPrompt) from the workflow prop on every poll. Local
  // edits to user-facing fields (imagePrompt, composedPrompt) are
  // preserved.
  useEffect(() => {
    setScenesDraft((prev) => {
      const incoming = w.storyScenes || [];
      let changed = false;
      const next = prev.map((s, i) => {
        const src = incoming[i] || {};
        // Sync server-managed fields AND the server's freshly-rebuilt
        // composedPrompt. Local composedPrompt MUST stay in sync with
        // the server's rebuild — otherwise the next save round-trips a
        // stale value that confuses the auto-rebuild logic.
        const composedMatchesServer =
          (s.composedPrompt || '') === (src.composedPrompt || '');
        const composedManualMatches =
          !!s.composedPromptManual === !!src.composedPromptManual;
        if (
          s.pickedVariantIdx !== src.pickedVariantIdx ||
          s.pickedAt !== src.pickedAt ||
          (s.variants?.length || 0) !== (src.variants?.length || 0) ||
          s.imageBuiltFromPrompt !== src.imageBuiltFromPrompt ||
          !composedMatchesServer ||
          !composedManualMatches
        ) {
          changed = true;
          return {
            ...s,
            variants: src.variants || [],
            pickedVariantIdx: src.pickedVariantIdx,
            pickedAt: src.pickedAt,
            imageBuiltFromPrompt: src.imageBuiltFromPrompt,
            // Always reflect what the server stored — this gives the user
            // a true "what re-roll will send" preview in the textarea.
            composedPrompt: src.composedPrompt || '',
            composedPromptManual: !!src.composedPromptManual,
          };
        }
        return s;
      });
      return changed ? next : prev;
    });
  }, [w.storyScenes]);

  const scenes = scenesDraft;

  const onSceneChange = (i, patch) => {
    setScenesDraft((prev) => prev.map((s, idx) => (idx === i ? { ...s, ...patch } : s)));
  };

  // ─── Registry editing helpers ───
  const addCastMember = () => {
    setCast((prev) => [
      ...prev,
      { id: `character-${prev.length + 1}`, name: 'New character', description: '' },
    ]);
  };
  const updateCast = (idx, patch) =>
    setCast((prev) => prev.map((c, i) => (i === idx ? { ...c, ...patch } : c)));
  const removeCast = (idx) => setCast((prev) => prev.filter((_, i) => i !== idx));
  const addSetting = () => {
    setSettings((prev) => [
      ...prev,
      { id: `setting-${prev.length + 1}`, name: 'New setting', description: '' },
    ]);
  };
  const updateSetting = (idx, patch) =>
    setSettings((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  const removeSetting = (idx) => setSettings((prev) => prev.filter((_, i) => i !== idx));

  // ─── Per-scene cast/setting helpers ───
  const toggleSceneCast = (sceneIdx, castId) => {
    setScenesDraft((prev) =>
      prev.map((s, i) => {
        if (i !== sceneIdx) return s;
        const has = (s.cast || []).some(
          (r) => (typeof r === 'string' ? r : r.id) === castId
        );
        const next = has
          ? (s.cast || []).filter((r) => (typeof r === 'string' ? r : r.id) !== castId)
          : [...(s.cast || []), { id: castId }];
        return { ...s, cast: next };
      })
    );
  };
  const setSceneSetting = (sceneIdx, settingId) =>
    onSceneChange(sceneIdx, { setting: settingId });

  const [savedAt, setSavedAt] = useState(0);
  // Modal state for the enlarged-variant preview. When set, a full-size
  // image overlay shows; clicking outside, the close button, or Esc
  // dismisses.
  const [enlarged, setEnlarged] = useState(null); // { sceneIndex, variantIndex, seed }
  // Global Esc-to-close for the variant modal.
  useEffect(() => {
    if (!enlarged) return;
    const onKey = (e) => { if (e.key === 'Escape') setEnlarged(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enlarged]);
  const savePrompts = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.patchWorkflow(w.id, {
        // Strip server-managed fields (variants, pickedAt, pickedVariantIdx,
        // imageBuiltFromPrompt) from the patch — the server preserves them
        // and the round-trip can balloon the body past the size limit when
        // a workflow has many variants per scene.
        storyScenes: scenesDraft.map((s) => ({
          imagePrompt: s.imagePrompt,
          composedPrompt: s.composedPrompt,
          composedPromptManual: !!s.composedPromptManual,
          narration: s.narration,
          mood: s.mood || 'neutral',
          durationSec: s.durationSec,
          cast: s.cast,
          setting: s.setting,
        })),
        // Pass the full context so the server-side spread doesn't drop
        // sibling fields (title, tags, style, qualityHints) that are
        // edited on other stages.
        storyContext: {
          title: w.storyContext?.title || '',
          tags: w.storyContext?.tags || [],
          style: w.storyContext?.style || '',
          character: w.storyContext?.character || '',
          qualityHints: w.storyContext?.qualityHints || '',
          cast,
          settings,
        },
      });
      await onChange();
      setSavedAt(Date.now());
    } catch (err) {
      setError(err.message);
      // Rethrow so programmatic callers (like onReroll) can abort instead
      // of silently regenerating from stale prompts.
      throw err;
    } finally {
      setSaving(false);
    }
  };

  // "✓ Saved" indicator fades 2s after each successful save.
  const showSaved = savedAt && Date.now() - savedAt < 3000;

  // Look up a cast member's display name by id.
  const castName = (id) => {
    const c = cast.find((x) => x.id === id);
    return c?.name || id;
  };
  const settingName = (id) => {
    const s = settings.find((x) => x.id === id);
    return s?.name || id;
  };

  // Live-recompute composedPrompt with the current local cast+settings so
  // the user sees the latest text immediately (the backend stores the same
  // result via patchWorkflow on blur).
  const ctxForBuilder = { ...(w.storyContext || {}), cast, settings };
  const livePrompt = (scene) => buildComposedPrompt({ storyContext: ctxForBuilder, scene });
  // A scene's image is "stale" if the prompt-used-to-build-it differs from
  // the current composedPrompt. That happens after cast/setting edits.
  const isImageStale = (scene) =>
    !!scene.imageBuiltFromPrompt &&
    livePrompt(scene).trim() !== String(scene.imageBuiltFromPrompt).trim();
  const staleCount = scenes.filter(isImageStale).length;

  // Auto-clear pending markers when the matching scene's image has actually
  // updated on the server, OR when the workflow settles. Per-scene check:
  // each scene's pickedAt timestamp bumps after a successful re-roll, so
  // we track it as the "new image landed" signal. Settle check: any state
  // that isn't actively running.
  useEffect(() => {
    if (pendingRegen.size === 0) return;
    const next = new Set(pendingRegen);
    let changed = false;
    const incoming = w.storyScenes || [];
    for (const i of pendingRegen) {
      const sceneNow = incoming[i] || {};
      const lastPickedAt = sceneNow.pickedAt || '';
      const initialPickedAt = initialImageRef.current[i];
      if (initialPickedAt !== undefined && lastPickedAt && lastPickedAt !== initialPickedAt) {
        next.delete(i);
        delete initialImageRef.current[i];
        changed = true;
      }
    }
    // Belt-and-suspenders: settled status means nothing is in flight on
    // the backend, so any leftover pending markers are stale.
    const settled = ['ready', 'variants-ready', 'done', 'failed', 'script-ready'].includes(
      w.status
    );
    if (settled && next.size > 0) {
      for (const k of Array.from(next)) {
        next.delete(k);
        delete initialImageRef.current[k];
      }
      changed = true;
    }
    if (changed) setPendingRegen(next);
  }, [w.storyScenes, w.status]);

  const onReroll = async (i) => {
    // Snapshot the current pickedAt so we can detect when the backend
    // bumps it after the new image lands. Empty string is fine — anything
    // non-empty afterwards counts as a change.
    initialImageRef.current[i] = scenes[i]?.pickedAt || '';
    setPendingRegen((prev) => new Set(prev).add(i));
    try {
      // Persist any in-flight prompt edits first. The textarea saves on
      // blur, but clicking the button can fire before blur lands — without
      // this await, the server would regen from the previous prompt.
      await savePrompts();
      await api.regenerateScene(w.id, i);
      await onChange();
    } catch (err) {
      setError(err.message);
      setPendingRegen((prev) => {
        const next = new Set(prev);
        next.delete(i);
        return next;
      });
      delete initialImageRef.current[i];
    }
  };

  const onGenerateVariants = async (i, count = 5) => {
    setPendingRegen((prev) => new Set(prev).add(i));
    try {
      await api.generateVariants(w.id, i, count);
      await onChange();
    } catch (err) {
      setError(err.message);
    } finally {
      setPendingRegen((prev) => {
        const next = new Set(prev);
        next.delete(i);
        return next;
      });
    }
  };

  const onPickVariant = async (i, variantIdx) => {
    // Optimistic update so the green border + checkmark appears instantly.
    // The local draft state is what's rendered; we patch it immediately
    // and let onChange() reconcile when the server confirms.
    setScenesDraft((prev) =>
      prev.map((s, idx) =>
        idx === i ? { ...s, pickedVariantIdx: variantIdx, pickedAt: new Date().toISOString() } : s
      )
    );
    try {
      await api.pickVariant(w.id, i, variantIdx);
      await onChange();
    } catch (err) {
      setError(err.message);
      // Revert on failure.
      setScenesDraft((prev) =>
        prev.map((s, idx) =>
          idx === i
            ? { ...s, pickedVariantIdx: w.storyScenes?.[i]?.pickedVariantIdx }
            : s
        )
      );
    }
  };

  // Bulk-pick helper: for every scene that has variants but no committed
  // image yet, pick variant #0 (the first one). Useful when most variants
  // are fine and you just want to speed-skim.
  const onPickAllFirstVariants = async () => {
    const pending = scenes
      .map((s, i) => ({ s, i }))
      .filter(({ s, i }) => {
        const hasVariants = Array.isArray(s.variants) && s.variants.length > 0;
        const hasImage = (w.clips || []).some(
          (c) => c.index === i && c.imagePath
        );
        return hasVariants && !hasImage;
      });
    if (!pending.length) return;
    if (
      !confirm(
        `Pick the first variant for all ${pending.length} unpicked scene${pending.length === 1 ? '' : 's'}?`
      )
    )
      return;
    for (const { i, s } of pending) {
      try {
        await api.pickVariant(w.id, i, s.variants[0].index);
      } catch (err) {
        setError(`Scene ${i + 1}: ${err.message}`);
      }
    }
    await onChange();
  };

  const onStartVariantsMode = async () => {
    if (!confirm('Generate 5 quick-preview variants for every scene? ~15-20 min — Draw Things must stay open.'))
      return;
    try {
      await api.startVariantsMode(w.id, 5);
      await onChange();
    } catch (err) {
      setError(err.message);
    }
  };

  // Variant-mode aggregate counts for the top banner.
  const variantsReadyCount = scenes.filter(
    (s) => Array.isArray(s.variants) && s.variants.length > 0
  ).length;
  // A scene is "picked" if the user has chosen a variant (pickedVariantIdx)
  // OR (for legacy/non-variants scenes) if imageBuiltFromPrompt has been
  // snapshotted by a re-roll. A scene with a clip is also implicitly picked.
  const pickedCount = scenes.filter(
    (s) =>
      typeof s.pickedVariantIdx === 'number' ||
      !!s.pickedAt ||
      !!s.imageBuiltFromPrompt
  ).length;
  const inVariantsMode = variantsReadyCount > 0 || w.status === 'variants-ready';

  const regenAll = async () => {
    if (!confirm('Re-generate all images? Wipes existing images, audio, and the final video.')) return;
    setBusy(true);
    try {
      await api.regenerateAssets(w.id);
      await onChange();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  // Parse "Scene N/M" out of the progress label so the matching tile gets
  // a "currently working on this" highlight on top of the generic
  // "queued" state.
  const activeSceneIndex = (() => {
    const label = w.progress?.label || '';
    // Match either "Scene N/M" (variants batch) or "Scene N · ..." (single
    // reroll / upgrade). Either form means scene N is being worked on now.
    const m = label.match(/Scene\s+(\d+)\s*[\/·]/);
    if (m) return parseInt(m[1], 10) - 1; // 1-based → 0-based
    return null;
  })();

  return (
    <div className="detail-page">
      <button className="back-link" onClick={onBack}>← Back to list</button>
      <StageNav workflow={w} current="images" onNavigate={onNavigate} />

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

      {staleCount > 0 && (
        <div className="stale-banner">
          <span className="stale-banner-icon">⚠</span>
          <div className="stale-banner-body">
            <div className="stale-banner-title">
              {staleCount} image{staleCount === 1 ? '' : 's'} out of date
            </div>
            <div className="stale-banner-hint">
              Cast or setting descriptions changed since {staleCount === 1 ? 'this image was' : 'these images were'} rolled.
              Re-roll the highlighted scenes individually when you're ready to apply the new descriptions.
            </div>
          </div>
        </div>
      )}

      {inVariantsMode && (
        <div className="variants-banner">
          <span className="stale-banner-icon">✨</span>
          <div className="stale-banner-body">
            <div className="stale-banner-title" style={{ color: '#f5c542' }}>
              Variants · {pickedCount}/{scenes.length} picked
            </div>
            <div className="stale-banner-hint">
              Variants are <strong>low-quality previews</strong> for speed.
              Click one to pick it. At compile time, the picked variant is regenerated
              at full quality (same seed → same composition, but refined + upscaled).
            </div>
          </div>
          <button
            type="button"
            className="secondary"
            onClick={onPickAllFirstVariants}
            disabled={busy}
            style={{ fontSize: 11 }}
          >
            Pick first variant for all
          </button>
        </div>
      )}

      {!inVariantsMode && (
        <div style={{ margin: '0 0 18px', textAlign: 'right' }}>
          <button
            type="button"
            className="secondary"
            onClick={onStartVariantsMode}
            disabled={busy}
            title="Generate 5 quick-preview variants per scene. ~15-20 min on M1 Max."
          >
            ✨ Generate variants for every scene (5 each)
          </button>
        </div>
      )}

      <details className="script-section" open={cast.length === 0 && settings.length === 0}>
        <summary style={{ cursor: 'pointer', fontWeight: 700 }}>
          👥 Cast ({cast.length}) &nbsp; 🗺 Settings ({settings.length})
          {saving && <span className="hint" style={{ marginLeft: 8 }}>Saving…</span>}
          {!saving && showSaved && (
            <span className="hint" style={{ marginLeft: 8, color: '#8aa07a' }}>
              ✓ Saved
            </span>
          )}
        </summary>
        <p className="settings-hint">
          Edit canonical character + location descriptions. Each entry is reused in every
          scene that references it, so characters stay consistent across all images.
          Edits save automatically on blur. <strong>Affected scenes get a ⚠ marker —
          re-roll individually when you're ready to apply the new descriptions.</strong>
        </p>

        <h3 style={{ margin: '12px 0 6px', fontSize: 13 }}>👥 Cast</h3>
        <div className="registry-list">
          {cast.map((c, i) => (
            <div key={i} className="registry-item">
              <div className="registry-item-head">
                <input
                  className="text-input registry-name"
                  value={c.name || ''}
                  placeholder="Name"
                  onChange={(e) => updateCast(i, { name: e.target.value })}
                  onBlur={savePrompts}
                />
                <input
                  className="text-input registry-id"
                  value={c.id || ''}
                  placeholder="id"
                  onChange={(e) => updateCast(i, { id: e.target.value.toLowerCase().replace(/[^a-z0-9-]+/g, '-') })}
                  onBlur={savePrompts}
                />
                <button type="button" className="secondary registry-remove"
                  onClick={() => { removeCast(i); setTimeout(savePrompts, 0); }}>
                  ✕
                </button>
              </div>
              <textarea
                rows={2}
                value={c.description || ''}
                placeholder="Body, hair, clothing, distinguishing features. Include quantity hint (a single …)."
                onChange={(e) => updateCast(i, { description: e.target.value })}
                onBlur={savePrompts}
              />
            </div>
          ))}
        </div>
        <button type="button" className="secondary" onClick={addCastMember}>＋ Add character</button>

        <h3 style={{ margin: '18px 0 6px', fontSize: 13 }}>🗺 Settings</h3>
        <div className="registry-list">
          {settings.map((s, i) => (
            <div key={i} className="registry-item">
              <div className="registry-item-head">
                <input
                  className="text-input registry-name"
                  value={s.name || ''}
                  placeholder="Name"
                  onChange={(e) => updateSetting(i, { name: e.target.value })}
                  onBlur={savePrompts}
                />
                <input
                  className="text-input registry-id"
                  value={s.id || ''}
                  placeholder="id"
                  onChange={(e) => updateSetting(i, { id: e.target.value.toLowerCase().replace(/[^a-z0-9-]+/g, '-') })}
                  onBlur={savePrompts}
                />
                <button type="button" className="secondary registry-remove"
                  onClick={() => { removeSetting(i); setTimeout(savePrompts, 0); }}>
                  ✕
                </button>
              </div>
              <textarea
                rows={2}
                value={s.description || ''}
                placeholder="Architecture, materials, lighting, weather, time of day."
                onChange={(e) => updateSetting(i, { description: e.target.value })}
                onBlur={savePrompts}
              />
            </div>
          ))}
        </div>
        <button type="button" className="secondary" onClick={addSetting}>＋ Add setting</button>
      </details>

      <section className="script-section">
        <h2>🖼 Images ({scenes.length} scenes)</h2>
        <p className="settings-hint">
          Click any variant to use it as that scene's image — instant, no rendering yet.
          ✏️ opens the prompt editor. 🎲 re-rolls a single image. ✨ generates 5 new variants.
        </p>
        <div className="image-stage-layout">
          <aside className="scene-catalog">
            <div className="scene-catalog-title">
              Scenes <span className="hint">({scenes.filter(s => typeof s.pickedVariantIdx === 'number' || s.pickedAt).length}/{scenes.length} picked)</span>
            </div>
            <div className="scene-catalog-list">
              {scenes.map((s, i) => {
                const isPicked = typeof s.pickedVariantIdx === 'number';
                const hasVar = Array.isArray(s.variants) && s.variants.length > 0;
                // Only show a thumbnail once the user has committed to an
                // image — either via picking a variant or via a single
                // re-roll (which sets imageBuiltFromPrompt). Unpicked
                // scenes stay visually empty in the catalog so progress is
                // immediately legible.
                // Cache-bust on the picked variant's seed (each newly-rolled
                // variant set gets fresh seeds), so regenerating variants
                // forces the browser to refetch.
                const pickedSeed = isPicked
                  ? (s.variants || []).find((v) => v.index === s.pickedVariantIdx)?.seed
                  : null;
                const thumbUrl = isPicked
                  ? `/api/workflows/${w.id}/scene-variant/${i}/${s.pickedVariantIdx}?v=${pickedSeed || ''}`
                  : !hasVar && s.imageBuiltFromPrompt
                    ? `/api/workflows/${w.id}/scene-image/${i}?v=${encodeURIComponent(`${s.pickedAt || ''}-${w.imagesUpdatedAt || ''}`)}`
                    : null;
                const onJump = () => {
                  const el = document.getElementById(`image-row-${i}`);
                  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                };
                return (
                  <button
                    key={i}
                    type="button"
                    className={`scene-catalog-item ${isPicked ? 'scene-catalog-item-picked' : hasVar ? 'scene-catalog-item-variants' : ''}`}
                    onClick={onJump}
                    title={s.narration || s.imagePrompt || `Scene ${i + 1}`}
                  >
                    <div className="scene-catalog-thumb">
                      {thumbUrl ? (
                        <img src={thumbUrl} alt={`Scene ${i + 1}`} />
                      ) : (
                        <span className="scene-catalog-empty">·</span>
                      )}
                      {isPicked && <span className="scene-catalog-badge">✓</span>}
                    </div>
                    <span className="scene-catalog-num">#{i + 1}</span>
                  </button>
                );
              })}
            </div>
          </aside>
          <div className="image-rows">
            {scenes.map((s, i) => {
            const clip = (w.clips || []).find((c) => c.index === i);
            const isPending = pendingRegen.has(i);
            const isActiveOnServer = activeSceneIndex === i;
            const stale = !isPending && !!clip && isImageStale(s);
            const hasVariants = Array.isArray(s.variants) && s.variants.length > 0;
            const pickedIdx = typeof s.pickedVariantIdx === 'number' ? s.pickedVariantIdx : null;
            const rowClass =
              'image-row ' +
              (isPending ? 'image-row-regenerating ' : '') +
              (isActiveOnServer ? 'image-row-active ' : '') +
              (stale ? 'image-row-stale ' : '');
            return (
              <div key={i} id={`image-row-${i}`} className={rowClass.trim()}>
                <div className="image-row-head">
                  <span className="image-row-num">#{i + 1}</span>
                  <div className="image-row-meta">
                    {((s.cast && s.cast.length > 0) || s.setting) && (
                      <div className="image-row-refs">
                        {(s.cast || []).map((r, ci) => {
                          const id = typeof r === 'string' ? r : r.id;
                          return (
                            <span key={ci} className="image-card-ref-chip">
                              👤 {castName(id)}
                            </span>
                          );
                        })}
                        {s.setting && (
                          <span className="image-card-ref-chip image-card-ref-setting">
                            🗺 {settingName(s.setting)}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="image-row-tags">
                    {isPending && <span className="image-card-tag">↻ {isActiveOnServer ? 'generating' : 'queued'}</span>}
                    {stale && <span className="image-card-tag image-card-tag-stale">⚠ stale</span>}
                    {pickedIdx !== null && (
                      <span className="image-card-tag image-card-tag-picked">
                        ✓ #{pickedIdx + 1} picked
                      </span>
                    )}
                  </div>
                  <div className="image-row-actions">
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => setEditingIdx(i)}
                      title="Edit prompt, cast & setting"
                    >
                      ✏️ Edit
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={isPending}
                      onClick={() => onReroll(i)}
                      title="Re-roll a single image with the current prompt"
                    >
                      🎲
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={isPending}
                      onClick={() => onGenerateVariants(i, 5)}
                      title="Generate 5 fresh quick-preview variants (Claude varies the prompt)"
                    >
                      ✨ 5
                    </button>
                  </div>
                </div>

                {s.narration && (
                  <p className="image-row-narration">{s.narration}</p>
                )}
                {s.imagePrompt && (
                  <p className="image-row-prompt">
                    <span className="image-row-prompt-label">🖼 prompt</span>
                    {s.imagePrompt}
                  </p>
                )}

                <div className="image-row-strip">
                  {hasVariants ? (
                    s.variants.map((v) => {
                      const isPicked = pickedIdx === v.index;
                      return (
                        <button
                          key={v.index}
                          type="button"
                          className={`variant-tile ${isPicked ? 'variant-tile-picked' : ''}`}
                          onClick={() =>
                            setEnlarged({
                              sceneIndex: i,
                              variantIndex: v.index,
                              seed: v.seed,
                            })
                          }
                          title={`Click to view large · #${v.index + 1}${isPicked ? ' · currently picked' : ''}`}
                          disabled={isPending}
                        >
                          <img
                            src={`/api/workflows/${w.id}/scene-variant/${i}/${v.index}?v=${v.seed || ''}`}
                            alt={`Variant ${v.index + 1}`}
                          />
                          <span className="variant-tile-label">
                            {isPicked ? '✓' : '#'}{v.index + 1}
                          </span>
                        </button>
                      );
                    })
                  ) : s.imageBuiltFromPrompt || clip ? (
                    <div className="image-row-current">
                      <img
                        className="image-row-current-img"
                        src={`/api/workflows/${w.id}/scene-image/${i}?v=${encodeURIComponent(`${s.pickedAt || ''}-${w.imagesUpdatedAt || ''}`)}`}
                        alt={`Scene ${i + 1}`}
                        onError={(e) => {
                          if (clip?.thumbUrl && e.currentTarget.src !== clip.thumbUrl) {
                            e.currentTarget.src = clip.thumbUrl;
                          }
                        }}
                      />
                      {isPending && (
                        <div className="regen-overlay">
                          <div className="regen-spinner" />
                          <span>{isActiveOnServer ? 'Generating…' : 'Queued…'}</span>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="image-row-empty">
                      <span>No image yet</span>
                      <button
                        type="button"
                        disabled={isPending}
                        onClick={() => onGenerateVariants(i, 5)}
                      >
                        ✨ Generate 5 variants
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
          </div>
        </div>
      </section>

      {/* ─── Prompt editor modal ─── */}
      {editingIdx !== null && scenes[editingIdx] && (() => {
        const i = editingIdx;
        const s = scenes[i];
        const isPending = pendingRegen.has(i);
        return (
          <div className="modal-backdrop" onClick={() => setEditingIdx(null)}>
            <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
              <div className="modal-head">
                <strong>Scene {i + 1} · Prompt editor</strong>
                {saving && <span className="hint">Saving…</span>}
                {!saving && showSaved && <span className="hint" style={{ color: '#8aa07a' }}>✓ Saved</span>}
                <button
                  type="button"
                  className="image-card-close"
                  onClick={() => setEditingIdx(null)}
                  title="Close"
                >
                  ✕
                </button>
              </div>

              <label className="block-label">
                🖼 Image prompt <span className="hint">(action / pose only)</span>
                <textarea
                  rows={3}
                  value={s.imagePrompt || ''}
                  onChange={(e) =>
                    // Image-prompt edits explicitly request an auto-rebuild
                    // of the final SDXL prompt by clearing the manual flag.
                    onSceneChange(i, {
                      imagePrompt: e.target.value,
                      composedPromptManual: false,
                    })
                  }
                  onBlur={savePrompts}
                  disabled={isPending}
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
                              onClick={() => { toggleSceneCast(i, c.id); setTimeout(savePrompts, 0); }}
                              title={c.description}
                              disabled={isPending}
                            >
                              {checked ? '✓' : '+'} {c.name}
                            </button>
                          );
                        })}
                      </div>
                      {/* Inline cast description editors for characters
                          included in THIS scene. Edits flow to the
                          canonical cast registry, so they apply to every
                          scene the character appears in. */}
                      {cast
                        .filter((c) =>
                          (s.cast || []).some(
                            (r) => (typeof r === 'string' ? r : r.id) === c.id
                          )
                        )
                        .map((c) => {
                          const idx = cast.findIndex((x) => x.id === c.id);
                          return (
                            <div key={`desc-${c.id}`} className="modal-cast-desc">
                              <label className="block-label" style={{ marginBottom: 4 }}>
                                👤 {c.name}
                                <span className="hint" style={{ marginLeft: 6 }}>
                                  (canonical — edits apply everywhere)
                                </span>
                              </label>
                              <textarea
                                rows={2}
                                value={c.description || ''}
                                placeholder="Body, hair, clothing, distinguishing features. Include height/scale anchor."
                                onChange={(e) => updateCast(idx, { description: e.target.value })}
                                onBlur={savePrompts}
                                disabled={isPending}
                              />
                            </div>
                          );
                        })}
                    </div>
                  )}
                  {settings.length > 0 && (
                    <div className="scene-refs-block">
                      <label className="block-label" style={{ marginBottom: 4 }}>
                        🗺 Setting
                      </label>
                      <select
                        value={s.setting || ''}
                        onChange={(e) => { setSceneSetting(i, e.target.value); setTimeout(savePrompts, 0); }}
                        className="text-input"
                        disabled={isPending}
                      >
                        <option value="">(none — describe in image prompt)</option>
                        {settings.map((st) => (
                          <option key={st.id} value={st.id}>{st.name}</option>
                        ))}
                      </select>
                      {/* Inline setting description editor for the scene's
                          selected setting. Same canonical-edits-everywhere
                          rule as cast. */}
                      {(() => {
                        const sel = settings.find((st) => st.id === s.setting);
                        if (!sel) return null;
                        const idx = settings.findIndex((x) => x.id === sel.id);
                        return (
                          <div className="modal-cast-desc" style={{ marginTop: 6 }}>
                            <label className="block-label" style={{ marginBottom: 4 }}>
                              🗺 {sel.name}
                              <span className="hint" style={{ marginLeft: 6 }}>
                                (canonical — edits apply everywhere)
                              </span>
                            </label>
                            <textarea
                              rows={2}
                              value={sel.description || ''}
                              placeholder="Architecture, materials, lighting, weather, time of day."
                              onChange={(e) => updateSetting(idx, { description: e.target.value })}
                              onBlur={savePrompts}
                              disabled={isPending}
                            />
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </div>
              )}

              <details className="image-card-final">
                <summary>🔍 Final SDXL prompt (auto-built)</summary>
                <textarea
                  rows={5}
                  value={s.composedPrompt || ''}
                  onChange={(e) =>
                    // Typing in the Final SDXL Prompt textarea is an
                    // explicit manual override — the server will leave
                    // this scene's composedPrompt untouched on save.
                    onSceneChange(i, {
                      composedPrompt: e.target.value,
                      composedPromptManual: true,
                    })
                  }
                  onBlur={savePrompts}
                  disabled={isPending}
                  style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 }}
                />
                <p className="hint" style={{ marginTop: 4 }}>
                  Auto-composed from style + cast + setting + image prompt + image suffix.
                  Edit only for a manual override; re-roll uses whatever's in this field.
                </p>
              </details>

              <div className="image-card-editor-actions">
                <button
                  type="button"
                  disabled={isPending}
                  onClick={() => { onReroll(i); setEditingIdx(null); }}
                  title="Apply the prompts above by regenerating this scene's image"
                >
                  🎲 Re-roll
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={isPending}
                  onClick={() => { onGenerateVariants(i, 5); setEditingIdx(null); }}
                  title="Claude varies the prompt, renders 5 quick-preview variants"
                >
                  ✨ 5 variants
                </button>
                <span className="hint" style={{ flex: 1 }}>
                  Re-roll = 1 full-quality image. 5 variants = quick previews, Claude varies angle/framing/lighting.
                </span>
              </div>
            </div>
          </div>
        );
      })()}

      {error && <div className="error">{error}</div>}

      <div className="stage-actions">
        <span className="story-editor-status">
          {pendingRegen.size > 0
            ? `${pendingRegen.size} scene${pendingRegen.size === 1 ? '' : 's'} regenerating…`
            : isImagesDone(w)
              ? `✓ ${scenes.length} images ready`
              : 'Images in progress…'}
        </span>
        <div className="stage-actions-right">
          <button className="secondary" disabled={busy} onClick={() => onNavigate('script')}>
            ← Back to script
          </button>
          <button
            className="secondary"
            disabled={busy}
            onClick={regenAll}
            title="Re-run image generation + narration + compile from current script"
          >
            🔄 Re-generate everything
          </button>
          <button
            onClick={() => onNavigate('review')}
            disabled={!isImagesDone(w) || busy}
          >
            Next: Review →
          </button>
        </div>
      </div>

      {/* Enlarged-variant modal. Opens when a variant tile is clicked.
          Shows the full-size image at the workflow's actual output aspect
          + a "Use this variant" button that picks + closes, or Esc/backdrop
          to dismiss without picking. */}
      {enlarged && (() => {
        const scene = scenesDraft[enlarged.sceneIndex];
        const pickedIdx = scene?.pickedVariantIdx;
        const isPicked = pickedIdx === enlarged.variantIndex;
        const usePick = async () => {
          await onPickVariant(enlarged.sceneIndex, enlarged.variantIndex);
          setEnlarged(null);
        };
        return (
          <div
            className="variant-modal-backdrop"
            onClick={() => setEnlarged(null)}
            onKeyDown={(e) => { if (e.key === 'Escape') setEnlarged(null); }}
            tabIndex={-1}
          >
            <div
              className="variant-modal"
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className="variant-modal-close"
                onClick={() => setEnlarged(null)}
                title="Close (Esc)"
              >
                ✕
              </button>
              <img
                className="variant-modal-img"
                src={`/api/workflows/${w.id}/scene-variant/${enlarged.sceneIndex}/${enlarged.variantIndex}?v=${enlarged.seed || ''}`}
                alt={`Scene ${enlarged.sceneIndex + 1} variant ${enlarged.variantIndex + 1}`}
              />
              <div className="variant-modal-meta">
                <div className="variant-modal-title">
                  Scene {enlarged.sceneIndex + 1} · Variant #{enlarged.variantIndex + 1}
                  {isPicked && <span className="variant-modal-picked"> ✓ currently picked</span>}
                </div>
                {scene?.narration && (
                  <div className="variant-modal-narration">{scene.narration}</div>
                )}
                <div className="variant-modal-actions">
                  <button className="secondary" onClick={() => setEnlarged(null)}>
                    Close
                  </button>
                  <button onClick={usePick} disabled={isPicked}>
                    {isPicked ? '✓ Already picked' : 'Use this variant'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
