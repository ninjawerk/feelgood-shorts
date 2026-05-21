import React, { useEffect, useState } from 'react';
import { api } from '../api.js';

/**
 * Small pill in the header showing the active TTS provider + (for
 * CosyVoice) whether the child server is healthy. Polls every 5s.
 *
 * States the user actually cares about:
 *   - ✓ CosyVoice ready   model loaded, reference voice OK, can render
 *   - … CosyVoice loading model is loading (sticky for ~60s after spawn)
 *   - ⚠ CosyVoice down    child crashed / unhealthy — renders will fail
 *   - 🎙 Edge / Kokoro    non-managed provider (no health concept)
 */
export default function TtsStatusBadge() {
  const [data, setData] = useState(null);

  useEffect(() => {
    let stopped = false;
    const tick = async () => {
      try {
        const s = await api.ttsStatus();
        if (!stopped) setData(s);
      } catch {
        // network blip — ignore, keep previous state
      }
    };
    tick();
    const id = setInterval(tick, 5000);
    return () => {
      stopped = true;
      clearInterval(id);
    };
  }, []);

  if (!data) return null;

  // ElevenLabs cloud.
  if (['elevenlabs', 'eleven', '11labs'].includes(data.provider)) {
    const e = data.elevenlabs || {};
    if (!e.hasApiKey) {
      return (
        <span
          className="tts-badge tts-badge-warn"
          title="ELEVENLABS_API_KEY not set in .env"
        >
          ⚠ ElevenLabs · no API key
        </span>
      );
    }
    return (
      <span
        className="tts-badge tts-badge-ok"
        title={`ElevenLabs ${e.model} · voice ${e.voiceId || '(default)'}`}
      >
        ✓ ElevenLabs
      </span>
    );
  }

  // Fish Audio cloud — needs an API key to be functional. Show green
  // when configured, amber when not.
  if (data.provider === 'fish' || data.provider === 'fish-audio') {
    const f = data.fish || {};
    if (!f.hasApiKey) {
      return (
        <span
          className="tts-badge tts-badge-warn"
          title="FISH_AUDIO_API_KEY not set in .env — TTS calls will fail"
        >
          ⚠ Fish · no API key
        </span>
      );
    }
    return (
      <span
        className="tts-badge tts-badge-ok"
        title={`Fish Audio (${f.model || 's2-pro'}) · API key configured`}
      >
        ✓ Fish {f.model || 's2-pro'}
      </span>
    );
  }

  // Other non-CosyVoice providers don't have a health concept.
  if (data.provider !== 'cosyvoice' && data.provider !== 'cosy') {
    return (
      <span
        className="tts-badge tts-badge-info"
        title={`TTS provider: ${data.provider}`}
      >
        🎙 {data.provider}
      </span>
    );
  }

  const cv = data.cosyvoice || {};
  let cls = 'tts-badge-info';
  let label = 'CosyVoice';
  let icon = '🗣';
  if (cv.status === 'healthy') {
    cls = 'tts-badge-ok';
    icon = '✓';
    label = 'CosyVoice ready';
  } else if (cv.status === 'starting') {
    cls = 'tts-badge-warn';
    icon = '…';
    label = 'CosyVoice loading';
  } else if (cv.status === 'crashed' || cv.status === 'unhealthy') {
    cls = 'tts-badge-bad';
    icon = '⚠';
    label = 'CosyVoice down';
  }

  return (
    <span
      className={`tts-badge ${cls}`}
      title={
        cv.lastError
          ? `${label} — ${cv.lastError}`
          : `${label} · ref=${cv.refLoaded ? 'loaded' : 'missing'}`
      }
    >
      {icon} {label}
    </span>
  );
}
