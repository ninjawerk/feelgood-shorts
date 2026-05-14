import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const PROFILES_FILE = path.resolve('data/profiles.json');
const TOKENS_DIR = path.resolve('data/tokens');
const LEGACY_SUBREDDITS_FILE = path.resolve('data/subreddits.json');

const DEFAULT_SOURCES = {
  reddit: { subreddits: [] },
  pexels: { enabled: false, query: '' },
};

function withDefaults(profile) {
  const cfg = profile.config || {};
  const sources = cfg.sources || {};
  return {
    ...profile,
    config: {
      sources: {
        reddit: {
          subreddits: sources.reddit?.subreddits ?? DEFAULT_SOURCES.reddit.subreddits,
        },
        pexels: {
          enabled: sources.pexels?.enabled ?? DEFAULT_SOURCES.pexels.enabled,
          query: sources.pexels?.query ?? DEFAULT_SOURCES.pexels.query,
        },
      },
      prompt: cfg.prompt ?? '',
      rankingFormat: {
        enabled: cfg.rankingFormat?.enabled ?? false,
        topic: cfg.rankingFormat?.topic ?? '',
      },
    },
  };
}

let writeQueue = Promise.resolve();
function enqueue(fn) {
  const task = writeQueue.then(fn);
  writeQueue = task.catch(() => {});
  return task;
}

async function readAll() {
  try {
    const raw = await fs.readFile(PROFILES_FILE, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeAll(profiles) {
  await fs.mkdir(path.dirname(PROFILES_FILE), { recursive: true });
  const tmp = `${PROFILES_FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(profiles, null, 2));
  await fs.rename(tmp, PROFILES_FILE);
}

export async function listProfiles() {
  const all = await readAll();
  return all.map(withDefaults).sort((a, b) => (a.addedAt || '').localeCompare(b.addedAt || ''));
}

export async function getProfile(id) {
  const all = await readAll();
  const p = all.find((p) => p.id === id);
  return p ? withDefaults(p) : null;
}

export async function getProfileByChannelId(channelId) {
  const all = await readAll();
  const p = all.find((p) => p.channelId === channelId);
  return p ? withDefaults(p) : null;
}

/**
 * One-shot migration: seed `config.subreddits` for profiles created before
 * per-profile config existed. The first profile (by addedAt) inherits any
 * previously-customized data/subreddits.json; other profiles start empty.
 */
export async function migrateProfileConfigs() {
  const all = await readAll();
  if (all.length === 0) return;

  let legacy = null;
  try {
    const raw = await fs.readFile(LEGACY_SUBREDDITS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) legacy = parsed;
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('[migrate] subreddits.json read:', err.message);
  }

  const sorted = [...all].sort((a, b) => (a.addedAt || '').localeCompare(b.addedAt || ''));
  let mutated = false;
  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i];
    const cfg = p.config || {};
    // Already in new shape — skip.
    if (cfg.sources?.reddit) continue;
    // Migrate flat shape ({ subreddits, prompt }) or empty.
    const subreddits =
      Array.isArray(cfg.subreddits) && cfg.subreddits.length
        ? cfg.subreddits
        : i === 0 && legacy
          ? legacy
          : [];
    p.config = {
      sources: {
        reddit: { subreddits },
        pexels: { enabled: false, query: '' },
      },
      prompt: cfg.prompt ?? '',
    };
    mutated = true;
    console.log(
      `[migrate] reshape config for "${p.channelTitle}": ${subreddits.length} subreddits, pexels disabled`
    );
  }
  if (mutated) {
    const byId = new Map(sorted.map((p) => [p.id, p]));
    const next = all.map((p) => byId.get(p.id) || p);
    await writeAll(next);
  }
}

const VALID_SUBREDDIT = /^[A-Za-z0-9_]{2,40}$/;

function cleanSubreddits(list) {
  return [
    ...new Set(
      list
        .map((s) => String(s).trim().replace(/^\/?r\//i, ''))
        .filter((s) => VALID_SUBREDDIT.test(s))
    ),
  ].slice(0, 30);
}

export async function updateProfile(id, patch) {
  return enqueue(async () => {
    const all = await readAll();
    const i = all.findIndex((p) => p.id === id);
    if (i < 0) throw new Error('profile not found');
    const current = withDefaults(all[i]);
    if (typeof patch.name === 'string' && patch.name.trim()) {
      current.name = patch.name.trim().slice(0, 80);
    }
    if (patch.config && typeof patch.config === 'object') {
      const pc = patch.config;
      if (pc.sources?.reddit && Array.isArray(pc.sources.reddit.subreddits)) {
        current.config.sources.reddit.subreddits = cleanSubreddits(pc.sources.reddit.subreddits);
      }
      if (pc.sources?.pexels) {
        if (typeof pc.sources.pexels.enabled === 'boolean') {
          current.config.sources.pexels.enabled = pc.sources.pexels.enabled;
        }
        if (typeof pc.sources.pexels.query === 'string') {
          current.config.sources.pexels.query = pc.sources.pexels.query.slice(0, 200);
        }
      }
      if (typeof pc.prompt === 'string') {
        current.config.prompt = pc.prompt.slice(0, 1000);
      }
      if (pc.rankingFormat && typeof pc.rankingFormat === 'object') {
        if (typeof pc.rankingFormat.enabled === 'boolean') {
          current.config.rankingFormat.enabled = pc.rankingFormat.enabled;
        }
        if (typeof pc.rankingFormat.topic === 'string') {
          current.config.rankingFormat.topic = pc.rankingFormat.topic.slice(0, 60).trim();
        }
      }
    }
    all[i] = current;
    await writeAll(all);
    return current;
  });
}

export function saveProfile(profile) {
  return enqueue(async () => {
    const all = await readAll();
    const i = all.findIndex((p) => p.id === profile.id);
    if (i >= 0) all[i] = { ...all[i], ...profile };
    else all.push(profile);
    await writeAll(all);
    return profile;
  });
}

export function deleteProfile(id) {
  return enqueue(async () => {
    const all = await readAll();
    await writeAll(all.filter((p) => p.id !== id));
    await fs.rm(path.join(TOKENS_DIR, `${id}.json`), { force: true }).catch(() => {});
  });
}

export async function readToken(profileId) {
  try {
    const raw = await fs.readFile(path.join(TOKENS_DIR, `${profileId}.json`), 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export async function writeToken(profileId, tokens) {
  await fs.mkdir(TOKENS_DIR, { recursive: true });
  await fs.writeFile(path.join(TOKENS_DIR, `${profileId}.json`), JSON.stringify(tokens, null, 2));
}

export function newId() {
  return randomUUID();
}
