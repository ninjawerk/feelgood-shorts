import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const FONT = '/System/Library/Fonts/Supplemental/Impact.ttf';
const OUT_W = 1080;
const OUT_H = 1920;
const CLIP_SECONDS = 7;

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

// Vertical positions for the ranking list (5 slots, ~200px apart)
const RANK_Y = [640, 840, 1040, 1240, 1440];
// Color per RANK NUMBER (not per slot position): pink for #1, white for #5.
// Indexed 0..4 → numbers 1..5.
const RANK_COLORS = ['0xFF6B9D', '0xFF8C42', '0xF5C542', '0x6BB5FF', '0xFFFFFF'];

/**
 * Wrap a long title into multiple lines for drawtext. "Ranking Best" always
 * lives on the first line; the topic flows onto subsequent lines, breaking at
 * word boundaries when a line would exceed `maxCharsPerLine`.
 */
function wrapTitle(topic, maxCharsPerLine = 24) {
  const lines = ['Ranking Best'];
  const words = String(topic || '').split(/\s+/).filter(Boolean);
  let current = '';
  for (const w of words) {
    if (!current) {
      current = w;
    } else if (current.length + 1 + w.length <= maxCharsPerLine) {
      current += ' ' + w;
    } else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines.join('\n');
}

function bottomCaptionFilter(captionTextPath) {
  return [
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
  ].join(':');
}

function rankingOverlayFilters({ titleFile, captionFiles, clipIndex, totalClips = 5 }) {
  const filters = [];
  // Title banner at the top (wraps to multiple lines via the textfile content).
  filters.push(
    [
      `drawtext=fontfile=${FONT}`,
      `textfile=${titleFile}`,
      'reload=0',
      'fontcolor=white',
      'fontsize=66',
      'borderw=4',
      'bordercolor=black',
      'box=1',
      'boxcolor=black@0.72',
      'boxborderw=24',
      'x=(w-text_w)/2',
      'y=70',
      'line_spacing=14',
    ].join(':')
  );
  // Countdown numbering: position j shows number (totalClips - j).
  // Color follows the displayed number, so #1 stays pink (most-highlighted).
  for (let j = 0; j < totalClips; j++) {
    const displayedNumber = totalClips - j;
    const color = RANK_COLORS[displayedNumber - 1];
    filters.push(
      [
        `drawtext=fontfile=${FONT}`,
        `text='${displayedNumber}.'`,
        `fontcolor=${color}`,
        'fontsize=76',
        'borderw=6',
        'bordercolor=black',
        `x=60`,
        `y=${RANK_Y[j]}`,
      ].join(':')
    );
  }
  // Captions for slots 0..clipIndex (cumulative reveal).
  for (let j = 0; j <= clipIndex; j++) {
    if (!captionFiles[j]) continue;
    filters.push(
      [
        `drawtext=fontfile=${FONT}`,
        `textfile=${captionFiles[j]}`,
        'reload=0',
        'fontcolor=white',
        'fontsize=44',
        'borderw=4',
        'bordercolor=black',
        `x=200`,
        `y=${RANK_Y[j] + 18}`,
      ].join(':')
    );
  }
  return filters.join(',');
}

/**
 * Normalize one source clip into a 1080x1920, 10-second, captioned mp4.
 * Two overlay styles:
 *   - 'caption' (default): single bottom-screen caption per clip
 *   - 'ranking': title banner + 1-5 numbered list with cumulative captions
 * Adds silent stereo audio if source has none.
 */
async function normalizeClip({
  inputPath,
  outputPath,
  hasAudio,
  style = 'caption',
  captionTextPath,
  titleFile,
  captionFiles,
  clipIndex,
}) {
  const overlay =
    style === 'ranking'
      ? rankingOverlayFilters({ titleFile, captionFiles, clipIndex })
      : bottomCaptionFilter(captionTextPath);

  // Cover-fit: scale up so the source covers the 1080x1920 frame, then
  // center-crop the overflow. Landscape clips become tightly-framed verticals
  // instead of letterboxed ones.
  const vf = [
    `scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase:flags=lanczos`,
    `crop=${OUT_W}:${OUT_H}`,
    'setsar=1',
    'fps=30',
    overlay,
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
    'slow',
    '-crf',
    '18',
    '-profile:v',
    'high',
    '-level:v',
    '4.1',
    '-pix_fmt',
    'yuv420p',
    '-r',
    '30',
    '-bf',
    '2',
    '-g',
    '60',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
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
 * style: 'caption' | 'ranking'  (default 'caption')
 * rankingTopic: string (required if style === 'ranking')
 */
export async function renderCompilation({
  workflowDir,
  clips,
  outputPath,
  style = 'caption',
  rankingTopic = '',
  skipNormalize = false,
}) {
  // Story mode: each clip is a pre-rendered 1080x1920 scene with captions
  // and audio already baked in. Skip the per-clip normalize and just concat.
  if (skipNormalize) {
    const sorted = [...clips].sort((a, b) => a.index - b.index);
    const listPath = path.join(workflowDir, 'concat.txt');
    const list =
      sorted.map((c) => `file '${c.videoPath.replace(/'/g, "'\\''")}'`).join('\n') + '\n';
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

  // Pre-write shared text files for the ranking style so each clip-render can
  // reference them. Done once up front to keep normalizeClip stateless.
  let titleFile = null;
  let captionFiles = [];
  if (style === 'ranking') {
    titleFile = path.join(workflowDir, 'ranking-title.txt');
    await fs.writeFile(titleFile, wrapTitle(rankingTopic), 'utf8');
    captionFiles = new Array(clips.length);
    for (const c of clips) {
      const cf = path.join(workflowDir, `ranking-caption-${c.index}.txt`);
      await fs.writeFile(cf, c.caption, 'utf8');
      captionFiles[c.index] = cf;
    }
  }

  const normalizedPaths = [];
  for (const c of clips) {
    const normPath = path.join(workflowDir, `norm-${c.index}.mp4`);
    if (style === 'ranking') {
      await normalizeClip({
        inputPath: c.videoPath,
        outputPath: normPath,
        hasAudio: c.hasAudio,
        style: 'ranking',
        titleFile,
        captionFiles,
        clipIndex: c.index,
      });
    } else {
      const captionPath = path.join(workflowDir, `caption-${c.index}.txt`);
      await fs.writeFile(captionPath, `${c.index + 1}. ${c.caption}`, 'utf8');
      await normalizeClip({
        inputPath: c.videoPath,
        outputPath: normPath,
        hasAudio: c.hasAudio,
        captionTextPath: captionPath,
      });
    }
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

/**
 * Allocate each word in a narration a time slot proportional to its length,
 * so word-by-word captions roughly track the TTS audio. Not as accurate as
 * forced alignment (Whisper.cpp), but no extra dependency.
 *
 * Returns [{ word, start, end }, ...] covering [0, speechDuration].
 */
function allocateWordTimes(text, speechDuration) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  // Weight by character count so longer words get more screen time.
  // Add a small constant so single-character words still get a fair slot.
  const weights = words.map((w) => Math.max(2, w.length));
  const total = weights.reduce((s, x) => s + x, 0);
  let t = 0;
  return words.map((w, i) => {
    const dur = (weights[i] / total) * speechDuration;
    const start = t;
    const end = i === words.length - 1 ? speechDuration : t + dur;
    t = end;
    return { word: w, start, end };
  });
}

/**
 * Generate a depth-aware parallax video from a still image. Uses the Python
 * MiDaS helper to estimate depth, then warps the image per-frame so
 * foreground moves more than background — produces a cinematic pseudo-3D
 * feel without per-frame AI regeneration (so character anatomy stays clean).
 */
export async function renderParallax({ imagePath, outputPath, duration, width = OUT_W, height = OUT_H }) {
  const script = path.resolve('bin/depth_parallax.py');
  await run('python3', [
    script,
    '--image',
    imagePath,
    '--output',
    outputPath,
    '--duration',
    String(duration),
    '--width',
    String(width),
    '--height',
    String(height),
  ]);
  return outputPath;
}

/**
 * Render one story scene to a 1080x1920 mp4. Takes a still image, the
 * narration audio, and the caption text.
 *
 * Visual motion: depth-aware parallax (default) or fallback ken-burns zoom
 * if STORY_USE_PARALLAX=false or the parallax helper fails.
 *
 * Captions: each word in its own .txt referenced via drawtext textfile=,
 * which sidesteps all of drawtext's text= escaping (apostrophes, colons,
 * commas, percents) that otherwise breaks ffmpeg's filtergraph parser.
 */
export async function renderStoryScene({
  imagePath,
  audioPath,
  caption,
  duration,
  speechDuration,
  outputPath,
}) {
  const speech = Math.max(0.5, speechDuration || duration);
  const slots = allocateWordTimes(caption, speech);

  const dir = path.dirname(outputPath);
  const stem = path.basename(outputPath, '.mp4');
  const wordFiles = [];
  for (let i = 0; i < slots.length; i++) {
    const wf = path.join(dir, `${stem}-w${i}.txt`);
    await fs.writeFile(wf, slots[i].word, 'utf8');
    wordFiles.push(wf);
  }

  const wordFilters = slots.map((s, i) =>
    [
      `drawtext=fontfile=${FONT}`,
      `textfile=${wordFiles[i]}`,
      'reload=0',
      `enable='between(t,${s.start.toFixed(3)},${s.end.toFixed(3)})'`,
      'fontcolor=white',
      'fontsize=110',
      'borderw=8',
      'bordercolor=black',
      'box=1',
      'boxcolor=black@0.55',
      'boxborderw=28',
      'x=(w-text_w)/2',
      'y=h*0.66',
    ].join(':')
  );

  const useParallax = (process.env.STORY_USE_PARALLAX || 'true').toLowerCase() !== 'false';
  let parallaxPath = null;
  if (useParallax) {
    try {
      parallaxPath = path.join(dir, `${stem}-parallax.mp4`);
      await renderParallax({ imagePath, outputPath: parallaxPath, duration });
    } catch (err) {
      console.warn(`[scene ${stem}] parallax failed, falling back to ken-burns:`, err.message);
      parallaxPath = null;
    }
  }

  let inputArgs;
  let videoFilter;
  if (parallaxPath) {
    // Use the pre-rendered parallax video as the video source. It's already
    // at OUT_W × OUT_H, so no scale/crop/zoompan needed — just the captions.
    inputArgs = ['-i', parallaxPath, '-i', audioPath];
    videoFilter = wordFilters.join(',');
  } else {
    // Fallback: image + ken-burns zoom via zoompan.
    const frames = Math.max(60, Math.round(duration * 30));
    inputArgs = ['-loop', '1', '-framerate', '30', '-i', imagePath, '-i', audioPath];
    videoFilter = [
      `[0:v]scale=${OUT_W * 2}:${OUT_H * 2}:force_original_aspect_ratio=increase:flags=lanczos`,
      `crop=${OUT_W * 2}:${OUT_H * 2}`,
      `zoompan=z='min(1+0.0008*on,1.15)':d=${frames}:s=${OUT_W}x${OUT_H}:fps=30:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`,
      'setsar=1',
      ...wordFilters,
    ].join(',');
  }
  const vf = videoFilter;

  await run('ffmpeg', [
    '-y',
    ...inputArgs,
    '-filter_complex',
    vf,
    '-c:v',
    'libx264',
    '-preset',
    'slow',
    '-crf',
    '18',
    '-profile:v',
    'high',
    '-level:v',
    '4.1',
    '-pix_fmt',
    'yuv420p',
    '-r',
    '30',
    '-t',
    String(duration),
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-shortest',
    outputPath,
  ]);

  // Clean up the intermediate parallax video.
  if (parallaxPath) {
    await fs.rm(parallaxPath, { force: true }).catch(() => {});
  }
  return outputPath;
}

/**
 * Mix one or more sound-effect files into the audio track of a rendered video.
 * Video is stream-copied (no re-encode) — only audio is recombined, so this is
 * fast even for long videos.
 *
 * sfxList: [{ filePath, atSeconds, volumeDb }]
 */
export async function mixSoundEffects({ basePath, sfxList, outputPath }) {
  if (!sfxList || sfxList.length === 0) {
    // No SFX → just copy base to outputPath (no-op encoding).
    await run('ffmpeg', ['-y', '-i', basePath, '-c', 'copy', outputPath]);
    return outputPath;
  }

  const args = ['-y', '-i', basePath];
  for (const sfx of sfxList) args.push('-i', sfx.filePath);

  const labels = [];
  const filterParts = [];
  sfxList.forEach((sfx, i) => {
    const inputIdx = i + 1; // input 0 is base video
    const delayMs = Math.max(0, Math.round((sfx.atSeconds || 0) * 1000));
    const volDb = typeof sfx.volumeDb === 'number' ? sfx.volumeDb : 0;
    const label = `s${i}`;
    filterParts.push(
      `[${inputIdx}:a]adelay=${delayMs}|${delayMs},volume=${volDb}dB[${label}]`
    );
    labels.push(`[${label}]`);
  });
  filterParts.push(
    `[0:a]${labels.join('')}amix=inputs=${1 + sfxList.length}:normalize=0:duration=first[a]`
  );

  args.push(
    '-filter_complex',
    filterParts.join(';'),
    '-map',
    '0:v',
    '-map',
    '[a]',
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    outputPath
  );

  await run('ffmpeg', args);
  return outputPath;
}
