import React from 'react';
import { STAGES, isStageDone, isStageReachable, staleStages } from '../stages.js';

/**
 * Wizard breadcrumb at the top of every stage page. Clickable for reachable
 * stages, locked for ones whose prereqs aren't met yet. Stages whose
 * deliverables are stale (because an upstream stage was updated) get a
 * ⚠ marker prompting the user to re-run them.
 */
export default function StageNav({ workflow, current, onNavigate }) {
  const stale = staleStages(workflow);
  return (
    <nav className="stage-nav" aria-label="Workflow stages">
      {STAGES.map((s, i) => {
        const done = isStageDone(workflow, s.key);
        const reachable = isStageReachable(workflow, s.key);
        const active = s.key === current;
        const isStale = stale.has(s.key);
        return (
          <React.Fragment key={s.key}>
            <button
              type="button"
              className={
                'stage-step ' +
                (active ? 'active ' : '') +
                (done ? 'done ' : '') +
                (!reachable ? 'locked ' : '') +
                (isStale ? 'stale ' : '')
              }
              disabled={!reachable && !active}
              onClick={() => reachable && onNavigate(s.key)}
              title={
                !reachable
                  ? `Finish the previous stage first`
                  : isStale
                    ? `${s.label} is out of date — re-run to apply upstream changes`
                    : `${s.label}${done ? ' (done)' : ''}`
              }
            >
              <span className="stage-step-num">
                {isStale ? '⚠' : done ? '✓' : i + 1}
              </span>
              <span className="stage-step-label">
                {s.emoji} {s.label}
              </span>
            </button>
            {i < STAGES.length - 1 && <span className="stage-step-sep">›</span>}
          </React.Fragment>
        );
      })}
    </nav>
  );
}
