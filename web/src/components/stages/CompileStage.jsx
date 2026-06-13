import React, { useState } from 'react';
import { api } from '../../api.js';
import StageNav from '../StageNav.jsx';
import { isCompileDone, isCompileStale } from '../../stages.js';

/**
 * Wizard stage 4: compile the final video. Shows a summary of what's
 * about to be compiled, a one-click "Compile" button, and (when done) a
 * preview + Re-compile + Next button to upload.
 */
export default function CompileStage({ workflow: w, onBack, onChange, onNavigate }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const scenes = w.storyScenes || [];
  const totalDurationSec = scenes.reduce(
    (sum, s) => sum + (Number(s.durationSec) || 5),
    0
  );

  const compile = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.rerenderWorkflow(w.id);
      await onChange();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const rerenderClips = async () => {
    if (
      !confirm(
        `Re-render every silent scene clip from the existing images?\n\nUseful after a motion-code change (mood-driven motion, caption position, etc.).\n\nImages are NOT regenerated. Takes ~${Math.round(scenes.length * 0.4)} min.`
      )
    )
      return;
    setBusy(true);
    setError(null);
    try {
      await api.rerenderClips(w.id);
      await onChange();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const isRendering = w.status === 'rendering';
  const progressLabel = w.progress?.label || '';
  const progressPct = w.progress?.percent ?? 0;
  const compileStale = isCompileStale(w);

  // Count scenes still sitting at preview quality — these are the ones the
  // upgrade-to-full step would re-render at compile time. Knowing the count
  // lets the user weigh "5 min faster" vs "softer images".
  const previewCount = scenes.filter(
    (s) => (s.imageQuality || 'full') === 'preview' && s.pickedVariantIdx != null
  ).length;


  const staleReason = (() => {
    if (!compileStale) return '';
    const reasons = [];
    if (
      w.imagesUpdatedAt &&
      new Date(w.imagesUpdatedAt) > new Date(w.compiledAt || 0)
    ) {
      reasons.push('images');
    }
    if (
      w.narrationUpdatedAt &&
      new Date(w.narrationUpdatedAt) > new Date(w.compiledAt || 0)
    ) {
      reasons.push('narration');
    }
    return reasons.join(' and ');
  })();

  return (
    <div className="detail-page">
      <button className="back-link" onClick={onBack}>← Back to list</button>
      <StageNav workflow={w} current="compile" onNavigate={onNavigate} />

      {compileStale && !isRendering && (
        <div className="stale-banner">
          <span className="stale-banner-icon">⚠</span>
          <div className="stale-banner-body">
            <div className="stale-banner-title">
              Compiled video is out of date
            </div>
            <div className="stale-banner-hint">
              The {staleReason || 'upstream stage'} changed since the last compile.
              The video shown below is the OLD version — recompile to apply the new changes.
            </div>
          </div>
          <button disabled={busy || isRendering} onClick={compile}>
            🔄 Re-compile now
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
        <h2>🎬 Final compile</h2>
        <p className="settings-hint">
          Combines all silent scene videos with a continuous narration track and
          Whisper-aligned captions into one final mp4.
        </p>
        <div className="compile-summary">
          <div><strong>Scenes:</strong> {scenes.length}</div>
          <div><strong>Estimated length:</strong> ~{totalDurationSec.toFixed(0)}s</div>
          <div>
            <strong>Voice:</strong>{' '}
            {w.voiceSettings?.voice || '(env default)'}
          </div>
        </div>

        {previewCount > 0 && (
          <div className="settings-hint" style={{ marginTop: 8 }}>
            {previewCount} scene{previewCount === 1 ? ' is' : 's are'} at preview
            quality — compile will use them as-is. To get full-quality renders,
            click <strong>✨ Upgrade picks to full quality</strong> on the Review stage
            before compiling.
          </div>
        )}

        {isCompileDone(w) && w.outputUrl && (
          <video controls src={w.outputUrl} className="preview" />
        )}
      </section>

      {w.clips && w.clips.length > 0 && (
        <section className="script-section">
          <h2>🎞 Individual scene clips</h2>
          <p className="settings-hint">
            Each silent scene as it was rendered before the final concat. Useful
            for spotting which scene caused an artifact (light overlay drift,
            wrong duration, broken caption position) without scrubbing through
            the full compiled video. Re-render any one of them from the Review
            stage if it needs fixing.
          </p>
          <div className="scene-clips-grid">
            {w.clips.map((c) => (
              <div key={c.index} className="scene-clip-card">
                <div className="scene-clip-header">
                  <span className="scene-clip-num">Scene {c.index + 1}</span>
                  {typeof c.duration === 'number' && (
                    <span className="scene-clip-dur">
                      {c.duration < 60
                        ? `${c.duration.toFixed(1)}s`
                        : `${Math.floor(c.duration / 60)}:${String(Math.round(c.duration % 60)).padStart(2, '0')}`}
                    </span>
                  )}
                </div>
                <video
                  className="scene-clip-video"
                  src={c.videoUrl}
                  controls
                  preload="metadata"
                  playsInline
                />
                {c.title && (
                  <div className="scene-clip-title" title={c.title}>
                    {c.title.length > 90 ? c.title.slice(0, 88) + '…' : c.title}
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}


      {error && <div className="error">{error}</div>}

      <div className="stage-actions stage-actions-stacked">
        <div className="stage-status-row">
          {isRendering ? (
            <>
              <span className="story-editor-status">
                {progressLabel || 'Compiling…'}
              </span>
              <div className="progress-track stage-progress-track">
                <div
                  className="progress-fill"
                  style={{ width: `${Math.max(2, progressPct)}%` }}
                />
              </div>
              <span className="progress-percent">{Math.round(progressPct)}%</span>
            </>
          ) : (
            <span className="story-editor-status">
              {isCompileDone(w) ? '✓ Compiled' : 'Not yet compiled'}
            </span>
          )}
        </div>
        <div className="stage-actions-right">
          <button className="secondary" disabled={busy || isRendering} onClick={() => onNavigate('narration')}>
            ← Back to narration
          </button>
          <button
            className="secondary"
            disabled={busy || isRendering}
            onClick={rerenderClips}
            title="Re-render every silent scene clip from its existing image — picks up motion-code changes (mood-driven motion, caption position, etc.) without re-rolling images. Run before Re-compile to apply changes."
          >
            🎞 Re-render clips
          </button>
          {isCompileDone(w) ? (
            <>
              <button disabled={busy || isRendering} onClick={compile}>
                🔄 Re-compile
              </button>
              <a className="btn-link" href={w.outputUrl} download={`${w.id}.mp4`}>
                ⬇ Download mp4
              </a>
              <button className="secondary" onClick={() => onNavigate('music')} disabled={busy || isRendering}>
                Next: Music →
              </button>
            </>
          ) : (
            <button onClick={compile} disabled={busy || isRendering}>
              {busy || isRendering ? 'Compiling…' : '🎬 Compile final video'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
