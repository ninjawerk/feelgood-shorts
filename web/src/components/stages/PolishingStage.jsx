import React, { useState } from 'react';
import StageNav from '../StageNav.jsx';
import { isCompileDone } from '../../stages.js';

/**
 * Wizard stage 7: Polishing.
 *
 * Hosts the interactive compile-timeline editor (drag SFX, edit music
 * curve, hear live SFX previews against the playing video). The timeline
 * is its own self-contained vanilla-JS page served at
 * /api/workflows/:id/timeline — embedded here in an iframe so its modal,
 * Web-Audio SFX scheduler, slider, and drag handlers all keep working
 * exactly as designed. Same-origin so fetch() to /api/* works from
 * inside the iframe.
 *
 * Reachable once compile is done (the video element needs an mp4 to
 * load). The stage has no required deliverable — it's optional polish.
 */
export default function PolishingStage({ workflow: w, onBack, onChange, onNavigate }) {
  const [refreshKey, setRefreshKey] = useState(0);
  const compileDone = isCompileDone(w);
  const timelineUrl = `/api/workflows/${encodeURIComponent(w.id)}/timeline?k=${refreshKey}`;

  // The timeline page lays out at 1400px wide and uses height proportional
  // to event count; 920px is comfortable for the typical 6-track layout
  // plus the video player + save bar + notes. Users can scroll inside.
  return (
    <div className="wizard-page">
      <button className="back-link" onClick={onBack}>← Back to list</button>
      <StageNav workflow={w} current="polishing" onNavigate={onNavigate} />

      <section className="script-section">
        <h2>🎚 Polishing</h2>
        <p className="settings-hint">
          Drag SFX hits to reposition them. Click any SFX or music-curve point to
          edit volume + time. Add new sounds from Freesound or your library at the
          current playhead. Hit <b>Save Changes</b> to persist, then <b>Apply SFX</b>
          for a fast audio-only re-mix (no full recompile needed).
        </p>

        {!compileDone ? (
          <div className="polishing-notice">
            <b>No compiled video yet.</b> Compile the workflow first, then come back here to polish.
          </div>
        ) : (
          <>
            <div className="polishing-toolbar">
              <button
                className="secondary"
                onClick={() => setRefreshKey((k) => k + 1)}
                title="Reload the timeline iframe — pulls the latest workflow state from the server"
              >
                ↻ Reload timeline
              </button>
              <a
                className="secondary"
                style={{ textDecoration: 'none' }}
                href={timelineUrl}
                target="_blank"
                rel="noreferrer"
                title="Open the timeline in its own browser tab for more screen real estate"
              >
                ⤴ Open in new tab
              </a>
              <span className="settings-hint">
                Changes you save propagate back to the workflow record — refresh another
                stage to see the updated SFX list.
              </span>
            </div>

            <iframe
              key={refreshKey}
              src={timelineUrl}
              title="Compile timeline editor"
              className="polishing-iframe"
              // sandbox left off intentionally — same-origin iframe needs to
              // call /api/* and /sfx/* with cookies (none currently) and to
              // run the inline script. If we ever isolate, allow
              // same-origin + scripts at minimum.
            />
          </>
        )}
      </section>
    </div>
  );
}
