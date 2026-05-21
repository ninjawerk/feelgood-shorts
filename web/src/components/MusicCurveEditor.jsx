import React, { useRef, useState, useCallback } from 'react';

/**
 * Interactive volume-curve editor for the background music timeline.
 *
 * Props:
 *   durationSec  total video length (the X axis spans 0..durationSec)
 *   curve        array of breakpoints [{ t: seconds, db: number }]
 *   onChange     fn(newCurve)
 *   audioUrl     optional — URL to the music for ▶ preview button
 *
 * Interaction:
 *   - drag any point: vertical = volume, horizontal = time
 *   - click empty area: adds a new breakpoint there
 *   - right-click on a point: deletes it (min 2 points kept so the
 *     ffmpeg envelope always interpolates)
 */
const DB_MIN = -60;
const DB_MAX = 6;
const H = 160;        // SVG height
const PAD_L = 36;     // left padding for dB labels
const PAD_R = 10;
const PAD_T = 10;
const PAD_B = 22;

export default function MusicCurveEditor({
  durationSec = 30,
  curve = [],
  onChange,
  audioUrl,
}) {
  const svgRef = useRef(null);
  const [dragIdx, setDragIdx] = useState(null);
  const [hoverInfo, setHoverInfo] = useState(null);

  const sorted = [...curve].sort((a, b) => a.t - b.t);

  const xToTime = (x, width) =>
    Math.max(
      0,
      Math.min(durationSec, ((x - PAD_L) / (width - PAD_L - PAD_R)) * durationSec)
    );
  const yToDb = (y) =>
    Math.max(
      DB_MIN,
      Math.min(DB_MAX, DB_MAX - ((y - PAD_T) / (H - PAD_T - PAD_B)) * (DB_MAX - DB_MIN))
    );
  const timeToX = (t, width) =>
    PAD_L + (t / Math.max(1, durationSec)) * (width - PAD_L - PAD_R);
  const dbToY = (db) =>
    PAD_T + ((DB_MAX - db) / (DB_MAX - DB_MIN)) * (H - PAD_T - PAD_B);

  const onSvgClick = useCallback(
    (e) => {
      if (dragIdx !== null) return;
      const svg = svgRef.current;
      const rect = svg.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const t = xToTime(x, rect.width);
      const db = yToDb(y);
      // Add a new breakpoint.
      const next = [...sorted, { t, db }].sort((a, b) => a.t - b.t);
      onChange(next);
    },
    [dragIdx, sorted, onChange, durationSec]
  );

  const onPointMouseDown = (idx, e) => {
    e.stopPropagation();
    if (e.button === 2) return; // right-click handled by contextmenu
    setDragIdx(idx);
  };

  const onPointContextMenu = (idx, e) => {
    e.preventDefault();
    if (sorted.length <= 2) return; // keep at least 2 points
    onChange(sorted.filter((_, i) => i !== idx));
  };

  const onMouseMove = useCallback(
    (e) => {
      if (dragIdx === null) return;
      const svg = svgRef.current;
      const rect = svg.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const t = xToTime(x, rect.width);
      const db = yToDb(y);
      const next = sorted.map((p, i) =>
        i === dragIdx ? { t, db } : p
      );
      // Re-sort and reset the dragged index based on new position
      const sortedNext = [...next].sort((a, b) => a.t - b.t);
      const newIdx = sortedNext.findIndex((p) => p.t === t && p.db === db);
      setDragIdx(newIdx);
      onChange(sortedNext);
      setHoverInfo({ t, db });
    },
    [dragIdx, sorted, onChange]
  );

  const onMouseUp = useCallback(() => {
    setDragIdx(null);
  }, []);

  // Build the polyline path. Stretch the first/last points to the timeline
  // edges so the visual matches ffmpeg's "hold at endpoints" behaviour.
  const polylinePts = sorted.length
    ? [
        { t: 0, db: sorted[0].db },
        ...sorted,
        { t: durationSec, db: sorted[sorted.length - 1].db },
      ]
    : [];

  return (
    <div className="music-curve-editor">
      <svg
        ref={svgRef}
        viewBox={`0 0 800 ${H}`}
        preserveAspectRatio="none"
        onClick={onSvgClick}
        onMouseMove={onMouseMove}
        onMouseUp={onMouseUp}
        onMouseLeave={onMouseUp}
        className="curve-svg"
      >
        {/* Grid: dB lines */}
        {[0, -10, -20, -30, -40, -50, -60].map((db) => (
          <g key={db}>
            <line
              x1={PAD_L}
              y1={dbToY(db)}
              x2={800 - PAD_R}
              y2={dbToY(db)}
              stroke={db === 0 ? '#3d424d' : '#1a1d24'}
              strokeWidth={db === 0 ? 1 : 0.5}
              strokeDasharray={db === 0 ? '4,3' : '2,4'}
            />
            <text
              x={4}
              y={dbToY(db) + 3}
              fontSize="9"
              fill="#5a6070"
              fontFamily="ui-monospace, Menlo, monospace"
            >
              {db > 0 ? '+' : ''}{db}dB
            </text>
          </g>
        ))}
        {/* Grid: time ticks every ~10s */}
        {(() => {
          const step = durationSec > 60 ? 20 : durationSec > 20 ? 10 : 5;
          const ticks = [];
          for (let t = 0; t <= durationSec; t += step) {
            ticks.push(
              <g key={t}>
                <line
                  x1={timeToX(t, 800)}
                  y1={PAD_T}
                  x2={timeToX(t, 800)}
                  y2={H - PAD_B}
                  stroke="#1a1d24"
                  strokeWidth={0.5}
                />
                <text
                  x={timeToX(t, 800)}
                  y={H - 6}
                  fontSize="9"
                  fill="#5a6070"
                  textAnchor="middle"
                  fontFamily="ui-monospace, Menlo, monospace"
                >
                  {t}s
                </text>
              </g>
            );
          }
          return ticks;
        })()}

        {/* The volume curve as a filled area + line. */}
        {polylinePts.length >= 2 && (
          <>
            <polygon
              points={[
                ...polylinePts.map((p) => `${timeToX(p.t, 800)},${dbToY(p.db)}`),
                `${timeToX(durationSec, 800)},${H - PAD_B}`,
                `${timeToX(0, 800)},${H - PAD_B}`,
              ].join(' ')}
              fill="rgba(245, 197, 66, 0.12)"
            />
            <polyline
              points={polylinePts
                .map((p) => `${timeToX(p.t, 800)},${dbToY(p.db)}`)
                .join(' ')}
              fill="none"
              stroke="#f5c542"
              strokeWidth={2}
            />
          </>
        )}

        {/* Breakpoints */}
        {sorted.map((p, i) => (
          <circle
            key={i}
            cx={timeToX(p.t, 800)}
            cy={dbToY(p.db)}
            r={6}
            fill={dragIdx === i ? '#fff' : '#f5c542'}
            stroke="#0a0c11"
            strokeWidth={2}
            style={{ cursor: dragIdx === i ? 'grabbing' : 'grab' }}
            onMouseDown={(e) => onPointMouseDown(i, e)}
            onContextMenu={(e) => onPointContextMenu(i, e)}
          />
        ))}
      </svg>
      <div className="curve-help">
        <span className="hint">
          Click empty area to add a point. Drag points to adjust. Right-click a point to remove.
        </span>
        {hoverInfo && (
          <span className="curve-hover">
            t={hoverInfo.t.toFixed(1)}s · {hoverInfo.db.toFixed(1)}dB
          </span>
        )}
        {audioUrl && (
          <audio controls src={audioUrl} style={{ height: 26, marginLeft: 'auto' }} />
        )}
      </div>
      {/* Numeric editor for precision */}
      <div className="curve-points">
        {sorted.map((p, i) => (
          <div key={i} className="curve-point-row">
            <span className="hint" style={{ width: 18 }}>{i + 1}</span>
            <label>
              t
              <input
                type="number"
                min="0"
                step="0.5"
                value={Number(p.t.toFixed(2))}
                onChange={(e) => {
                  const t = parseFloat(e.target.value) || 0;
                  const next = sorted.map((pt, j) =>
                    j === i ? { ...pt, t } : pt
                  );
                  onChange([...next].sort((a, b) => a.t - b.t));
                }}
              />
              s
            </label>
            <label>
              <input
                type="number"
                min={DB_MIN}
                max={DB_MAX}
                step="1"
                value={Number(p.db.toFixed(1))}
                onChange={(e) => {
                  const db = parseFloat(e.target.value);
                  const next = sorted.map((pt, j) =>
                    j === i ? { ...pt, db } : pt
                  );
                  onChange(next);
                }}
              />
              dB
            </label>
            {sorted.length > 2 && (
              <button
                type="button"
                className="secondary"
                onClick={() => onChange(sorted.filter((_, j) => j !== i))}
                style={{ padding: '2px 8px', fontSize: 11 }}
              >
                ✕
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
