import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';

/**
 * Per-word pronunciation glossary applied to narration text right before
 * TTS synthesis. Captions on screen still show the original spelling
 * (Mjölnir), but the audio gets the phonetic version (Myolneer). Reload
 * each time the file changes by stat-ing mtime — cheap and means edits
 * take effect without a server restart.
 */
const GLOSSARY_PATH = path.resolve('data/pronunciations.json');
let _glossaryCache = null;
let _glossaryMtimeMs = 0;

function loadGlossary() {
  try {
    const stat = fsSync.statSync(GLOSSARY_PATH);
    if (_glossaryCache && stat.mtimeMs === _glossaryMtimeMs) return _glossaryCache;
    const raw = JSON.parse(fsSync.readFileSync(GLOSSARY_PATH, 'utf8'));
    // Strip out keys that start with `_` so users can include comments.
    const entries = Object.entries(raw).filter(([k]) => !k.startsWith('_'));
    _glossaryCache = entries.map(([from, to]) => ({
      from,
      to,
      // Word-boundary regex, case-insensitive. \b doesn't work around
      // non-ASCII letters (Mjölnir's ö breaks it), so we manually wrap
      // with lookarounds for non-letter / start / end.
      re: new RegExp(
        `(?<![\\p{L}\\p{N}])${escapeRe(from)}(?![\\p{L}\\p{N}])`,
        'giu'
      ),
    }));
    _glossaryMtimeMs = stat.mtimeMs;
    return _glossaryCache;
  } catch (err) {
    // No file or invalid JSON — silently skip. Glossary is optional.
    _glossaryCache = [];
    _glossaryMtimeMs = 0;
    return _glossaryCache;
  }
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function applyPronunciations(text) {
  const glossary = loadGlossary();
  if (!glossary.length) return text;
  let out = text;
  for (const { re, to } of glossary) out = out.replace(re, to);
  return out;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, opts);
    let stderr = '';
    p.stderr.on('data', (d) => (stderr += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${code}: ${stderr.slice(-300)}`));
    });
  });
}

function runWithStdin(cmd, args, stdinText) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    let stderr = '';
    p.stderr.on('data', (d) => (stderr += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${code}: ${stderr.slice(-300)}`));
    });
    p.stdin.write(stdinText);
    p.stdin.end();
  });
}

async function transcodeToMp3(srcPath, outMp3Path) {
  await run('ffmpeg', [
    '-y',
    '-i',
    srcPath,
    '-c:a',
    'libmp3lame',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-ac',
    '2',
    outMp3Path,
  ]);
  await fs.rm(srcPath, { force: true }).catch(() => {});
}

/* macOS `say` — built in, no install. Default. */
async function speakWithSay(text, outMp3Path, opts = {}) {
  const voice = opts.voice || process.env.TTS_VOICE || 'Samantha';
  const aiff = outMp3Path.replace(/\.mp3$/i, '.aiff');
  await run('say', ['-v', voice, '-o', aiff, '--', text]);
  await transcodeToMp3(aiff, outMp3Path);
}

/* Kokoro TTS — close to ElevenLabs quality, runs locally via ONNX. */
async function speakWithKokoro(text, outMp3Path, opts = {}) {
  const model = process.env.KOKORO_MODEL;
  const voices = process.env.KOKORO_VOICES;
  const voice = opts.voice || process.env.KOKORO_VOICE || 'af_bella';
  const speed = String(opts.speed ?? process.env.KOKORO_SPEED ?? '1.0');
  if (!model || !voices) {
    throw new Error(
      'Kokoro: set KOKORO_MODEL and KOKORO_VOICES in .env (paths to the .onnx and .bin)'
    );
  }
  const wav = outMp3Path.replace(/\.mp3$/i, '.wav');
  const scriptPath = path.resolve('bin/kokoro_speak.py');
  await runWithStdin(
    'python3',
    [
      scriptPath,
      '--model',
      model,
      '--voices',
      voices,
      '--voice',
      voice,
      '--speed',
      speed,
      '--output',
      wav,
    ],
    text
  );
  await transcodeToMp3(wav, outMp3Path);
}

/* Piper TTS — open-source neural TTS, ~real-time on Mac. */
async function speakWithPiper(text, outMp3Path, opts = {}) {
  const model = opts.voice || process.env.PIPER_VOICE;
  if (!model) {
    throw new Error(
      'PIPER_VOICE not set — point it at a piper .onnx voice file in .env'
    );
  }
  const wav = outMp3Path.replace(/\.mp3$/i, '.wav');
  // Piper reads text from stdin and writes to --output_file.
  await runWithStdin('piper', ['--model', model, '--output_file', wav], text);
  await transcodeToMp3(wav, outMp3Path);
}

/**
 * Synthesize narration to an mp3 file. Provider chosen via TTS_PROVIDER:
 *   - 'say'    (default) macOS built-in
 *   - 'piper'  open-source neural TTS, needs piper installed + voice .onnx
 *   - 'kokoro' near-ElevenLabs quality, needs kokoro-onnx python pkg + models
 */
export async function speakToMp3(text, outMp3Path, opts = {}) {
  await fs.mkdir(path.dirname(outMp3Path), { recursive: true });
  // Pre-substitute proper nouns from data/pronunciations.json. Captions
  // upstream are unaffected — only the spoken audio is.
  const ttsText = applyPronunciations(text);
  const provider = (process.env.TTS_PROVIDER || 'say').toLowerCase();
  switch (provider) {
    case 'kokoro':
      return speakWithKokoro(ttsText, outMp3Path, opts);
    case 'piper':
      return speakWithPiper(ttsText, outMp3Path, opts);
    case 'say':
    default:
      return speakWithSay(ttsText, outMp3Path, opts);
  }
}

export function getTtsProvider() {
  return (process.env.TTS_PROVIDER || 'say').toLowerCase();
}
