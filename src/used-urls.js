import fs from 'node:fs/promises';
import path from 'node:path';

const FILE = path.resolve('data/used-urls.json');

let cache = null;
let writeQueue = Promise.resolve();

async function load() {
  if (cache) return cache;
  try {
    const raw = await fs.readFile(FILE, 'utf8');
    cache = JSON.parse(raw);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    cache = [];
  }
  return cache;
}

async function flush() {
  await fs.mkdir(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(cache, null, 2));
  await fs.rename(tmp, FILE);
}

export async function getUsedSet() {
  const all = await load();
  return new Set(all.map((r) => r.url));
}

export function markUsed(entry) {
  const task = writeQueue.then(async () => {
    const all = await load();
    if (all.some((r) => r.url === entry.url)) return; // dedupe inside the log too
    all.push({ ...entry, addedAt: new Date().toISOString() });
    await flush();
  });
  writeQueue = task.catch(() => {});
  return task;
}

export async function count() {
  return (await load()).length;
}
