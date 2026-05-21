/**
 * Voice library for CosyVoice 2.
 *
 * CosyVoice clones a voice from a short reference audio clip — so "voices"
 * in our world are entries pointing at WAV files on disk plus an optional
 * transcript of what's spoken in the clip (only used for plain zero-shot;
 * the instruction-mode path that drives mood inflection doesn't need it).
 *
 * Seeding strategy: instead of cloning Edge-TTS (which would just give us
 * back the same voices we already have), we pull a handful of curated
 * LibriVox solo recordings — real human narrators, public domain, in
 * exactly the documentary-history register the channels we're modelling
 * on (Bedtime Stories, Voices of the Past, The Histocrat) actually use.
 *
 * Each premade entry is described by an mp3 URL on archive.org plus a
 * start offset + duration. On first boot we download each, extract a
 * clean 15s segment that skips the LibriVox intro, and save as 16 kHz
 * mono WAV in data/voices/.
 *
 * Persisted in data/tts-config.json:
 *   { activeVoiceId, customVoices: [{ id, label, path, refText, ... }] }
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const VOICES_DIR = path.resolve('data/voices');
const CONFIG_PATH = path.resolve('data/tts-config.json');

/**
 * Curated LibriVox solo readings that match the reference-channel vibe.
 *
 * For each entry:
 *   url        — direct archive.org mp3 URL
 *   startSec   — offset into the file where clean narration begins.
 *                LibriVox files start with a ~30s "this is a LibriVox
 *                recording…" intro + chapter title; we skip ~75s in to
 *                land safely inside the body of the text.
 *   durationSec — length of the extracted reference. 12-15s is the
 *                sweet spot for CosyVoice 2 zero-shot.
 */
const PREMADE = [
  {
    id: 'david-clarke-gb',
    label: '🇬🇧 David Clarke — deep British narrator',
    description:
      'Audiobook reader. Low, measured, atmospheric. Bedtime-Stories tier — strong for mystery + history.',
    source:
      'LibriVox · The Adventures of Sherlock Holmes by Arthur Conan Doyle, read by David Clarke (CC0 public domain).',
    url: 'https://archive.org/download/adventuressherlockholmes_v4_1501_librivox/adventuresofsherlockholmes_02_doyle.mp3',
    startSec: 75,
    durationSec: 15,
    refText: '',
  },
  {
    id: 'adrian-praetzellis-gb',
    label: '🇬🇧 Adrian Praetzellis — dry, measured British',
    description:
      'Slightly wry, slightly hushed. Pacing close to The Histocrat. Great for explainer-style history.',
    source:
      'LibriVox · The History of Mr. Polly by H.G. Wells, read by Adrian Praetzellis (CC0 public domain).',
    url: 'https://archive.org/download/historymrpolly_ap_librivox/historyofmrpolly_02_wells.mp3',
    startSec: 75,
    durationSec: 15,
    refText: '',
  },
  {
    id: 'phil-chenevert-us',
    label: '🇺🇸 Phil Chenevert — warm mature American',
    description:
      'Older American narrator. Warm, well-paced, audiobook-professional quality. Voices-of-the-Past adjacent.',
    source:
      'LibriVox · Planet of Dread by Murray Leinster, read by Phil Chenevert (CC0 public domain).',
    url: 'https://archive.org/download/planetofdread_pc_librivox/planetofdread_2_leinster.mp3',
    startSec: 75,
    durationSec: 15,
    refText: '',
  },
  {
    id: 'mark-smith-us',
    label: '🇺🇸 Mark F. Smith — classic American narrator',
    description:
      'Crisp, measured, slightly old-school. The "classic audiobook voice." Strong for explainer-style content.',
    source:
      'LibriVox · The Time Machine by H.G. Wells, read by Mark F. Smith (CC0 public domain).',
    url: 'https://archive.org/download/time_machine_ms_librivox/timemachine_02_wells.mp3',
    startSec: 75,
    durationSec: 15,
    refText: '',
  },
  {
    id: 'bob-neufeld-us',
    label: '🇺🇸 Bob Neufeld — rich baritone, intimate',
    description:
      'Deep, hushed delivery. The Lazy-Masquerade close-the-lights vibe. Perfect for ghost stories and unsolved mysteries.',
    source:
      'LibriVox · The Strange Case of Dr. Jekyll and Mr. Hyde by R.L. Stevenson, read by Bob Neufeld (CC0 public domain).',
    url: 'https://archive.org/download/jekyll_hyde_1111_librivox/thestrangecaseofdrjekyllandmrhyde_02_stevenson.mp3',
    startSec: 75,
    durationSec: 15,
    refText: '',
  },
  {
    id: 'karen-savage-gb',
    label: '🇬🇧 Karen Savage — clear British female',
    description:
      'Bright, articulate British female narrator. Mixes well with romantic / folktale content. Provides female-narrator variety.',
    source:
      'LibriVox · Persuasion by Jane Austen, read by Karen Savage (CC0 public domain).',
    url: 'https://archive.org/download/persuasion_0905_librivox/persuasion_02_austen.mp3',
    startSec: 75,
    durationSec: 15,
    refText: '',
  },
  {
    id: 'elizabeth-klett',
    label: '🌐 Elizabeth Klett — dramatic theatre-trained',
    description:
      'Trained actor. Strong dramatic delivery, great for haunting / atmospheric mystery content. Theatre-school enunciation.',
    source:
      'LibriVox · The Turn of the Screw by Henry James, read by Elizabeth Klett (CC0 public domain).',
    url: 'https://archive.org/download/turnofthescrew_etk_librivox/turnofthescrew_02_james.mp3',
    startSec: 75,
    durationSec: 15,
    refText: '',
  },
];

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    let stderr = '';
    p.stderr.on('data', (d) => (stderr += d.toString()));
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${cmd} ${code}: ${stderr.slice(-300)}`))
    );
  });
}

async function readConfig() {
  try {
    const raw = await fs.readFile(CONFIG_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return { activeVoiceId: null, customVoices: [] };
  }
}

async function writeConfig(cfg) {
  await fs.mkdir(path.dirname(CONFIG_PATH), { recursive: true });
  await fs.writeFile(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

/**
 * Download the source mp3 (curl, with timeout + redirect-follow), then
 * extract a clean 15s segment at 16 kHz mono PCM. Idempotent — does
 * nothing if the wav already exists. Returns the wav path on success,
 * throws on failure (caller decides whether to skip or surface).
 */
async function ensurePremadeClip(voice) {
  const wavPath = path.join(VOICES_DIR, `${voice.id}.wav`);
  try {
    await fs.access(wavPath);
    return wavPath; // already there
  } catch {}

  await fs.mkdir(VOICES_DIR, { recursive: true });
  const mp3Path = path.join(VOICES_DIR, `${voice.id}.tmp.mp3`);
  console.log(
    `[voice-library] downloading ${voice.id} from ${voice.url}…`
  );
  // curl with -L to follow redirects, -f to fail on HTTP errors, -sS to
  // be quiet on success but show errors. 120s timeout is enough for any
  // single archive.org chapter mp3.
  await run('curl', [
    '-fL',
    '-sS',
    '--max-time', '120',
    '-o', mp3Path,
    voice.url,
  ]);

  console.log(
    `[voice-library] extracting ${voice.durationSec}s @ ${voice.startSec}s from ${voice.id}…`
  );
  await run('ffmpeg', [
    '-y',
    '-ss', String(voice.startSec),
    '-i', mp3Path,
    '-t', String(voice.durationSec),
    '-ar', '16000',
    '-ac', '1',
    '-c:a', 'pcm_s16le',
    wavPath,
  ]);
  await fs.rm(mp3Path, { force: true }).catch(() => {});
  return wavPath;
}

/**
 * One-time seed: ensure every premade voice has a clip in data/voices/.
 * Runs in the background after server startup (doesn't block boot).
 * Idempotent — a successful download is never repeated.
 *
 * If seeding fails (no network, archive.org down, URL moved), the voice
 * simply doesn't appear as `installed: true`. The user can upload their
 * own clip via the Settings UI instead.
 */
export async function seedPremadeVoices() {
  await fs.mkdir(VOICES_DIR, { recursive: true });
  for (const v of PREMADE) {
    try {
      await ensurePremadeClip(v);
    } catch (err) {
      console.warn(
        `[voice-library] failed to seed ${v.id}: ${err.message.slice(0, 200)}`
      );
    }
  }
  // Default selection: first premade voice that's actually on disk.
  const cfg = await readConfig();
  if (!cfg.activeVoiceId) {
    for (const v of PREMADE) {
      const wavPath = path.join(VOICES_DIR, `${v.id}.wav`);
      if (fsSync.existsSync(wavPath)) {
        cfg.activeVoiceId = v.id;
        await writeConfig(cfg);
        console.log(`[voice-library] default voice set to ${v.id}`);
        break;
      }
    }
  }
}

/**
 * Return the full library: premade + user custom voices. Each entry
 * carries a `url` field the UI can play in an <audio> tag for preview.
 */
export async function listVoices() {
  const cfg = await readConfig();
  const items = [];

  for (const v of PREMADE) {
    const wavPath = path.join(VOICES_DIR, `${v.id}.wav`);
    const exists = fsSync.existsSync(wavPath);
    items.push({
      id: v.id,
      label: v.label,
      description: v.description,
      source: v.source,
      premade: true,
      path: wavPath,
      refText: v.refText,
      installed: exists,
      url: exists ? `/voices/${v.id}.wav` : null,
    });
  }
  for (const v of cfg.customVoices || []) {
    items.push({
      id: v.id,
      label: v.label,
      description: v.description || 'Uploaded clip',
      source: 'User upload',
      premade: false,
      path: v.path,
      refText: v.refText || '',
      installed: fsSync.existsSync(v.path),
      url: `/voices/${path.basename(v.path)}`,
    });
  }
  return { activeVoiceId: cfg.activeVoiceId, voices: items };
}

/**
 * Resolve the active voice's reference clip + transcript. Used by the
 * TTS provider on every synthesis call. Falls back to env vars if no
 * voice is configured (backwards-compatible with the bootstrap install).
 */
export async function getActiveVoice() {
  const cfg = await readConfig();
  const id = cfg.activeVoiceId;
  if (id) {
    const { voices } = await listVoices();
    const v = voices.find((x) => x.id === id);
    if (v && v.installed) return { path: v.path, refText: v.refText };
  }
  // Legacy fallback: env vars (the path the bootstrap install used).
  const envPath = process.env.COSYVOICE_REF_WAV;
  if (envPath && fsSync.existsSync(envPath)) {
    return { path: envPath, refText: process.env.COSYVOICE_REF_TEXT || '' };
  }
  return null;
}

/**
 * Switch the active voice. Pass a voice id from listVoices().
 */
export async function selectVoice(id) {
  const { voices } = await listVoices();
  const v = voices.find((x) => x.id === id);
  if (!v) throw new Error(`No such voice: ${id}`);
  if (!v.installed) throw new Error(`Voice clip missing on disk: ${v.path}`);
  const cfg = await readConfig();
  cfg.activeVoiceId = id;
  await writeConfig(cfg);
  return { activeVoiceId: id };
}

/**
 * Register a user-uploaded voice clip. The clip should already have been
 * saved to data/voices/<filename>.wav by the multer handler.
 */
export async function addCustomVoice({
  id,
  label,
  description,
  path: wavPath,
  refText,
}) {
  const cfg = await readConfig();
  cfg.customVoices = cfg.customVoices || [];
  cfg.customVoices = cfg.customVoices.filter((v) => v.id !== id);
  cfg.customVoices.push({
    id,
    label,
    description,
    path: wavPath,
    refText: refText || '',
  });
  await writeConfig(cfg);
  return { id };
}

/**
 * Remove a custom voice (premade voices cannot be deleted — they re-seed
 * on next boot if you wipe them off disk).
 */
export async function removeCustomVoice(id) {
  const cfg = await readConfig();
  const target = (cfg.customVoices || []).find((v) => v.id === id);
  if (!target) throw new Error(`No custom voice: ${id}`);
  cfg.customVoices = cfg.customVoices.filter((v) => v.id !== id);
  if (cfg.activeVoiceId === id) {
    // Roll back to the first installed premade voice.
    const { voices } = await listVoices();
    cfg.activeVoiceId = voices.find((v) => v.premade && v.installed)?.id || null;
  }
  await writeConfig(cfg);
  try {
    await fs.rm(target.path, { force: true });
  } catch {}
  return { ok: true };
}

export const PREMADE_VOICE_IDS = PREMADE.map((v) => v.id);
export const VOICES_DIR_PATH = VOICES_DIR;
