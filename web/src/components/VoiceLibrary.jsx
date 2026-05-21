import React, { useEffect, useState } from 'react';
import { api } from '../api.js';

/**
 * Voice library — premade (curated LibriVox public-domain narrators)
 * plus user-uploaded clips. The selected voice is used by CosyVoice as
 * the reference for every render.
 *
 *   - Tile per voice with label / source / inline <audio> preview
 *   - "Use this voice" sets it as active (persists in data/tts-config.json)
 *   - Upload a new wav/mp3 — auto-converted to 16kHz mono on the server
 *   - Delete custom voices (premade voices stay — they re-seed on boot)
 */
export default function VoiceLibrary() {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const reload = async () => {
    try {
      setData(await api.listVoiceLibrary());
    } catch (err) {
      setError(err.message);
    }
  };

  useEffect(() => { reload(); }, []);

  const onSelect = async (id) => {
    setBusy(true);
    setError(null);
    try {
      await api.selectVoice(id);
      await reload();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const onDelete = async (id) => {
    if (!confirm('Delete this custom voice?')) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteVoice(id);
      await reload();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const onUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const label = prompt('Label for this voice?', file.name) || file.name;
      await api.uploadVoice(file, { label });
      await reload();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  if (!data) return <div className="hint">Loading voices…</div>;

  return (
    <div className="voice-library">
      {error && <div className="error">{error}</div>}

      <div className="voice-grid">
        {data.voices.map((v) => {
          const active = v.id === data.activeVoiceId;
          return (
            <div
              key={v.id}
              className={`voice-tile ${active ? 'voice-tile-active' : ''} ${
                !v.installed ? 'voice-tile-missing' : ''
              }`}
            >
              <div className="voice-tile-head">
                <span className="voice-tile-label">{v.label}</span>
                {active && <span className="voice-tile-badge">✓ active</span>}
                {!v.premade && (
                  <button
                    type="button"
                    className="voice-tile-delete"
                    onClick={() => onDelete(v.id)}
                    disabled={busy}
                    title="Delete this custom voice"
                  >
                    ✕
                  </button>
                )}
              </div>
              <div className="voice-tile-desc">{v.description}</div>
              {v.source && <div className="voice-tile-source">{v.source}</div>}
              {v.installed ? (
                <audio
                  controls
                  preload="none"
                  src={v.url}
                  className="voice-tile-audio"
                />
              ) : (
                <div className="voice-tile-pending">
                  ⌛ Not downloaded yet — wait for the seeder to finish,
                  or upload a clip manually.
                </div>
              )}
              <button
                type="button"
                className={active ? '' : 'secondary'}
                disabled={busy || active || !v.installed}
                onClick={() => onSelect(v.id)}
              >
                {active ? 'In use' : 'Use this voice'}
              </button>
            </div>
          );
        })}
      </div>

      <div className="voice-upload">
        <label className="voice-upload-btn secondary">
          ⬆ Upload your own clip
          <input
            type="file"
            accept="audio/*"
            onChange={onUpload}
            disabled={busy}
            style={{ display: 'none' }}
          />
        </label>
        <span className="hint">
          A 5-15 second clean clip of any voice (no music, no overlapping
          speakers). MP3 or WAV — auto-converted to 16 kHz mono.
        </span>
      </div>
    </div>
  );
}
