import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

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
  const provider = (process.env.TTS_PROVIDER || 'say').toLowerCase();
  switch (provider) {
    case 'kokoro':
      return speakWithKokoro(text, outMp3Path, opts);
    case 'piper':
      return speakWithPiper(text, outMp3Path, opts);
    case 'say':
    default:
      return speakWithSay(text, outMp3Path, opts);
  }
}

export function getTtsProvider() {
  return (process.env.TTS_PROVIDER || 'say').toLowerCase();
}
