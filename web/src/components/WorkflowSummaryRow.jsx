import React from 'react';

const STATUS_LABEL = {
  preparing: 'Generating…',
  'script-ready': 'Script ready',
  'variants-ready': 'Variants ready · pick',
  ready: 'Ready to render',
  rendering: 'Rendering…',
  done: 'Rendered',
  failed: 'Failed',
};

function formatRelative(iso) {
  const then = new Date(iso).getTime();
  const diffMin = Math.round((Date.now() - then) / 60000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  return `${diffDay}d ago`;
}

export default function WorkflowSummaryRow({ workflow: w, onClick }) {
  // Prefer the effective YouTube title — what would be uploaded — over the
  // raw user prompt. Fall back through prompt → character → "Untitled".
  // `metadata.title` is set by the server (overrides.title || generated
  // default).
  const title =
    w.metadata?.title?.trim() ||
    w.prompt?.trim() ||
    w.storyContext?.character ||
    w.clips?.[0]?.title ||
    'Untitled workflow';

  // Lifecycle tag — "new" before upload, "uploaded" after.
  const yt = w.youtube?.status;
  let lifecycle = null;
  if (yt === 'uploaded') {
    lifecycle = { label: '📺 Uploaded', className: 'uploaded' };
  } else if (yt === 'uploading') {
    lifecycle = { label: 'Uploading…', className: 'uploading' };
  } else if (yt === 'failed') {
    lifecycle = { label: 'Upload failed', className: 'failed' };
  } else if (w.status === 'done') {
    lifecycle = { label: '🆕 New', className: 'new' };
  }

  return (
    <div className="workflow-row" onClick={onClick} role="button" tabIndex={0}>
      <div className="workflow-row-thumbs">
        {Array.from({
          length: Math.max(w.storyScenes?.length || 0, w.clips?.length || 0, 5),
        })
          .slice(0, 10) // keep the row visually tight even for longer stories
          .map((_, i) => {
            // Prefer the picked variant or re-rolled scene image — clip
            // thumbs only exist after compile, but the user has usually
            // already picked images well before that. Falls back to the
            // clip thumb (legacy workflows / post-compile) and finally
            // to an empty placeholder.
            const s = w.storyScenes?.[i];
            const c = w.clips?.find((x) => x.index === i);
            let src = null;
            if (s && typeof s.pickedVariantIdx === 'number') {
              const pickedSeed =
                (s.variants || []).find((v) => v.index === s.pickedVariantIdx)?.seed || '';
              src = `/api/workflows/${w.id}/scene-variant/${i}/${s.pickedVariantIdx}?v=${pickedSeed}`;
            } else if (s?.imageBuiltFromPrompt) {
              src = `/api/workflows/${w.id}/scene-image/${i}?v=${encodeURIComponent(
                `${s.pickedAt || ''}-${w.imagesUpdatedAt || ''}`
              )}`;
            } else if (c?.thumbUrl) {
              src = c.thumbUrl;
            }
            if (src) return <img key={i} src={src} alt="" />;
            return <div key={i} className="workflow-row-thumb-empty" />;
          })}
      </div>
      <div className="workflow-row-body">
        <div className="workflow-row-title">{title}</div>
        <div className="workflow-row-meta">
          <span className={`workflow-row-status status ${w.status}`}>
            {STATUS_LABEL[w.status] || w.status}
          </span>
          {lifecycle && (
            <span className={`workflow-row-lifecycle ${lifecycle.className}`}>
              {lifecycle.label}
            </span>
          )}
          <span className="workflow-row-time">{formatRelative(w.createdAt)}</span>
        </div>
        {w.error && <div className="workflow-row-error">⚠ {w.error}</div>}
        {w.progress && (
          <div className="workflow-row-progress">
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${w.progress.percent}%` }} />
            </div>
            <span>{w.progress.label}</span>
          </div>
        )}
      </div>
      <div className="workflow-row-arrow">›</div>
    </div>
  );
}
