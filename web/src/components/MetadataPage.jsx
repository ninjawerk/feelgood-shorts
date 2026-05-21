import React, { useEffect, useState, useRef } from 'react';
import { api } from '../api.js';
import StageNav from './StageNav.jsx';

/**
 * Wizard stage 5: edit YouTube metadata and upload. Shows the rendered
 * video preview, all four metadata fields (title, description, tags,
 * privacy), and an Upload button at the bottom. Save-on-blur for each
 * field, and Upload triggers a final save + the upload API call.
 */
export default function MetadataPage({ workflow, profiles, onBack, onChange, onNavigate }) {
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

  const meta = workflow.metadata || {};
  const [title, setTitle] = useState(meta.title || '');
  const [description, setDescription] = useState(meta.description || '');
  const [tagsCsv, setTagsCsv] = useState((meta.tags || []).join(', '));
  const [privacy, setPrivacy] = useState(meta.privacyStatus || 'private');
  const [firstComment, setFirstComment] = useState(meta.firstComment || '');
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState(null);
  const [analytics, setAnalytics] = useState(null);
  const [analyticsErr, setAnalyticsErr] = useState(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const lastSyncedId = useRef('');

  // Fetch lifetime stats once a video has been uploaded. Re-fetches when
  // videoId changes (e.g. after a re-upload).
  useEffect(() => {
    const videoId = workflow.youtube?.videoId;
    if (!videoId) {
      setAnalytics(null);
      setAnalyticsErr(null);
      return;
    }
    setAnalyticsLoading(true);
    setAnalyticsErr(null);
    api
      .workflowAnalytics(workflow.id, { days: 90 })
      .then((d) => setAnalytics(d))
      .catch((e) => setAnalyticsErr(e.message))
      .finally(() => setAnalyticsLoading(false));
  }, [workflow.id, workflow.youtube?.videoId]);

  // Pull fresh metadata in when the underlying workflow changes (e.g. user
  // navigated directly to this page or backend re-derived defaults).
  useEffect(() => {
    if (lastSyncedId.current === workflow.id) return;
    lastSyncedId.current = workflow.id;
    setTitle(workflow.metadata?.title || '');
    setDescription(workflow.metadata?.description || '');
    setTagsCsv((workflow.metadata?.tags || []).join(', '));
    setPrivacy(workflow.metadata?.privacyStatus || 'private');
    setFirstComment(workflow.metadata?.firstComment || '');
  }, [workflow.id]);

  const assignedProfile = profiles.find((p) => p.id === workflow.profileId) || null;
  const otherProfiles = profiles;

  const save = async (extra = {}) => {
    setSaving(true);
    setError(null);
    try {
      await api.patchWorkflow(workflow.id, {
        overrides: {
          title,
          description,
          tags: tagsCsv.split(',').map((t) => t.trim()).filter(Boolean),
          privacyStatus: privacy,
          firstComment,
          ...extra,
        },
      });
      await onChange();
      setSavedAt(Date.now());
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const onProfileChange = async (e) => {
    try {
      await api.patchWorkflow(workflow.id, { profileId: e.target.value || null });
      await onChange();
    } catch (err) {
      setError(err.message);
    }
  };

  const onThumbnailPick = async (idx) => {
    try {
      await api.patchWorkflow(workflow.id, { thumbnailSceneIdx: idx });
      await onChange();
      setSavedAt(Date.now());
    } catch (err) {
      setError(err.message);
    }
  };
  // Default to scene 0 when the user hasn't picked one yet.
  const thumbnailIdx =
    typeof workflow.thumbnailSceneIdx === 'number'
      ? workflow.thumbnailSceneIdx
      : 0;

  const alreadyUploaded = workflow.youtube?.status === 'uploaded';

  const onUpload = async () => {
    if (!assignedProfile) {
      setError('Pick a channel first.');
      return;
    }
    const verb = alreadyUploaded ? 'Upload AGAIN (creates a new video)' : 'Upload';
    if (
      !confirm(
        `${verb} to ${assignedProfile.channelTitle} as ${privacy.toUpperCase()}?` +
          (alreadyUploaded
            ? '\n\nNote: this creates a brand new video on YouTube — it does not edit the existing one.'
            : '')
      )
    )
      return;
    setUploading(true);
    setError(null);
    try {
      // Save any pending edits, then trigger upload.
      await save();
      await api.uploadWorkflow(workflow.id);
      await onChange();
      onBack();
    } catch (err) {
      setError(err.message);
    } finally {
      setUploading(false);
    }
  };

  const tags = tagsCsv.split(',').map((t) => t.trim()).filter(Boolean);
  // Allow re-upload even after a successful upload — useful when the user
  // recompiled the video, edited metadata, or wants to publish to a
  // different channel. Each click creates a new video on YouTube.
  const uploadDisabled =
    uploading ||
    !assignedProfile ||
    !title.trim() ||
    workflow.status !== 'done';

  return (
    <div className="detail-page upload-page">
      <button className="back-link" onClick={onBack}>
        ← Back to list
      </button>
      {onNavigate && (
        <StageNav workflow={workflow} current="upload" onNavigate={onNavigate} />
      )}

      <div className="upload-layout">
        <aside className="upload-preview">
          {workflow.outputUrl ? (
            <video controls src={workflow.outputUrl} className="upload-video" />
          ) : (
            <div className="list-empty">No rendered video yet.</div>
          )}
          {workflow.youtube?.status === 'uploaded' && (
            <a
              className="yt-badge"
              href={workflow.youtube.watchUrl}
              target="_blank"
              rel="noreferrer"
            >
              ▶ Already uploaded — {workflow.youtube.privacyStatus} — {workflow.youtube.videoId}
            </a>
          )}

          {workflow.youtube?.firstComment?.status === 'posted' && (
            <div className="yt-badge first-comment-posted">
              💬 First comment posted — remember to pin it in YT Studio
            </div>
          )}
          {workflow.youtube?.firstComment?.status === 'failed' && (
            <div className="yt-badge first-comment-failed">
              ⚠ First comment didn't post: {workflow.youtube.firstComment.error}
            </div>
          )}

          {workflow.youtube?.status === 'uploaded' && (
            <div className="analytics-panel">
              <div className="analytics-head">
                📊 Performance{' '}
                <span className="hint">({analytics?.period?.days || 90} d)</span>
              </div>
              {analyticsLoading && <div className="hint">Loading…</div>}
              {analyticsErr && (
                <div className="analytics-error">
                  {analyticsErr.includes('not granted') ? (
                    <>
                      Analytics scope not yet authorised. Disconnect and
                      reconnect this channel in Settings to grant access.
                    </>
                  ) : (
                    <>⚠ {analyticsErr}</>
                  )}
                </div>
              )}
              {analytics && !analyticsLoading && !analyticsErr && (
                <div className="analytics-grid">
                  <div className="analytics-cell">
                    <div className="analytics-value">{analytics.views.toLocaleString()}</div>
                    <div className="analytics-label">views</div>
                  </div>
                  <div className="analytics-cell">
                    <div className="analytics-value">
                      {Math.round(analytics.watchMinutes).toLocaleString()}
                    </div>
                    <div className="analytics-label">watch min</div>
                  </div>
                  <div className="analytics-cell">
                    <div className="analytics-value">
                      {Math.round(analytics.avgViewDuration)}s
                    </div>
                    <div className="analytics-label">avg view</div>
                  </div>
                  <div className="analytics-cell">
                    <div className="analytics-value">
                      {analytics.avgViewPercentage.toFixed(0)}%
                    </div>
                    <div className="analytics-label">avg view %</div>
                  </div>
                  <div className="analytics-cell">
                    <div className="analytics-value analytics-pos">
                      +{analytics.subscribersGained}
                    </div>
                    <div className="analytics-label">subs gained</div>
                  </div>
                  <div className="analytics-cell">
                    <div className="analytics-value">
                      {analytics.likes.toLocaleString()}
                    </div>
                    <div className="analytics-label">likes</div>
                  </div>
                  <div className="analytics-cell">
                    <div className="analytics-value">{analytics.comments}</div>
                    <div className="analytics-label">comments</div>
                  </div>
                  <div className="analytics-cell">
                    <div className="analytics-value">{analytics.shares}</div>
                    <div className="analytics-label">shares</div>
                  </div>
                </div>
              )}
            </div>
          )}
        </aside>

        <section className="upload-form">
          <h1>📺 YouTube upload</h1>
          <p className="settings-hint">
            Edit the title, description, tags, and privacy. Changes save on blur. Click
            <strong> Upload </strong> when ready.
          </p>

          <label className="block-label">
            Channel
            <select value={workflow.profileId || ''} onChange={onProfileChange}>
              <option value="">(none — pick a channel)</option>
              {otherProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.channelTitle}
                </option>
              ))}
            </select>
          </label>

          <label className="block-label">
            Title <span className="hint">{title.length}/100</span>
            <input
              type="text"
              value={title}
              maxLength={100}
              onChange={(e) => setTitle(e.target.value)}
              onBlur={() => save()}
              placeholder="A hooky 50-80 char title"
              className="text-input"
            />
          </label>

          <label className="block-label">
            Description <span className="hint">{description.length}/5000</span>
            <textarea
              rows={10}
              value={description}
              maxLength={5000}
              onChange={(e) => setDescription(e.target.value)}
              onBlur={() => save()}
              placeholder="Hook + CTA + hashtags"
            />
          </label>

          <label className="block-label">
            First comment{' '}
            <span className="hint">
              {firstComment.length}/1000 · auto-posted after upload · pin
              manually in YT Studio
            </span>
            <textarea
              rows={5}
              value={firstComment}
              maxLength={1000}
              onChange={(e) => setFirstComment(e.target.value)}
              onBlur={() => save()}
              placeholder="A question that invites a reply + soft subscribe pitch"
            />
          </label>

          <label className="block-label">
            Tags <span className="hint">{tags.length} tags · comma-separated</span>
            <input
              type="text"
              value={tagsCsv}
              onChange={(e) => setTagsCsv(e.target.value)}
              onBlur={() => save()}
              placeholder="shorts, mythology, storytime, ..."
              className="text-input"
            />
            {tags.length > 0 && (
              <div className="tag-chips">
                {tags.map((t, i) => (
                  <span key={i} className="tag-chip">#{t}</span>
                ))}
              </div>
            )}
          </label>

          <label className="block-label">
            Thumbnail{' '}
            <span className="hint">
              (the scene image YouTube will show as the video preview)
            </span>
            <div className="thumbnail-picker">
              {(workflow.storyScenes || []).map((s, i) => {
                const picked = i === thumbnailIdx;
                // Cache-bust on the LATEST of pickedAt + imagesUpdatedAt so
                // an upgrade-to-full / re-roll (which bumps imagesUpdatedAt
                // but not pickedAt) still invalidates the browser cache.
                const src = `/api/workflows/${workflow.id}/scene-image/${i}?v=${encodeURIComponent(
                  `${s.pickedAt || ''}-${workflow.imagesUpdatedAt || ''}`
                )}`;
                return (
                  <button
                    key={i}
                    type="button"
                    className={`thumbnail-pick-tile ${picked ? 'thumbnail-pick-tile-picked' : ''}`}
                    onClick={() => onThumbnailPick(i)}
                    title={s.narration || `Scene ${i + 1}`}
                  >
                    <img src={src} alt={`Scene ${i + 1}`} />
                    {picked && <span className="thumbnail-pick-badge">✓ thumbnail</span>}
                    <span className="thumbnail-pick-num">#{i + 1}</span>
                  </button>
                );
              })}
            </div>
          </label>

          <label className="block-label">
            Privacy
            <select
              value={privacy}
              onChange={(e) => {
                setPrivacy(e.target.value);
                save({ privacyStatus: e.target.value });
              }}
            >
              <option value="private">🔒 Private — only you can see it</option>
              <option value="unlisted">🔗 Unlisted — anyone with the link</option>
              <option value="public">🌍 Public — visible to everyone</option>
            </select>
          </label>

          {error && <div className="error" style={{ marginTop: 12 }}>⚠ {error}</div>}

          <div className="upload-actions">
            <span className="story-editor-status">
              {saving
                ? 'Saving…'
                : savedAt
                  ? '✓ Saved'
                  : ' '}
            </span>
            <button
              onClick={onUpload}
              disabled={uploadDisabled}
              title={
                !assignedProfile
                  ? 'Pick a channel first'
                  : workflow.status !== 'done'
                    ? 'Workflow must be fully rendered'
                    : alreadyUploaded
                      ? `Upload AGAIN to ${assignedProfile.channelTitle} (creates a new video)`
                      : `Upload to ${assignedProfile.channelTitle} as ${privacy}`
              }
            >
              {uploading
                ? 'Uploading…'
                : alreadyUploaded
                  ? `📺 Re-upload to ${assignedProfile?.channelTitle || 'YouTube'}`
                  : `📺 Upload to ${assignedProfile?.channelTitle || 'YouTube'}`}
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
