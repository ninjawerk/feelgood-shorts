import React from 'react';

const STATUS_LABEL = {
  scraping: 'Generating…',
  'script-ready': 'Script ready',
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
  const title =
    w.prompt?.trim() ||
    w.storyContext?.character ||
    w.clips?.[0]?.title ||
    'Untitled workflow';

  return (
    <div className="workflow-row" onClick={onClick} role="button" tabIndex={0}>
      <div className="workflow-row-thumbs">
        {Array.from({
          length: Math.max(w.storyScenes?.length || 0, w.clips?.length || 0, 5),
        })
          .slice(0, 10) // keep the row visually tight even for longer stories
          .map((_, i) => {
            const c = w.clips?.find((x) => x.index === i);
            if (c?.thumbUrl) {
              return <img key={i} src={c.thumbUrl} alt="" />;
            }
            return <div key={i} className="workflow-row-thumb-empty" />;
          })}
      </div>
      <div className="workflow-row-body">
        <div className="workflow-row-title">{title}</div>
        <div className="workflow-row-meta">
          <span className={`workflow-row-status status ${w.status}`}>
            {STATUS_LABEL[w.status] || w.status}
          </span>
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
