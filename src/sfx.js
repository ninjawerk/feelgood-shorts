import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { downloadFreesoundPreview } from './sources/freesound.js';
import { scrapeMyinstantsPage, downloadMyinstantsSound } from './sources/myinstants.js';
import { probe } from './downloader.js';

const SFX_DIR = path.resolve('data/sfx');
const LIBRARY_FILE = path.resolve('data/sfx-library.json');

let writeQueue = Promise.resolve();
function enqueue(fn) {
  const task = writeQueue.then(fn);
  writeQueue = task.catch(() => {});
  return task;
}

async function readAll() {
  try {
    return JSON.parse(await fs.readFile(LIBRARY_FILE, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeAll(items) {
  await fs.mkdir(path.dirname(LIBRARY_FILE), { recursive: true });
  const tmp = `${LIBRARY_FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(items, null, 2));
  await fs.rename(tmp, LIBRARY_FILE);
}

export async function listSfx() {
  const all = await readAll();
  return all.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
}

export async function getSfx(id) {
  const all = await readAll();
  return all.find((s) => s.id === id) || null;
}

function saveSfxRecord(record) {
  return enqueue(async () => {
    const all = await readAll();
    all.push(record);
    await writeAll(all);
    return record;
  });
}

export function deleteSfx(id) {
  return enqueue(async () => {
    const all = await readAll();
    const item = all.find((s) => s.id === id);
    const next = all.filter((s) => s.id !== id);
    await writeAll(next);
    if (item) {
      await fs.rm(path.join(SFX_DIR, item.filename), { force: true }).catch(() => {});
    }
  });
}

/**
 * Import a sound from Freesound by its numeric id.
 */
export async function importFromFreesound(freesoundId) {
  const id = randomUUID();
  const filename = `sfx-${id}.mp3`;
  await fs.mkdir(SFX_DIR, { recursive: true });
  const outPath = path.join(SFX_DIR, filename);
  const meta = await downloadFreesoundPreview(freesoundId, outPath);
  const info = await probe(outPath).catch(() => ({ duration: meta.duration }));
  return saveSfxRecord({
    id,
    filename,
    name: meta.name,
    source: 'freesound',
    sourceId: String(freesoundId),
    license: meta.license,
    duration: info.duration || meta.duration,
    attribution: `${meta.name} by ${meta.username} (Freesound)`,
    addedAt: new Date().toISOString(),
  });
}

/**
 * Register a locally-uploaded SFX file. Caller provides the saved file path
 * (multer writes it to disk first); this just records metadata.
 */
export async function importLocal({ filePath, name }) {
  const id = randomUUID();
  const ext = path.extname(filePath) || '.mp3';
  const filename = `sfx-${id}${ext}`;
  await fs.mkdir(SFX_DIR, { recursive: true });
  const finalPath = path.join(SFX_DIR, filename);
  await fs.rename(filePath, finalPath);
  const info = await probe(finalPath).catch(() => ({ duration: 0 }));
  return saveSfxRecord({
    id,
    filename,
    name: name || filename,
    source: 'upload',
    sourceId: null,
    license: 'unknown',
    duration: info.duration,
    attribution: 'User upload',
    addedAt: new Date().toISOString(),
  });
}

export function sfxFilePath(filename) {
  if (!/^sfx-[a-f0-9-]+\.[a-z0-9]+$/i.test(filename)) return null;
  return path.join(SFX_DIR, filename);
}

/**
 * Bulk-import all sounds from a myinstants page. Skips entries already in the
 * library (matched by slug). Returns { added, skipped, errors }.
 */
export async function importFromMyinstants(pageUrl) {
  const items = await scrapeMyinstantsPage(pageUrl);
  if (items.length === 0) throw new Error('No sounds found on that page');
  const existing = await readAll();
  const existingSlugs = new Set(
    existing.filter((s) => s.source === 'myinstants').map((s) => s.sourceId)
  );
  await fs.mkdir(SFX_DIR, { recursive: true });

  let added = 0;
  let skipped = 0;
  const errors = [];
  const newRecords = [];

  await Promise.all(
    items.map(async (item) => {
      if (existingSlugs.has(item.slug)) {
        skipped++;
        return;
      }
      try {
        const id = randomUUID();
        const filename = `sfx-${id}.mp3`;
        const outPath = path.join(SFX_DIR, filename);
        await downloadMyinstantsSound(item.url, outPath);
        const info = await probe(outPath).catch(() => ({ duration: 0 }));
        newRecords.push({
          id,
          filename,
          name: item.name,
          source: 'myinstants',
          sourceId: item.slug,
          license: 'unknown',
          duration: info.duration,
          attribution: `myinstants.com (${item.slug})`,
          addedAt: new Date().toISOString(),
        });
        added++;
      } catch (err) {
        errors.push(`${item.name}: ${err.message}`);
      }
    })
  );

  if (newRecords.length > 0) {
    await enqueue(async () => {
      const all = await readAll();
      all.push(...newRecords);
      await writeAll(all);
    });
  }

  return { added, skipped, errors, total: items.length };
}
