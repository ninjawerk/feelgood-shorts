import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { probe } from './downloader.js';
import { patternExpression } from './light-effects.js';
import { FREI0R_BY_ID, frei0rFilterString, frei0rSpawnEnv } from './frei0r-registry.js';

const FONT = '/System/Library/Fonts/Supplemental/Impact.ttf';
// Default output dims:
//   - Shorts:   1080×1920 (9:16 vertical, what Shorts feed expects)
//   - Long-form: 3840×2160 (16:9 horizontal 4K UHD, what algorithm + thumbs
//                 reward on regular YouTube uploads)
//
// Every rendering function that touches the frame pulls dims from
// outputDims(videoMode) — never read OUT_W / OUT_H directly outside the
// helper, because that'd lock long-form to Shorts dims.
//
// Long-form defaults to 2560×1440 ("2K" / 1440p QHD). All polishing
// effects have been stripped from the compile pipeline (see
// compileStoryFinal's MINIMAL branch) -- the heavy lifting that
// made 4K too slow is gone, so we can afford the resolution bump
// while still being fast. Override with STORY_LONG_FORM_RES=4k or
// STORY_LONG_FORM_RES=1080 if you want a different target.
const OUT_W = 1080;
const OUT_H = 1920;
export function outputDims(videoMode) {
  if (videoMode !== 'long') return { width: OUT_W, height: OUT_H };
  const override = (process.env.STORY_LONG_FORM_RES || '').toLowerCase();
  if (override === '4k') return { width: 3840, height: 2160 };
  if (override === '1080') return { width: 1920, height: 1080 };
  return { width: 2560, height: 1440 };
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
export function videoEncoderArgs(videoMode = 'short', tier = 'final', opts = {}) {
  const isLong = videoMode === 'long';
  const { staticContent = false, previewMode = false } = opts;
  const useSoftware =
    String(process.env.FFMPEG_SOFTWARE_ENCODE || '').toLowerCase() === '1' ||
    process.platform !== 'darwin';

  // Preview path: everything-on quality pipeline but at low res /
  // ultrafast preset. Goal is "look at the effects in 2 minutes, not
  // 10". libx264 over VideoToolbox because the filter graph is the
  // dominant cost and VT bottlenecks single-stream throughput.
  if (previewMode) {
    return [
      '-c:v', 'libx264',
      '-preset', 'ultrafast',
      '-crf', '28',          // visibly lossy but readable for preview
      '-profile:v', 'main',
      '-pix_fmt', 'yuv420p',
      '-r', '20',
      '-threads', '0',
    ];
  }

  // Static-content fast path: no motion in the timeline, so use
  // libx264 with `-tune stillimage` and a low output framerate. The
  // stillimage tune disables motion estimation entirely, bumps the
  // GOP to 250+, and slashes per-frame work. Combined with -r 12
  // (3x fewer frames than 30fps), an 11min 1080p compile drops from
  // ~10min to ~2min. VideoToolbox has no equivalent tune, so we
  // override the HW path here -- the CPU encoder is actually faster
  // for static content on M-series silicon.
  if (staticContent) {
    return [
      '-c:v', 'libx264',
      '-tune', 'stillimage',
      '-preset', 'veryfast',
      '-crf', '22',
      '-profile:v', 'high',
      '-pix_fmt', 'yuv420p',
      // 12fps output: enough for caption legibility (text doesn't
      // move), film grain still reads as grain, audio sync intact.
      // YouTube re-encodes everything anyway so frame rate at upload
      // doesn't gate viewer-side playback quality.
      '-r', '12',
      // Long GOP -- since there's no motion, an I-frame every 10s is
      // fine and dramatically reduces bitrate at the same CRF.
      '-g', '120',
    ];
  }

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
  // -r 15 matches the fps=15 filter in compileStoryFinal's humanize
  // chain. Bitrates dropped to YouTube's 1080p baseline (8M) for
  // long-form and 6M for Shorts -- visually indistinguishable from
  // the previous 12M for AI-gen content (which has no fine detail
  // to preserve) and ~30% faster to encode.
  const bitrate = isLong
    ? (tier === 'final' ? '8M' : '6M')
    : (tier === 'final' ? '6M' : '5M');
  return [
    '-c:v', 'h264_videotoolbox',
    '-b:v', bitrate,
    '-profile:v', 'high',
    '-pix_fmt', 'yuv420p',
    '-r', '15',
  ];
}
const CLIP_SECONDS = 7;

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    // All ffmpeg invocations get FREI0R_PATH injected so frei0r plugins
    // resolve regardless of how the binary was built / where Homebrew
    // dropped them. python3 calls don't care about the extra env var.
    const env = cmd === 'ffmpeg' ? frei0rSpawnEnv() : process.env;
    const p = spawn(cmd, args, { env });
    let stderr = '';
    p.stderr.on('data', (d) => (stderr += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${code}: ${stderr.slice(-600)}`));
    });
  });
}

/**
 * Like run(), but for ffmpeg calls where we want a live progress
 * callback. Injects `-progress pipe:2` into the args so ffmpeg emits
 * machine-readable key=value pairs to stderr, parses out_time_us /
 * speed / fps each tick, and calls onProgress({ pct, fps, speed,
 * timeSec, totalSec }) with the latest values.
 *
 * Caller provides `totalSec` -- the expected duration of the OUTPUT
 * stream in seconds, used to compute pct from out_time. (ffmpeg's own
 * total isn't reliable when filter graphs are involved.)
 */
function runWithProgress(cmd, args, { totalSec, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    const env = cmd === 'ffmpeg' ? frei0rSpawnEnv() : process.env;
    // -progress pipe:2 sends key=value lines to stderr alongside the
    // human log. We parse those out of the same stream.
    const fullArgs = ['-progress', 'pipe:2', ...args];
    const p = spawn(cmd, fullArgs, { env });
    let stderr = '';
    let buf = '';
    const state = { pct: 0, fps: 0, speed: 0, timeSec: 0 };
    p.stderr.on('data', (d) => {
      const chunk = d.toString();
      stderr += chunk;
      buf += chunk;
      // Process complete lines. The progress stream emits key=value
      // pairs separated by newlines and terminated by progress=continue
      // (or progress=end at the very end).
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        const eq = line.indexOf('=');
        if (eq === -1) continue;
        const k = line.slice(0, eq).trim();
        const v = line.slice(eq + 1).trim();
        if (k === 'out_time_us' || k === 'out_time_ms') {
          // out_time_us is microseconds; out_time_ms is ALSO microseconds
          // in modern ffmpeg (the name is a historical lie). Either way
          // /1e6 gives seconds.
          const t = Number(v) / 1e6;
          if (Number.isFinite(t) && t >= 0) state.timeSec = t;
        } else if (k === 'fps') {
          const f = Number(v);
          if (Number.isFinite(f)) state.fps = f;
        } else if (k === 'speed') {
          // "speed=1.23x" -- strip the x suffix.
          const s = Number(String(v).replace(/x$/, ''));
          if (Number.isFinite(s)) state.speed = s;
        } else if (k === 'progress') {
          // Emit once per progress block (continue/end).
          if (totalSec && totalSec > 0) {
            state.pct = Math.max(0, Math.min(1, state.timeSec / totalSec));
          }
          if (typeof onProgress === 'function') {
            try {
              onProgress({ ...state, totalSec });
            } catch {}
          }
        }
      }
    });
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
  contentTone = 'sleep',
}) {
  const { width: outW, height: outH } = outputDims(videoMode);
  // Tail-pad + fade only applies to SLEEP-tier long-form (calm pacing,
  // breathable pause between scenes). Active-tier long-form keeps snappy
  // back-to-back cuts. Shorts get no tail either.
  const isSleepLong = videoMode === 'long' && contentTone === 'sleep';
  const speech = Math.max(0.5, speechDuration || duration);
  const tailPadSec = isSleepLong ? 2.0 : 0;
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
    // STATIC still image — no ken-burns, no parallax. The scene image
    // is shown unchanged for the full clip duration. This is a hard
    // requirement for compile-time light effects (Tier C glow overlay)
    // because the glow PNG is generated in the image's original pixel
    // space — any camera motion would shift the lit region off the
    // underlying light source.
    //
    // Long-form sleep-tier still gets the fade-in / fade-out at scene
    // boundaries so transitions don't flash between scenes.
    const isLong = videoMode === 'long';
    inputArgs = ['-loop', '1', '-framerate', '30', '-i', imagePath, '-t', clipDuration.toFixed(3)];
    const fadeFilter =
      isLong && tailPadSec > 0
        ? `,fade=in:st=0:d=0.8:color=black,fade=out:st=${(speech + 0.3).toFixed(3)}:d=${(tailPadSec - 0.5).toFixed(3)}:color=black`
        : '';
    videoFilter =
      [
        `[0:v]scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos`,
        `crop=${outW}:${outH}`,
        'fps=30',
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
export async function compileStoryFinal({ workflowDir, scenes, outputPath, onProgress, videoMode = 'short', contentTone = 'sleep', timeline = null, visualEffects = [], previewMode = false }) {
  // previewMode -- triggered by the Polishing stage's "Preview with effects"
  // button. Forces the full visual-effect pipeline on (overrides the
  // minimal compile defaults) and downscales the output to 720p with a
  // veryfast libx264 preset for ~2-3 minute turnaround. Does NOT replace
  // the normal compile output -- caller writes preview to a separate
  // file (data/output/<id>-preview.mp4). The compile-stage flow stays
  // the minimal image+narration+music pipeline.
  const previewW = 1280, previewH = 720;
  const dimsFromMode = outputDims(videoMode);
  const outW = previewMode ? previewW : dimsFromMode.width;
  const outH = previewMode ? previewH : dimsFromMode.height;
  const sorted = [...scenes].sort((a, b) => a.index - b.index);
  const report = (label, percent) => {
    if (typeof onProgress === 'function') onProgress(label, percent);
  };

  // Fast-path detection: if there are no visual effects at all, the
  // entire timeline is just still images + audio (no motion, no
  // flickers, no overlays). Drop into libx264 -tune stillimage at
  // 12fps for a ~5x speedup over the VideoToolbox + 30fps path. As
  // soon as ANY visual effect is added (light flicker, vignette,
  // screen shake, etc.) this flips off automatically and the next
  // recompile uses the full motion pipeline so animations look
  // smooth. Override with STORY_FORCE_QUALITY=1 if you want the
  // quality path regardless.
  // MINIMAL pipeline: the polish-step effects (light overlays,
  // vignettes, color tints, atmospherics, frei0r, film grain, color
  // drift) all live in the workflow data but are NO LONGER applied at
  // compile time. The user does polishing in a downstream editor
  // (CapCut / DaVinci Resolve / etc) after exporting the base mp4.
  // staticContent is forced true unconditionally, which selects the
  // libx264 stillimage fast path and shortcircuits the visualEffects
  // loop further down. STORY_FORCE_QUALITY=1 re-enables the full
  // pipeline (with overlays, grain, drift) for one-off renders that
  // need everything baked in.
  // previewMode forces the full effect pipeline ON regardless of env.
  const forceQuality = previewMode || String(process.env.STORY_FORCE_QUALITY || '').toLowerCase() === '1';
  const staticContent = !forceQuality;
  // Whether to process the visualEffects array at all. In minimal
  // mode we always skip, even if effects are present in workflow data.
  const skipVisualEffects = !forceQuality;
  if (skipVisualEffects && timeline) {
    const ignored = Array.isArray(visualEffects) ? visualEffects.length : 0;
    timeline.note(
      `MINIMAL compile: image + narration + music only at ${outW}×${outH}. ${ignored} polish-stage effect(s) ignored -- apply them in a downstream editor instead.`
    );
  }

  // Sleep-tier long-form = calm pacing with breathable pauses between
  // scenes. Active-tier long-form = snappy back-to-back cuts (no tail pad).
  // Captions are KEPT for active long-form (helps engagement on retention-
  // critical thriller content) but skipped for sleep-tier.
  const isSleepLong = videoMode === 'long' && contentTone === 'sleep';
  const isActiveLong = videoMode === 'long' && contentTone === 'active';

  // SNAPSHOT per-scene durations at compile time. The compiled mp4 has
  // each scene clip concat'd back-to-back, so the boundary between scenes
  // i and i+1 falls at sum(clipDur[0..i]). We persist this snapshot back
  // to the workflow so the Polishing timeline always reflects what's in
  // the actual mp4 — even if the user later re-narrates or re-renders
  // scenes without re-compiling. Without this, scene-N.mp3 / clip-N.mp4
  // on disk drift away from what the player actually plays.
  const compiledClipDurations = [];
  for (const s of sorted) {
    const dur = (await probe(s.videoPath).catch(() => ({ duration: 0 }))).duration || 0;
    compiledClipDurations.push(+dur.toFixed(3));
  }

  await report(`Joining ${sorted.length} narration tracks…`, 5);
  // 1. Concat audio tracks back-to-back. Re-encode to a single mp3 so the
  // result is one stream with no per-scene boundary glitches.
  //
  // For sleep-tier long-form, pad each scene's audio with 2 seconds of
  // trailing silence so the narration has a breathable pause between
  // scenes — matching the 2-second tail in renderStoryScene's video
  // output. Total audio length stays equal to total video length, no
  // sync drift. Active-tier and Shorts skip this for tighter pacing.
  const audioTailPadSec = isSleepLong ? 2.0 : 0;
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
  const narrationConcatPath = path.join(workflowDir, '_compile-audio.mp3');
  await run('ffmpeg', [
    '-y', '-f', 'concat', '-safe', '0', '-i', audioListPath,
    '-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    narrationConcatPath,
  ]);

  // Per-scene narration spans for the timeline. Walk the original (un-padded)
  // mp3 durations so the timeline shows real speech bounds, not padded ones.
  let nCursor = 0;
  for (let i = 0; i < sorted.length; i++) {
    const dur = (await probe(sorted[i].audioPath).catch(() => ({ duration: 0 }))).duration || 0;
    if (timeline) {
      timeline.add('narration', {
        start: nCursor,
        end: nCursor + dur,
        label: `S${i + 1} narration`,
        meta: { audioPath: path.basename(sorted[i].audioPath), durationSec: +dur.toFixed(2) },
      });
    }
    nCursor += dur + audioTailPadSec;
  }

  // Mix a low-level room-tone bed UNDER the narration. Always-on quiet
  // ambient hiss (-38 dB) — defeats voice-clone detectors and humanises the
  // TTS so the listener doesn't get the clinical "zero-noise-floor" sound
  // every AI narration channel has. Loops the source if the narration is
  // longer than the tone file.
  const totalNarrDur = (await probe(narrationConcatPath).catch(() => ({ duration: 0 }))).duration || 0;
  const roomTonePath = path.resolve('data/ambient/room-tone.mp3');
  let fullAudioPath = narrationConcatPath;
  const roomToneTempPath = path.join(workflowDir, '_compile-audio-tone.mp3');
  try {
    await fs.access(roomTonePath);
    await report('Layering ambient room tone under narration…', 18);
    await run('ffmpeg', [
      '-y',
      '-i', narrationConcatPath,
      '-stream_loop', '-1', '-i', roomTonePath,
      '-filter_complex',
        // Trim tone to narration length, drop -38 dB, mix at full narration weight.
        `[1:a]atrim=duration=${totalNarrDur.toFixed(3)},volume=-38dB[tone];` +
        `[0:a][tone]amix=inputs=2:normalize=0:duration=first[a]`,
      '-map', '[a]',
      '-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      roomToneTempPath,
    ]);
    fullAudioPath = roomToneTempPath;
    if (timeline) {
      timeline.add('roomtone', {
        start: 0,
        end: totalNarrDur,
        label: 'Ambient room-tone bed (-38 dB)',
        meta: { source: path.basename(roomTonePath) },
      });
      timeline.note('Room-tone bed mixed under narration at -38 dB to humanise TTS noise floor.');
    }
  } catch {
    if (timeline) timeline.note('No data/ambient/room-tone.mp3 present — skipping ambient bed.');
  }

  // Per-scene video clip spans for the timeline. Same cursor logic as
  // narration, using the scene's source-clip duration.
  if (timeline) {
    let vCursor = 0;
    for (let i = 0; i < sorted.length; i++) {
      const dur = (await probe(sorted[i].videoPath).catch(() => ({ duration: 0 }))).duration || 0;
      timeline.add('video', {
        start: vCursor,
        end: vCursor + dur,
        label: `S${i + 1}`,
        meta: { clip: path.basename(sorted[i].videoPath), durationSec: +dur.toFixed(2) },
      });
      vCursor += dur;
    }
  }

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

  // Captions are great for Shorts (silent mobile scrolling) and for
  // active-tier long-form (thriller content benefits from keyword
  // emphasis on screen). Skipped for sleep-tier long-form — those viewers
  // have their eyes closed and on-screen text breaks the calm register.
  // Declared at outer scope so the cleanup block below can reach it
  // regardless of whether the captions branch ran.
  let vf = 'null';
  let chunkFiles = [];
  // Captions policy:
  //   • ANY long-form — never captioned.
  //     - sleep long-form (legacy Bloom) — viewer is falling asleep
  //     - active long-form (Stories of Reckoning) — gouache visual register
  //       reads better unobstructed, finance-thriller audience listens
  //     - suspense long-form (Bloom mythology) — thoughtful narration drives
  //       attention; on-screen text fights the contemplative pace
  //   • Shorts — captioned for sound-off retention
  const skipCaptions = videoMode === 'long';
  if (!skipCaptions) {
    await report('Aligning words with audio (Whisper)…', 40);
    // 3. Whisper alignment, run PER SCENE so each pass gets a fresh
    //    initial_prompt sized to that scene's narration. Whisper's
    //    initial_prompt only biases ~150 tokens; on a 10-minute concat'd
    //    audio it decays mid-video and starts dropping words in later
    //    scenes -- those dropouts then get interpolated into tiny
    //    sub-second windows by alignScriptToWhisper, producing garbled
    //    captions deep into the video. Per-scene whisper keeps the bias
    //    strong throughout, then we offset each scene's word times by
    //    the cumulative duration of the preceding scenes so the global
    //    word list reads as a continuous track.
    const useWhisper = (process.env.WHISPER_ALIGN || 'true').toLowerCase() !== 'false';
    let words = [];
    const fullNarration = sorted.map((s) => s.narration).filter(Boolean).join(' ');
    const audioMeta = await probe(fullAudioPath).catch(() => ({ duration: 0 }));
    const totalSpeech = audioMeta.duration || 0;
    if (useWhisper) {
      try {
        const whisperWords = [];
        let offset = 0;
        for (const s of sorted) {
          const sceneProbe = await probe(s.audioPath).catch(() => ({ duration: 0 }));
          const sceneDur = sceneProbe.duration || 0;
          if (s.narration && sceneDur > 0) {
            try {
              const sceneWords = await whisperAlignWords(s.audioPath, s.narration, sceneDur);
              for (const w of sceneWords) {
                whisperWords.push({
                  word: w.word,
                  start: offset + w.start,
                  end: Math.min(totalSpeech, offset + w.end),
                });
              }
            } catch (err) {
              console.warn(`[compile] whisper failed for one scene: ${err.message}`);
              // Fill the gap with allocated-time tokens for just this scene
              // so alignment doesn't pull the next scene's words backwards.
              const fallback = allocateWordTimes(s.narration, sceneDur);
              for (const w of fallback) {
                whisperWords.push({
                  word: w.word,
                  start: offset + w.start,
                  end: Math.min(totalSpeech, offset + w.end),
                });
              }
            }
          }
          // Scene placement in the concat'd audio includes the optional
          // tail pad applied per scene (audioTailPadSec). For active-tier
          // long-form (which is the branch we're in here) padding is 0,
          // but keep the math explicit so this is correct if the policy
          // ever flips.
          offset += sceneDur + (audioTailPadSec || 0);
        }
        if (whisperWords.length === 0) throw new Error('no words from any scene');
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
    if (timeline) {
      for (const c of chunks) {
        timeline.add('captions', {
          start: c.start,
          end: c.end,
          label: c.text.length > 28 ? c.text.slice(0, 26) + '…' : c.text,
        });
      }
    }
  } else {
    await report(`Skipping captions (${contentTone} long-form)…`, 70);
  }

  // Visual-effect overlays (text only in Phase 1). Each event becomes a
  // drawtext filter with an `enable=between(t,start,end)` gate so it only
  // shows during its window. Position is stored as % of frame — we
  // resolve to absolute pixel x,y here using the output dims.
  // Text is written to a sidecar txt file (same trick as captions) so we
  // don't have to escape colons / commas / quotes inline. Stored under
  // _compile-vfx-N.txt and cleaned up in the cleanup block at the end.
  const vfxFiles = [];
  if (Array.isArray(visualEffects) && visualEffects.length > 0) {
    const vfxFilters = [];
    for (let i = 0; i < visualEffects.length; i++) {
      const v = visualEffects[i];
      if (v.type !== 'text') continue;
      const text = String(v.text || '').trim();
      if (!text) continue;
      const cf = path.join(workflowDir, `_compile-vfx-${i}.txt`);
      await fs.writeFile(cf, text, 'utf8');
      vfxFiles.push(cf);
      const fs_ = Math.max(16, Math.min(300, Number(v.fontSize) || 64));
      const xPct = Math.max(0, Math.min(1, Number(v.xPct) ?? 0.5));
      const yPct = Math.max(0, Math.min(1, Number(v.yPct) ?? 0.75));
      const color = /^#[0-9a-fA-F]{6}$/.test(String(v.color || ''))
        ? String(v.color)
        : '#ffffff';
      const start = Math.max(0, Number(v.atSeconds) || 0);
      const dur = Math.max(0.3, Math.min(30, Number(v.durationSec) || 3));
      const end = start + dur;
      const drawParts = [
        `drawtext=fontfile=${FONT}`,
        `textfile=${cf}`,
        'reload=0',
        `enable='between(t,${start.toFixed(3)},${end.toFixed(3)})'`,
        `fontcolor=${color}`,
        `fontsize=${fs_}`,
        `x=w*${xPct.toFixed(4)}-text_w/2`,
        `y=h*${yPct.toFixed(4)}-text_h/2`,
        'borderw=4',
        'bordercolor=black@0.85',
      ];
      if (v.bg) {
        drawParts.push('box=1', 'boxcolor=black@0.55', 'boxborderw=18');
      }
      vfxFilters.push(drawParts.join(':'));
    }
    if (vfxFilters.length > 0) {
      vf = vf === 'null' ? vfxFilters.join(',') : `${vf},${vfxFilters.join(',')}`;
      if (timeline) {
        timeline.note(`${vfxFilters.length} visual effect${vfxFilters.length === 1 ? '' : 's'} composited via drawtext.`);
      }
    }
  }

  // Film grain + per-workflow color drift to break SDXL's signature gloss
  // and defeat invisible image-watermark fingerprints. The drift is
  // deterministic from the workflow folder name so re-compiling the same
  // workflow keeps a consistent look across renders. Grain is mild — just
  // enough to look like 35mm film rather than pristine digital.
  const seedStr = path.basename(workflowDir);
  let seedNum = 0;
  for (let i = 0; i < seedStr.length; i++) seedNum = (seedNum * 31 + seedStr.charCodeAt(i)) >>> 0;
  const drift = (mag) => +((((seedNum = (seedNum * 1664525 + 1013904223) >>> 0) / 0xffffffff) * 2 - 1) * mag).toFixed(3);
  const hueShift = drift(4);       // ±4°
  const satMul = +(1 + drift(0.06)).toFixed(3); // ±6%
  const bright = drift(0.025);     // ±0.025
  // Front-load an fps drop so the filter graph runs at the reduced
  // rate too -- if we only set -r at the encoder, the geq/scale/eq
  // chain still works on every input frame and the savings are
  // tiny. Quality path drops from 20fps to 15fps -- still smooth
  // enough that slow patterns (breathe at 0.7Hz, pulse at 1.25Hz)
  // get plenty of samples per cycle, candle's 5Hz harmonic aliases
  // a bit but reads as random flicker which is what we want anyway.
  // MINIMAL pipeline: just lock the framerate. No film grain, no
  // color drift, no per-pixel humanization -- everything that made
  // the filter graph CPU-expensive is gone. The user adds whatever
  // grading they want in CapCut / Resolve / etc on the exported mp4.
  // STORY_FORCE_QUALITY=1 reinstates the previous noise+eq+hue chain.
  const targetFps = staticContent ? 12 : 15;
  const humanizeFilter = forceQuality
    ? `fps=${targetFps},noise=alls=4:allf=t+u`
    : `fps=${targetFps}`;
  vf = vf === 'null' ? humanizeFilter : `${vf},${humanizeFilter}`;
  if (timeline) {
    timeline.note(
      `Film grain: noise=8 (temporal+uniform). Color drift: hue ${hueShift > 0 ? '+' : ''}${hueShift}°, saturation ×${satMul}, brightness ${bright > 0 ? '+' : ''}${bright}. Seeded from workflow id for re-compile stability.`
    );
  }

  // ─── Full-frame visual effects (no extra inputs needed) ──────────
  // Vignette, colorFlash, screenShake — these append to the main video
  // filter chain (`vf`) BEFORE we get to the overlay-based light/tint
  // path below. They are time-gated via `enable=between(t,...)` so
  // they're only active in their window.
  //
  // MINIMAL pipeline: skip entirely. Apply in CapCut/Resolve instead.
  for (const e of (skipVisualEffects ? [] : (visualEffects || []))) {
    if (e.type === 'vignette') {
      // Radial darkening at edges. `vignette` filter takes an angle
      // (radius proxy) and a "mode" for evaluating per-frame (allows
      // expression). We use `eval=frame` so the intensity can vary
      // over time. The pattern lives in `darkness` via a coefficient.
      const start = Number(e.atSeconds) || 0;
      const end = start + (Number(e.durationSec) || 3);
      // angle 0..PI/2; bigger = more aggressive fall-off. Map our 0..1
      // radius (1=loose, 0.2=tight) to the angle.
      const angle = (1 - (Number(e.radius) ?? 0.55) * 0.7).toFixed(3);
      const intensity = (Number(e.intensity) ?? 1) * (Number(e.darkness) ?? 0.55);
      // Pattern modulation: bake into a multiplier expression that
      // ramps 0→intensity over the window via pattern, 0 outside.
      const pat = patternExpression(e.pattern, start, intensity, e.speed);
      const gated = `if(between(t\\,${start.toFixed(3)}\\,${end.toFixed(3)})\\,${pat}\\,0)`;
      // vignette filter blends like (1 - ratio * darknessExpr). We use
      // a custom approach: overlay a black-vignette via blend that
      // honours our gated pattern. Simpler: drawtext is per-frame
      // capable... actually `vignette` filter accepts `a` (angle) and
      // `mode` but NOT a time-varying intensity. To get time-varying,
      // wrap with blend or use eq.brightness with edge masking. We
      // approximate using `vignette=angle=A:eval=frame` and bracket it
      // with `enable=`, then a SECOND filter blends the vignetted
      // copy at fractional alpha to honour the pattern intensity.
      const vfxStep = `format=rgba,vignette=a=${angle}:eval=frame:dither=0:mode=forward,format=yuv420p`;
      // Wrap with `enable` for time gating + use eq.brightness offset
      // to scale the darkness by the pattern intensity. Simplest robust
      // path: use blend with a black frame at alpha=gated*darkness.
      // Pragmatic implementation: append a chain that fades a vignette
      // mask over the base using blend.
      const chain = `split=2[vf_orig][vf_dark];[vf_dark]vignette=a=${angle}:eval=frame[vf_v];[vf_orig][vf_v]blend=all_expr='A*(1-${gated})+B*${gated}'`;
      vf = vf === 'null' ? chain : `${vf},${chain}`;
      if (timeline) timeline.note(`Vignette ${start.toFixed(2)}–${end.toFixed(2)}s (radius=${e.radius}, darkness=${e.darkness}).`);
    } else if (e.type === 'colorFlash') {
      const start = Number(e.atSeconds) || 0;
      const end = start + (Number(e.durationSec) || 0.5);
      const color = (e.color || '#ff2020').replace('#', '0x');
      const intensity = Number(e.intensity) ?? 0.7;
      const pat = patternExpression(e.pattern, start, intensity, e.speed);
      // Layer a constant-color frame over the base via blend with the
      // gated pattern as the mix coefficient.
      // We use `geq` to generate a same-size colored canvas dynamically.
      // Simpler: drawbox with c=color@A and enable= for fixed-alpha
      // bursts, OR blend with a constant color image. Let's use blend
      // with a generated constant via `color=` source... but that needs
      // an input. The cleanest pure-filter path: drawbox covering the
      // whole frame at the gated alpha.
      // drawbox doesn't support expression for color alpha, so we use
      // `format=rgba,geq=r='if(between(t,S,E),COLOR_R + (R-COLOR_R)*(1-pat),R)'...`
      // — but that's per-pixel slow at 4K. Alternative: use the `tblend`
      // chain... actually the cleanest is a `colorchannelmixer` won't
      // work with expressions either.
      // Going with `geq` per-pixel: small cost since R/G/B(X,Y) is cheap.
      const cr = parseInt(color.slice(2,4),16);
      const cg = parseInt(color.slice(4,6),16);
      const cb = parseInt(color.slice(6,8),16);
      const gated = `if(between(T\\,${start.toFixed(3)}\\,${end.toFixed(3)})\\,${pat}\\,0)`;
      const chain = `format=rgb24,geq=r='r(X,Y)*(1-(${gated}))+${cr}*(${gated})':g='g(X,Y)*(1-(${gated}))+${cg}*(${gated})':b='b(X,Y)*(1-(${gated}))+${cb}*(${gated})'`;
      vf = vf === 'null' ? chain : `${vf},${chain}`;
      if (timeline) timeline.note(`Color flash ${start.toFixed(2)}–${end.toFixed(2)}s (${e.color}).`);
    } else if (e.type === 'screenShake') {
      const start = Number(e.atSeconds) || 0;
      const end = start + (Number(e.durationSec) || 0.6);
      const mag = Number(e.magnitude) ?? 0.025;
      const freq = Number(e.frequency) ?? 18;
      const intensity = Number(e.intensity) ?? 1;
      // pad the frame with mirror borders, then shift the read window
      // x/y by sin(t*freq)/cos(t*freq) * magnitude * intensity. Outside
      // the window: offset = 0.
      const gateMul = `(between(t\\,${start.toFixed(3)}\\,${end.toFixed(3)})*${intensity.toFixed(3)})`;
      const dxExpr = `sin(t*${(freq * 2 * Math.PI).toFixed(3)})*iw*${mag.toFixed(4)}*${gateMul}`;
      const dyExpr = `cos(t*${(freq * 2.7 * Math.PI).toFixed(3)})*ih*${mag.toFixed(4)}*${gateMul}`;
      // Pad with 6% of frame on each side then crop with offset
      const padPctW = Math.max(0.04, mag * 1.5);
      const padPctH = Math.max(0.04, mag * 1.5);
      const chain = `pad=iw*${(1 + 2 * padPctW).toFixed(3)}:ih*${(1 + 2 * padPctH).toFixed(3)}:iw*${padPctW.toFixed(3)}:ih*${padPctH.toFixed(3)}:color=black,crop=iw/${(1 + 2 * padPctW).toFixed(3)}:ih/${(1 + 2 * padPctH).toFixed(3)}:(iw*${padPctW.toFixed(3)})+(${dxExpr}):(ih*${padPctH.toFixed(3)})+(${dyExpr})`;
      vf = vf === 'null' ? chain : `${vf},${chain}`;
      if (timeline) timeline.note(`Screen shake ${start.toFixed(2)}–${end.toFixed(2)}s (mag=${mag}, freq=${freq}Hz).`);
    } else if (e.type === 'frei0r') {
      // Generic frei0r plugin pass. The ffmpeg `frei0r=` filter supports
      // timeline editing via `enable=`, so we gate to the effect's window.
      // We don't time-vary the params (frei0r itself doesn't accept
      // expressions for plugin params) — `intensity` modulates a blend
      // mix between the original frame and the filtered one so the
      // pattern still has visible effect on/off behaviour.
      const def = FREI0R_BY_ID[e.plugin];
      if (def) {
        const start = Number(e.atSeconds) || 0;
        const end = start + (Number(e.durationSec) || 3);
        const f = frei0rFilterString(e); // e.g. "frei0r=hueshift0r:0.5"
        const intensity = Math.max(0, Math.min(1, Number(e.intensity) ?? 1));
        if (intensity >= 0.999) {
          // Full strength — apply the plugin directly with time gating.
          const chain = `split=2[fr_orig][fr_src];[fr_src]${f}:enable='between(t\\,${start.toFixed(3)}\\,${end.toFixed(3)})'[fr_fx];[fr_orig][fr_fx]overlay=enable='between(t\\,${start.toFixed(3)}\\,${end.toFixed(3)})'`;
          vf = vf === 'null' ? chain : `${vf},${chain}`;
        } else {
          // Blend original + filtered at `intensity` mix.
          const pat = patternExpression(e.pattern, start, intensity, e.speed);
          const gated = `if(between(t\\,${start.toFixed(3)}\\,${end.toFixed(3)})\\,${pat}\\,0)`;
          const chain = `split=2[fr_orig][fr_src];[fr_src]${f}[fr_fx];[fr_orig][fr_fx]blend=all_expr='A*(1-(${gated}))+B*(${gated})'`;
          vf = vf === 'null' ? chain : `${vf},${chain}`;
        }
        if (timeline) timeline.note(`frei0r ${def.name} ${start.toFixed(2)}–${end.toFixed(2)}s (intensity=${intensity.toFixed(2)}).`);
      }
    }
  }

  // ─── Region overlay effects (extra PNG inputs needed) ────────────
  // Light flicker, color tint, and selective desaturate all use the
  // same overlay-with-mask pattern. Each effect type pre-generates a
  // "treated" PNG (the modified pixels + the mask in the alpha channel)
  // at modal-render time. At compile time we add the PNG as an extra
  // input and chain an overlay with geq-modulated alpha.
  //
  // Light flicker: glow PNG (brighter+colored inside mask, transparent outside)
  // Color tint:    tint PNG (hue-shifted inside mask, transparent outside)
  // Selective desat: desat PNG (greyscale OUTSIDE the user's mask, transparent inside)
  //
  // Light-effect overlays. Each `lightEffect` brings its own glow PNG
  // (RGBA, alpha-transparent outside the mask). We add the PNG as an
  // extra ffmpeg input, then build a filter_complex that chains:
  //
  //   [0:v] base-chain (text overlays, grain, drift)  →  [base]
  //   [base][glow0_anim] overlay  →  [t0]
  //   [t0]  [glow1_anim] overlay  →  [t1]
  //   …
  //   [tN-1][glowN_anim] overlay  →  [v]
  //
  // Each glow_anim is the glow PNG with its alpha channel modulated by
  // the flicker-pattern expression — geq with T-based math. Outside the
  // [start, end] window the pattern returns 0 so the overlay is invisible.
  // Region overlay effects (light, color tint, selective desaturate) all
  // share the same overlay+animated-alpha pattern. Each carries its own
  // pre-rendered PNG (glowImagePath / tintImagePath / desatImagePath).
  const regionOverlayFx = [];
  const regionInputs = [];
  // MINIMAL pipeline: skip overlays entirely. User polishes downstream.
  for (const e of (skipVisualEffects ? [] : (visualEffects || []))) {
    let assetPath = null;
    let isAtm = false; // atmospheric video loop (rain/snow/fog) — use blend=screen, looped input
    if (e.type === 'lightEffect' && e.glowImagePath) assetPath = e.glowImagePath;
    else if (e.type === 'colorTint' && e.tintImagePath) assetPath = e.tintImagePath;
    else if (e.type === 'selectiveDesaturate' && e.desatImagePath) assetPath = e.desatImagePath;
    else if ((e.type === 'rain' || e.type === 'snow' || e.type === 'fog') && e.assetPath) {
      // Atmospherics asset lives in the shared library (data/atmospherics).
      assetPath = path.resolve('data/atmospherics', e.assetPath);
      isAtm = true;
    }
    if (!assetPath) continue;
    const resolved = path.isAbsolute(assetPath) ? assetPath : path.join(workflowDir, assetPath);
    try {
      await fs.access(resolved);
      if (isAtm) {
        // Atmospherics need -stream_loop -1 so a short MP4 loops to
        // cover the full effect window.
        regionInputs.push('-stream_loop', '-1');
      } else {
        // Light / tint / desat: load PNG as a video stream so geq's
        // T variable progresses for pattern animation. Per-pattern
        // framerate -- the chunky-flicker patterns (candle, crt,
        // fluorescent-stutter, lightning) need 20+fps to look like
        // animation instead of aliased noise; the slow ones (breathe,
        // pulse, steady) sample fine at 10fps. Cost scales linearly
        // with framerate so we want the lowest each pattern tolerates.
        // Cost is still bounded downstream by trim=duration=<dur>,
        // so even at 24fps × 60s window we only run geq on ~1440
        // frames per overlay (vs. 21,000 if we ran on the full
        // timeline at 30fps).
        const fpsForPattern = {
          steady: 1,
          breathe: 10,
          pulse: 12,
          candle: 24,
          crt: 24,
          'fluorescent-stutter': 24,
          lightning: 24,
        }[e.pattern] ?? 12;
        regionInputs.push('-loop', '1', '-framerate', String(fpsForPattern));
      }
      regionInputs.push('-i', resolved);
      regionOverlayFx.push({ ...e, _resolvedAssetPath: resolved, _isAtm: isAtm });
    } catch {
      console.warn(`[compile] ${e.type} ${e.id} skipped — asset missing: ${resolved}`);
    }
  }
  if (timeline && regionOverlayFx.length > 0) {
    const byType = regionOverlayFx.reduce((acc, e) => { acc[e.type] = (acc[e.type] || 0) + 1; return acc; }, {});
    timeline.note(`${regionOverlayFx.length} region overlay${regionOverlayFx.length === 1 ? '' : 's'}: ${Object.entries(byType).map(([t, n]) => `${n} ${t}`).join(', ')}.`);
  }

  let filterComplex;
  if (regionOverlayFx.length === 0) {
    filterComplex = `[0:v]${vf}[v]`;
  } else {
    const parts = [`[0:v]${vf}[base]`];
    let curLabel = 'base';
    for (let li = 0; li < regionOverlayFx.length; li++) {
      const e = regionOverlayFx[li];
      const inputIdx = 2 + li; // 0=video, 1=audio, 2+ = overlays
      const start = Number(e.atSeconds) || 0;
      const end = start + (Number(e.durationSec) || 3);
      const pattern = patternExpression(e.pattern, start, e.intensity, e.speed);
      const nextLabel = li === regionOverlayFx.length - 1 ? 'v' : `t${li}`;
      if (e._isAtm) {
        // Atmospheric video loop — scale to output dims, then blend with
        // screen mode (so the loop's BLACK pixels contribute nothing
        // and only the bright particles add light). Time-gated via
        // overlay's enable= so it only mixes during the effect window.
        // We use a pre-mix opacity multiplier (geq on the loop's alpha)
        // so the pattern modulates intensity smoothly across the
        // window even though blend=screen is binary on/off via enable.
        const alphaExpr = `(${pattern})*255`;
        parts.push(
          `[${inputIdx}:v]scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${outW}:${outH},format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${alphaExpr}'[ov${li}]`
        );
        parts.push(`[${curLabel}][ov${li}]blend=all_mode=screen:enable='between(t\\,${start.toFixed(3)}\\,${end.toFixed(3)})':shortest=0[${nextLabel}]`);
      } else {
        // Region overlay (light / tint / desat).
        //
        // ANIMATED with cost control. The pipeline is:
        //   1) trim=duration=<dur> -- cap the overlay input stream to
        //      just the effect window's worth of frames (6fps * dur
        //      seconds, so ~360 frames for a typical 60s effect)
        //   2) setpts=PTS+<start>/TB -- shift those frames into the
        //      main timeline window [start, end] so overlay aligns
        //   3) scale + format=rgba -- standard size + alpha prep
        //   4) geq with pattern -- ONLY runs on the trimmed frames,
        //      so cost scales with effect duration not total length
        //   5) overlay enable=between(t,start,end) -- final time gate
        //
        // Steady-pattern fast path skips geq entirely (constant alpha).
        const isSteady = !e.pattern || e.pattern === 'steady';
        // Compute duration the overlay needs to play. We round up a
        // little to ensure the last frame of the window has overlay
        // data available.
        const winDur = Math.max(0.1, end - start);
        // lightEffect glow PNGs sit on a transparent background and are
        // meant to ADD light to the base — not replace it. The live
        // preview uses CSS `mix-blend-mode: screen` for exactly that
        // reason. We mirror that here with ffmpeg's `blend=all_mode=screen`.
        // colorTint / selectiveDesaturate stay on the alpha-overlay path
        // because they're meant to REPLACE pixels (push toward a hue or
        // drain to grey), not add light.
        const useScreenBlend = e.type === 'lightEffect';
        if (isSteady) {
          const intensity = Math.max(0, Math.min(1.5, Number(e.intensity) || 1));
          if (useScreenBlend) {
            // Premultiply RGB by source alpha × intensity so the soft
            // edges of the glow PNG (low source alpha) contribute weakly
            // and the bright center contributes fully under screen blend.
            // Without the premultiply, screen blend would treat low-alpha
            // edge pixels at their full RGB value and the glow would
            // look hard-edged.
            const k = intensity.toFixed(3);
            parts.push(
              `[${inputIdx}:v]scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=bilinear,crop=${outW}:${outH},format=rgba,geq=r='r(X\\,Y)*alpha(X\\,Y)/255*${k}':g='g(X\\,Y)*alpha(X\\,Y)/255*${k}':b='b(X\\,Y)*alpha(X\\,Y)/255*${k}':a='255'[ov${li}]`
            );
          } else {
            parts.push(`[${inputIdx}:v]scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=bilinear,crop=${outW}:${outH},format=rgba,colorchannelmixer=aa=${intensity.toFixed(3)}[ov${li}]`);
          }
        } else {
          // Animated. The pattern function builder takes `start` as offset
          // so T inside geq sees timeline time correctly even after the
          // setpts shift.
          if (useScreenBlend) {
            // RGB premultiplied by pattern × source alpha. Alpha pinned to
            // 255 because screen blend reads RGB and ignores alpha;
            // contribution is entirely encoded in the RGB values.
            const rgbExpr = (ch) => `${ch}(X\\,Y)*alpha(X\\,Y)/255*(${pattern})`;
            parts.push(
              `[${inputIdx}:v]trim=duration=${winDur.toFixed(3)},setpts=PTS-STARTPTS+${start.toFixed(3)}/TB,scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=bilinear,crop=${outW}:${outH},format=rgba,geq=r='${rgbExpr('r')}':g='${rgbExpr('g')}':b='${rgbExpr('b')}':a='255'[ov${li}]`
            );
          } else {
            const alphaExpr = `(${pattern})*alpha(X\\,Y)`;
            parts.push(
              `[${inputIdx}:v]trim=duration=${winDur.toFixed(3)},setpts=PTS-STARTPTS+${start.toFixed(3)}/TB,scale=${outW}:${outH}:force_original_aspect_ratio=increase:flags=bilinear,crop=${outW}:${outH},format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${alphaExpr}'[ov${li}]`
            );
          }
        }
        if (useScreenBlend) {
          // Screen blend: result = 1 - (1-base)*(1-overlay). Brightens
          // proportionally, never washes out. Matches CSS mix-blend-mode:
          // screen in the preview pixel-for-pixel.
          parts.push(`[${curLabel}][ov${li}]blend=all_mode=screen:enable='between(t\\,${start.toFixed(3)}\\,${end.toFixed(3)})':shortest=0[${nextLabel}]`);
        } else {
          parts.push(`[${curLabel}][ov${li}]overlay=0:0:format=auto:eof_action=pass:enable='between(t\\,${start.toFixed(3)}\\,${end.toFixed(3)})'[${nextLabel}]`);
        }
      }
      curLabel = nextLabel;
    }
    filterComplex = parts.join(';');
  }
  // Keep `lightInputs` name compatible with the existing -i splat below.
  const lightInputs = regionInputs;

  await report('Burning captions + encoding final mp4…', 80);
  // 6. Final pass: silent video + full audio + captions + light fx → output.
  // Encoder args resolved by helper — VideoToolbox HW on macOS, libx264
  // elsewhere.
  //
  // Use runWithProgress so the encoder's actual frame-by-frame progress
  // flows back to the UI. This step is 80-95% of the total compile time,
  // so without live progress the UI looks frozen on "Burning captions…"
  // for several minutes. We map ffmpeg's 0..1 into 80..98 of the report
  // percentage and surface speed + fps in the status text.
  const expectedOutputDur = (await probe(silentCompiledPath).catch(() => ({ duration: 0 }))).duration || 0;
  // Parallelism. Default ffmpeg uses a single thread for filter_complex
  // -- on a 10-core M-series chip this means 13 stacked geq/overlay
  // filters get to use ONE core while the other nine sit idle, which
  // is exactly the "VideoToolbox at 0.08x realtime" pattern. -threads
  // and -filter_complex_threads both default to "auto" which actually
  // *does* parallelise some filters (scale, format, eq) but NOT geq
  // by default. Explicitly setting filter_complex_threads >= logical
  // CPU count forces slice-threading inside geq too, which is the
  // single biggest win for a workflow like this one with many
  // simultaneous geq overlays.
  const cpuCount = os.cpus().length;
  const threadArgs = [
    '-threads', String(cpuCount),
    '-filter_complex_threads', String(cpuCount),
    '-filter_threads', String(cpuCount),
  ];
  await runWithProgress('ffmpeg', [
    '-y',
    ...threadArgs,
    '-i', silentCompiledPath,
    '-i', fullAudioPath,
    ...lightInputs,
    '-filter_complex', filterComplex,
    '-map', '[v]',
    '-map', '1:a',
    ...videoEncoderArgs(videoMode, 'final', { staticContent, previewMode }),
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-ac', '2',
    '-shortest',
    '-movflags', '+faststart',
    outputPath,
  ], {
    totalSec: expectedOutputDur,
    onProgress: ({ pct, fps, speed, timeSec, totalSec }) => {
      // Throttle: report() awaits, but onProgress fires once per ffmpeg
      // status block (~1/sec) so we don't need our own throttle here.
      const overallPct = 80 + pct * 18; // 80..98
      const fmtMMSS = (s) => {
        const m = Math.floor(s / 60);
        const ss = Math.floor(s % 60);
        return `${m}:${String(ss).padStart(2, '0')}`;
      };
      const remainSec = (speed > 0 && totalSec > 0)
        ? Math.max(0, (totalSec - timeSec) / speed)
        : 0;
      const speedStr = speed > 0 ? `${speed.toFixed(2)}× realtime` : '…';
      const remainStr = remainSec > 0 ? ` · ${fmtMMSS(remainSec)} left` : '';
      const label = `Encoding final mp4 · ${fmtMMSS(timeSec)} / ${fmtMMSS(totalSec)} · ${speedStr}${remainStr}`;
      report(label, overallPct);
    },
  });

  // Clean up intermediates. chunkFiles is empty when captions were skipped
  // (long-form path), populated when captions were burned (Shorts path).
  // paddedTempFiles is non-empty only when long-form audio padding ran.
  // narrationConcatPath is the pre-roomtone narration; fullAudioPath is the
  // post-roomtone mix (possibly the same file when room tone wasn't found).
  for (const f of [
    audioListPath,
    videoListPath,
    narrationConcatPath,
    fullAudioPath,
    silentCompiledPath,
    ...chunkFiles,
    ...paddedTempFiles,
    ...vfxFiles,
  ]) {
    await fs.rm(f, { force: true }).catch(() => {});
  }
  return { outputPath, compiledClipDurations };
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
