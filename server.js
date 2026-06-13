import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import { spawn as spawnChild } from 'node:child_process';
import {
  startCosyVoiceManager,
  stopCosyVoiceManager,
  getStatus as getCosyVoiceStatus,
} from './src/cosyvoice-manager.js';
import {
  seedPremadeVoices,
  listVoices as listLibraryVoices,
  selectVoice as selectLibraryVoice,
  addCustomVoice,
  removeCustomVoice,
  VOICES_DIR_PATH,
} from './src/voice-library.js';

function shortHash(s) {
  return crypto.createHash('md5').update(String(s || '')).digest('hex').slice(0, 8);
}

const VOICE_LIBRARY = {
  kokoro: [
    { id: 'af_bella', label: '🇺🇸 Bella — warm, female' },
    { id: 'af_sky', label: '🇺🇸 Sky — bright, female' },
    { id: 'af_nova', label: '🇺🇸 Nova — narrator, female' },
    { id: 'af_nicole', label: '🇺🇸 Nicole — soft, female' },
    { id: 'af_heart', label: '🇺🇸 Heart — intimate, female' },
    { id: 'af_jessica', label: '🇺🇸 Jessica — friendly, female' },
    { id: 'af_river', label: '🇺🇸 River — calm, female' },
    { id: 'af_sarah', label: '🇺🇸 Sarah — clear, female' },
    { id: 'am_michael', label: '🇺🇸 Michael — neutral, male' },
    { id: 'am_adam', label: '🇺🇸 Adam — deeper, male' },
    { id: 'am_eric', label: '🇺🇸 Eric — calm, male' },
    { id: 'am_liam', label: '🇺🇸 Liam — youthful, male' },
    { id: 'am_onyx', label: '🇺🇸 Onyx — rich, male' },
    { id: 'am_puck', label: '🇺🇸 Puck — quirky, male' },
    { id: 'bf_emma', label: '🇬🇧 Emma — British, female' },
    { id: 'bf_alice', label: '🇬🇧 Alice — British, female' },
    { id: 'bf_isabella', label: '🇬🇧 Isabella — British, female' },
    { id: 'bm_george', label: '🇬🇧 George — British, male' },
    { id: 'bm_daniel', label: '🇬🇧 Daniel — British, male' },
    { id: 'bm_fable', label: '🇬🇧 Fable — British, male' },
  ],
  say: [
    { id: 'Samantha', label: 'Samantha — US female' },
    { id: 'Ava (Enhanced)', label: 'Ava Enhanced — US female (premium)' },
    { id: 'Tom (Enhanced)', label: 'Tom Enhanced — US male (premium)' },
    { id: 'Karen', label: 'Karen — Australian female' },
    { id: 'Daniel', label: 'Daniel — British male' },
    { id: 'Moira', label: 'Moira — Irish female' },
  ],
  // Microsoft neural voices via edge-tts (free, no API key). Only voices
  // currently published by Microsoft are listed — Davis/Tony/Sara/William
  // single-language used to exist but have been retired or renamed.
  // Verify with `python3 -m edge_tts --list-voices` if adding more.
  edge: [
    // 🇺🇸 American male
    { id: 'en-US-GuyNeural', label: '🇺🇸 Guy — passionate storyteller, male' },
    { id: 'en-US-ChristopherNeural', label: '🇺🇸 Christopher — authoritative, male' },
    { id: 'en-US-AndrewNeural', label: '🇺🇸 Andrew — warm, confident, male' },
    { id: 'en-US-BrianNeural', label: '🇺🇸 Brian — approachable, sincere, male' },
    { id: 'en-US-EricNeural', label: '🇺🇸 Eric — rational, male' },
    { id: 'en-US-SteffanNeural', label: '🇺🇸 Steffan — rational, male' },
    { id: 'en-US-RogerNeural', label: '🇺🇸 Roger — lively, male' },
    // 🇺🇸 American female
    { id: 'en-US-AriaNeural', label: '🇺🇸 Aria — positive, confident, female' },
    { id: 'en-US-JennyNeural', label: '🇺🇸 Jenny — friendly narrator, female' },
    { id: 'en-US-EmmaNeural', label: '🇺🇸 Emma — cheerful, clear, female' },
    { id: 'en-US-AvaNeural', label: '🇺🇸 Ava — expressive, caring, female' },
    { id: 'en-US-MichelleNeural', label: '🇺🇸 Michelle — friendly, pleasant, female' },
    // 🇬🇧 British
    { id: 'en-GB-RyanNeural', label: '🇬🇧 Ryan — audiobook tone, male' },
    { id: 'en-GB-ThomasNeural', label: '🇬🇧 Thomas — classic narrator, male' },
    { id: 'en-GB-SoniaNeural', label: '🇬🇧 Sonia — formal British, female' },
    { id: 'en-GB-LibbyNeural', label: '🇬🇧 Libby — warm British, female' },
    // 🇦🇺 Australian
    { id: 'en-AU-WilliamMultilingualNeural', label: '🇦🇺 William — Australian, male' },
    { id: 'en-AU-NatashaNeural', label: '🇦🇺 Natasha — Australian, female' },
    // 🇮🇪 Irish
    { id: 'en-IE-ConnorNeural', label: '🇮🇪 Connor — Irish, male' },
    { id: 'en-IE-EmilyNeural', label: '🇮🇪 Emily — Irish, female' },
    // 🇮🇳 Indian English (good for India-targeted growth)
    { id: 'en-IN-PrabhatNeural', label: '🇮🇳 Prabhat — Indian English, male' },
    { id: 'en-IN-NeerjaExpressiveNeural', label: '🇮🇳 Neerja Expressive — Indian English, female' },
  ],
};
import {
  createWorkflow,
  listWorkflows,
  getWorkflow,
  approveWorkflow,
  rejectWorkflow,
  uploadWorkflow,
  patchWorkflow,
  effectiveMetadata,
  swapClip,
  reorderClips,
  rerenderWorkflow,
  renderPolishPreview,
  retryWorkflow,
  applySoundEffects,
  recoverOrphanedWorkflows,
  startStoryGeneration,
  regenerateStorySceneImage,
  rerenderStorySceneVideo,
  rerenderStoryAudio,
  animateStoryScene,
  generateStoryVariants,
  pickStoryVariant,
  startStoryVariantsMode,
  renderClipsFromVariants,
  upgradePicksToFullQuality,
  rerenderSceneClipsOnly,
  regenerateStoryAssets,
  rebuildStoryPrompts,
  purgeWorkflowMedia,
} from './src/workflow.js';
import { updateWorkflow } from './src/store.js';
import { getTtsProvider, speakToMp3 } from './src/sources/tts.js';
import {
  listSfx,
  deleteSfx,
  importFromFreesound,
  importFromMyinstants,
  importLocal,
  sfxFilePath,
} from './src/sfx.js';
import { searchFreesound } from './src/sources/freesound.js';
import { searchPexels } from './src/sources/pexels.js';
import {
  getAuthUrl,
  exchangeCodeAsProfile,
  listProfiles,
  deleteProfile,
  migrateLegacyToken,
  fetchChannelAnalytics,
  fetchTopVideos,
  fetchVideoAnalytics,
  fetchVideoMetadataBatch,
} from './src/youtube.js';
import { updateProfile, migrateProfileConfigs } from './src/profiles.js';

await migrateLegacyToken();
await migrateProfileConfigs();
await recoverOrphanedWorkflows();

// A single bad async error in any background task shouldn't kill the server.
// Log it loudly and keep going.
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 25 * 1024 * 1024 } });
// Live-recorded previews from the browser are 4 Mbps × video duration,
// which on an 11-min Theranos workflow lands around 350 MB. Give them
// their own multer instance with a 2 GB cap so the tiny default doesn't
// 500 out on every recording, while the regular SFX/music endpoints
// stay protected from accidental giant uploads.
const previewUpload = multer({ dest: os.tmpdir(), limits: { fileSize: 2 * 1024 * 1024 * 1024 } });

const isProd = process.env.NODE_ENV === 'production';
const app = express();
app.use(express.json({ limit: '8mb' }));

// --- API ---------------------------------------------------------------

app.get('/api/workflows', async (_req, res) => {
  const all = await listWorkflows();
  res.json(all.map(toClient));
});

// Single-workflow GET. Lets pollers fetch just one workflow instead of
// reading the whole list every tick. Added for the animated-region
// poller in the Polishing modal.
app.get('/api/workflows/:id', async (req, res) => {
  try {
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    res.json(toClient(w));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/workflows', async (req, res) => {
  try {
    const w = await createWorkflow({
      profileId: req.body?.profileId,
      prompt: req.body?.prompt,
      manualCandidates: req.body?.manualCandidates,
      sourceMode: req.body?.sourceMode,
      videoMode: req.body?.videoMode,
    });
    res.json(toClient(w));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/pexels/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json([]);
    const results = await searchPexels(q);
    res.json(results);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/workflows/:id', async (req, res) => {
  try {
    const w = await patchWorkflow(req.params.id, req.body || {});
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/approve', async (req, res) => {
  try {
    const w = await approveWorkflow(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/reject', async (req, res) => {
  try {
    await rejectWorkflow(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Purge just the heavy media (images + videos + cache + thumbs) for a
// workflow without deleting the record. Keeps the script, prompts, narration
// MP3s, SFX, music curve, and timeline edits. Resets status to 'script-ready'
// so the next variants/render cycle works.
app.post('/api/workflows/:id/purge-media', async (req, res) => {
  try {
    const removed = await purgeWorkflowMedia(req.params.id);
    res.json({ ok: true, removed });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/reorder', async (req, res) => {
  try {
    const newOrder = req.body?.newOrder;
    if (!Array.isArray(newOrder)) {
      return res.status(400).json({ error: 'newOrder required' });
    }
    await reorderClips(req.params.id, newOrder);
    const w = await getWorkflow(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/swap', async (req, res) => {
  try {
    const { slotIndex, candidateUrl } = req.body || {};
    if (typeof slotIndex !== 'number' || !candidateUrl) {
      return res.status(400).json({ error: 'slotIndex and candidateUrl required' });
    }
    await swapClip(req.params.id, slotIndex, candidateUrl);
    const w = await getWorkflow(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/upload', async (req, res) => {
  try {
    const w = await uploadWorkflow(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/rebuild-prompts', async (req, res) => {
  try {
    const w = await rebuildStoryPrompts(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/regenerate-assets', async (req, res) => {
  try {
    const w = await regenerateStoryAssets(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Cache the dynamically-listed edge-tts voices for 1 hour. The
// catalogue rarely changes but we don't want to re-shell out on every
// request — a single list-voices call takes ~1-2s.
const EDGE_VOICE_CACHE = { fetchedAt: 0, voices: null };
const EDGE_VOICE_TTL_MS = 60 * 60 * 1000;

const FLAG_BY_LOCALE = {
  'en-US': '🇺🇸', 'en-GB': '🇬🇧', 'en-AU': '🇦🇺', 'en-CA': '🇨🇦',
  'en-IE': '🇮🇪', 'en-IN': '🇮🇳', 'en-NZ': '🇳🇿', 'en-ZA': '🇿🇦',
  'en-PH': '🇵🇭', 'en-SG': '🇸🇬', 'en-HK': '🇭🇰', 'en-NG': '🇳🇬',
  'en-KE': '🇰🇪', 'en-TZ': '🇹🇿',
};

function parseEdgeVoiceLine(line) {
  // edge-tts --list-voices output is whitespace-aligned columns:
  //   en-US-GuyNeural   Male   News, Novel   Passion
  const m = line.match(/^(\S+)\s+(Male|Female)\s+(.+?)\s\s+(.+)$/);
  if (!m) return null;
  const [, id, gender, categories, personalities] = m;
  return {
    id,
    gender,
    categories: categories.trim(),
    personalities: personalities.trim(),
  };
}

async function listEdgeVoices() {
  const now = Date.now();
  if (EDGE_VOICE_CACHE.voices && now - EDGE_VOICE_CACHE.fetchedAt < EDGE_VOICE_TTL_MS) {
    return EDGE_VOICE_CACHE.voices;
  }
  const { spawn } = await import('node:child_process');
  const stdout = await new Promise((resolve, reject) => {
    const p = spawn('python3', ['-m', 'edge_tts', '--list-voices']);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d.toString()));
    p.stderr.on('data', (d) => (err += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`edge-tts list-voices ${code}: ${err.slice(-200)}`));
    });
  });
  const lines = stdout.split('\n').filter(Boolean).slice(1); // skip header
  const voices = [];
  for (const line of lines) {
    const parsed = parseEdgeVoiceLine(line);
    if (!parsed) continue;
    // Friendly name: extract the human bit from "en-US-GuyNeural" → "Guy"
    const nameMatch = parsed.id.match(/-([A-Za-z]+?)(Multilingual)?Neural$/);
    const friendly = nameMatch ? nameMatch[1] : parsed.id;
    const locale = parsed.id.split('-').slice(0, 2).join('-');
    const flag = FLAG_BY_LOCALE[locale] || '🌐';
    const isEnglish = locale.startsWith('en-');
    const isMultilingual = parsed.id.includes('Multilingual');
    voices.push({
      id: parsed.id,
      label: `${flag} ${friendly} — ${parsed.personalities}${
        isMultilingual ? ', multilingual' : ''
      }, ${parsed.gender.toLowerCase()}`,
      locale,
      gender: parsed.gender,
      english: isEnglish,
      multilingual: isMultilingual,
    });
  }
  // Sort: English first (alphabetical by locale then name), then everything else.
  voices.sort((a, b) => {
    if (a.english !== b.english) return a.english ? -1 : 1;
    if (a.locale !== b.locale) return a.locale.localeCompare(b.locale);
    return a.id.localeCompare(b.id);
  });
  EDGE_VOICE_CACHE.voices = voices;
  EDGE_VOICE_CACHE.fetchedAt = now;
  return voices;
}

app.get('/api/tts/voices', async (req, res) => {
  const provider = getTtsProvider();
  // Global base speed — UI displays this as the slider position when a
  // workflow has no per-workflow override. Keep in sync with the default
  // in src/story.js sceneTtsSpeed.
  const baseSpeed = parseFloat(process.env.TTS_BASE_SPEED || '1.0');
  // For 'edge', list voices dynamically so newly-added or renamed voices
  // are reflected without a code change. ?all=1 returns every language;
  // default is English-only because that's what 99% of users want.
  if (provider === 'edge') {
    try {
      const all = await listEdgeVoices();
      const includeAll = String(req.query.all || '') === '1';
      const filtered = includeAll ? all : all.filter((v) => v.english);
      return res.json({ provider, baseSpeed, voices: filtered, total: all.length });
    } catch (err) {
      return res.status(500).json({ provider, baseSpeed, voices: [], error: err.message });
    }
  }
  res.json({ provider, baseSpeed, voices: VOICE_LIBRARY[provider] || [] });
});

/**
 * Status of the active TTS provider. Returns provider + (for cosyvoice)
 * full health state of the managed child process: running, model loaded,
 * reference voice loaded, etc. The UI uses this for the header badge +
 * Settings page status block.
 */
app.get('/api/tts/status', (_req, res) => {
  const provider = getTtsProvider();
  const baseSpeed = parseFloat(process.env.TTS_BASE_SPEED || '1.0');
  const cosyvoice = getCosyVoiceStatus();
  const fish = {
    enabled: provider === 'fish' || provider === 'fish-audio',
    hasApiKey: !!process.env.FISH_AUDIO_API_KEY,
    model: process.env.FISH_AUDIO_MODEL || 's2-pro',
  };
  const elevenlabs = {
    enabled: ['elevenlabs', 'eleven', '11labs'].includes(provider),
    hasApiKey: !!process.env.ELEVENLABS_API_KEY,
    voiceId: process.env.ELEVENLABS_VOICE_ID || null,
    model: process.env.ELEVENLABS_MODEL_ID || 'eleven_turbo_v2_5',
  };
  res.json({ provider, baseSpeed, cosyvoice, fish, elevenlabs });
});

// ── Voice library ───────────────────────────────────────────────────────
// CosyVoice "voices" are reference clips on disk. List/select/preview/
// upload/delete via these endpoints; the active selection is honoured by
// every TTS call automatically (src/sources/tts.js → getActiveVoice).

app.get('/api/voices', async (_req, res) => {
  try {
    res.json(await listLibraryVoices());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/voices/select', async (req, res) => {
  try {
    const id = String(req.body?.id || '').trim();
    if (!id) return res.status(400).json({ error: 'id required' });
    res.json(await selectLibraryVoice(id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/voices/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'no file' });
    const src = req.file.path;
    const origName = req.file.originalname || 'voice.wav';
    fs.mkdirSync(VOICES_DIR_PATH, { recursive: true });
    const stem = path.basename(origName, path.extname(origName))
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .slice(0, 40) || 'voice';
    const id = `${stem}-${shortHash(src + Date.now())}`;
    const wavPath = path.join(VOICES_DIR_PATH, `${id}.wav`);

    // Optional pitch shift via ffmpeg's asetrate trick. semitones ∈ [-12, 12];
    // 0 = no shift. asetrate plays the audio at a different sample rate
    // (which shifts pitch + speeds up), atempo restores duration without
    // touching pitch, and aresample lands us at 16kHz mono PCM that
    // CosyVoice expects.
    const semitones = Math.max(-12, Math.min(12, Number(req.body?.pitchSemitones) || 0));
    const ratio = Math.pow(2, semitones / 12);
    const filter =
      semitones === 0
        ? null
        : `asetrate=44100*${ratio.toFixed(6)},atempo=${(1 / ratio).toFixed(6)},aresample=16000`;

    await new Promise((resolve, reject) => {
      const args = ['-y', '-i', src];
      if (filter) {
        // Force input to 44100 mono so the asetrate ratio is predictable.
        args.push('-ar', '44100', '-ac', '1', '-af', filter);
      }
      args.push('-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wavPath);
      const p = spawnChild('ffmpeg', args);
      let stderr = '';
      p.stderr.on('data', (d) => (stderr += d.toString()));
      p.on('close', (code) =>
        code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${stderr.slice(-200)}`))
      );
    });
    fs.rmSync(src, { force: true });
    const label = String(req.body?.label || origName).slice(0, 80);
    const description = String(req.body?.description || 'Uploaded clip').slice(0, 200);
    const refText = String(req.body?.refText || '').slice(0, 1000);
    await addCustomVoice({ id, label, description, path: wavPath, refText });
    res.json({
      id, label, description,
      path: wavPath,
      url: `/voices/${id}.wav`,
      pitchSemitones: semitones,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/voices/:id', async (req, res) => {
  try {
    res.json(await removeCustomVoice(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Static handler for reference clips so the UI can <audio src="…">. The
// path on disk is data/voices/<id>.wav.
app.get('/voices/:name', (req, res) => {
  const safe = path.basename(req.params.name);
  const p = path.join(VOICES_DIR_PATH, safe);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

// Short sample phrase chosen to exercise vowels, sibilants, and a proper
// noun so the listener gets a real sense of the voice — not just "hello".
const VOICE_SAMPLE_TEXT =
  'The brave warrior stood beneath the towering oak, gazing at the silver moon.';
const VOICE_PREVIEW_DIR = path.resolve('data/voice-previews');

app.get('/api/tts/preview/:voice', async (req, res) => {
  try {
    const provider = getTtsProvider();
    const voice = String(req.params.voice || '').slice(0, 80);
    // Sanitize the voice id for filename usage (Kokoro voices are ASCII;
    // macOS `say` voices can have spaces and parens).
    const safe = voice.replace(/[^A-Za-z0-9_-]+/g, '_');
    if (!safe) return res.status(400).json({ error: 'voice required' });

    fs.mkdirSync(VOICE_PREVIEW_DIR, { recursive: true });
    const out = path.join(VOICE_PREVIEW_DIR, `${provider}-${safe}.mp3`);

    if (!fs.existsSync(out) || fs.statSync(out).size === 0) {
      await speakToMp3(VOICE_SAMPLE_TEXT, out, { voice });
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    fs.createReadStream(out).pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/regenerate-scene', async (req, res) => {
  try {
    const sceneIndex = Number(req.body?.sceneIndex);
    const w = await regenerateStorySceneImage(req.params.id, sceneIndex);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/rerender-scene', async (req, res) => {
  try {
    const sceneIndex = Number(req.body?.sceneIndex);
    const w = await rerenderStorySceneVideo(req.params.id, sceneIndex);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/rerender-audio', async (req, res) => {
  try {
    // Optional sceneIndex in body → re-narrate just that one scene.
    // Omit/null → re-narrate every scene.
    const sceneIndex =
      typeof req.body?.sceneIndex === 'number' ? req.body.sceneIndex : null;
    const w = await rerenderStoryAudio(
      req.params.id,
      sceneIndex !== null ? { sceneIndex } : {}
    );
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/start-variants-mode', async (req, res) => {
  try {
    const count = req.body?.count;
    const w = await startStoryVariantsMode(req.params.id, count);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/scene-variants', async (req, res) => {
  try {
    const sceneIndex = Number(req.body?.sceneIndex);
    const count = req.body?.count;
    const w = await generateStoryVariants(req.params.id, sceneIndex, count);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/rerender-clips', async (req, res) => {
  try {
    const w = await rerenderSceneClipsOnly(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/upgrade-picks', async (req, res) => {
  try {
    const w = await upgradePicksToFullQuality(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/render-clips-from-variants', async (req, res) => {
  try {
    const w = await renderClipsFromVariants(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/pick-variant', async (req, res) => {
  try {
    const sceneIndex = Number(req.body?.sceneIndex);
    const variantIdx = Number(req.body?.variantIdx);
    const w = await pickStoryVariant(req.params.id, sceneIndex, variantIdx);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ─── Parallax engine — Phase 1 (depth foundation) ─────────────────────────
// Generates an AI depth map for a scene's picked image. Caches at
// data/workflows/<id>/scene-<idx>-depth.png. Subsequent calls return the
// cached file unless `force: true` is passed in the body.
app.post('/api/workflows/:id/scenes/:idx/depth', async (req, res) => {
  try {
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    const idx = Number(req.params.idx);
    if (!Number.isInteger(idx) || idx < 0 || idx >= (w.storyScenes?.length || 0)) {
      return res.status(400).json({ error: 'invalid scene index' });
    }
    const { ensureSceneDepth } = await import('./src/parallax/depth.js');
    const workflowDir = path.resolve('data/workflows', w.id);
    const result = await ensureSceneDepth(workflowDir, idx, {
      force: req.body?.force === true,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Render one scene's parallax clip. Generates depth on the fly if it's
// missing (so callers don't need to pre-warm). Writes to
// data/workflows/<id>/scene-<idx>-parallax.mp4 and returns its path.
app.post('/api/workflows/:id/scenes/:idx/parallax', async (req, res) => {
  try {
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    const idx = Number(req.params.idx);
    if (!Number.isInteger(idx) || idx < 0 || idx >= (w.storyScenes?.length || 0)) {
      return res.status(400).json({ error: 'invalid scene index' });
    }
    const animation = req.body?.animation || w.storyScenes[idx].animation || {
      movement: 'dolly-in',
      preset: 'subtle',
    };
    const durationSec = Math.max(1, Math.min(15, Number(req.body?.durationSec) || 4));
    const width = Number(req.body?.width) || 1280;
    const height = Number(req.body?.height) || 720;

    const workflowDir = path.resolve('data/workflows', w.id);
    const { ensureSceneDepth } = await import('./src/parallax/depth.js');
    const { renderParallaxClip } = await import('./src/parallax/render.js');

    const imagePath = path.join(workflowDir, `scene-${idx}.png`);
    const { depthPath } = await ensureSceneDepth(workflowDir, idx);
    const outputPath = path.join(workflowDir, `scene-${idx}-parallax.mp4`);

    const result = await renderParallaxClip({
      imagePath,
      depthPath,
      animation,
      durationSec,
      outputPath,
      width,
      height,
    });

    res.json({
      ok: true,
      outputPath,
      url: `/api/workflows/${w.id}/scenes/${idx}/parallax-clip?v=${Date.now()}`,
      ...result,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Batch-render parallax for every scene in a workflow. Iterates one at a
// time (the renderer is CPU-bound; parallelizing wastes cores fighting
// each other for cache). Per-scene animation field takes priority over the
// workflow-wide `animationDefaults`. Skips scenes where animation.type ===
// 'none'. Surfaces per-scene progress so the UI can poll.
const _activeBatchParallax = new Set();
app.post('/api/workflows/:id/parallax/batch', async (req, res) => {
  const id = req.params.id;
  if (_activeBatchParallax.has(id)) {
    return res.status(409).json({ error: 'batch already running for this workflow' });
  }
  _activeBatchParallax.add(id);
  try {
    const w = await getWorkflow(id);
    if (!w) {
      _activeBatchParallax.delete(id);
      return res.status(404).json({ error: 'workflow not found' });
    }
    const scenes = w.storyScenes || [];
    const defaults = w.animationDefaults || {
      type: 'parallax3d', movement: 'dolly-in', preset: 'subtle', durationSec: 4,
    };
    const width = Number(req.body?.width) || 1280;
    const height = Number(req.body?.height) || 720;
    const force = req.body?.force === true;

    // Fire-and-forget so the caller can poll progress via GET workflow.
    res.json({ ok: true, total: scenes.length, started: true });

    (async () => {
      const { ensureSceneDepth } = await import('./src/parallax/depth.js');
      const { renderParallaxClip } = await import('./src/parallax/render.js');
      const workflowDir = path.resolve('data/workflows', id);
      const totals = { ok: 0, skipped: 0, failed: 0, frames: 0 };
      const tStart = Date.now();
      for (let i = 0; i < scenes.length; i++) {
        const s = scenes[i];
        const anim = s.animation || defaults;
        if (anim?.type === 'none') {
          totals.skipped++;
          continue;
        }
        const outputPath = path.join(workflowDir, `scene-${i}-parallax.mp4`);
        if (!force && fs.existsSync(outputPath)) {
          // Cached output exists — skip unless force=true.
          totals.skipped++;
          continue;
        }
        try {
          await updateWorkflow(id, (w) => {
            w.progress = {
              label: `Parallax · scene ${i + 1}/${scenes.length}`,
              percent: Math.round((i / scenes.length) * 100),
            };
            return w;
          });
          const { depthPath } = await ensureSceneDepth(workflowDir, i);
          const imagePath = path.join(workflowDir, `scene-${i}.png`);
          const duration = anim.durationSec || defaults.durationSec || 4;
          const r = await renderParallaxClip({
            imagePath, depthPath,
            animation: anim,
            durationSec: duration,
            outputPath, width, height,
          });
          totals.ok++;
          totals.frames += r.frames;
        } catch (err) {
          console.error(`[parallax/batch ${id}] scene ${i} failed:`, err);
          totals.failed++;
        }
      }
      await updateWorkflow(id, (w) => {
        w.progress = null;
        w.parallaxBatchSummary = {
          ...totals,
          totalMs: Date.now() - tStart,
          finishedAt: new Date().toISOString(),
        };
        return w;
      });
    })().catch((err) => {
      console.error(`[parallax/batch ${id}] catastrophic failure:`, err);
    }).finally(() => {
      _activeBatchParallax.delete(id);
    });
  } catch (err) {
    _activeBatchParallax.delete(id);
    res.status(500).json({ error: err.message });
  }
});

// Serve a rendered parallax clip back to the browser.
app.get('/api/workflows/:id/scenes/:idx/parallax-clip', async (req, res) => {
  const { id } = req.params;
  const idx = Number(req.params.idx);
  if (!/^[a-f0-9-]+$/i.test(id) || !Number.isInteger(idx)) return res.status(400).end();
  const clipPath = path.resolve('data/workflows', id, `scene-${idx}-parallax.mp4`);
  if (!fs.existsSync(clipPath)) return res.status(404).end();
  res.sendFile(clipPath);
});

// Serve a cached depth map back to the browser (used by the WebGL preview
// in Phase 3 + the depth-paint UI in Phase 4).
app.get('/api/workflows/:id/scenes/:idx/depth-image', async (req, res) => {
  try {
    const { id } = req.params;
    const idx = Number(req.params.idx);
    if (!/^[a-f0-9-]+$/i.test(id) || !Number.isInteger(idx)) {
      return res.status(400).end();
    }
    const depthPath = path.resolve('data/workflows', id, `scene-${idx}-depth.png`);
    if (!fs.existsSync(depthPath)) return res.status(404).end();
    res.sendFile(depthPath);
  } catch (err) {
    res.status(500).end();
  }
});

app.post('/api/workflows/:id/animate-scene', async (req, res) => {
  try {
    const sceneIndex = Number(req.body?.sceneIndex);
    const w = await animateStoryScene(req.params.id, sceneIndex);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/start-prep', async (req, res) => {
  try {
    const w = await startStoryGeneration(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/retry', async (req, res) => {
  try {
    const w = await retryWorkflow(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/rerender', async (req, res) => {
  try {
    const w = await rerenderWorkflow(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/apply-sfx', async (req, res) => {
  try {
    const w = await applySoundEffects(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Polishing preview. Renders <id>-preview.mp4 with ALL polish effects
// (light overlays, vignettes, color tints, screen shake, frei0r, SFX,
// music + curve, grain, captions) baked in at 720p / libx264 ultrafast.
// Runs in the background; client polls workflow.progress for updates
// and fetches /api/workflows/:id/preview/url when done. This NEVER
// touches the production compile output -- the regular Compile button
// stays the minimal fast pipeline.
// In-memory lock per workflow id. Prevents the user from triggering a
// second preview run on top of an already-running one (which used to
// fight over the same workflow.progress field, making the bar appear
// to bounce). Released in `finally`.
const _activePreviewRuns = new Set();

app.post('/api/workflows/:id/preview', async (req, res) => {
  try {
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    if (_activePreviewRuns.has(w.id)) {
      return res.status(409).json({ error: 'preview already running for this workflow -- wait for it to finish' });
    }
    _activePreviewRuns.add(w.id);
    // sceneLimit (optional, integer >= 1) trims the preview to the
    // first N scenes -- handy for fast iteration while polishing.
    const sceneLimit = Number.isInteger(Number(req.body?.sceneLimit))
      ? Math.max(1, Number(req.body.sceneLimit))
      : null;
    // Fire in background; the workflow.progress field surfaces status.
    (async () => {
      try {
        await patchWorkflow(w.id, { progress: { label: 'Preview: starting…', percent: 0 } });
        const result = await renderPolishPreview(w.id, {
          sceneLimit,
          onProgress: async (label, percent) => {
            try {
              await patchWorkflow(w.id, {
                progress: { label, percent: Math.max(0, Math.min(100, Math.round(percent))) },
              });
            } catch {}
          },
        });
        await patchWorkflow(w.id, {
          previewPath: result.previewPath,
          previewRenderedAt: new Date().toISOString(),
          progress: { label: 'Preview ready', percent: 100 },
        });
        // Clear progress shortly after so the UI returns to idle.
        setTimeout(() => {
          patchWorkflow(w.id, { progress: null }).catch(() => {});
        }, 3000);
      } catch (err) {
        console.error(`[preview ${w.id}] failed: ${err.message}`);
        await patchWorkflow(w.id, {
          progress: { label: 'Preview failed: ' + err.message.slice(0, 200), percent: 0 },
        }).catch(() => {});
      } finally {
        _activePreviewRuns.delete(w.id);
      }
    })();
    res.json({ ok: true, message: 'preview started' });
  } catch (err) {
    _activePreviewRuns.delete(req.params.id);
    res.status(500).json({ error: err.message });
  }
});

// Promote the recorded preview to the workflow's canonical upload
// target. After this, the Upload stage (which reads workflow.outputUrl
// = derived from outputPath) shows the recorded mp4 instead of the
// minimal compile output. Reversible by triggering a fresh Compile.
app.post('/api/workflows/:id/preview/promote-to-output', async (req, res) => {
  try {
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    if (!w.previewPath || !fs.existsSync(w.previewPath)) {
      return res.status(404).json({ error: 'no preview to promote -- record one first' });
    }
    // Point outputPath at the recorded file. We deliberately don't
    // move/rename it -- the file stays where it is and the workflow
    // record gains a second pointer.
    await patchWorkflow(w.id, {
      outputPath: w.previewPath,
      renderedAt: new Date().toISOString(),
    });
    res.json({
      ok: true,
      outputUrl: `/output/${path.basename(w.previewPath)}?v=${Date.now()}`,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Resolve the preview mp4 URL (or 404 if not rendered yet).
app.get('/api/workflows/:id/preview/url', async (req, res) => {
  try {
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    if (!w.previewPath || !fs.existsSync(w.previewPath)) {
      return res.status(404).json({ error: 'no preview yet -- click Preview with effects first' });
    }
    res.json({
      url: `/output/${path.basename(w.previewPath)}?v=${encodeURIComponent(String(w.previewRenderedAt || ''))}`,
      renderedAt: w.previewRenderedAt || null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Live-recorded preview upload. Receives a WebM blob from the browser
// (MediaRecorder output of the polishing player + overlays), saves it
// to data/output/<id>-preview-recorded.webm, and exposes it via the
// /output/ static route. Distinct from the ffmpeg-rendered preview so
// the two paths never collide.
app.post('/api/workflows/:id/preview/record', previewUpload.single('file'), async (req, res) => {
  try {
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    if (!req.file) return res.status(400).json({ error: 'no file uploaded' });
    const outDir = path.dirname(w.outputPath || path.resolve('data/output', `${w.id}.mp4`));
    // Stash the original WebM with a temp name so we can ffmpeg-convert it
    // into an mp4 the rest of the pipeline (CapCut import, YouTube upload,
    // QuickTime double-click) is happy with. Convert with libx264
    // ultrafast + crf 24 -- faithful to the WebM source and quick enough
    // that the user barely notices the extra step.
    const tmpWebm = path.join(outDir, `${w.id}-preview-recorded.webm.tmp`);
    const outName = `${w.id}-preview-recorded.mp4`;
    const outPath = path.join(outDir, outName);
    await fsp.rename(req.file.path, tmpWebm).catch(async () => {
      await fsp.copyFile(req.file.path, tmpWebm);
      await fsp.rm(req.file.path, { force: true });
    });
    // "full" quality uses a slower preset + lower CRF for visibly
    // cleaner output (looks nearly identical to the source mp4).
    // "draft" stays on ultrafast for the snappy iteration loop.
    const isFull = req.body?.quality === 'full';
    const preset = isFull ? 'veryfast' : 'ultrafast';
    const crf = isFull ? '20' : '24';
    const audioBitrate = isFull ? '320k' : '160k';
    const { spawn } = await import('node:child_process');
    await new Promise((resolve, reject) => {
      const p = spawn('ffmpeg', [
        '-y',
        '-i', tmpWebm,
        '-c:v', 'libx264', '-preset', preset, '-crf', crf,
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', audioBitrate,
        '-movflags', '+faststart',
        outPath,
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      p.stderr.on('data', (d) => (stderr += d.toString()));
      p.on('error', reject);
      p.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg webm→mp4 ${code}: ${stderr.slice(-400)}`));
      });
    });
    // Drop the WebM scratch -- the mp4 is the canonical artefact.
    await fsp.rm(tmpWebm, { force: true }).catch(() => {});
    await patchWorkflow(w.id, {
      previewPath: outPath,
      previewRenderedAt: new Date().toISOString(),
    });
    res.json({
      ok: true,
      url: `/output/${outName}?v=${Date.now()}`,
      path: outPath,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Light-effect helpers (Polishing → + Add Light Effect).
// auto-detect scans the picked scene image for the brightest connected
// region; render-glow produces the PNG that the compile-time overlay
// uses, with mask + brightness + saturation + warmth + spill baked in.
app.post('/api/workflows/:id/light-effect/auto-detect', async (req, res) => {
  try {
    const { autoDetectBrightRegion } = await import('./src/light-effects.js');
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    const sceneIdx = Math.max(0, Math.min((w.storyScenes?.length || 1) - 1, Number(req.body?.sceneIdx) || 0));
    const dir = path.resolve('data/workflows', w.id);
    const imgPath = path.join(dir, `scene-${sceneIdx}.png`);
    if (!fs.existsSync(imgPath)) return res.status(404).json({ error: `scene-${sceneIdx}.png not on disk yet` });
    const result = await autoDetectBrightRegion(imgPath);
    res.json({ sceneIdx, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/light-effect/render-glow', async (req, res) => {
  try {
    const { renderGlowPass } = await import('./src/light-effects.js');
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    const body = req.body || {};
    const sceneIdx = Math.max(0, Math.min((w.storyScenes?.length || 1) - 1, Number(body.sceneIdx) || 0));
    const dir = path.resolve('data/workflows', w.id);
    const imgPath = path.join(dir, `scene-${sceneIdx}.png`);
    if (!fs.existsSync(imgPath)) return res.status(404).json({ error: `scene-${sceneIdx}.png not on disk yet` });
    const effectId = String(body.effectId || `lfx-${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, '');

    // If the client sent a base64 PNG mask (polygon mode), save it as a
    // sidecar file and pass its path to renderGlowPass. The grayscale
    // mask defines which pixels of the source get lit. We accept either
    // a raw base64 string or a `data:image/png;base64,...` data URL.
    let maskImagePath = '';
    if (body.maskPngBase64) {
      const raw = String(body.maskPngBase64).replace(/^data:image\/[a-z]+;base64,/, '');
      const maskFilename = `scene-${sceneIdx}-mask-${effectId}.png`;
      maskImagePath = path.join(dir, maskFilename);
      await fsp.writeFile(maskImagePath, Buffer.from(raw, 'base64'));
    }

    const glowFilename = `scene-${sceneIdx}-glow-${effectId}.png`;
    const outputPath = path.join(dir, glowFilename);
    const result = await renderGlowPass({
      imagePath: imgPath,
      outputPath,
      maskRect: body.maskRect || {},
      maskImagePath: maskImagePath || undefined,
      feather: Number(body.feather) || 24,
      brightness: Number(body.brightness) ?? 0.35,
      saturation: Number(body.saturation) ?? 1.25,
      warmth: Number(body.warmth) ?? 0,
      spill: Number(body.spill) ?? 0.3,
    });
    res.json({
      effectId,
      sceneIdx,
      glowFilename,
      glowUrl: `/api/workflows/${encodeURIComponent(w.id)}/glow/${encodeURIComponent(glowFilename)}`,
      maskImagePath: maskImagePath ? path.basename(maskImagePath) : '',
      maskMode: result.maskMode,
      sourceDims: result.sourceDims,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Color-tint pass — same brush/mask UX as light effects, but the
// masked region is hue-shifted (saturation boost optional) instead of
// brightened. Output PNG follows the same RGBA alpha-masked convention
// so compile can overlay it identically.
app.post('/api/workflows/:id/effect/render-tint', async (req, res) => {
  try {
    const { renderTintPass } = await import('./src/light-effects.js');
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    const body = req.body || {};
    const sceneIdx = Math.max(0, Math.min((w.storyScenes?.length || 1) - 1, Number(body.sceneIdx) || 0));
    const dir = path.resolve('data/workflows', w.id);
    const imgPath = path.join(dir, `scene-${sceneIdx}.png`);
    if (!fs.existsSync(imgPath)) return res.status(404).json({ error: `scene-${sceneIdx}.png not on disk yet` });
    const effectId = String(body.effectId || `tnt-${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, '');
    let maskImagePath = '';
    if (body.maskPngBase64) {
      const raw = String(body.maskPngBase64).replace(/^data:image\/[a-z]+;base64,/, '');
      const maskFilename = `scene-${sceneIdx}-mask-${effectId}.png`;
      maskImagePath = path.join(dir, maskFilename);
      await fsp.writeFile(maskImagePath, Buffer.from(raw, 'base64'));
    }
    const tintFilename = `scene-${sceneIdx}-tint-${effectId}.png`;
    const outputPath = path.join(dir, tintFilename);
    await renderTintPass({
      imagePath: imgPath,
      outputPath,
      maskRect: body.maskRect || {},
      maskImagePath: maskImagePath || undefined,
      feather: Number(body.feather) || 24,
      hue: Number(body.hue) ?? 0,
      satBoost: Number(body.satBoost) ?? 0.3,
    });
    res.json({
      effectId,
      sceneIdx,
      tintImagePath: tintFilename,
      tintUrl: `/api/workflows/${encodeURIComponent(w.id)}/glow/${encodeURIComponent(tintFilename)}`,
      maskImagePath: maskImagePath ? path.basename(maskImagePath) : '',
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Selective desaturate — masked region keeps colour, everything outside
// drains to greyscale at compile time. Same /glow route serves the PNG.
app.post('/api/workflows/:id/effect/render-desaturate', async (req, res) => {
  try {
    const { renderDesaturatePass } = await import('./src/light-effects.js');
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    const body = req.body || {};
    const sceneIdx = Math.max(0, Math.min((w.storyScenes?.length || 1) - 1, Number(body.sceneIdx) || 0));
    const dir = path.resolve('data/workflows', w.id);
    const imgPath = path.join(dir, `scene-${sceneIdx}.png`);
    if (!fs.existsSync(imgPath)) return res.status(404).json({ error: `scene-${sceneIdx}.png not on disk yet` });
    const effectId = String(body.effectId || `dsat-${Date.now().toString(36)}`).replace(/[^a-zA-Z0-9_-]/g, '');
    let maskImagePath = '';
    if (body.maskPngBase64) {
      const raw = String(body.maskPngBase64).replace(/^data:image\/[a-z]+;base64,/, '');
      const maskFilename = `scene-${sceneIdx}-mask-${effectId}.png`;
      maskImagePath = path.join(dir, maskFilename);
      await fsp.writeFile(maskImagePath, Buffer.from(raw, 'base64'));
    }
    const desatFilename = `scene-${sceneIdx}-desat-${effectId}.png`;
    const outputPath = path.join(dir, desatFilename);
    await renderDesaturatePass({
      imagePath: imgPath,
      outputPath,
      maskRect: body.maskRect || {},
      maskImagePath: maskImagePath || undefined,
      feather: Number(body.feather) || 24,
      amount: Number(body.amount) ?? 1.0,
    });
    res.json({
      effectId,
      sceneIdx,
      desatImagePath: desatFilename,
      desatUrl: `/api/workflows/${encodeURIComponent(w.id)}/glow/${encodeURIComponent(desatFilename)}`,
      maskImagePath: maskImagePath ? path.basename(maskImagePath) : '',
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// AI-suggested visual effects. Reads scene narration + per-scene
// durations, asks Gemini for a small batch of beat-keyed effects, and
// returns them as a JSON array. The CLIENT then merges these into the
// workflow's visualEffects via the normal PATCH route — so the same
// schema validation/clamping applies as if the user added each one by
// hand. We don't auto-persist here on purpose: the user can preview the
// list, drop any they don't like, then Save.
app.post('/api/workflows/:id/suggest-vfx', async (req, res) => {
  try {
    const { suggestVfxForWorkflow } = await import('./src/vfx-suggester.js');
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    const max = Math.max(1, Math.min(20, Number(req.body?.maxEffects) || 8));
    const effects = await suggestVfxForWorkflow(w, { maxEffects: max });
    res.json({ effects });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Clear the timeline. Wipes soundEffects, visualEffects, and the music
// volume curve from the workflow. Does NOT touch the workflow stage,
// scenes, or compiled video — re-compile is up to the user.
app.post('/api/workflows/:id/reset-timeline', async (req, res) => {
  try {
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    await patchWorkflow(w.id, {
      soundEffects: [],
      visualEffects: [],
      // Wipe BGM curve but keep the track path itself so the user
      // doesn't lose their music selection — only the volume envelope.
      backgroundMusic: w.backgroundMusic
        ? { ...w.backgroundMusic, curve: [] }
        : null,
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Reveal the compiled mp4 in Finder so the user can drag it into a
// real editor (CapCut, DaVinci Resolve, etc.) for polish work that's
// faster or richer than our pipeline supports. macOS only -- `open -R`
// selects the file in Finder. Falls back gracefully on other platforms.
app.post('/api/workflows/:id/reveal-mp4', async (req, res) => {
  try {
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    const target = w.outputPath || w.outputPathBase;
    if (!target) return res.status(400).json({ error: 'no compiled mp4 yet -- compile first' });
    if (!fs.existsSync(target)) return res.status(404).json({ error: `mp4 missing on disk: ${target}` });
    const { spawn } = await import('node:child_process');
    if (process.platform === 'darwin') {
      spawn('open', ['-R', target], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'linux') {
      // Linux: open the containing dir; -R-style selection isn't portable
      spawn('xdg-open', [path.dirname(target)], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'win32') {
      spawn('explorer', ['/select,', target], { detached: true, stdio: 'ignore' }).unref();
    } else {
      return res.status(501).json({ error: `reveal not supported on ${process.platform}` });
    }
    res.json({ ok: true, path: target });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Atmospherics: shared video-loop library (rain, snow, fog, etc.) ───
// Search Pexels videos for a given effect type (or arbitrary query),
// import the chosen result into the local library, list / serve the
// imported MP4 loops. Effect types tag each asset so the picker UI
// can filter to relevant loops.
app.get('/api/atmospherics', async (req, res) => {
  try {
    const { listAtmospherics } = await import('./src/atmospherics.js');
    const list = await listAtmospherics(req.query.effectType || null);
    res.json(list);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/atmospherics/search', async (req, res) => {
  try {
    const { searchAtmospherics } = await import('./src/atmospherics.js');
    const q = String(req.query.q || '').trim();
    if (!q) return res.json([]);
    const results = await searchAtmospherics(q, req.query.effectType || null);
    res.json(results);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/atmospherics/import', async (req, res) => {
  try {
    const { importFromPexels } = await import('./src/atmospherics.js');
    const body = req.body || {};
    if (!body.pexelsId || !body.downloadUrl) {
      return res.status(400).json({ error: 'pexelsId + downloadUrl required' });
    }
    const record = await importFromPexels(body);
    res.json(record);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/atmospherics/:id', async (req, res) => {
  try {
    const { deleteAtmospheric } = await import('./src/atmospherics.js');
    await deleteAtmospheric(req.params.id);
    res.status(204).end();
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Serve atmospheric mp4s directly so the modal preview + compile inputs
// can reference them via stable URLs.
app.get('/atmospherics/:filename', async (req, res) => {
  const { atmosphericFilePath } = await import('./src/atmospherics.js');
  const p = atmosphericFilePath(req.params.filename);
  if (!p || !fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

// Serve generated glow PNGs (kept under each workflow's dir alongside its
// other scene assets). Mirrors how /clips, /thumbs and /sfx are served.
app.get('/api/workflows/:id/glow/:filename', (req, res) => {
  const p = path.resolve('data/workflows', req.params.id, req.params.filename);
  if (!p.startsWith(path.resolve('data/workflows')) || !fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

// Interactive compile timeline — a self-contained editor page. Renders
// LIVE from current workflow state (not a cached file), so what you see
// here matches what would compile right now. Edits go through the
// existing PATCH /api/workflows/:id and POST /apply-sfx endpoints.
app.get('/api/workflows/:id/timeline', async (req, res) => {
  try {
    const { buildLiveTimelineLog, renderTimelineHtml } = await import('./src/timeline.js');
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).send('workflow not found');
    const workflowDir = path.resolve('data/workflows', w.id);
    const log = await buildLiveTimelineLog(w, { workflowDir });
    res.type('html').send(renderTimelineHtml(log));
  } catch (err) {
    res.status(500).send(`timeline render failed: ${err.message}`);
  }
});

app.get('/api/sfx', async (_req, res) => {
  res.json(await listSfx());
});

app.delete('/api/sfx/:id', async (req, res) => {
  await deleteSfx(req.params.id);
  res.json({ ok: true });
});

app.get('/api/sfx/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json([]);
    // Client passes maxDur (seconds). 0 / missing = no cap. We clamp the
    // ceiling to a sane upper bound so a typo can't trigger an unbounded
    // Freesound query.
    const maxDurationSec = Math.max(0, Math.min(600, Number(req.query.maxDur) || 30));
    const results = await searchFreesound(q, { maxDurationSec });
    res.json(results);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sfx/import-freesound', async (req, res) => {
  try {
    const fsId = req.body?.freesoundId;
    if (!fsId) return res.status(400).json({ error: 'freesoundId required' });
    const item = await importFromFreesound(fsId);
    res.json(item);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sfx/import-myinstants', async (req, res) => {
  try {
    const pageUrl = req.body?.pageUrl;
    if (!pageUrl || !pageUrl.startsWith('https://www.myinstants.com/')) {
      return res.status(400).json({ error: 'pageUrl must be a myinstants.com URL' });
    }
    const result = await importFromMyinstants(pageUrl);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sfx/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'file missing' });
    const name = req.body?.name || req.file.originalname;
    const item = await importLocal({ filePath: req.file.path, name });
    res.json(item);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/sfx/:filename', (req, res) => {
  const p = sfxFilePath(req.params.filename);
  if (!p || !fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

app.get('/api/profiles', async (_req, res) => {
  res.json(await listProfiles());
});

app.patch('/api/profiles/:id', async (req, res) => {
  try {
    const updated = await updateProfile(req.params.id, req.body || {});
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/profiles/:id', async (req, res) => {
  await deleteProfile(req.params.id);
  res.json({ ok: true });
});

// ── Analytics ─────────────────────────────────────────────────────────
// Per-profile (channel-wide) + per-workflow (single video).
// Requires the yt-analytics.readonly scope — disconnect & reconnect the
// channel in Settings if a 403 surfaces.

app.get('/api/profiles/:id/analytics', async (req, res) => {
  try {
    const days = Math.max(1, Math.min(730, parseInt(req.query.days || '28', 10)));
    const max = Math.max(1, Math.min(50, parseInt(req.query.topN || '10', 10)));
    const [summary, top] = await Promise.all([
      fetchChannelAnalytics(req.params.id, { days }),
      fetchTopVideos(req.params.id, { days, max }),
    ]);
    res.json({ summary, top });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Channel analytics + per-video stats + workflow-attribution join.
// Powers the standalone Analytics dashboard. Per-video calls run in
// parallel because YT Analytics has a generous quota (180k req/day).
// Concatenated narration audio for the bgm preview player.
// Builds (or returns the cached) data/workflows/<id>/_preview-narration.mp3
// by ffmpeg-concat'ing the per-scene mp3s. Rebuilt when narrationUpdatedAt
// bumps so edits to the script flow through.
app.get('/api/workflows/:id/narration-audio', async (req, res) => {
  try {
    const { spawn } = await import('node:child_process');
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).end();
    const scenes = w.storyScenes || [];
    if (!scenes.length) return res.status(400).json({ error: 'no scenes' });
    const dir = path.resolve('data/workflows', w.id);
    const outPath = path.join(dir, '_preview-narration.mp3');
    // Cache invalidation: bust when narrationUpdatedAt is newer.
    let needsRebuild = !fs.existsSync(outPath);
    if (!needsRebuild && w.narrationUpdatedAt) {
      const st = fs.statSync(outPath);
      if (new Date(w.narrationUpdatedAt).getTime() > st.mtimeMs) {
        needsRebuild = true;
      }
    }
    if (needsRebuild) {
      const listPath = path.join(dir, '_preview-narration-list.txt');
      const lines = [];
      for (let i = 0; i < scenes.length; i++) {
        const ap = path.join(dir, `scene-${i}.mp3`);
        if (fs.existsSync(ap)) {
          lines.push(`file '${ap.replace(/'/g, "'\\''")}'`);
        }
      }
      if (lines.length === 0) {
        return res.status(400).json({ error: 'no narration audio on disk' });
      }
      fs.writeFileSync(listPath, lines.join('\n') + '\n');
      await new Promise((resolve, reject) => {
        const p = spawn('ffmpeg', [
          '-y',
          '-f', 'concat',
          '-safe', '0',
          '-i', listPath,
          '-c:a', 'libmp3lame',
          '-b:a', '160k',
          '-ar', '48000',
          '-ac', '2',
          outPath,
        ]);
        let err = '';
        p.stderr.on('data', (d) => (err += d.toString()));
        p.on('error', reject);
        p.on('close', (code) =>
          code === 0
            ? resolve()
            : reject(new Error(`ffmpeg ${code}: ${err.slice(-200)}`))
        );
      });
      fs.rmSync(listPath, { force: true });
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-cache');
    fs.createReadStream(outPath).pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Background-music library — sits in data/music/ as plain audio files.
const MUSIC_DIR = path.resolve('data/music');

app.get('/api/music', (_req, res) => {
  try {
    fs.mkdirSync(MUSIC_DIR, { recursive: true });
    const files = fs
      .readdirSync(MUSIC_DIR)
      .filter((f) => /\.(mp3|m4a|wav|ogg|aac|flac)$/i.test(f))
      .map((name) => {
        const full = path.join(MUSIC_DIR, name);
        const st = fs.statSync(full);
        return {
          name,
          path: full,
          sizeKb: Math.round(st.size / 1024),
          url: `/music/${encodeURIComponent(name)}`,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    res.json(files);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/music/:name', (req, res) => {
  const safe = path.basename(req.params.name);
  const p = path.join(MUSIC_DIR, safe);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

// Upload a music file via multipart form. Single file per request.
app.post('/api/music/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'no file' });
    const src = req.file.path;
    const origName = req.file.originalname || 'track.mp3';
    const ext = (path.extname(origName) || '.mp3').toLowerCase();
    fs.mkdirSync(MUSIC_DIR, { recursive: true });
    // Make filename collision-safe by appending a hash if it exists.
    let safeName = origName.replace(/[/\\]/g, '_');
    let dest = path.join(MUSIC_DIR, safeName);
    if (fs.existsSync(dest)) {
      const stem = path.basename(safeName, ext);
      safeName = `${stem}-${shortHash(src + Date.now())}${ext}`;
      dest = path.join(MUSIC_DIR, safeName);
    }
    fs.copyFileSync(src, dest);
    fs.rmSync(src, { force: true });
    res.json({
      name: safeName,
      path: dest,
      url: `/music/${encodeURIComponent(safeName)}`,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/music/:name', (req, res) => {
  const safe = path.basename(req.params.name);
  const p = path.join(MUSIC_DIR, safe);
  if (fs.existsSync(p)) fs.rmSync(p);
  res.json({ ok: true });
});

app.get('/api/profiles/:id/dashboard', async (req, res) => {
  try {
    const profileId = req.params.id;
    const days = Math.max(1, Math.min(730, parseInt(req.query.days || '28', 10)));
    const [channel, top, allWorkflows] = await Promise.all([
      fetchChannelAnalytics(profileId, { days }),
      fetchTopVideos(profileId, { days, max: 50 }),
      listWorkflows(),
    ]);
    // Pull video titles for everything in the analytics response so we
    // can both display them and fall back to title-based matching when
    // stored workflow.youtube.videoId is stale (which happens whenever
    // the user re-uploads — YT mints a new videoId each time).
    const videoIds = top.map((r) => r.videoId);
    const metaMap = await fetchVideoMetadataBatch(profileId, videoIds).catch(
      () => new Map()
    );
    // Two indexes: exact videoId match (preferred) + normalised-title match.
    const byVideoId = new Map();
    const byTitle = new Map();
    const normTitle = (s) =>
      String(s || '')
        .toLowerCase()
        .replace(/#\w+/g, '')
        .replace(/[^\w\s]/g, '')
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 6)
        .join(' ');
    for (const w of allWorkflows) {
      const vid = w?.youtube?.videoId;
      if (vid) byVideoId.set(vid, w);
      const title = w?.metadata?.title || w?.storyContext?.title || '';
      const key = normTitle(title);
      if (key && !byTitle.has(key)) byTitle.set(key, w);
    }
    const videos = top.map((row) => {
      const m = metaMap.get(row.videoId) || {};
      let w = byVideoId.get(row.videoId);
      let matchedBy = w ? 'videoId' : null;
      if (!w && m.title) {
        const tw = byTitle.get(normTitle(m.title));
        if (tw) {
          w = tw;
          matchedBy = 'title';
        }
      }
      // Theme inference: prefer the actual YT title (which is what the
      // audience saw), fall back to the workflow's stored title.
      const themeFromTitle = inferTheme(m.title || w?.metadata?.title || '');
      row = {
        ...row,
        ytTitle: m.title || null,
        publishedAt: m.publishedAt || null,
        thumbnail: m.thumbnail || null,
        themeFromTitle,
        matchedBy,
      };
      let attribution = null;
      if (w) {
        const scenes = w.storyScenes || [];
        const moodCounts = {};
        for (const s of scenes) {
          const m = (s.mood || 'neutral').toLowerCase();
          moodCounts[m] = (moodCounts[m] || 0) + 1;
        }
        // Infer story shape from the prompt / structure: explainers tend
        // to start with "In ..." / "There is ..." and have neutral-heavy
        // mood distributions; narratives have a clearer arc.
        const promptStart = (w.prompt || '').slice(0, 80).toLowerCase();
        const totalScenes = scenes.length || 1;
        const moodVariety = Object.keys(moodCounts).length;
        const isExplainer =
          moodVariety <= 3 &&
          (promptStart.includes('there is') ||
            promptStart.includes('in japan') ||
            promptStart.includes('in every') ||
            promptStart.includes('the ') ||
            (moodCounts.neutral || 0) / totalScenes > 0.4);
        attribution = {
          workflowId: w.id,
          title: (w.metadata?.title || '').slice(0, 100),
          uploadedAt: w.youtube?.uploadedAt || null,
          voice: w.voiceSettings?.voice || null,
          baseSpeed: w.voiceSettings?.speed || null,
          sceneCount: scenes.length,
          totalDurationSec: scenes.reduce(
            (sum, s) => sum + (Number(s.durationSec) || 5),
            0
          ),
          moodDistribution: moodCounts,
          moodVariety,
          dominantMood:
            Object.entries(moodCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ||
            'neutral',
          inferredShape: isExplainer ? 'explainer' : 'narrative',
          // Rough theme tag from title keywords.
          inferredTheme: inferTheme(w.metadata?.title || w.prompt || ''),
        };
      }
      return { ...row, attribution };
    });
    res.json({
      profileId,
      period: { days, ...channel.period },
      channel,
      videos,
      totals: {
        publishedVideos: top.length,
        attributedVideos: videos.filter((v) => v.attribution).length,
        workflowsTotal: allWorkflows.length,
        workflowsUploaded: [...byVideoId.keys()].length,
        workflowsNotUploaded: allWorkflows.length - byVideoId.size,
      },
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

function inferTheme(text) {
  const t = String(text || '').toLowerCase();
  if (/\b(thor|odin|loki|ragnarok|sigurd|fenrir|valhall|norse|sleipnir|mjolnir|jormungand|fafnir|baldr|sif)\b/.test(t)) return 'norse';
  if (/\b(zeus|athena|hercules|achilles|trojan|odyssey|sphinx|medusa|olympus|pandora|hades|persephone|atlas)\b/.test(t)) return 'greek';
  if (/\b(krishna|hanuman|shiva|vishnu|durga|ganesha|ravana|sita|rama|naga|mahabharat|karna|arjuna|brahma|asura)\b/.test(t)) return 'hindu';
  if (/\b(buddha|nirvana|samsara|bodhi|dharma)\b/.test(t)) return 'buddhist';
  if (/\b(monkey king|wukong|chang.?e|nuwa|cowherd|weaver|qixi|chinese|tang dynasty|jade emperor)\b/.test(t)) return 'chinese';
  if (/\b(kitsune|yokai|momotaro|samurai|ronin|kaguya|urashima|shinto|tengu|yuki-onna|japan)\b/.test(t)) return 'japanese';
  if (/\b(joan of arc|french|saint|knight templar|king arthur|excalibur|crusad)\b/.test(t)) return 'european-history';
  if (/\b(anubis|osiris|pharaoh|pyramid|cleopatra|isis|horus|sphinx|nile)\b/.test(t)) return 'egyptian';
  if (/\b(genghis|mongol|tomb|silk road|khan)\b/.test(t)) return 'mongolian-history';
  if (/\b(zero|aryabhat|fibonacci|sanskrit|nalanda|chess|hampi|akbar|taj mahal)\b/.test(t)) return 'india-history';
  if (/\b(c[uú] chulainn|banshee|leprechaun|fairy|celtic|gael|irish)\b/.test(t)) return 'celtic';
  if (/\b(sandman|ole luk|krampus|wendigo|grim reaper|baba yaga|vasilisa|dullahan|slavic|sleepy hollow|jersey devil)\b/.test(t)) return 'folklore';
  return 'other';
}

app.get('/api/workflows/:id/analytics', async (req, res) => {
  try {
    const w = await getWorkflow(req.params.id);
    if (!w) return res.status(404).json({ error: 'workflow not found' });
    if (!w.profileId) {
      return res.status(400).json({ error: 'workflow has no profile' });
    }
    const videoId = w.youtube?.videoId;
    if (!videoId) {
      return res.status(400).json({ error: 'workflow has not been uploaded yet' });
    }
    const days = Math.max(1, Math.min(1825, parseInt(req.query.days || '90', 10)));
    const data = await fetchVideoAnalytics(w.profileId, videoId, { days });
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/auth/google', (_req, res) => {
  try {
    res.redirect(getAuthUrl());
  } catch (err) {
    res.status(500).send(`<pre>${err.message}</pre><a href="/">Back</a>`);
  }
});

app.get('/auth/google/callback', async (req, res) => {
  try {
    if (req.query.error) throw new Error(String(req.query.error));
    const { profile, isNew } = await exchangeCodeAsProfile(String(req.query.code));
    res.redirect(`/?connected=${encodeURIComponent(profile.channelTitle)}&new=${isNew ? 1 : 0}`);
  } catch (err) {
    res.status(500).send(`<pre>OAuth failed: ${err.message}</pre><a href="/">Back</a>`);
  }
});

app.get('/thumbs/:id/:name', (req, res) => {
  const { id, name } = req.params;
  if (!/^[a-f0-9-]+$/i.test(id) || !/^thumb-\d+\.jpg$/.test(name)) {
    return res.status(400).end();
  }
  const p = path.resolve('data/workflows', id, name);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

app.get('/output/:name', (req, res) => {
  // Allow hex IDs PLUS suffix tags like "-preview-recorded", "-preview-s1".
  // Must end in .mp4 and contain only safe path chars (no slashes/dots/spaces).
  if (!/^[a-zA-Z0-9_-]+\.mp4$/.test(req.params.name)) return res.status(400).end();
  const p = path.resolve('data/output', req.params.name);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

app.get('/clips/:id/:name', (req, res) => {
  const { id, name } = req.params;
  if (!/^[a-f0-9-]+$/i.test(id) || !/^clip-\d+\.mp4$/.test(name)) {
    return res.status(400).end();
  }
  const p = path.resolve('data/workflows', id, name);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

// Canonical per-scene image (scene-N.png) — used when a scene has been
// re-rolled but no clip has been rendered yet.
app.get('/api/workflows/:id/scene-image/:scene', (req, res) => {
  const { id, scene } = req.params;
  if (!/^[a-f0-9-]+$/i.test(id) || !/^\d+$/.test(scene)) {
    return res.status(400).end();
  }
  const p = path.resolve('data/workflows', id, `scene-${scene}.png`);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(p);
});

// Per-scene image-variant PNGs (for the variant picker on the ImagesStage).
app.get('/api/workflows/:id/scene-variant/:scene/:variant', (req, res) => {
  const { id, scene, variant } = req.params;
  if (!/^[a-f0-9-]+$/i.test(id) || !/^\d+$/.test(scene) || !/^\d+$/.test(variant)) {
    return res.status(400).end();
  }
  const p = path.resolve('data/workflows', id, `scene-${scene}-variant-${variant}.png`);
  if (!fs.existsSync(p)) return res.status(404).end();
  // The client appends ?v=<seed> as the cache buster. New variant
  // generations produce fresh seeds, which invalidate by URL. Keep the
  // HTTP-level cache short so the no-cache-buster fallback path still
  // refreshes within a minute rather than 5.
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.sendFile(p);
});

// Per-scene narration audio for the NarrationStage's "▶ Play audio" buttons.
app.get('/api/workflows/:id/scene-audio/:index', (req, res) => {
  const { id, index } = req.params;
  if (!/^[a-f0-9-]+$/i.test(id) || !/^\d+$/.test(index)) {
    return res.status(400).end();
  }
  const p = path.resolve('data/workflows', id, `scene-${index}.mp3`);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.setHeader('Content-Type', 'audio/mpeg');
  res.sendFile(p);
});

function toClient(w) {
  const metadata = effectiveMetadata(w);
  return {
    id: w.id,
    createdAt: w.createdAt,
    status: w.status,
    error: w.error,
    progress: w.progress || null,
    clips: (w.clips || []).map((c) => {
      // Cache-bust the static file URLs using a hash of source URL +
      // imagesUpdatedAt. For story scenes the underlying file path is
      // stable (scene-N.png / clip-N.mp4) so we need a separate signal
      // to invalidate the browser cache after a re-roll. Workflow-level
      // imagesUpdatedAt does the job — bumps every time any scene is
      // regenerated, forcing all thumbs to refetch.
      const v = shortHash(c.url + '|' + (w.imagesUpdatedAt || ''));
      return {
        index: c.index,
        type: c.type || 'reddit',
        url: c.url,
        title: c.title,
        subreddit: c.subreddit,
        author: c.author,
        caption: c.caption,
        duration: c.duration,
        score: c.score,
        thumbUrl: `/thumbs/${w.id}/thumb-${c.index}.jpg?v=${v}`,
        videoUrl: `/clips/${w.id}/clip-${c.index}.mp4?v=${v}`,
      };
    }),
    outputUrl: w.outputPath
      ? `/output/${path.basename(w.outputPath)}?v=${shortHash(w.renderedAt || '')}`
      : null,
    youtube: w.youtube || null,
    metadata,
    profileId: w.profileId || null,
    prompt: w.prompt || '',
    rankingTopic: w.rankingTopic || '',
    sourceMode: w.sourceMode || 'auto',
    videoMode: w.videoMode || 'short',
    storyContext: w.storyContext || null,
    // Pass scenes through verbatim — includes imageBuiltFromPrompt + cast +
    // setting + composedPrompt for the wizard. Also flag `narrated` per
    // scene based on whether scene-N.mp3 exists on disk; the Narration
    // UI uses this for the ✓ indicator + per-scene re-narrate button.
    storyScenes: (w.storyScenes || []).map((s, i) => {
      const audioPath = path.join('data', 'workflows', w.id, `scene-${i}.mp3`);
      let narrated = false;
      try {
        narrated = fs.statSync(audioPath).size > 0;
      } catch {}
      return { ...s, narrated };
    }),
    voiceSettings: w.voiceSettings || { voice: null, speed: null },
    thumbnailSceneIdx:
      typeof w.thumbnailSceneIdx === 'number' ? w.thumbnailSceneIdx : null,
    soundEffects: w.soundEffects || [],
    soundEffectsApplied: !!w.soundEffectsApplied,
    skipUpgradeToFull: !!w.skipUpgradeToFull,
    backgroundMusic: w.backgroundMusic || null,
    bgmUpdatedAt: w.bgmUpdatedAt || null,
    // Stage timestamps for the wizard's "stale" indicators.
    imagesUpdatedAt: w.imagesUpdatedAt || null,
    narrationUpdatedAt: w.narrationUpdatedAt || null,
    compiledAt: w.compiledAt || null,
    // storyScenes already has imageBuiltFromPrompt per-scene; the client
    // compares it to scene.composedPrompt to detect stale images.
    candidates: (w.candidates || []).map((c) => ({
      type: c.type,
      url: c.url,
      title: c.title,
      score: c.score,
      duration: c.duration,
      subreddit: c.subreddit,
      author: c.author,
      previewUrl: c.previewUrl,
    })),
  };
}

// --- Frontend ----------------------------------------------------------

if (isProd) {
  const dist = path.resolve('web/dist');
  app.use(express.static(dist));
  app.get(/^(?!\/api|\/auth|\/thumbs|\/output|\/clips|\/sfx).*/, (_req, res) => {
    res.sendFile(path.join(dist, 'index.html'));
  });
} else {
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({
    root: path.resolve('web'),
    server: { middlewareMode: true },
    appType: 'spa',
  });
  app.use(vite.middlewares);
}

const PORT = process.env.PORT || 3100;
app.listen(PORT, () => {
  console.log(`feelgood-shorts (${isProd ? 'prod' : 'dev'}) on http://localhost:${PORT}`);
  // Auto-spawn the CosyVoice 2 child server when TTS_PROVIDER=cosyvoice.
  // No-op otherwise.
  startCosyVoiceManager();
  // One-time seed of premade voice clips (downloads from LibriVox on
  // first boot, ~10MB total). Async, never blocks the listener.
  seedPremadeVoices().catch((err) =>
    console.warn(`[voice-library] seed failed: ${err.message}`)
  );
});

// Graceful shutdown: kill the CosyVoice child too so we don't leak procs.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`[server] caught ${sig}, stopping cosyvoice…`);
    stopCosyVoiceManager();
    process.exit(0);
  });
}
