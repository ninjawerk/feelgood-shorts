import { spawn } from 'node:child_process';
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
