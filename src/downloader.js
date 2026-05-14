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
 * Download a Reddit video post to `outPath` (mp4, video+audio merged).
 */
export async function downloadVideo(redditUrl, outPath) {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--quiet',
    '--no-progress',
    '-f',
    'bestvideo[ext=mp4]+bestaudio/best[ext=mp4]/best',
    '--merge-output-format',
    'mp4',
    '-o',
    outPath,
    redditUrl,
  ];
  await run('yt-dlp', args);
  return outPath;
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
 * Dispatch by candidate type — Reddit posts go through yt-dlp (separate audio
 * streams need merging), Pexels gives us a direct mp4 URL.
 */
export async function downloadCandidate(candidate, outPath) {
  if (candidate.type === 'pexels') return downloadDirect(candidate.downloadUrl, outPath);
  return downloadVideo(candidate.downloadUrl || candidate.url, outPath);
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
