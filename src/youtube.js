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
        categoryId: '15',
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
