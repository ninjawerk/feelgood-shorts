import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const PROFILES_FILE = path.resolve('data/profiles.json');
const TOKENS_DIR = path.resolve('data/tokens');

const DEFAULT_SOURCES = {
  pexels: { enabled: false, query: '' },
};

function withDefaults(profile) {
  const cfg = profile.config || {};
  const sources = cfg.sources || {};
  return {
    ...profile,
    config: {
      sources: {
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
 * One-shot migration: give profiles created before per-profile config existed
 * the current config shape.
 */
export async function migrateProfileConfigs() {
  const all = await readAll();
  let mutated = false;
  for (const p of all) {
    const cfg = p.config || {};
    if (cfg.sources?.pexels) continue;
    p.config = {
      sources: { pexels: { enabled: false, query: '' } },
      prompt: cfg.prompt ?? '',
    };
    mutated = true;
  }
  if (mutated) await writeAll(all);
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
