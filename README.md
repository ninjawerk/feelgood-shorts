# feelgood-shorts

A fully-local pipeline for generating illustrated, narrated YouTube Shorts from
nothing but a story prompt. Tells mythology, legends, and folktales as 45-second
to 2-minute vertical videos with painted illustrations, mood-driven narration,
depth-aware camera motion, and word-by-word captions.

Everything runs on your laptop. No render farm, no third-party services
required for the core pipeline. Cloud APIs (Gemini, Claude CLI, YouTube)
are used only at well-defined seams.

---

## What you get

For each story:

- **A Claude/Gemini-generated script** of 10 scenes by default (`STORY_SCENE_COUNT`) — hook, arc, payoff, moral.
  Each scene has its own narration, image-prompt action, and mood tag
  (sad, awe, tense, excited, triumphant, hopeful, …).
- **A consistent cast** — characters carry the same description across every
  scene they appear in, so faces and costumes don't drift between frames.
- **Illustrations** — 5–10 SDXL variants per scene generated through
  [Draw Things](https://drawthings.ai), quick-preview quality for picking,
  then full-quality regen at compile time using the same seed.
- **Narration** with mood-aware pacing — sad scenes slow down, excited ones
  pick up, the final beat lands with extra weight. Seven engines are wired in
  behind one `TTS_PROVIDER` switch: ElevenLabs, Fish Audio, CosyVoice, Edge-TTS,
  Kokoro, Piper and macOS `say`. With ElevenLabs the scene's mood tag also sets
  the voice settings (stability, similarity, style).
- **Depth-aware parallax** that adapts to the scene's mood — gentle drift for
  tender scenes, slow push-in for tense ones, pull-out reveals for triumphs.
- **Whisper-aligned word-by-word captions** matched against the original
  script (so "Joan kneels" stays "Joan kneels", not "Joan Neils").
- **A YouTube upload flow** with custom thumbnail picker.

---

## Pipeline (top to bottom)

```
prompt
  └─→ script-provider.js → Claude/Gemini → JSON script
        ├─ cast (named characters, canonical descriptions)
        ├─ settings (named locations)
        └─ scenes [ { narration, imagePrompt, mood, cast refs, setting ref } ]

      ↓ for each scene
      ↓
  prompt-builder.js → composedPrompt
      style + (action:1.3) + cast + setting + quality

      ↓
  Draw Things (SDXL) → N preview variants per scene
      ↓ user picks one in the Images tab
  Draw Things (SDXL, full quality) → scene-N.png
      ↓
  TTS: ElevenLabs / Fish Audio / CosyVoice / Edge-TTS / Kokoro / Piper (mood-aware) → scene-N.mp3
      ↓
  depth_parallax.py (MiDaS + OpenCV warp, mood-driven motion) → clip-N.mp4
      ↓ for each clip in parallel (CLIP_RENDER_CONCURRENCY)
      ↓
  ffmpeg concat + Whisper alignment + drawtext captions → output.mp4
      ↓
  YouTube API upload + custom thumbnail → published
```

---

## Wizard stages (web UI)

`http://localhost:3100`

1. **Script** — prompt Claude, edit cast / settings / per-scene action +
   narration + mood.
2. **Images** — Claude varies each scene's prompt into N quick-preview
   variants per scene. Click to pick. Sticky scene catalog on the left for
   fast navigation. Inline editor for prompts, cast descriptions, and
   setting descriptions — edits propagate to every scene that references
   the same character / location.
3. **Review** — horizontal carousel of full-quality images. One-click
   "Upgrade all picks to full quality" regenerates picked variants using
   the same seed (so composition matches the preview but with refinement
   + hand inpaint + upscale on top). Per-scene re-roll.
4. **Narration** — voice settings, per-scene re-narrate, audio playback.
5. **Compile** — `🎞 Re-render clips` (parallax-only, ignores image cache)
   for fast motion tweaks; `🎬 Compile final video` for the final mp4.
6. **Upload** — YouTube metadata, custom-thumbnail picker, publish.

---

## Setup

### Prerequisites

- **Node.js 22+**
- **Python 3.10+** with: `torch torchvision opencv-python pillow numpy faster-whisper`
- **ffmpeg** (`brew install ffmpeg`)
- **[Draw Things](https://drawthings.ai)** running locally with **Server Mode** enabled.
  Load an SDXL checkpoint (RealCartoon XL etc.) for illustrations.
- **Claude CLI** (`brew install --cask claude` or via Anthropic's installer) — used
  for script generation, prompt rewriting, and variant prompt variation. Falls
  back to Gemini if you set `GEMINI_API_KEY` instead.
- **Kokoro ONNX TTS** (optional but recommended): `pip3 install kokoro-onnx soundfile`,
  then download `kokoro-v1.0.onnx` + `voices-v1.0.bin` and point env vars at them.

### Install

```bash
git clone git@github.com:ninjawerk/feelgood-shorts.git
cd feelgood-shorts
npm install
cd web && npm install && cd ..
cp .env.example .env
# Edit .env with your keys / paths
```

### Run

```bash
# Backend
node server.js

# Frontend (dev mode, separate terminal)
cd web && npm run dev

# Production build for the SPA
cd web && npm run build
```

Open `http://localhost:3100`.

---

## Key env vars

| Var | Purpose |
|---|---|
| `PORT` | Server port (default 3100) |
| `DRAW_THINGS_URL` | Draw Things server (default `http://localhost:7860`) |
| `DRAW_THINGS_WIDTH/HEIGHT` | SDXL output resolution (default 1024×1792) |
| `KOKORO_MODEL` / `KOKORO_VOICES` | Paths to Kokoro ONNX model + voices bin |
| `KOKORO_VOICE` | Default Kokoro voice (try `bm_fable`, `am_onyx`) |
| `TTS_PROVIDER` | Narration engine: `elevenlabs`, `fish`, `cosyvoice`, `edge`, `kokoro`, `piper` or `say` (default) |
| `ELEVENLABS_API_KEY` / `ELEVENLABS_VOICE_ID` / `ELEVENLABS_MODEL_ID` | ElevenLabs narration (model default `eleven_turbo_v2_5`) |
| `SCRIPT_PROVIDER` | `gemini` (default) or `claude` for script generation |
| `TTS_BASE_SPEED` | Global TTS base speed multiplier (default `1.15`) |
| `CLIP_RENDER_CONCURRENCY` | Parallel clip-render workers (default `3`, max `8`) |
| `WHISPER_ALIGN` | `true`/`false` — use Whisper for caption timing |
| `GEMINI_API_KEY` | Optional, only if you don't have Claude CLI |
| `YT_CLIENT_ID` / `YT_CLIENT_SECRET` | Google OAuth desktop client (for YouTube upload) |

---

## Batch generation

`scripts/run-batch.js` creates N workflows back-to-back for overnight
generation. Two modes:

```bash
FGS_MODE=variants node scripts/run-batch.js   # generates variants, stops at variants-ready
FGS_MODE=full     node scripts/run-batch.js   # fully renders end-to-end
```

The story list lives at the top of the script — currently a 13-story
mythology backlog (Norse + Greek + Hindu + Chinese + Japanese + Irish +
French legends). Edit the array to taste.

Other scripts:

- `scripts/backfill-moods.js` — classifies existing workflows' scene
  narrations into mood tags via Claude. `--dry-run` to preview,
  `--only=<workflow-id-prefix>` to scope to one workflow.

---

## Design notes

- **Variants are quick-preview quality** (~30% step count, no refinement /
  hand-inpaint / upscale) for fast picking. The Review stage upgrades only
  the picked variant to full quality using the same `(prompt, seed)` so
  composition matches what was previewed.
- **Cast + settings registries** keep characters consistent. Editing a
  cast description in any scene's modal updates the canonical registry,
  and every scene referencing that character rebuilds its composed
  SDXL prompt automatically.
- **`composedPromptManual` flag** — set when the user manually types in
  the Final SDXL Prompt textarea. Auto-rebuild respects it.
- **Mood drives both narration and motion**:
  - Narration: mood → speed multiplier (sad 0.80×, excited 1.12×) +
    position multiplier (final scene 0.88×, penultimate 0.94×).
  - Motion: mood → preset (sad = static, awe = vertical pan, tense =
    push-in, excited = sway, triumphant = pull-out, hopeful = drift).
- **Captions are script-aligned, not transcribed.** Whisper provides
  timings; the on-screen words come from the script. Punctuation
  preserved so sentence boundaries split cleanly into new captions.
- **`scene.imageQuality`** distinguishes preview-quality picks from
  full-quality renders. Patches preserve it explicitly to avoid silent
  flag-wiping on re-narrate.

---

## Stack

| Layer | Tech |
|---|---|
| Backend | Node 22 + Express |
| Frontend | React 18 + Vite (SPA, hand-rolled hash routing) |
| Script gen | Gemini (default) / Claude CLI (`SCRIPT_PROVIDER=claude`) |
| Image gen | SDXL via Draw Things HTTP API |
| Depth / motion | MiDaS + OpenCV per-frame warp |
| TTS | ElevenLabs / Fish Audio / CosyVoice / Edge-TTS / Kokoro ONNX / Piper / macOS `say` |
| Forced alignment | faster-whisper |
| Final compile | ffmpeg drawtext + concat + audio mux |
| Upload | YouTube Data API v3 |
| Storage | `data/workflows.json` + per-workflow asset dirs |
