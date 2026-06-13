import React, { useState } from 'react';
import WorkflowCard from './WorkflowCard.jsx';
import ParallaxPanel from './ParallaxPanel.jsx';

export default function WorkflowDetailPage({
  workflow,
  profiles,
  onBack,
  onChange,
  onOpenUploader,
}) {
  const [purging, setPurging] = useState(false);
  const [purgeStatus, setPurgeStatus] = useState(null);

  if (!workflow) {
    return (
      <div className="detail-page">
        <button className="back-link" onClick={onBack}>
          ← Back
        </button>
        <div className="list-empty">Workflow not found.</div>
      </div>
    );
  }

  // Purge media: drops every image + video + thumb + cache for this workflow
  // while keeping the script, prompts, narration MP3s, SFX picks, music
  // curve, and visual-effect timeline. The user can then re-trigger variant
  // generation against the same prompts (useful when the visual register
  // changes — e.g. swapping Kratos likeness or moving from SDXL to Flux).
  async function handlePurgeMedia() {
    const summary =
      `Delete all IMAGES and VIDEOS for this workflow?\n\n` +
      `KEEPS: script, prompts, narration audio (.mp3), SFX picks, music curve, ` +
      `visual-effect timeline.\n\n` +
      `DELETES: scene PNGs, variant PNGs, glow PNGs, clip MP4s, the final ` +
      `compiled mp4, preview recordings, thumbnails, and the polish cache.\n\n` +
      `Status will reset to "script-ready" — you'll need to re-trigger variant ` +
      `generation and pick images again.\n\nThis cannot be undone.`;
    if (!confirm(summary)) return;
    setPurging(true);
    setPurgeStatus(null);
    try {
      const r = await fetch(`/api/workflows/${workflow.id}/purge-media`, {
        method: 'POST',
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
      const j = await r.json();
      const { images = 0, videos = 0, cache = 0, output = 0, thumbs = 0 } = j.removed || {};
      setPurgeStatus(
        `✓ Purged ${images} image${images === 1 ? '' : 's'}, ${videos} clip${
          videos === 1 ? '' : 's'
        }, ${output} output file${output === 1 ? '' : 's'}, ${cache} cache dir${
          cache === 1 ? '' : 's'
        }, ${thumbs} thumb dir${thumbs === 1 ? '' : 's'}.`
      );
      // Refresh the parent so the workflow card reflects the new state.
      if (onChange) onChange();
    } catch (err) {
      setPurgeStatus(`Purge failed: ${err.message}`);
    } finally {
      setPurging(false);
    }
  }

  return (
    <div className="detail-page">
      <button className="back-link" onClick={onBack}>
        ← Back to list
      </button>

      <WorkflowCard
        workflow={workflow}
        profiles={profiles}
        onChange={onChange}
        onOpenUploader={onOpenUploader}
      />

      <ParallaxPanel workflow={workflow} onChange={onChange} />

      {/* Danger-zone actions live at the bottom so they don't compete with
          the primary edit/render flow at the top of the card. */}
      <div
        style={{
          marginTop: 28,
          padding: 16,
          border: '1px solid #fecaca',
          background: '#fef2f2',
          borderRadius: 8,
        }}
      >
        <div style={{ fontSize: 13, fontWeight: 600, color: '#991b1b', marginBottom: 6 }}>
          Danger zone
        </div>
        <div style={{ fontSize: 12, color: '#7f1d1d', marginBottom: 10, lineHeight: 1.5 }}>
          Delete all images and videos for this workflow but keep the script,
          narration audio, SFX picks, and timeline edits intact. Useful when
          you want to free disk space and regenerate visuals against the same
          prompts (e.g. after changing the art style or model).
        </div>
        <button
          onClick={handlePurgeMedia}
          disabled={purging}
          style={{
            background: '#dc2626',
            color: '#fff',
            border: 'none',
            padding: '8px 14px',
            borderRadius: 6,
            fontSize: 12,
            fontWeight: 600,
            cursor: purging ? 'not-allowed' : 'pointer',
            opacity: purging ? 0.6 : 1,
          }}
        >
          {purging ? 'Purging…' : '🗑 Delete images + videos'}
        </button>
        {purgeStatus && (
          <div
            style={{
              fontSize: 12,
              color: purgeStatus.startsWith('✓') ? '#065f46' : '#991b1b',
              marginTop: 8,
            }}
          >
            {purgeStatus}
          </div>
        )}
      </div>
    </div>
  );
}
