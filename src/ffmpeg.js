import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const FONT = '/System/Library/Fonts/Supplemental/Impact.ttf';
const OUT_W = 1080;
const OUT_H = 1920;
const CLIP_SECONDS = 10;

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    let stderr = '';
    p.stderr.on('data', (d) => (stderr += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${code}: ${stderr.slice(-600)}`));
    });
  });
}

export async function makeThumbnail(videoPath, thumbPath) {
  await run('ffmpeg', [
    '-y',
    '-ss',
    '0.5',
    '-i',
    videoPath,
    '-frames:v',
    '1',
    '-vf',
    'scale=320:-2',
    '-q:v',
    '3',
    thumbPath,
  ]);
  return thumbPath;
}

/**
 * Normalize one source clip into a 1080x1920, 10-second, captioned mp4.
 * Adds silent stereo audio if source has none.
 */
async function normalizeClip({ inputPath, outputPath, captionTextPath, hasAudio }) {
  const vf = [
    `scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=decrease`,
    `pad=${OUT_W}:${OUT_H}:(ow-iw)/2:(oh-ih)/2:color=black`,
    'setsar=1',
    'fps=30',
    [
      `drawtext=fontfile=${FONT}`,
      `textfile=${captionTextPath}`,
      'reload=0',
      'fontcolor=white',
      'fontsize=68',
      'borderw=4',
      'bordercolor=black',
      'box=1',
      'boxcolor=black@0.55',
      'boxborderw=28',
      'x=(w-text_w)/2',
      'y=h-text_h-220',
      'line_spacing=10',
    ].join(':'),
  ].join(',');

  const args = ['-y'];
  args.push('-t', String(CLIP_SECONDS), '-i', inputPath);
  if (!hasAudio) {
    args.push(
      '-f',
      'lavfi',
      '-t',
      String(CLIP_SECONDS),
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=48000'
    );
  }
  args.push(
    '-vf',
    vf,
    '-map',
    '0:v:0',
    '-map',
    hasAudio ? '0:a:0?' : '1:a:0',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '22',
    '-pix_fmt',
    'yuv420p',
    '-r',
    '30',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-shortest',
    outputPath
  );
  await run('ffmpeg', args);
}

/**
 * Render a final compilation. Returns the output path.
 * clips: [{ videoPath, hasAudio, caption, index }]
 */
export async function renderCompilation({ workflowDir, clips, outputPath }) {
  const normalizedPaths = [];
  for (const c of clips) {
    const captionPath = path.join(workflowDir, `caption-${c.index}.txt`);
    const labeled = `${c.index + 1}. ${c.caption}`;
    await fs.writeFile(captionPath, labeled, 'utf8');
    const normPath = path.join(workflowDir, `norm-${c.index}.mp4`);
    await normalizeClip({
      inputPath: c.videoPath,
      outputPath: normPath,
      captionTextPath: captionPath,
      hasAudio: c.hasAudio,
    });
    normalizedPaths.push(normPath);
  }

  const listPath = path.join(workflowDir, 'concat.txt');
  const list = normalizedPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n';
  await fs.writeFile(listPath, list, 'utf8');

  await run('ffmpeg', [
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listPath,
    '-c',
    'copy',
    '-movflags',
    '+faststart',
    outputPath,
  ]);
  return outputPath;
}
