import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { probe } from './downloader.js';

const FONT = '/System/Library/Fonts/Supplemental/Impact.ttf';
// Default output dims:
//   - Shorts:   1080×1920 (9:16 vertical, what Shorts feed expects)
//   - Long-form: 3840×2160 (16:9 horizontal 4K UHD, what algorithm + thumbs
//                 reward on regular YouTube uploads)
//
// Every rendering function that touches the frame pulls dims from
// outputDims(videoMode) — never read OUT_W / OUT_H directly outside the
// helper, because that'd lock long-form to Shorts dims.
const OUT_W = 1080;
const OUT_H = 1920;
export function outputDims(videoMode) {
  return videoMode === 'long'
    ? { width: 3840, height: 2160 }
    : { width: OUT_W, height: OUT_H };
}

/**
 * Resolve the right H.264 encoder args based on platform + mode + opts.
 *
 * On macOS we default to `h264_videotoolbox` — Apple's hardware encoder
 * sitting on the Media Engine of M-series chips. ~3-5× faster than the
 * software libx264 path with comparable visible quality at the bitrates
 * used here. On any other platform (or when FFMPEG_SOFTWARE_ENCODE=1)
 * we fall through to the software libx264 path that was the previous
 * default.
 *
 * VideoToolbox encodes to a target bitrate rather than a CRF — bitrates
 * are tuned per resolution. 1080p ~8 Mbps and 4K ~25 Mbps are both well
 * above YouTube's recommended floor and indistinguishable from the
 * CRF-18 libx264 output at viewing distance.
 *
 *   videoMode: 'short' (1080p) | 'long' (4K)
 *   tier:      'intermediate' (per-scene clip) | 'final' (final compile)
 *                — intermediate uses faster/cheaper settings; final
 *                  uses higher quality. On VT this only affects bitrate.
 */
export function videoEncoderArgs(videoMode = 'short', tier = 'final') {
  const isLong = videoMode === 'long';
  const useSoftware =
    String(process.env.FFMPEG_SOFTWARE_ENCODE || '').toLowerCase() === '1' ||
    process.platform !== 'darwin';

  if (useSoftware) {
    // Software libx264 fallback (Linux, Windows, or forced via env).
    return [
      '-c:v', 'libx264',
      '-preset', tier === 'final' ? (isLong ? 'medium' : 'slow') : 'fast',
      '-crf', tier === 'final' ? '18' : '20',
      '-profile:v', 'high',
      '-level:v', isLong ? '5.1' : '4.1',
      '-pix_fmt', 'yuv420p',
      '-r', '30',
    ];
  }

  // macOS VideoToolbox hardware encoder. Bitrate-targeted VBR.
  const bitrate = isLong
    ? (tier === 'final' ? '25M' : '20M')
    : (tier === 'final' ? '8M'  : '6M');
  return [
    '-c:v', 'h264_videotoolbox',
    '-b:v', bitrate,
    // -allow_sw 1 lets VT fall back to software within its own pipeline
    // if the hardware path errors mid-encode (rare, but resilient).
    '-allow_sw', '1',
    '-profile:v', 'high',
    '-pix_fmt', 'yuv420p',
    '-r', '30',
  ];
}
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
    // Encoder args resolved by helper — VideoToolbox on macOS, libx264
    // elsewhere. This is the Reddit / Pexels Shorts compile path.
    ...videoEncoderArgs('short', 'final'),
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
 * Run faster-whisper forced alignment on the TTS audio to get true per-word
 * timestamps. Returns [{word, start, end}, ...] covering the actual speech,
 * clamped to [0, speechDuration]. Throws if the Python helper is missing
 * or transcription fails — caller should fall back to allocateWordTimes.
 */
async function whisperAlignWords(audioPath, expectedText, speechDuration) {
  const script = path.resolve('bin/whisper_align.py');
  const args = [script, '--audio', audioPath];
  if (expectedText) {
    args.push('--text', expectedText);
  }
  const stdout = await new Promise((resolve, reject) => {
    const p = spawn('python3', args);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d.toString()));
    p.stderr.on('data', (d) => (err += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`whisper_align exit ${code}: ${err.slice(-300)}`));
    });
  });
  const words = JSON.parse(stdout.trim() || '[]');
  if (!Array.isArray(words) || words.length === 0) {
    throw new Error('whisper returned no words');
  }
  // Strip trailing punctuation from each word so on-screen captions don't
  // show stray commas/periods, but keep alphanumerics + apostrophes.
  const cleaned = words
    .map((w) => ({
      word: String(w.word || '').replace(/^[^\w']+|[^\w']+$/g, ''),
      start: Math.max(0, Number(w.start) || 0),
      end: Math.min(speechDuration, Number(w.end) || 0),
    }))
    .filter((w) => w.word.length > 0 && w.end > w.start);
  if (cleaned.length === 0) throw new Error('whisper produced no usable words');
  return cleaned;
}

/**
 * Re-align Whisper's word timings against the actual script text. Whisper
 * occasionally mishears words ("kneels" → "Neils", "Mjolnir" → "Myolneer"),
 * which then show up on screen. Since the TTS was generated FROM the script,
 * the script is the source of truth — we want Whisper's TIMING but the
 * script's WORDING and PUNCTUATION.
 *
 * Monotonic greedy match with a small lookahead. Script words that match
 * the whisper sequence get the matched word's timing; unmatched words get
 * timings interpolated from the nearest matched neighbours.
 */
function alignScriptToWhisper(scriptText, whisperWords, speechDuration) {
  const scriptTokens = String(scriptText || '').split(/\s+/).filter(Boolean);
  if (scriptTokens.length === 0) return whisperWords;

  const norm = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/[^a-z0-9']/g, '');

  const result = new Array(scriptTokens.length).fill(null);
  let wi = 0;
  const W = whisperWords.length;
  // Greedy: for each script token, find the next whisper token within a
  // 4-word lookahead that has matching normalised form. Skipping a script
  // token leaves it null (interpolated below); skipping a whisper token
  // (advancing wi past it) silently drops a hallucinated insertion.
  for (let si = 0; si < scriptTokens.length; si++) {
    const target = norm(scriptTokens[si]);
    if (!target) {
      // Empty after normalising (pure punctuation). Skip — no timing.
      continue;
    }
    let found = -1;
    for (let k = 0; k <= 4 && wi + k < W; k++) {
      if (norm(whisperWords[wi + k].word) === target) {
        found = wi + k;
        break;
      }
    }
    if (found >= 0) {
      const ww = whisperWords[found];
      result[si] = { word: scriptTokens[si], start: ww.start, end: ww.end };
      wi = found + 1;
    }
  }

  // Interpolate timings for unmatched script tokens. Walk runs of nulls and
  // distribute the gap between the last matched end and the next matched
  // start evenly across the run.
  for (let i = 0; i < result.length; i++) {
    if (result[i]) continue;
    let prev = i - 1;
    while (prev >= 0 && !result[prev]) prev--;
    let next = i + 1;
    while (next < result.length && !result[next]) next++;
    const prevEnd = prev >= 0 ? result[prev].end : 0;
    const nextStart = next < result.length ? result[next].start : speechDuration;
    const slots = next - prev - 1;
    const slotDur = Math.max(0, (nextStart - prevEnd) / Math.max(1, slots));
    for (let j = prev + 1; j < next; j++) {
      const s = prevEnd + (j - prev - 1) * slotDur;
      result[j] = { word: scriptTokens[j], start: s, end: s + slotDur };
    }
    i = next - 1;
  }

  // Final safety: ensure monotonic non-overlapping timings and ends within
  // speechDuration.
  let last = 0;
  for (const r of result) {
    if (!r) continue;
    if (r.start < last) r.start = last;
    if (r.end < r.start) r.end = r.start + 0.05;
    if (r.end > speechDuration) r.end = speechDuration;
    last = r.end;
  }

  return result.filter(Boolean);
}

/**
 * Allocate each word in a narration a time slot proportional to its length,
 * so word-by-word captions roughly track the TTS audio. Used as a fallback
 * when Whisper alignment isn't available.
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
export async function renderParallax({
  imagePath,
  outputPath,
  duration,
  width = OUT_W,
  height = OUT_H,
  mood = 'neutral',
}) {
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
    '--mood',
    String(mood || 'neutral'),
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
/**
 * Assemble a sequence of PNG frame buffers (as produced by a Wan/LTX video
 * model in Draw Things) into an mp4 at the target 1080x1920 size. Scales
 * up + center-crops from whatever native resolution Wan returned (typically
 * square 768x768).
 */
export async function framesToVideo({ frames, fps, outputPath, width = OUT_W, height = OUT_H }) {
  if (!frames || frames.length === 0) throw new Error('framesToVideo: no frames');
  const dir = path.dirname(outputPath);
  const stem = path.basename(outputPath, '.mp4');
  const frameDir = path.join(dir, `${stem}-frames`);
  await fs.mkdir(frameDir, { recursive: true });
  try {
    for (let i = 0; i < frames.length; i++) {
      const fp = path.join(frameDir, `f-${String(i).padStart(4, '0')}.png`);
      await fs.writeFile(fp, frames[i]);
    }
    // framesToVideo is used by the Wan / LTX animation paths (rare). Use
    // intermediate encoding tier since this output gets re-encoded by
    // renderStoryScene downstream. Helper sets -r 30; we override below
    // with the caller's fps (ffmpeg honours the last occurrence).
    await run('ffmpeg', [
      '-y',
      '-framerate', String(fps),
      '-i', path.join(frameDir, 'f-%04d.png'),
      '-vf',
      `scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${width}:${height},setsar=1`,
      ...videoEncoderArgs(width >= 1920 ? 'long' : 'short', 'intermediate'),
      '-r', String(fps),
      outputPath,
    ]);
  } finally {
    await fs.rm(frameDir, { recursive: true, force: true }).catch(() => {});
  }
  return outputPath;
}

/**
 * Render one story scene as a SILENT 1080x1920 motion video. No audio, no
 * captions — those are added in compileStoryFinal once we have the full
 * narration audio in hand (so Whisper alignment runs over the whole timeline,
 * giving continuous, perfectly-synced captions across the entire video
 * instead of resetting at every scene boundary).
 *
 * Motion source priority:
 *   1. AI-animated clip (Wan / LTX output) if scene-<i>-anim.mp4 exists
 *   2. Depth-aware parallax (MiDaS) on the still image
 *   3. Ken-burns zoom on the still image
 *
 * `duration` is the silent clip length in seconds — caller should pass the
 * actual speech duration of this scene's mp3 so the per-scene videos sum
 * exactly to the total audio length.
 */
export async function renderStoryScene({
  imagePath,
  audioPath, // kept for signature compat but unused — narration is now added at compile time
  caption,
  duration,
  speechDuration,
  outputPath,
  animPath,
  mood = 'neutral',
  videoMode = 'short',
}) {
  const { width: outW, height: outH } = outputDims(videoMode);
  // The clip's video length must match the scene's audio length so the
  // concatenated silent video lines up with the concatenated narration
  // audio. For long-form we add a 2s tail so there's a breathable pause
  // between scenes — the last 1.5s of that tail fades to black for a
  // gentle scene transition. compileStoryFinal pads the audio with
  // matching silence so total audio == total video.
  const speech = Math.max(0.5, speechDuration || duration);
  const tailPadSec = videoMode === 'long' ? 2.0 : 0;
  const clipDuration = speech + tailPadSec;
  const dir = path.dirname(outputPath);
  const stem = path.basename(outputPath, '.mp4');

  // Motion source: anim if present (looped/trimmed) → parallax → ken-burns.
  // Long-form skips MiDaS-based parallax entirely — depth estimation +
  // per-frame OpenCV warp at 4K is the single most expensive step in the
  // pipeline (~30-60s/scene), and a slow ken-burns zoom is actually more
  // appropriate for the sleep-tier register: gentle, predictable, low-
  // information motion. Set STORY_USE_PARALLAX=false globally if you also
  // want to disable parallax for Shorts.
  const isLong = videoMode === 'long';
  const useParallax =
    !isLong &&
    (process.env.STORY_USE_PARALLAX || 'true').toLowerCase() !== 'false';
  let motionPath = null;
  let motionIsAnim = false;
  if (animPath) {
    try {
      await fs.access(animPath);
      motionPath = animPath;
      motionIsAnim = true;
    } catch {
      // anim file not present — fall through to parallax
    }
  }
  if (!motionPath && useParallax) {
    try {
      const parallaxPath = path.join(dir, `${stem}-parallax.mp4`);
      await renderParallax({
        imagePath,
        outputPath: parallaxPath,
        duration: clipDuration,
        mood,
        width: outW,
        height: outH,
      });
      motionPath = parallaxPath;
    } catch (err) {
      console.warn(`[scene ${stem}] parallax failed, falling back to ken-burns:`, err.message);
    }
  }

  let inputArgs;
  let videoFilter;
  if (motionPath) {
    const inputPre = motionIsAnim ? ['-stream_loop', '-1'] : [];
    inputArgs = [...inputPre, '-i', motionPath];
    videoFilter = `[0:v]scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${outW}:${outH},setsar=1`;
  } else {
    // Ken-burns fallback on the still image.
    const frames = Math.max(60, Math.round(clipDuration * 30));
    inputArgs = ['-loop', '1', '-framerate', '30', '-i', imagePath];
    // For long-form, the zoom rate lerps across the FULL clip duration
    // (so the image is gently still drifting at the very end). Max zoom
    // 1.10 — softer than Shorts' 1.15. For Shorts we keep the original
    // capped zoom because clips are short and the cap rarely triggers.
    const isLong = videoMode === 'long';
    const ZOOM_END = isLong ? 1.10 : 1.15;
    const zExpr = isLong
      ? `1+${((ZOOM_END - 1) / frames).toFixed(8)}*on`
      : `min(1+0.0008*on,${ZOOM_END})`;
    // Long-form: fade in from black at the start (0.8s) AND fade out to
    // black over the last ~1.5s of the tail. Without the fade-in, scenes
    // would snap from black (end of previous scene's fade) straight to
    // full brightness — visible flash between every clip. Both fades
    // chained together give a clean black-to-image-to-black per scene.
    const fadeFilter =
      isLong && tailPadSec > 0
        ? `,fade=in:st=0:d=0.8:color=black,fade=out:st=${(speech + 0.3).toFixed(3)}:d=${(tailPadSec - 0.5).toFixed(3)}:color=black`
        : '';
    videoFilter =
      [
        `[0:v]scale=${outW * 2}:${outH * 2}:force_original_aspect_ratio=increase:flags=lanczos`,
        `crop=${outW * 2}:${outH * 2}`,
        `zoompan=z='${zExpr}':d=${frames}:s=${outW}x${outH}:fps=30:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`,
        'setsar=1',
      ].join(',') + fadeFilter;
  }
  const vf = videoFilter;

  // Per-scene encoder args. Intermediate tier — these get concatenated
  // (and on Shorts, re-encoded with captions) downstream.
  await run('ffmpeg', [
    '-y',
    ...inputArgs,
    '-filter_complex',
    vf,
    '-an', // silent — narration is mixed in at compile time
    ...videoEncoderArgs(videoMode, 'intermediate'),
    '-t', String(clipDuration),
    outputPath,
  ]);

  // Clean up the intermediate parallax video, but keep the AI-anim mp4
  // (it's durable across re-renders so we don't re-spend video-gen time).
  if (motionPath && !motionIsAnim) {
    await fs.rm(motionPath, { force: true }).catch(() => {});
  }
  return outputPath;
}

// ─────────────────────────────────────────────────────────────────────
//  Continuous-narration final compile (story mode)
// ─────────────────────────────────────────────────────────────────────

/**
 * Greedy-merge a Whisper word stream into caption "chunks" so no single
 * caption flashes too briefly to read. Short consecutive words get rendered
 * together as one caption ("of the" instead of flashing "of" then "the").
 * Punctuation creates natural breaks.
 */
// Common sentence-starter words. When Whisper drops the trailing period
// after a sentence, we still detect the boundary by spotting these
// capitalized openers — they're rarely proper nouns, so false-flush risk
// is low. (Proper nouns like Thor/Loki/Sif are NOT in here on purpose.)
const SENTENCE_STARTERS = new Set([
  'he','she','it','they','we','i','you',
  'the','a','an',
  'but','and','so','yet','or','nor','then','now','still','meanwhile',
  'when','where','while','although','because','if','though','since','as',
  'yes','no',
  'this','that','these','those',
  'his','her','their','our','my','your','its',
  'one','two','three',
  'who','what','why','how',
  'soon','suddenly','finally','eventually','indeed','however','therefore',
  'after','before','during','until',
  'in','on','at','from','to','with','of','for','by',
]);

function looksLikeNewSentence(prevWord, curWord) {
  if (!prevWord || !curWord) return false;
  // If the previous word already terminated a sentence, the original
  // punct-flush will have fired — don't double-count here.
  if (/[.!?…]$/.test(prevWord)) return false;
  // Must start with capital letter (after stripping any leading quote).
  const stripped = curWord.replace(/^[\"'“‘(]+/, '');
  if (!/^[A-Z]/.test(stripped)) return false;
  const lower = stripped.toLowerCase().replace(/[^a-z]/g, '');
  return SENTENCE_STARTERS.has(lower);
}

function chunkWordsForCaptions(words, opts = {}) {
  const minMs = opts.minMs ?? 350;
  // Cap at 3 words per chunk so wider phrases don't overflow the 1080px
  // viewport at our caption font size.
  const maxWords = opts.maxWords ?? 3;
  // Hard break: sentence ends. ALWAYS flush — we never want a new sentence
  // to share a caption with the tail of the previous one.
  const sentenceEnd = /[.!?…]$/;
  // Soft break: comma/semicolon/colon. Only flush if the chunk is already
  // long enough to read; otherwise keep absorbing words.
  const softBreak = /[,;:]$/;
  const chunks = [];
  let buf = [];

  const flush = () => {
    if (!buf.length) return;
    chunks.push({
      text: buf.map((w) => w.word.replace(/[,;:]+$/, '').replace(/[.!?…]+$/, '')).join(' '),
      start: buf[0].start,
      end: buf[buf.length - 1].end,
    });
    buf = [];
  };

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const prev = i > 0 ? words[i - 1].word : '';
    // Pre-flush: if THIS word looks like the start of a new sentence (no
    // explicit period on the previous word, but capitalised + common
    // opener), close out the buffer BEFORE adding it.
    if (buf.length > 0 && looksLikeNewSentence(prev, w.word)) {
      flush();
    }
    // Pre-flush: if the existing buffer is already comfortably readable
    // on its own (>= minMs), don't pile more words on. This is what makes
    // slow speech produce 1-word chunks and only fast speech merge.
    if (buf.length > 0) {
      const bufSpan = (buf[buf.length - 1].end - buf[0].start) * 1000;
      if (bufSpan >= minMs) flush();
    }
    buf.push(w);
    const span = (buf[buf.length - 1].end - buf[0].start) * 1000;
    const isLast = i === words.length - 1;
    const hitSentenceEnd = sentenceEnd.test(w.word);
    const hitSoftBreak = softBreak.test(w.word);
    const hitMaxWords = buf.length >= maxWords;
    const longEnough = span >= minMs;

    if (isLast) flush();
    else if (hitSentenceEnd) flush();
    else if (hitMaxWords) flush();
    else if (hitSoftBreak && longEnough) flush();
    // Defensive: chunk shouldn't grow past 2.5× minMs even if no other
    // signal fires (e.g. a single super-long word).
    else if (span >= minMs * 2.5) flush();
  }
  return chunks;
}

/**
 * Final compile for story-mode workflows. Stitches the silent per-scene
 * mp4s into one continuous video, concatenates all per-scene narration mp3s
 * into one continuous audio track, runs Whisper alignment over the combined
 * audio to get true word timestamps across the whole timeline, chunks those
 * words for readable captions, and burns the captions over the silent video
 * in a single ffmpeg pass.
 *
 *   scenes: [{ index, videoPath (silent mp4), audioPath, narration }, ...]
 */
export async function compileStoryFinal({ workflowDir, scenes, outputPath, onProgress, videoMode = 'short' }) {
  const { width: outW, height: outH } = outputDims(videoMode);
  const sorted = [...scenes].sort((a, b) => a.index - b.index);
  const report = (label, percent) => {
    if (typeof onProgress === 'function') onProgress(label, percent);
  };

  await report(`Joining ${sorted.length} narration tracks…`, 5);
  // 1. Concat audio tracks back-to-back. Re-encode to a single mp3 so the
  // result is one stream with no per-scene boundary glitches.
  //
  // For long-form, pad each scene's audio with 2 seconds of trailing
  // silence so the narration has a breathable pause between scenes
  // — matching the 2-second tail in renderStoryScene's video output.
  // Total audio length stays equal to total video length, no sync drift.
  const audioTailPadSec = videoMode === 'long' ? 2.0 : 0;
  let audioSourcePaths = sorted.map((s) => s.audioPath);
  const paddedTempFiles = [];
  if (audioTailPadSec > 0) {
    await report('Padding scene audio for breathing pauses…', 8);
    audioSourcePaths = [];
    for (let i = 0; i < sorted.length; i++) {
      const padded = path.join(workflowDir, `_compile-padded-audio-${i}.mp3`);
      await run('ffmpeg', [
        '-y', '-i', sorted[i].audioPath,
        // apad with pad_dur appends that many seconds of silence to the
        // end of the input. atrim then enforces the exact final length
        // so any source-side rounding doesn't drift over 10 scenes.
        '-af', `apad=pad_dur=${audioTailPadSec},atrim=duration=${(await probe(sorted[i].audioPath)).duration + audioTailPadSec}`,
        '-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '48000', '-ac', '2',
        padded,
      ]);
      audioSourcePaths.push(padded);
      paddedTempFiles.push(padded);
    }
  }
  const audioListPath = path.join(workflowDir, '_compile-audio.txt');
  const audioListBody =
    audioSourcePaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n') + '\n';
  await fs.writeFile(audioListPath, audioListBody, 'utf8');
  const fullAudioPath = path.join(workflowDir, '_compile-audio.mp3');
  await run('ffmpeg', [
    '-y', '-f', 'concat', '-safe', '0', '-i', audioListPath,
    '-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    fullAudioPath,
  ]);

  await report('Joining scene videos…', 25);
  // 2. Concat silent video clips with stream copy — they were all rendered
  // at OUT_W×OUT_H@30fps so they're compatible.
  const videoListPath = path.join(workflowDir, '_compile-video.txt');
  const videoListBody =
    sorted.map((s) => `file '${s.videoPath.replace(/'/g, "'\\''")}'`).join('\n') + '\n';
  await fs.writeFile(videoListPath, videoListBody, 'utf8');
  const silentCompiledPath = path.join(workflowDir, '_compile-silent.mp4');
  await run('ffmpeg', [
    '-y', '-f', 'concat', '-safe', '0', '-i', videoListPath,
    '-c', 'copy', silentCompiledPath,
  ]);

  // Captions are great for Shorts (silent mobile scrolling) but bad for
  // long-form documentary / sleep content — active viewers find them
  // distracting and sleep viewers don't see them at all. Skip the whole
  // Whisper-align → chunk → drawtext pipeline when videoMode='long'.
  // Declared at outer scope so the cleanup block below can reach it
  // regardless of whether the captions branch ran.
  let vf = 'null';
  let chunkFiles = [];
  if (videoMode !== 'long') {
    await report('Aligning words with audio (Whisper)…', 40);
    // 3. Whisper alignment over the FULL audio — perfect continuous timing.
    const useWhisper = (process.env.WHISPER_ALIGN || 'true').toLowerCase() !== 'false';
    let words = [];
    const fullNarration = sorted.map((s) => s.narration).filter(Boolean).join(' ');
    const audioMeta = await probe(fullAudioPath).catch(() => ({ duration: 0 }));
    const totalSpeech = audioMeta.duration || 0;
    if (useWhisper) {
      try {
        const whisperWords = await whisperAlignWords(fullAudioPath, fullNarration, totalSpeech);
        // Whisper provides timings, but its transcription can mishear words
        // ("kneels" → "Neils"). The script is the source of truth: re-align
        // whisper's timings against the script tokens so on-screen captions
        // always match the actual narration, with the script's punctuation
        // preserved so sentence-end splits work.
        words = alignScriptToWhisper(fullNarration, whisperWords, totalSpeech);
      } catch (err) {
        console.warn(`[compile] whisper failed, falling back to weighted allocation: ${err.message}`);
      }
    }
    if (!words.length) {
      words = allocateWordTimes(fullNarration, totalSpeech);
    }

    await report('Chunking captions…', 70);
    // 4. Chunk for human-readable timing.
    const chunks = chunkWordsForCaptions(words, { minMs: 350, maxWords: 4 });

    // 5. Write one .txt per chunk so drawtext's textfile= sidesteps escaping.
    chunkFiles = [];
    for (let i = 0; i < chunks.length; i++) {
      const cf = path.join(workflowDir, `_compile-chunk-${i}.txt`);
      await fs.writeFile(cf, chunks[i].text, 'utf8');
      chunkFiles.push(cf);
    }
    const drawFilters = chunks.map((c, i) =>
      [
        `drawtext=fontfile=${FONT}`,
        `textfile=${chunkFiles[i]}`,
        'reload=0',
        `enable='between(t,${c.start.toFixed(3)},${c.end.toFixed(3)})'`,
        'fontcolor=white',
        'fontsize=92',
        'borderw=8',
        'bordercolor=black',
        'box=1',
        'boxcolor=black@0.55',
        'boxborderw=24',
        'x=(w-text_w)/2',
        // Captions sit in the lower-third "safe zone" for YT Shorts. Below
        // ~0.72 the title-bar overlay starts to encroach; above ~0.55 the
        // captions start covering character faces. 0.65 keeps clear of both.
        'y=h*0.65',
      ].join(':')
    );
    vf = drawFilters.length ? drawFilters.join(',') : 'null';
  } else {
    await report('Skipping captions (long-form)…', 70);
  }

  await report('Burning captions + encoding final mp4…', 80);
  // 6. Final pass: silent video + full audio + captions → output.
  // Encoder args resolved by helper — VideoToolbox HW on macOS, libx264
  // elsewhere.
  await run('ffmpeg', [
    '-y',
    '-i', silentCompiledPath,
    '-i', fullAudioPath,
    '-filter_complex', `[0:v]${vf}[v]`,
    '-map', '[v]',
    '-map', '1:a',
    ...videoEncoderArgs(videoMode, 'final'),
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-ac', '2',
    '-shortest',
    '-movflags', '+faststart',
    outputPath,
  ]);

  // Clean up intermediates. chunkFiles is empty when captions were skipped
  // (long-form path), populated when captions were burned (Shorts path).
  // paddedTempFiles is non-empty only when long-form audio padding ran.
  for (const f of [
    audioListPath,
    videoListPath,
    fullAudioPath,
    silentCompiledPath,
    ...chunkFiles,
    ...paddedTempFiles,
  ]) {
    await fs.rm(f, { force: true }).catch(() => {});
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
/**
 * Build an ffmpeg volume-filter expression that interpolates piecewise-
 * linearly between breakpoints on a {time, dB} curve. Each segment
 * becomes one nested `if(lt(t, T_n), ...)`. Volumes are emitted in
 * linear (amplitude) units — ffmpeg's `volume` filter takes linear.
 *
 *   curve = [{ t: 0, db: -30 }, { t: 4, db: -45 }, { t: 10, db: -25 }]
 *
 * Outside the curve range, the expression holds at the nearest endpoint.
 */
function buildVolumeEnvelopeExpression(curve) {
  // Sort + dedupe by time so the if-chain is monotonic.
  const pts = [...(curve || [])]
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.db))
    .sort((a, b) => a.t - b.t)
    .map((p) => ({ t: Math.max(0, p.t), v: Math.pow(10, p.db / 20) }));
  if (pts.length === 0) return '1.0';
  if (pts.length === 1) return String(pts[0].v.toFixed(6));
  // Build nested if(): for t < t1 → segment 0→1, etc.
  // The final fallback (t ≥ last t) holds at last volume.
  let expr = String(pts[pts.length - 1].v.toFixed(6));
  for (let i = pts.length - 1; i > 0; i--) {
    const a = pts[i - 1];
    const b = pts[i];
    const dt = b.t - a.t || 1e-6;
    // Linear interp: a.v + (b.v - a.v) * (t - a.t) / dt
    const seg = `(${a.v.toFixed(6)}+(${(b.v - a.v).toFixed(6)})*(t-${a.t.toFixed(3)})/${dt.toFixed(3)})`;
    expr = `if(lt(t\\,${b.t.toFixed(3)})\\,${seg}\\,${expr})`;
  }
  // For t < first t, hold at first volume.
  expr = `if(lt(t\\,${pts[0].t.toFixed(3)})\\,${pts[0].v.toFixed(6)}\\,${expr})`;
  return expr;
}

/**
 * Mix a background-music track under the existing audio of a video,
 * applying a per-time volume envelope. The music auto-loops to cover
 * the full video duration; the envelope dictates ducking, swells, and
 * fades. Narration audio passes through untouched.
 *
 *   curve: [{ t: <seconds>, db: <amplitude in dB, e.g. -25> }, ...]
 *   offsetSec: skip this many seconds into the source track before mixing
 *   loop: repeat the track if it's shorter than the video (default true)
 */
export async function mixBackgroundMusic({
  basePath,
  musicPath,
  curve,
  outputPath,
  offsetSec = 0,
  loop = true,
}) {
  if (!musicPath) {
    // No music chosen → copy base to outputPath unchanged.
    await run('ffmpeg', ['-y', '-i', basePath, '-c', 'copy', outputPath]);
    return outputPath;
  }

  // Crossfaded loop: if the music is shorter than the base video AND
  // looping is enabled, concatenate N copies of the music together with a
  // short acrossfade between each so the seam between repeats is inaudible.
  // Hard `-stream_loop -1` (the old approach) produces a click at every
  // boundary — fine-ish for Shorts, bad for sleep-tier long-form. Crossfade
  // duration is conservative (3s) so the loop point isn't musically
  // disruptive but is long enough to mask waveform discontinuity.
  const XFADE_DUR = 3.0;

  const baseInfo = await probe(basePath).catch(() => ({ duration: 0 }));
  const musicInfo = await probe(musicPath).catch(() => ({ duration: 0 }));
  const baseDur = baseInfo.duration || 0;
  const musicDur = musicInfo.duration || 0;

  const volExpr = buildVolumeEnvelopeExpression(curve);

  // How many copies do we need to cover baseDur? Each acrossfade absorbs
  // XFADE_DUR seconds, so N copies span N*musicDur - (N-1)*XFADE_DUR. The
  // music gets sliced from `offsetSec` if set, so adjust effective length.
  const effectiveMusicDur = Math.max(1, musicDur - (offsetSec || 0));
  const needLoop =
    loop && musicDur > 0 && baseDur > 0 && effectiveMusicDur + 0.5 < baseDur;
  const copies = needLoop
    ? Math.max(
        2,
        Math.ceil((baseDur - XFADE_DUR) / (effectiveMusicDur - XFADE_DUR)) + 1
      )
    : 1;

  // Build per-copy input args. Each copy is `-ss offsetSec -t effectiveMusicDur -i musicPath`
  // so all inputs have identical duration — required for the chained
  // acrossfade math to be predictable.
  const musicInArgs = [];
  for (let i = 0; i < copies; i++) {
    if (offsetSec > 0) musicInArgs.push('-ss', String(offsetSec));
    if (needLoop) musicInArgs.push('-t', String(effectiveMusicDur));
    musicInArgs.push('-i', musicPath);
  }

  // Build the filter chain. Inputs are: 0 = base video; 1..copies = music
  // copies. Chain acrossfades: [1][2]->m2; [m2][3]->m3; etc.
  const parts = [];
  if (copies === 1) {
    parts.push(`[1:a]volume='${volExpr}':eval=frame[mraw]`);
    parts.push(`[mraw]aformat=channel_layouts=stereo:sample_rates=48000[music]`);
  } else {
    let prev = '1:a';
    for (let i = 2; i <= copies; i++) {
      const tag = i === copies ? 'mlong' : `m${i}`;
      // c1=tri / c2=tri = symmetrical triangular fade. The default
      // (`tri`/`tri`) is actually equal-energy enough for non-rhythmic
      // ambient music; for rhythmic loops we'd want `qsin`/`qsin`.
      parts.push(`[${prev}][${i}:a]acrossfade=d=${XFADE_DUR}:c1=tri:c2=tri[${tag}]`);
      prev = tag;
    }
    parts.push(`[mlong]atrim=duration=${baseDur},asetpts=PTS-STARTPTS,volume='${volExpr}':eval=frame[mraw]`);
    parts.push(`[mraw]aformat=channel_layouts=stereo:sample_rates=48000[music]`);
  }
  parts.push(`[0:a][music]amix=inputs=2:duration=first:normalize=0[outa]`);
  const filter = parts.join(';');

  await run('ffmpeg', [
    '-y',
    '-i', basePath,
    ...musicInArgs,
    '-filter_complex', filter,
    '-map', '0:v',
    '-map', '[outa]',
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-shortest',
    outputPath,
  ]);
  return outputPath;
}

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
