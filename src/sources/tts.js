import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { getActiveVoice } from '../voice-library.js';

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

/**
 * Write a silent mp3 of approximately the right length given the text.
 * Used by SKIP_NARRATION=1 test mode so the rest of the pipeline still has
 * a valid scene-N.mp3 with a sensible duration to align against.
 */
async function writeSilentMp3(text, outMp3Path) {
  // ~145 wpm narrator pace → 2.4 words/sec → est duration. Floor at 1.5s
  // for very short lines so ffmpeg never gets a zero-length input.
  const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  const durationSec = Math.max(1.5, words / 2.4);
  await run('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', `anullsrc=channel_layout=stereo:sample_rate=48000`,
    '-t', durationSec.toFixed(2),
    '-c:a', 'libmp3lame',
    '-b:a', '128k',
    outMp3Path,
  ]);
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

/* Edge-TTS — Microsoft neural voices via the unofficial edge-tts CLI.
   Free, no API key, no GPU. Quality is a clear step above Kokoro for
   storytelling. Maps mood-driven speed (opts.speed) into edge-tts's
   --rate flag, and pitch optionally via opts.pitch. */
async function speakWithEdge(text, outMp3Path, opts = {}) {
  const voice = opts.voice || process.env.EDGE_VOICE || 'en-US-GuyNeural';
  // opts.speed is a multiplier (1.0 = natural). edge-tts expects a percent
  // offset string like "+15%" or "-20%". Clamp to a sane range so the
  // voice doesn't sound robotic.
  const speed = Math.max(0.5, Math.min(1.5, Number(opts.speed) || 1.0));
  const pctOffset = Math.round((speed - 1) * 100);
  const rate = `${pctOffset >= 0 ? '+' : ''}${pctOffset}%`;
  // Optional pitch in Hz, e.g. "+5Hz" or "-3Hz". Off by default.
  const pitchHz = Number.isFinite(opts.pitch) ? Math.round(opts.pitch) : null;
  const pitch = pitchHz !== null ? `${pitchHz >= 0 ? '+' : ''}${pitchHz}Hz` : null;

  const args = [
    '-m', 'edge_tts',
    '--voice', voice,
    `--rate=${rate}`,
    '--text', text,
    '--write-media', outMp3Path,
  ];
  if (pitch) args.push(`--pitch=${pitch}`);
  // Invoke via `python3 -m edge_tts` so it works even when the edge-tts
  // CLI binary isn't on PATH (typical with `pip install --user`).
  await run('python3', args);
}

/* CosyVoice 2 — Alibaba's open-source TTS with voice cloning + per-scene
   emotion control via natural-language instructions. Talks to a long-lived
   FastAPI server (bin/cosyvoice_server.py) so the model loads once instead
   of per-scene (the model takes ~30s to load — without a server we'd burn
   6+ extra minutes per workflow).

   Setup once:
     1. git clone https://github.com/FunAudioLLM/CosyVoice
     2. cd CosyVoice && pip install -r requirements.txt
     3. Download CosyVoice2-0.5B model weights from ModelScope (~1.5GB)
     4. Grab a 5-15s reference clip of the narrator voice you want
     5. Set in .env:
          COSYVOICE_PATH=/path/to/CosyVoice
          COSYVOICE_MODEL=pretrained_models/CosyVoice2-0.5B
          COSYVOICE_REF_WAV=/path/to/your-reference.wav
     6. Run: python3 bin/cosyvoice_server.py
     7. Set TTS_PROVIDER=cosyvoice in .env

   Mood → natural-language instruction. CosyVoice 2 honours these inline
   "speak X" prompts and shifts cadence/inflection accordingly — this is
   the upgrade over Edge-TTS where mood only changed playback speed. */
// Short, command-style instructions. CosyVoice 2's LLM handles 3-6 word
// imperatives more reliably than full descriptive sentences — long prompts
// leak attention into the generated audio and produce stretched / repeated
// outputs. Keep these terse.
const COSYVOICE_INSTRUCT_BY_MOOD = {
  neutral: '',
  tender: 'speak softly',
  sad: 'speak sadly',
  tense: 'speak tensely',
  awe: 'speak in a hushed whisper',
  excited: 'speak excitedly',
  triumphant: 'speak triumphantly',
  hopeful: 'speak hopefully',
};

async function speakWithCosyVoice(text, outMp3Path, opts = {}) {
  const url = process.env.COSYVOICE_SERVER_URL || 'http://127.0.0.1:8333';
  const mood = String(opts.mood || 'neutral').toLowerCase();
  // Instruct mode (the "speak sadly" path) drives per-mood inflection.
  // It's the more fragile of CosyVoice 2's inference modes, so the server
  // validates output duration and retries on anomalies before returning.
  // Set COSYVOICE_USE_INSTRUCT=0 to force plain zero-shot for everything
  // (no mood, but maximum stability).
  const useInstruct =
    opts.useInstruct ??
    String(process.env.COSYVOICE_USE_INSTRUCT || '1').toLowerCase() !== '0';
  const instruct = useInstruct ? (COSYVOICE_INSTRUCT_BY_MOOD[mood] ?? '') : '';
  const speed = Math.max(0.5, Math.min(1.5, Number(opts.speed) || 1.0));

  // Word count → expected duration hint. The server uses this for its
  // sanity-check on output length (LLM hallucination usually shows up as
  // 1.7×+ longer-than-expected audio). 145 wpm is a slow narrator pace.
  const wordCount = text.trim().split(/\s+/).filter(Boolean).length;

  // Voice resolution priority:
  //   1. Explicit per-call override (opts.refWav) — used for previewing
  //      a specific voice from the UI.
  //   2. The voice library's active voice (data/tts-config.json).
  //   3. Env var fallback (legacy bootstrap path).
  let refWav = opts.refWav || null;
  let refText = opts.refText || '';
  if (!refWav) {
    const active = await getActiveVoice();
    if (active) {
      refWav = active.path;
      refText = active.refText || '';
    } else if (process.env.COSYVOICE_REF_WAV) {
      refWav = process.env.COSYVOICE_REF_WAV;
      refText = process.env.COSYVOICE_REF_TEXT || '';
    }
  }

  const wav = outMp3Path.replace(/\.mp3$/i, '.wav');
  // Use the absolute path so the server (running cwd-agnostic) can write
  // straight to our workflow dir.
  const absWav = path.resolve(wav);

  const res = await fetch(`${url}/tts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text,
      instruct: instruct || null,
      speed,
      output_path: absWav,
      ref_wav: refWav,
      ref_text: refText || null,
      // Tell the server how many words we sent. The server multiplies by
      // its own wpm baseline to compute expected duration, then retries
      // if the output is way off.
      word_count: wordCount,
    }),
  }).catch((err) => {
    throw new Error(
      `CosyVoice server unreachable at ${url} — is bin/cosyvoice_server.py running? (${err.message})`
    );
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`CosyVoice server ${res.status}: ${body.slice(0, 300)}`);
  }
  await transcodeToMp3(wav, outMp3Path);
}

/* ElevenLabs — flagship commercial TTS, the benchmark for quality and
   reliability. Pay-as-you-go at $0.05/min via Flash/Turbo models. Voice
   cloning happens once on their dashboard (you upload a clip + get a
   voice_id); we just call by voice_id from here.

   Setup:
     1. Sign up at https://elevenlabs.io and add PAYG funds OR pick a sub
     2. Find or clone a voice → copy its voice_id from the URL or dashboard
     3. In .env:
          TTS_PROVIDER=elevenlabs
          ELEVENLABS_API_KEY=sk_xxx
          ELEVENLABS_VOICE_ID=<voice_id>
          ELEVENLABS_MODEL_ID=eleven_turbo_v2_5   (or eleven_flash_v2_5,
                                                  or eleven_multilingual_v2
                                                  for highest quality)

   Mood: applied via voice_settings (stability + style) — ElevenLabs has
   no direct emotion tags in non-v3 models, but stability acts as an
   inverse-emotion knob (lower stability → more expressive variation).
   For v3 we'd use inline `[whispers]` / `[laughs]` tags instead. */
const ELEVENLABS_MOOD_SETTINGS = {
  // stability: 0 = max expression, 1 = monotone. We tilt toward expressive
  // on emotional moods. style: bumps the model's "creativity" knob.
  neutral:    { stability: 0.50, similarity_boost: 0.80, style: 0.00 },
  tender:     { stability: 0.55, similarity_boost: 0.85, style: 0.20 },
  sad:        { stability: 0.45, similarity_boost: 0.80, style: 0.30 },
  tense:      { stability: 0.40, similarity_boost: 0.80, style: 0.40 },
  awe:        { stability: 0.55, similarity_boost: 0.85, style: 0.30 },
  excited:    { stability: 0.30, similarity_boost: 0.75, style: 0.60 },
  triumphant: { stability: 0.35, similarity_boost: 0.80, style: 0.55 },
  hopeful:    { stability: 0.50, similarity_boost: 0.85, style: 0.35 },
};

// Lazy-init the SDK client so we don't import the heavy module on every
// require — and so we can swap the API key without a process restart.
let _elevenClient = null;
let _elevenKey = null;
async function getElevenClient() {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) {
    throw new Error(
      'ELEVENLABS_API_KEY not set in .env — get one at https://elevenlabs.io/app/settings/api-keys'
    );
  }
  if (_elevenClient && _elevenKey === key) return _elevenClient;
  const { ElevenLabsClient } = await import('@elevenlabs/elevenlabs-js');
  _elevenClient = new ElevenLabsClient({ apiKey: key });
  _elevenKey = key;
  return _elevenClient;
}

async function speakWithElevenLabs(text, outMp3Path, opts = {}) {
  // Long-form workflows use a dedicated narrator voice regardless of the
  // global ELEVENLABS_VOICE_ID setting (which targets Shorts). This keeps
  // the documentary-tier voice locked in for every long-form scene even
  // when the user A/B tests other voices on Shorts.
  const isLong = opts.videoMode === 'long';
  const contentTone = opts.contentTone || (isLong ? 'sleep' : 'short');
  const isSleepLong = isLong && contentTone === 'sleep';
  const longFormVoice =
    process.env.ELEVENLABS_LONG_VOICE_ID || 'UmQN7jS1Ee8B1czsUtQh';
  const voiceId =
    opts.voice ||
    (isLong ? longFormVoice : null) ||
    process.env.ELEVENLABS_VOICE_ID ||
    'UmQN7jS1Ee8B1czsUtQh'; // bootstrap default
  const modelId = process.env.ELEVENLABS_MODEL_ID || 'eleven_turbo_v2_5';
  const mood = String(opts.mood || 'neutral').toLowerCase();
  // ElevenLabs accepts speed 0.7-1.2 on most models. Clamp our pipeline's
  // wider [0.55, 1.75] range into something the API will actually honour.
  const speed = Math.max(0.7, Math.min(1.2, Number(opts.speed) || 1.0));

  // Voice-settings strategy:
  //   • sleep-tier long-form → minimal { speed } only. The voice's stored
  //     stability/style/similarity_boost apply naturally and the speed
  //     param actually renders. Per-mood overrides flatten the speed
  //     change on Turbo v2.5 (verified empirically), and the sleep
  //     contract wants uniform calm across all 10 scenes anyway.
  //   • active-tier long-form → per-mood overrides ON. Thriller content
  //     benefits from dramatic inflection between scenes (tension vs
  //     payoff vs reveal), same as Shorts.
  //   • Shorts → per-mood overrides ON (60s punch pieces, every beat
  //     needs character).
  const finalVoiceSettings = isSleepLong
    ? { speed }
    : {
        ...(ELEVENLABS_MOOD_SETTINGS[mood] || ELEVENLABS_MOOD_SETTINGS.neutral),
        speed,
        use_speaker_boost: true,
      };

  const client = await getElevenClient();
  // SDK returns a ReadableStream of Uint8Array chunks. Collect into a
  // single buffer and write to disk. Output format defaults to
  // mp3_44100_128 which our downstream pipeline (Whisper alignment +
  // ffmpeg compile) handles fine.
  const stream = await client.textToSpeech.convert(voiceId, {
    text,
    modelId,
    voiceSettings: finalVoiceSettings,
    outputFormat: 'mp3_44100_128',
  });

  const chunks = [];
  // The SDK's return value can be either a web ReadableStream or a
  // Node.js Readable depending on version. Handle both.
  if (stream && typeof stream[Symbol.asyncIterator] === 'function') {
    for await (const chunk of stream) chunks.push(chunk);
  } else if (stream && typeof stream.getReader === 'function') {
    const reader = stream.getReader();
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
  } else {
    // Fallback: the SDK may have returned a Buffer/Uint8Array directly.
    chunks.push(Buffer.from(stream));
  }
  await fs.writeFile(outMp3Path, Buffer.concat(chunks.map((c) => Buffer.from(c))));
}

/* Fish Audio S2-Pro — cloud TTS with inline emotion control via bracket
   markers. ~$15 per million UTF-8 bytes (~$0.06 per 20-scene workflow),
   significantly more reliable than open-source local models.

   Setup:
     1. Sign up at https://fish.audio and create an API key
     2. In .env: FISH_AUDIO_API_KEY=fa-xxxxxx
                 TTS_PROVIDER=fish
     3. Optionally: FISH_AUDIO_MODEL=s2-pro (or 's1')

   Voice cloning is inline — we send the active voice's WAV bytes (base64)
   plus its transcript on every request. Fish doesn't require a separate
   upload step; quality is the same. ~500KB extra bandwidth per scene
   which is trivial at our scale.

   Mood: prepended as a bracket tag, S2 syntax. The LLM reads it as part
   of its context which is more stable than a separate "instruction" path
   (the failure mode that bit us with CosyVoice). */
const FISH_MOOD_BRACKETS = {
  neutral: '',
  tender: '[soft tender intimate]',
  sad: '[sad slow mournful]',
  tense: '[tense urgent withheld]',
  awe: '[hushed awe-struck whisper]',
  excited: '[excited brisk breathless]',
  triumphant: '[triumphant proud warm]',
  hopeful: '[warm hopeful]',
};

async function speakWithFishAudio(text, outMp3Path, opts = {}) {
  const apiKey = process.env.FISH_AUDIO_API_KEY;
  if (!apiKey) {
    throw new Error(
      'FISH_AUDIO_API_KEY not set in .env — get one at https://fish.audio/app/api-keys'
    );
  }
  const model = process.env.FISH_AUDIO_MODEL || 's2-pro';

  // Resolve the active reference voice. Same priority as CosyVoice:
  // per-call > voice library > env fallback.
  let refWav = opts.refWav || null;
  let refText = opts.refText || '';
  if (!refWav) {
    const active = await getActiveVoice();
    if (active) {
      refWav = active.path;
      refText = active.refText || '';
    }
  }
  if (!refWav) {
    throw new Error('No active voice configured — pick one in Settings → Voice library');
  }

  // Read and base64-encode the reference WAV. Fish Audio accepts JSON
  // with binary fields base64-encoded (OpenAPI binary-as-string).
  const refBytes = await fs.readFile(refWav);
  const audioBase64 = refBytes.toString('base64');

  // Mood → inline bracket prefix at the start of the text. S2-Pro reads
  // these as natural-language descriptions and shapes inflection
  // accordingly. Empty string for neutral.
  const mood = String(opts.mood || 'neutral').toLowerCase();
  const moodBracket = FISH_MOOD_BRACKETS[mood] ?? '';
  const effectiveText = moodBracket ? `${moodBracket} ${text}` : text;

  const body = {
    text: effectiveText,
    references: [
      {
        audio: audioBase64,
        // Empty transcript still works but degrades clone quality.
        // Our LibriVox seeds carry refText=''; user-uploaded clips can
        // include one. Use a generic placeholder so the field is non-empty.
        text: refText || 'A reference voice for cloning.',
      },
    ],
    format: 'mp3',
    mp3_bitrate: 192,
    normalize: true,
    // chunk_length controls how Fish internally chunks long inputs —
    // 200 is the default sweet spot for narration-length text.
    chunk_length: 200,
  };

  const url = process.env.FISH_AUDIO_URL || 'https://api.fish.audio/v1/tts';
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      model,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `Fish Audio TTS ${res.status}: ${errText.slice(0, 400) || res.statusText}`
    );
  }

  // Response is the mp3 bytes directly. Save to outMp3Path — no
  // transcode step needed since we asked for mp3 format.
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(outMp3Path, buf);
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
 *   - 'fish'      Fish Audio S2-Pro cloud (recommended) — high reliability,
 *                 emotion via bracket markers, ~$0.06 per workflow.
 *                 Needs FISH_AUDIO_API_KEY in .env.
 *   - 'cosyvoice' Alibaba's open-source TTS w/ voice clone + emotion
 *                 instructions. Needs bin/cosyvoice_server.py running.
 *   - 'edge'      Microsoft neural voices via edge-tts (free, no API key)
 *   - 'kokoro'    near-ElevenLabs quality, needs kokoro-onnx python pkg
 *   - 'piper'     open-source neural TTS, needs piper installed
 *   - 'say'       macOS built-in (fallback)
 */
export async function speakToMp3(text, outMp3Path, opts = {}) {
  await fs.mkdir(path.dirname(outMp3Path), { recursive: true });
  // Test mode: when SKIP_NARRATION=1 is set in the env, write a short
  // silent mp3 placeholder instead of calling any TTS provider. Lets the
  // user dry-test the full pipeline (script → images → compile → upload)
  // without burning ElevenLabs / Fish credits. Duration is estimated from
  // text length at ~145 wpm so downstream caption alignment still works.
  if (String(process.env.SKIP_NARRATION || '').toLowerCase() === '1') {
    return writeSilentMp3(text, outMp3Path);
  }
  // Pre-substitute proper nouns from data/pronunciations.json. Captions
  // upstream are unaffected — only the spoken audio is.
  const ttsText = applyPronunciations(text);
  const provider = (process.env.TTS_PROVIDER || 'say').toLowerCase();
  switch (provider) {
    case 'elevenlabs':
    case 'eleven':
    case '11labs':
      return speakWithElevenLabs(ttsText, outMp3Path, opts);
    case 'fish':
    case 'fish-audio':
      return speakWithFishAudio(ttsText, outMp3Path, opts);
    case 'cosyvoice':
    case 'cosy':
      return speakWithCosyVoice(ttsText, outMp3Path, opts);
    case 'edge':
      return speakWithEdge(ttsText, outMp3Path, opts);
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
