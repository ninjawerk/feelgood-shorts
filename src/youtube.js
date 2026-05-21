import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { google } from 'googleapis';
import {
  listProfiles,
  getProfile,
  getProfileByChannelId,
  saveProfile,
  deleteProfile,
  readToken,
  writeToken,
  newId,
} from './profiles.js';

const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
  // Analytics — read-only access to view counts, retention, traffic
  // sources, etc. Adding this requires existing profiles to re-consent
  // (Google's incremental-auth quirk: new scope = new auth flow).
  'https://www.googleapis.com/auth/yt-analytics.readonly',
  // force-ssl is what unlocks commentThreads.insert — needed to auto-post
  // the pinned-first-comment hook after a successful upload. (Note: the
  // YouTube API can post a comment but not PIN it — that's still manual
  // in YT Studio. The auto-post still saves typing.)
  'https://www.googleapis.com/auth/youtube.force-ssl',
];

const LEGACY_TOKEN_PATH = path.resolve('data/youtube-token.json');

function oauthClient() {
  const id = process.env.YT_CLIENT_ID;
  const secret = process.env.YT_CLIENT_SECRET;
  const redirect =
    process.env.YT_REDIRECT_URI ||
    `http://localhost:${process.env.PORT || 3100}/auth/google/callback`;
  if (!id || !secret) {
    throw new Error('Missing YT_CLIENT_ID / YT_CLIENT_SECRET in .env');
  }
  return new google.auth.OAuth2(id, secret, redirect);
}

export function getAuthUrl() {
  return oauthClient().generateAuthUrl({
    access_type: 'offline',
    // `select_account` forces Google's account chooser even when the user is
    // already signed in. `consent` ensures we always receive a refresh_token.
    prompt: 'select_account consent',
    scope: SCOPES,
  });
}

async function fetchChannelInfo(tokens) {
  const client = oauthClient();
  client.setCredentials(tokens);
  const yt = google.youtube({ version: 'v3', auth: client });
  const res = await yt.channels.list({ part: ['snippet'], mine: true });
  const ch = res.data.items?.[0];
  if (!ch) throw new Error('No YouTube channel found for this Google account.');
  return {
    channelId: ch.id,
    channelTitle: ch.snippet?.title || ch.id,
    channelThumbUrl: ch.snippet?.thumbnails?.default?.url || null,
  };
}

/**
 * Exchange an OAuth code for tokens, identify the YouTube channel, and either
 * create a new profile or refresh an existing one (matched by channelId).
 */
export async function exchangeCodeAsProfile(code) {
  const client = oauthClient();
  const { tokens } = await client.getToken(code);
  if (!tokens.refresh_token) {
    throw new Error(
      "Google didn't return a refresh token. Disconnect this account at https://myaccount.google.com/permissions and try again."
    );
  }
  const info = await fetchChannelInfo(tokens);

  const existing = await getProfileByChannelId(info.channelId);
  if (existing) {
    const cur = (await readToken(existing.id)) || {};
    await writeToken(existing.id, { ...cur, ...tokens });
    await saveProfile({ ...existing, ...info });
    return { profile: existing, isNew: false };
  }

  const id = newId();
  const profile = {
    id,
    name: info.channelTitle,
    ...info,
    addedAt: new Date().toISOString(),
  };
  await writeToken(id, tokens);
  await saveProfile(profile);
  return { profile, isNew: true };
}

async function authorizedClient(profileId) {
  const tokens = await readToken(profileId);
  if (!tokens) throw new Error('Profile not connected');
  const client = oauthClient();
  client.setCredentials(tokens);
  client.on('tokens', async (refreshed) => {
    const cur = (await readToken(profileId)) || {};
    await writeToken(profileId, { ...cur, ...refreshed });
  });
  return client;
}

export async function uploadShort({
  profileId,
  filePath,
  title,
  description,
  tags,
  privacyStatus = 'private',
  thumbnailPath = null,
  // YT video category id. 15 = Pets & Animals (legacy Shorts default),
  // 27 = Education (long-form history default), 24 = Entertainment.
  categoryId = '15',
}) {
  if (!profileId) throw new Error('No YouTube profile selected for upload');
  const auth = await authorizedClient(profileId);
  const yt = google.youtube({ version: 'v3', auth });
  const res = await yt.videos.insert({
    part: ['snippet', 'status'],
    requestBody: {
      snippet: {
        title: title.slice(0, 100),
        description: description.slice(0, 5000),
        tags,
        categoryId,
      },
      status: {
        privacyStatus,
        selfDeclaredMadeForKids: false,
        embeddable: true,
      },
    },
    media: { body: fs.createReadStream(filePath) },
  });
  const videoId = res.data.id;

  // Set custom thumbnail if provided. Requires the channel to have
  // verified phone status — otherwise YouTube returns 403. Failure here
  // is non-fatal: the upload succeeded, only the custom thumbnail didn't.
  let thumbnailSet = false;
  let thumbnailError = null;
  if (thumbnailPath && videoId) {
    try {
      await yt.thumbnails.set({
        videoId,
        media: { body: fs.createReadStream(thumbnailPath) },
      });
      thumbnailSet = true;
    } catch (err) {
      thumbnailError = err?.errors?.[0]?.message || err?.message || String(err);
      console.warn(`[youtube] thumbnail upload failed for ${videoId}: ${thumbnailError}`);
    }
  }

  return {
    videoId,
    watchUrl: `https://www.youtube.com/watch?v=${videoId}`,
    privacyStatus: res.data.status?.privacyStatus || privacyStatus,
    thumbnailSet,
    thumbnailError,
  };
}

/**
 * Post a top-level comment on the channel-owner's behalf. Used to drop the
 * "first comment" hook the moment a video goes up — usually a question that
 * invites replies and a soft subscribe pitch.
 *
 * Requires the `youtube.force-ssl` scope. Channels connected before that
 * scope was added must disconnect + reconnect.
 *
 * NOTE: YouTube's public API can POST a comment but cannot PIN one. Pinning
 * is still a one-click manual step in YT Studio.
 */
export async function postFirstComment({ profileId, videoId, text }) {
  if (!profileId) throw new Error('No YouTube profile selected');
  if (!videoId) throw new Error('No videoId');
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('First comment is empty');
  const auth = await authorizedClient(profileId);
  const yt = google.youtube({ version: 'v3', auth });
  try {
    const res = await yt.commentThreads.insert({
      part: ['snippet'],
      requestBody: {
        snippet: {
          videoId,
          topLevelComment: {
            snippet: { textOriginal: trimmed.slice(0, 9000) },
          },
        },
      },
    });
    const commentId =
      res.data.snippet?.topLevelComment?.id || res.data.id || null;
    return { commentId, postedAt: new Date().toISOString() };
  } catch (err) {
    // Surface the common 403 (missing force-ssl scope) with a clear hint
    // so the user knows reconnecting will fix it.
    const code = err?.response?.status || err?.code;
    if (code === 403) {
      throw new Error(
        'Comment post denied (403). Disconnect & reconnect this channel in Settings to grant the new "manage comments" permission.'
      );
    }
    throw err;
  }
}

// ── YouTube Analytics API ───────────────────────────────────────────────
// Requires the yt-analytics.readonly scope (above). Channel must have
// re-consented after that scope was added — otherwise calls return 403.

const ANALYTICS_BASE = 'https://youtubeanalytics.googleapis.com/v2/reports';

/**
 * Format an ISO date for the analytics API (YYYY-MM-DD).
 */
function ymd(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * Default time range: last 28 days. YT Analytics requires a startDate;
 * 28 days is short enough to match the channel-dashboard default.
 */
function defaultRange() {
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - 28);
  return { startDate: ymd(start), endDate: ymd(end) };
}

/**
 * Wrapper around the YT Analytics `reports.query` endpoint.
 *
 *   params: { startDate, endDate, metrics, dimensions?, filters?, sort?, maxResults? }
 *
 * Returns the raw response so callers can pick out columnHeaders + rows.
 * Throws with a clear message if the profile hasn't re-consented to the
 * analytics scope.
 */
async function analyticsReport(profileId, params) {
  const auth = await authorizedClient(profileId);
  const token = (await auth.getAccessToken()).token;
  const qs = new URLSearchParams({
    ids: 'channel==MINE',
    ...params,
  });
  const url = `${ANALYTICS_BASE}?${qs.toString()}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const body = await res.text();
    if (res.status === 403) {
      throw new Error(
        'YouTube Analytics scope not granted — disconnect & reconnect this channel in Settings, then accept the new analytics permission.'
      );
    }
    throw new Error(`YouTube Analytics ${res.status}: ${body.slice(0, 300)}`);
  }
  return res.json();
}

/**
 * Headline channel stats for the last N days (default 28).
 * Returns: { views, watchMinutes, avgViewDuration, subscribersGained,
 *            subscribersLost, likes, comments, shares, period }
 */
export async function fetchChannelAnalytics(profileId, { days = 28 } = {}) {
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - days);
  const range = { startDate: ymd(start), endDate: ymd(end) };
  const json = await analyticsReport(profileId, {
    ...range,
    metrics:
      'views,estimatedMinutesWatched,averageViewDuration,subscribersGained,subscribersLost,likes,comments,shares',
  });
  const row = (json.rows && json.rows[0]) || [];
  const headers = (json.columnHeaders || []).map((h) => h.name);
  const get = (name) => {
    const idx = headers.indexOf(name);
    return idx >= 0 ? row[idx] : 0;
  };
  return {
    period: { ...range, days },
    views: get('views') || 0,
    watchMinutes: get('estimatedMinutesWatched') || 0,
    avgViewDuration: get('averageViewDuration') || 0,
    subscribersGained: get('subscribersGained') || 0,
    subscribersLost: get('subscribersLost') || 0,
    likes: get('likes') || 0,
    comments: get('comments') || 0,
    shares: get('shares') || 0,
  };
}

/**
 * Top N videos by views for a channel in the given window (default 28d).
 * Returns: [{ videoId, views, watchMinutes, avgViewDuration, avgViewPercentage }, ...]
 */
export async function fetchTopVideos(profileId, { days = 28, max = 25 } = {}) {
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - days);
  const json = await analyticsReport(profileId, {
    startDate: ymd(start),
    endDate: ymd(end),
    metrics:
      'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage',
    dimensions: 'video',
    sort: '-views',
    maxResults: String(max),
  });
  const headers = (json.columnHeaders || []).map((h) => h.name);
  const idx = (n) => headers.indexOf(n);
  return (json.rows || []).map((r) => ({
    videoId: r[idx('video')],
    views: r[idx('views')] || 0,
    watchMinutes: r[idx('estimatedMinutesWatched')] || 0,
    avgViewDuration: r[idx('averageViewDuration')] || 0,
    avgViewPercentage: r[idx('averageViewPercentage')] || 0,
  }));
}

/**
 * Look up titles + publish dates for a batch of videoIds. Uses the
 * Data API (videos.list), not Analytics. Returns Map<videoId, info>.
 */
export async function fetchVideoMetadataBatch(profileId, videoIds) {
  const out = new Map();
  if (!videoIds || videoIds.length === 0) return out;
  const auth = await authorizedClient(profileId);
  const yt = google.youtube({ version: 'v3', auth });
  // Data API caps batches at 50 ids.
  for (let i = 0; i < videoIds.length; i += 50) {
    const batch = videoIds.slice(i, i + 50);
    const res = await yt.videos.list({
      part: ['snippet', 'statistics'],
      id: batch,
    });
    for (const item of res.data.items || []) {
      out.set(item.id, {
        videoId: item.id,
        title: item.snippet?.title || '',
        publishedAt: item.snippet?.publishedAt || null,
        thumbnail:
          item.snippet?.thumbnails?.medium?.url ||
          item.snippet?.thumbnails?.default?.url ||
          null,
        viewsLifetime: Number(item.statistics?.viewCount) || 0,
        likesLifetime: Number(item.statistics?.likeCount) || 0,
        commentsLifetime: Number(item.statistics?.commentCount) || 0,
      });
    }
  }
  return out;
}

/**
 * Lifetime stats for a single video. `days` controls the window (default
 * 90 — captures the early-life view spike). For real lifetime use a wide
 * `days` value (e.g. 730).
 */
export async function fetchVideoAnalytics(
  profileId,
  videoId,
  { days = 90 } = {}
) {
  if (!videoId) throw new Error('videoId required');
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - days);
  const json = await analyticsReport(profileId, {
    startDate: ymd(start),
    endDate: ymd(end),
    metrics:
      'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,subscribersLost,likes,dislikes,comments,shares',
    filters: `video==${videoId}`,
  });
  const headers = (json.columnHeaders || []).map((h) => h.name);
  const row = (json.rows && json.rows[0]) || [];
  const get = (name) => {
    const idx = headers.indexOf(name);
    return idx >= 0 ? row[idx] : 0;
  };
  return {
    videoId,
    period: { startDate: ymd(start), endDate: ymd(end), days },
    views: get('views') || 0,
    watchMinutes: get('estimatedMinutesWatched') || 0,
    avgViewDuration: get('averageViewDuration') || 0,
    avgViewPercentage: get('averageViewPercentage') || 0,
    subscribersGained: get('subscribersGained') || 0,
    subscribersLost: get('subscribersLost') || 0,
    likes: get('likes') || 0,
    dislikes: get('dislikes') || 0,
    comments: get('comments') || 0,
    shares: get('shares') || 0,
  };
}

/**
 * Migrate the single-token setup (data/youtube-token.json) into a profile.
 * Runs once at startup; no-op afterwards.
 */
export async function migrateLegacyToken() {
  let raw;
  try {
    raw = await fsp.readFile(LEGACY_TOKEN_PATH, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  const tokens = JSON.parse(raw);
  const existing = await listProfiles();
  if (existing.length > 0) {
    await fsp.rm(LEGACY_TOKEN_PATH, { force: true }).catch(() => {});
    return;
  }
  try {
    const info = await fetchChannelInfo(tokens);
    const id = newId();
    await writeToken(id, tokens);
    await saveProfile({
      id,
      name: info.channelTitle,
      ...info,
      addedAt: new Date().toISOString(),
    });
    await fsp.rm(LEGACY_TOKEN_PATH, { force: true }).catch(() => {});
    console.log(`[migrate] imported legacy token as profile "${info.channelTitle}"`);
  } catch (err) {
    console.warn('[migrate] legacy token import failed:', err.message);
  }
}

export { listProfiles, getProfile, deleteProfile };
