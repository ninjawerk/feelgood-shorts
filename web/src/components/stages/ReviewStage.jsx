import React, { useEffect, useRef, useState } from 'react';
import { api } from '../../api.js';
import StageNav from '../StageNav.jsx';
import { isReviewDone, isImagesDone } from '../../stages.js';

/**
 * Wizard stage 3: review the FULL-QUALITY rendered images in a horizontal
 * carousel before committing to narration / compile. Variants picked on
 * the previous stage are preview-quality (fast, undercooked); this stage
 * regenerates each pick at full quality (refinement + hand inpaint +
 * upscale) using the same (prompt, seed) so the composition matches.
 *
 * Per-scene edits land here too: re-roll, generate more variants, or open
 * the prompt editor.
 */
export default function ReviewStage({ workflow: w, onBack, onChange, onNavigate }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [pendingRegen, setPendingRegen] = useState(() => new Set());
  // Enlarged-image modal state. Click any review card's image to see it
  // at full size; click outside, the close button, or Esc to dismiss.
  const [enlarged, setEnlarged] = useState(null); // { sceneIndex, src }
  useEffect(() => {
    if (!enlarged) return;
    const onKey = (e) => { if (e.key === 'Escape') setEnlarged(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enlarged]);
  const carouselRef = useRef(null);
  const cardRefs = useRef({});

  const scenes = w.storyScenes || [];
  const totalScenes = scenes.length;
  const fullCount = scenes.filter((s) => {
    const hasPick = typeof s.pickedVariantIdx === 'number';
    if (!hasPick) return !!s.imageBuiltFromPrompt;
    return s.imageQuality === 'full';
  }).length;
  // Anything picked-but-not-explicitly-full needs an upgrade. This catches
  // scenes with imageQuality='preview' AND legacy scenes where the field
  // was never set (picked under an older code path).
  const previewCount = scenes.filter((s) => {
    const hasPick = typeof s.pickedVariantIdx === 'number';
    return hasPick && s.imageQuality !== 'full';
  }).length;
  const isProcessing =
    w.status === 'preparing' || w.status === 'rendering' || pendingRegen.size > 0;
  const allFull = isReviewDone(w);

  // Auto-clear pendingRegen when status settles.
  useEffect(() => {
    if (pendingRegen.size === 0) return;
    if (w.status === 'ready' || w.status === 'variants-ready' || w.status === 'done') {
      setPendingRegen(new Set());
    }
  }, [w.status]);

  const onUpgradeAll = async () => {
    if (previewCount === 0) return;
    if (
      !confirm(
        `Regenerate ${previewCount} picked scene${previewCount === 1 ? '' : 's'} at full quality? ~${Math.round(previewCount * 0.5)} min.`
      )
    )
      return;
    setBusy(true);
    setError(null);
    try {
      await api.upgradePicks(w.id);
      await onChange();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const onReroll = async (i) => {
    setPendingRegen((prev) => new Set(prev).add(i));
    try {
      await api.regenerateScene(w.id, i);
      await onChange();
    } catch (err) {
      setError(err.message);
      setPendingRegen((prev) => {
        const next = new Set(prev);
        next.delete(i);
        return next;
      });
    }
  };

  const scrollToCard = (i) => {
    const el = cardRefs.current[i];
    if (el && carouselRef.current) {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }
  };

  const scrollBy = (dir) => {
    const c = carouselRef.current;
    if (!c) return;
    const cardW = c.firstChild?.firstChild?.offsetWidth || 360;
    c.scrollBy({ left: dir * (cardW + 16), behavior: 'smooth' });
  };

  if (!isImagesDone(w)) {
    return (
      <div className="detail-page">
        <button className="back-link" onClick={onBack}>← Back to list</button>
        <StageNav workflow={w} current="review" onNavigate={onNavigate} />
        <section className="script-section">
          <h2>🔎 Review</h2>
          <p className="settings-hint">
            Pick variants for every scene on the Images tab first, then come back here
            to review the full-quality renders.
          </p>
        </section>
      </div>
    );
  }

  return (
    <div className="detail-page">
      <button className="back-link" onClick={onBack}>← Back to list</button>
      <StageNav workflow={w} current="review" onNavigate={onNavigate} />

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

      <section className="script-section">
        <h2>🔎 Review · Full-quality images</h2>
        <p className="settings-hint">
          Scroll through your picked scenes at full quality. Tap a thumbnail to jump.
          Re-roll any scene you don't love, or open ✏️ to edit its prompt.
          When you're happy, head to Narration.
        </p>

        <div className="review-stats-bar">
          <div className="review-stats-text">
            <strong>{fullCount}/{totalScenes}</strong> at full quality
            {previewCount > 0 && (
              <span className="hint" style={{ marginLeft: 10 }}>
                · {previewCount} still preview-quality
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onUpgradeAll}
            disabled={busy || isProcessing || previewCount === 0}
            title={
              previewCount === 0
                ? 'All picks already at full quality'
                : `Regenerate ${previewCount} picked scenes at full quality (~${Math.round(previewCount * 0.5)} min)`
            }
          >
            ✨ Upgrade {previewCount > 0 ? `${previewCount} ` : ''}
            pick{previewCount === 1 ? '' : 's'} to full quality
          </button>
          {allFull && (
            <span className="review-stats-done">✓ All scenes at full quality</span>
          )}
        </div>

        <div className="review-mini-strip">
          {scenes.map((s, i) => {
            const isPicked = typeof s.pickedVariantIdx === 'number';
            const isFull = s.imageQuality === 'full' || (!isPicked && !!s.imageBuiltFromPrompt);
            const thumbUrl = isPicked || s.imageBuiltFromPrompt
              ? `/api/workflows/${w.id}/scene-image/${i}?v=${encodeURIComponent(
                  `${s.pickedAt || ''}-${w.imagesUpdatedAt || ''}`
                )}`
              : null;
            return (
              <button
                key={i}
                type="button"
                className={`review-mini-tile ${isFull ? 'review-mini-tile-full' : isPicked ? 'review-mini-tile-preview' : ''}`}
                onClick={() => scrollToCard(i)}
                title={`Scene ${i + 1}`}
              >
                {thumbUrl ? (
                  <img src={thumbUrl} alt={`Scene ${i + 1}`} />
                ) : (
                  <span className="review-mini-empty">·</span>
                )}
                <span className="review-mini-num">#{i + 1}</span>
              </button>
            );
          })}
        </div>

        <div className="review-carousel-wrap">
          <button
            type="button"
            className="review-carousel-nav review-carousel-nav-left"
            onClick={() => scrollBy(-1)}
            title="Previous scene"
          >
            ‹
          </button>
          <div className="review-carousel" ref={carouselRef}>
            {scenes.map((s, i) => {
              const isPicked = typeof s.pickedVariantIdx === 'number';
              const isFull =
                s.imageQuality === 'full' || (!isPicked && !!s.imageBuiltFromPrompt);
              const isPending = pendingRegen.has(i);
              const thumbUrl =
                isPicked || s.imageBuiltFromPrompt
                  ? `/api/workflows/${w.id}/scene-image/${i}?v=${encodeURIComponent(
                      s.pickedAt || w.imagesUpdatedAt || ''
                    )}`
                  : null;
              return (
                <div
                  key={i}
                  ref={(el) => {
                    if (el) cardRefs.current[i] = el;
                  }}
                  className={`review-card ${isPending ? 'review-card-pending' : ''}`}
                >
                  <div className="review-card-image">
                    {thumbUrl ? (
                      <img
                        src={thumbUrl}
                        alt={`Scene ${i + 1}`}
                        onClick={() => setEnlarged({ sceneIndex: i, src: thumbUrl })}
                        style={{ cursor: 'zoom-in' }}
                        title="Click to enlarge"
                      />
                    ) : (
                      <div className="review-card-empty">No image picked yet</div>
                    )}
                    {isPending && (
                      <div className="regen-overlay">
                        <div className="regen-spinner" />
                        <span>Regenerating…</span>
                      </div>
                    )}
                    <span
                      className={`review-card-badge ${
                        isFull
                          ? 'review-card-badge-full'
                          : isPicked
                            ? 'review-card-badge-preview'
                            : 'review-card-badge-empty'
                      }`}
                    >
                      {isFull ? '✓ Full quality' : isPicked ? '⏳ Preview only' : '— Not picked'}
                    </span>
                  </div>
                  <div className="review-card-body">
                    <div className="review-card-head">
                      <strong>Scene {i + 1}</strong>
                      <span className="review-card-time">
                        {s.durationSec ? `~${Math.round(s.durationSec)}s` : ''}
                      </span>
                    </div>
                    {s.narration && (
                      <p className="review-card-narration">{s.narration}</p>
                    )}
                    <div className="review-card-actions">
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => onNavigate('images')}
                        title="Open the variant picker for this scene"
                      >
                        ✏️ Edit on Images tab
                      </button>
                      <button
                        type="button"
                        disabled={isPending || w.status === 'rendering'}
                        onClick={() => onReroll(i)}
                        title="Re-roll this scene at full quality with a fresh seed"
                      >
                        🎲 Re-roll
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          <button
            type="button"
            className="review-carousel-nav review-carousel-nav-right"
            onClick={() => scrollBy(1)}
            title="Next scene"
          >
            ›
          </button>
        </div>
      </section>

      {error && <div className="error">{error}</div>}

      <div className="stage-actions">
        <span className="story-editor-status">
          {isProcessing
            ? 'Upgrading…'
            : allFull
              ? `✓ All ${totalScenes} scenes at full quality`
              : `${fullCount}/${totalScenes} at full quality · ${previewCount} preview-only`}
        </span>
        <div className="stage-actions-right">
          <button
            className="secondary"
            disabled={busy || isProcessing}
            onClick={() => onNavigate('images')}
          >
            ← Back to images
          </button>
          <button
            onClick={() => onNavigate('narration')}
            disabled={busy || isProcessing || !isImagesDone(w)}
            title={
              allFull
                ? 'All scenes ready — continue'
                : 'Note: preview-quality scenes will be upgraded automatically at compile time'
            }
          >
            Next: Narration →
          </button>
        </div>
      </div>

      {/* Enlarged image overlay. Same modal pattern as the variant-picker
          in the Images stage — click image → modal pops with the full-size
          render. Click backdrop / Esc / × to dismiss. */}
      {enlarged && (
        <div
          className="variant-modal-backdrop"
          onClick={() => setEnlarged(null)}
        >
          <div className="variant-modal" onClick={(e) => e.stopPropagation()}>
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
              src={enlarged.src}
              alt={`Scene ${enlarged.sceneIndex + 1}`}
            />
            <div className="variant-modal-meta">
              <div className="variant-modal-title">
                Scene {enlarged.sceneIndex + 1}
              </div>
              <div className="variant-modal-actions">
                <button className="secondary" onClick={() => setEnlarged(null)}>
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
