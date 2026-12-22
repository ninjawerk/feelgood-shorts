import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    p.stderr.on('data', (d) => (stderr += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited ${code}: ${stderr.slice(-500)}`));
    });
  });
}

/**
 * Download a direct media URL (e.g. Pexels mp4) straight to disk.
 */
export async function downloadDirect(url, outPath) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(outPath));
  return outPath;
}

/**
 * Download a candidate clip. Candidates carry a direct mp4 URL.
 */
export async function downloadCandidate(candidate, outPath) {
  return downloadDirect(candidate.downloadUrl || candidate.url, outPath);
}

/**
 * Probe a media file for duration / audio presence.
 */
export function probe(filePath) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type:format=duration',
      '-of',
      'json',
      filePath,
    ]);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffprobe: ${err}`));
      try {
        const j = JSON.parse(out);
        const duration = parseFloat(j.format?.duration || '0');
        const hasAudio = (j.streams || []).some((s) => s.codec_type === 'audio');
        resolve({ duration, hasAudio });
      } catch (e) {
        reject(e);
      }
    });
  });
}
