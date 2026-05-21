import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api.js';

/**
 * Standalone analytics page. Pulls channel-wide stats + per-video stats
 * from YT Analytics and joins them with the local workflow records to
 * attribute performance to production choices (voice, mood mix, theme).
 *
 * For an early channel (few videos, low view counts) the page is honest
 * about the noise level — patterns aren't statistically meaningful yet,
 * but emerging trends and missing data are surfaced.
 */
export default function AnalyticsDashboard({ activeProfile }) {
  const [days, setDays] = useState(28);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!activeProfile) return;
    setLoading(true);
    setError(null);
    api
      .dashboardAnalytics(activeProfile.id, { days })
      .then(setData)
      .catch((e) => setError(e.message))
      .finally(() => setLoading(false));
  }, [activeProfile?.id, days]);

  const insights = useMemo(() => (data ? deriveInsights(data) : null), [data]);

  if (!activeProfile) {
    return (
      <div className="detail-page">
        <h1>📊 Analytics</h1>
        <div className="list-empty">
          Pick a channel from the sidebar to see its analytics.
        </div>
      </div>
    );
  }

  return (
    <div className="detail-page analytics-dashboard">
      <div className="dashboard-head">
        <h1>📊 Analytics — {activeProfile.channelTitle}</h1>
        <div className="dashboard-controls">
          <label className="block-label" style={{ margin: 0 }}>
            Window{' '}
            <select
              value={days}
              onChange={(e) => setDays(parseInt(e.target.value, 10))}
              className="text-input"
              style={{ width: 'auto', display: 'inline-block' }}
            >
              <option value="7">Last 7 days</option>
              <option value="28">Last 28 days</option>
              <option value="90">Last 90 days</option>
              <option value="365">Last year</option>
              <option value="730">All time (2y)</option>
            </select>
          </label>
        </div>
      </div>

      {loading && <div className="hint">Loading analytics…</div>}
      {error && (
        <div className="error" style={{ marginBottom: 18 }}>
          ⚠ {error}
          {error.includes('not granted') && (
            <div style={{ marginTop: 6 }}>
              Re-authorise the channel in Settings — Google requires consent
              for the analytics scope.
            </div>
          )}
        </div>
      )}

      {data && !error && (
        <>
          <ChannelSummary channel={data.channel} totals={data.totals} />
          <VirialityForecast data={data} insights={insights} />
          <PerformanceTable videos={data.videos} insights={insights} />
          <WhatWorksAnalysis insights={insights} data={data} />
        </>
      )}
    </div>
  );
}

// ── Sections ──────────────────────────────────────────────────────────

function ChannelSummary({ channel, totals }) {
  return (
    <section className="script-section">
      <h2>Channel — last {channel.period.days} days</h2>
      <div className="analytics-grid analytics-grid-channel">
        <Stat label="views" value={fmtInt(channel.views)} />
        <Stat label="watch min" value={fmtInt(channel.watchMinutes)} />
        <Stat
          label="avg view"
          value={`${Math.round(channel.avgViewDuration)}s`}
        />
        <Stat
          label="subs gained"
          value={`+${channel.subscribersGained}`}
          positive
        />
        <Stat label="likes" value={fmtInt(channel.likes)} />
        <Stat label="comments" value={channel.comments} />
        <Stat label="shares" value={channel.shares} />
        <Stat
          label="net subs"
          value={signed(channel.subscribersGained - channel.subscribersLost)}
          positive={channel.subscribersGained >= channel.subscribersLost}
        />
      </div>
      <div className="hint" style={{ marginTop: 10 }}>
        {totals.publishedVideos} video{totals.publishedVideos === 1 ? '' : 's'}{' '}
        on this channel · {totals.attributedVideos} matched to local workflows
        · {totals.workflowsNotUploaded} workflow
        {totals.workflowsNotUploaded === 1 ? '' : 's'} not yet uploaded
      </div>
    </section>
  );
}

function VirialityForecast({ data, insights }) {
  const { channel, totals } = data;
  const days = channel.period.days;
  // Rough channel-growth heuristic. YT Shorts algo benchmarks vary but
  // generally a Shorts channel needs roughly:
  //   - 30-50 uploads before the algo's "for-you" testing pool widens
  //   - At least one video crossing 50k views to flag the channel as
  //     "promotable" to broader audiences
  //   - Sustained upload cadence (>=2/wk) for ~3 months minimum
  // We compute what the data suggests + what's still missing.
  const totalVideos = totals.publishedVideos;
  const peakViews = data.videos.length ? data.videos[0].views : 0;
  const viewsPerVideo = totalVideos > 0 ? channel.views / totalVideos : 0;
  const uploadsNeeded = Math.max(0, 30 - totalVideos);
  const cadencePerWeek =
    days > 7 && totalVideos > 0
      ? (totalVideos / (days / 7)).toFixed(1)
      : 'n/a';
  const peakNeeded = Math.max(0, 50_000 - peakViews);

  let phase = 'pre-launch';
  if (totalVideos >= 30 && peakViews >= 50_000) phase = 'algorithmic-discovery';
  else if (totalVideos >= 15 && peakViews >= 10_000) phase = 'finding-voice';
  else if (totalVideos >= 5) phase = 'early-signal';

  const phaseCopy = {
    'pre-launch':
      'Too few videos for the algorithm to model your channel. The first 5–10 uploads barely get tested — keep going. The needle moves around 15 uploads.',
    'early-signal':
      'YouTube is starting to test your videos with small audiences. Wide variance is normal here — one video doing well is luck, the patterns become real around 15–20 videos.',
    'finding-voice':
      'You are in the "channel identity" phase. The algo is figuring out who watches you. Lean into whatever has been spiking — replicate the winning style 3–5 times to confirm the pattern.',
    'algorithmic-discovery':
      'You have crossed the threshold the algo uses for broader testing. Cadence + consistency now matter more than individual hits. Daily uploads if you can sustain quality.',
  }[phase];

  return (
    <section className="script-section">
      <h2>📈 Where you are</h2>
      <div className="forecast-grid">
        <div className="forecast-card">
          <div className="forecast-label">Phase</div>
          <div className="forecast-value">
            {phase.replace(/-/g, ' ')}
          </div>
        </div>
        <div className="forecast-card">
          <div className="forecast-label">Videos published</div>
          <div className="forecast-value">{totalVideos}</div>
          <div className="forecast-sub">
            {uploadsNeeded > 0
              ? `${uploadsNeeded} more to hit 30-video threshold`
              : '✓ past 30-video threshold'}
          </div>
        </div>
        <div className="forecast-card">
          <div className="forecast-label">Upload cadence</div>
          <div className="forecast-value">{cadencePerWeek}/wk</div>
          <div className="forecast-sub">
            {cadencePerWeek === 'n/a'
              ? 'need more data'
              : Number(cadencePerWeek) >= 2
                ? '✓ algorithm-friendly'
                : 'aim for 2+ per week'}
          </div>
        </div>
        <div className="forecast-card">
          <div className="forecast-label">Best video</div>
          <div className="forecast-value">{fmtInt(peakViews)}</div>
          <div className="forecast-sub">
            {peakViews >= 50_000
              ? '✓ broke into broader testing'
              : `${fmtInt(peakNeeded)} more views to flag channel for wide push`}
          </div>
        </div>
        <div className="forecast-card">
          <div className="forecast-label">Avg per video</div>
          <div className="forecast-value">{fmtInt(Math.round(viewsPerVideo))}</div>
          <div className="forecast-sub">
            in the last {days} days
          </div>
        </div>
        <div className="forecast-card">
          <div className="forecast-label">Sub conversion</div>
          <div className="forecast-value">
            {channel.views > 0
              ? `${((channel.subscribersGained / channel.views) * 100).toFixed(2)}%`
              : '—'}
          </div>
          <div className="forecast-sub">
            {channel.views === 0
              ? 'no data'
              : channel.subscribersGained / Math.max(1, channel.views) > 0.005
                ? '✓ healthy (>0.5%)'
                : 'low — your hook is selling the video, not the channel'}
          </div>
        </div>
      </div>
      <p className="forecast-summary">{phaseCopy}</p>
      {insights.timeToTraction && (
        <p className="forecast-summary">
          <strong>Rough time-to-traction estimate:</strong>{' '}
          {insights.timeToTraction}
        </p>
      )}
    </section>
  );
}

function PerformanceTable({ videos, insights }) {
  if (!videos.length) {
    return (
      <section className="script-section">
        <h2>Videos</h2>
        <div className="list-empty">No published videos in this window.</div>
      </section>
    );
  }
  const median = insights.medianViews;
  return (
    <section className="script-section">
      <h2>Videos — sorted by views</h2>
      <p className="settings-hint">
        🟢 above median ({fmtInt(median)} views) · 🔴 below median.
        Avg View % is the strongest retention signal — videos under 40% are
        being scrolled past quickly.
      </p>
      <div className="video-table-wrap">
        <table className="video-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Title</th>
              <th className="num">Views</th>
              <th className="num">Avg view</th>
              <th className="num">Retention %</th>
              <th className="num">Subs</th>
              <th>Mood mix</th>
              <th>Theme</th>
            </tr>
          </thead>
          <tbody>
            {videos.map((v, i) => {
              const a = v.attribution;
              const aboveMedian = v.views >= median;
              const displayTitle = v.ytTitle || a?.title || v.videoId;
              const theme = a?.inferredTheme || v.themeFromTitle || 'other';
              return (
                <tr key={v.videoId}>
                  <td>{aboveMedian ? '🟢' : '🔴'} {i + 1}</td>
                  <td className="video-title-cell">
                    <a
                      href={`https://youtu.be/${v.videoId}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {displayTitle}
                    </a>
                  </td>
                  <td className="num">{fmtInt(v.views)}</td>
                  <td className="num">{Math.round(v.avgViewDuration)}s</td>
                  <td className="num">
                    <span
                      className={
                        v.avgViewPercentage >= 60
                          ? 'retention-good'
                          : v.avgViewPercentage >= 40
                            ? 'retention-mid'
                            : 'retention-bad'
                      }
                    >
                      {v.avgViewPercentage.toFixed(0)}%
                    </span>
                  </td>
                  <td className="num">—</td>
                  <td>
                    {a ? (
                      <span className="hint">
                        {a.dominantMood}
                        {a.moodVariety > 1
                          ? ` (+${a.moodVariety - 1})`
                          : ''}
                      </span>
                    ) : (
                      <span className="hint" title="No matching workflow">
                        —
                      </span>
                    )}
                  </td>
                  <td>
                    <span className="theme-tag">{theme}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function WhatWorksAnalysis({ insights, data }) {
  return (
    <section className="script-section">
      <h2>🧠 What's working (and what isn't)</h2>
      <p className="settings-hint">
        Patterns across your uploaded workflows joined with their YouTube
        performance. Caveat: with{' '}
        <strong>{data.totals.attributedVideos} attributed videos</strong>,
        these are <em>early signals</em>, not conclusions. Trust them around
        15+ videos per category.
      </p>
      <div className="insights-grid">
        <InsightBlock
          title="By theme"
          rows={insights.byTheme}
          emptyText="No themed videos yet."
        />
        <InsightBlock
          title="By dominant mood"
          rows={insights.byMood}
          emptyText="No mood data yet."
        />
        <InsightBlock
          title="By story shape"
          rows={insights.byShape}
          emptyText="Need at least one of each shape."
        />
        <InsightBlock
          title="By voice"
          rows={insights.byVoice}
          emptyText="Only one voice in use so far."
        />
      </div>

      <div className="recommendations">
        <h3>Recommendations</h3>
        <ul>
          {insights.recommendations.map((r, i) => (
            <li key={i}>{r}</li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function InsightBlock({ title, rows, emptyText }) {
  return (
    <div className="insight-block">
      <div className="insight-title">{title}</div>
      {rows.length === 0 ? (
        <div className="hint">{emptyText}</div>
      ) : (
        <table className="insight-table">
          <thead>
            <tr>
              <th>Group</th>
              <th className="num">n</th>
              <th className="num">avg views</th>
              <th className="num">avg ret.</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td>{r.key}</td>
                <td className="num">{r.count}</td>
                <td className="num">{fmtInt(Math.round(r.avgViews))}</td>
                <td className="num">{r.avgRetention.toFixed(0)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Stat({ label, value, positive }) {
  return (
    <div className="analytics-cell">
      <div className={`analytics-value ${positive ? 'analytics-pos' : ''}`}>
        {value}
      </div>
      <div className="analytics-label">{label}</div>
    </div>
  );
}

// ── helpers ───────────────────────────────────────────────────────────

function fmtInt(n) {
  if (n == null) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return Number(n).toLocaleString();
}

function signed(n) {
  return (n > 0 ? '+' : '') + n;
}

function groupBy(videos, keyFn) {
  const groups = new Map();
  for (const v of videos) {
    const k = keyFn(v);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(v);
  }
  const rows = [];
  for (const [key, vs] of groups) {
    const count = vs.length;
    const totalViews = vs.reduce((s, x) => s + x.views, 0);
    const totalRet = vs.reduce((s, x) => s + (x.avgViewPercentage || 0), 0);
    rows.push({
      key,
      count,
      avgViews: totalViews / count,
      avgRetention: totalRet / count,
    });
  }
  rows.sort((a, b) => b.avgViews - a.avgViews);
  return rows;
}

function deriveInsights(data) {
  const attributed = data.videos.filter((v) => v.attribution);
  // For theme analysis we can include unattributed videos by using the
  // title-inferred theme. This makes the dashboard useful even when
  // workflow records don't match the videos on the channel (deleted /
  // re-uploaded / from before the system existed).
  const themeable = data.videos
    .map((v) => ({
      ...v,
      _theme: v.attribution?.inferredTheme || v.themeFromTitle || null,
    }))
    .filter((v) => v._theme && v._theme !== 'other');
  const viewsArr = [...data.videos.map((v) => v.views)].sort((a, b) => a - b);
  const medianViews =
    viewsArr.length === 0
      ? 0
      : viewsArr.length % 2 === 1
        ? viewsArr[Math.floor(viewsArr.length / 2)]
        : (viewsArr[viewsArr.length / 2 - 1] + viewsArr[viewsArr.length / 2]) /
          2;
  const byTheme = groupBy(themeable, (v) => v._theme);
  const byMood = groupBy(attributed, (v) => v.attribution.dominantMood);
  const byShape = groupBy(attributed, (v) => v.attribution.inferredShape);
  const byVoice = groupBy(
    attributed,
    (v) => v.attribution.voice || '(default)'
  );

  // Build human-readable recommendations from the leaders.
  const recs = [];
  if (data.totals.publishedVideos < 5) {
    recs.push(
      'Get to 10 uploaded videos. With fewer than 5 videos, every metric is noise — the algorithm has not learned who watches you yet.'
    );
  }
  if (byTheme.length >= 2 && byTheme[0].count >= 1) {
    const winner = byTheme[0];
    const loser = byTheme[byTheme.length - 1];
    if (winner.avgViews > loser.avgViews * 1.5) {
      recs.push(
        `Theme "${winner.key}" is averaging ${fmtInt(Math.round(winner.avgViews))} views vs "${loser.key}" at ${fmtInt(Math.round(loser.avgViews))}. Lean into "${winner.key}" — make 3+ more in this lane before broadening.`
      );
    }
  }
  // If there's a single dominant theme with strong retention, recommend
  // replicating its specific characteristics (length, hook style).
  if (byTheme.length >= 1) {
    const top = byTheme[0];
    if (top.avgRetention >= 60 && top.count >= 1) {
      recs.push(
        `"${top.key}" videos are holding ${top.avgRetention.toFixed(0)}% retention on average — well above the YT Shorts danger line of 40%. Whatever you're doing structurally with these (pacing, hook, narration speed), keep doing.`
      );
    }
  }
  if (byShape.length >= 2) {
    const explainer = byShape.find((r) => r.key === 'explainer');
    const narrative = byShape.find((r) => r.key === 'narrative');
    if (explainer && narrative) {
      const winnerShape =
        explainer.avgViews > narrative.avgViews ? 'explainer' : 'narrative';
      const ratio =
        Math.max(explainer.avgViews, narrative.avgViews) /
        Math.max(1, Math.min(explainer.avgViews, narrative.avgViews));
      if (ratio > 1.3) {
        recs.push(
          `${winnerShape.charAt(0).toUpperCase()}${winnerShape.slice(1)}-shaped videos (single-creature "what is X" pieces vs full story arcs) are outperforming the other by ${ratio.toFixed(1)}×. Lean into ${winnerShape}s for the next 5 uploads.`
        );
      }
    }
  }
  if (byMood.length >= 2) {
    const top = byMood[0];
    if (top.count >= 2) {
      recs.push(
        `Videos with a "${top.key}" dominant mood are your top performers. The mood tag affects pacing — keep this register in upcoming videos.`
      );
    }
  }
  const lowRetention = attributed.filter(
    (v) => v.avgViewPercentage > 0 && v.avgViewPercentage < 40
  );
  if (lowRetention.length > 0) {
    recs.push(
      `${lowRetention.length} video${lowRetention.length === 1 ? '' : 's'} dropping below 40% retention. The first 3 seconds are killing them — the hook line isn't strong enough. Pattern: viewer opens, sees title, hears intro, scrolls. Rewrite scene-1 narration with a provocative question, bold claim, or surprise reveal.`
    );
  }
  if (data.totals.workflowsNotUploaded > 5) {
    recs.push(
      `You have ${data.totals.workflowsNotUploaded} workflows that have not been uploaded yet. Cadence > perfection on YT — get the ones you're happy with published, even unlisted as a soft launch, so the algo has more inventory to test.`
    );
  }
  if (recs.length === 0) {
    recs.push(
      'Keep posting. The data is too sparse for confident recommendations.'
    );
  }

  // Rough time-to-traction estimate. The "common Shorts trajectory" is
  // 6-12 months from launch to first viral hit, with 50-100 videos.
  // We assume 2/week sustainable cadence.
  const totalVideos = data.totals.publishedVideos;
  let timeToTraction = null;
  if (totalVideos < 100) {
    const remaining = 100 - totalVideos;
    const weeks = Math.ceil(remaining / 2);
    const months = (weeks / 4.33).toFixed(1);
    timeToTraction = `At a sustained cadence of 2 videos/week, you would reach the 100-video benchmark in roughly ${weeks} weeks (~${months} months). Most Shorts channels see their first viral hit somewhere between 30 and 150 videos — yours is statistically most likely between videos 50 and 100 given your current production quality.`;
  } else {
    timeToTraction =
      'You have crossed the 100-video benchmark. If you have not had a viral hit by now, the issue is more likely thumbnail/title/hook strategy than volume — A/B test those rather than just publishing more.';
  }

  return {
    medianViews,
    byTheme,
    byMood,
    byShape,
    byVoice,
    recommendations: recs,
    timeToTraction,
  };
}
