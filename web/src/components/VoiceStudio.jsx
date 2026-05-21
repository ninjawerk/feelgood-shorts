import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';

/**
 * Voice Studio — record your own voice, optionally pitch-shift, save as
 * a CosyVoice reference clip. The cleanest path to a custom narrator
 * voice without legal risk (you can clone yourself however you want).
 *
 * Flow:
 *   1. User reads a short script aloud (we suggest one tuned for
 *      documentary cadence).
 *   2. MediaRecorder captures ~10-20 s.
 *   3. Inline <audio> preview lets them re-record if needed.
 *   4. Optional pitch slider (-6 to +6 semitones). -3 to -5 lands a
 *      mid-pitch voice in the documentary-baritone register.
 *   5. Label + save → uploads to /api/voices/upload with pitchSemitones,
 *      server applies ffmpeg pitch shift and registers the voice.
 *
 * Lists every custom voice the user has already created (filters out the
 * LibriVox premades — those live in Settings → Voice library).
 */

// A short narrator-style script. Designed to span a range of phonemes
// (vowels, sibilants, fricatives) and naturally invite a measured,
// documentary delivery.
const SAMPLE_SCRIPT =
  "In the year twelve twenty-seven, on the open steppe of Mongolia, the great khan died. " +
  "His warriors carried his body home in silence, and they buried him where no one was ever meant to find him.";

const PITCH_LABELS = {
  '-6': 'Deeper · radio-host baritone',
  '-4': 'Deeper · documentary register',
  '-2': 'Slightly deeper',
  '0': 'Natural · your voice',
  '2': 'Slightly higher',
  '4': 'Higher · brighter',
  '6': 'Higher · younger',
};

function pitchLabel(semitones) {
  if (semitones <= -5) return PITCH_LABELS['-6'];
  if (semitones <= -3) return PITCH_LABELS['-4'];
  if (semitones <= -1) return PITCH_LABELS['-2'];
  if (semitones === 0) return PITCH_LABELS['0'];
  if (semitones <= 2) return PITCH_LABELS['2'];
  if (semitones <= 4) return PITCH_LABELS['4'];
  return PITCH_LABELS['6'];
}

export default function VoiceStudio() {
  const [supported, setSupported] = useState(true);
  const [recording, setRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [blob, setBlob] = useState(null);
  const [previewUrl, setPreviewUrl] = useState(null);
  const [pitch, setPitch] = useState(-3);
  const [label, setLabel] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [savedAt, setSavedAt] = useState(null);

  const [myVoices, setMyVoices] = useState([]);
  const [activeVoiceId, setActiveVoiceId] = useState(null);

  const mediaRecorderRef = useRef(null);
  const streamRef = useRef(null);
  const chunksRef = useRef([]);
  const startTsRef = useRef(0);
  const tickRef = useRef(null);

  // Feature detection up-front so we can show a graceful fallback.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (
      !navigator?.mediaDevices?.getUserMedia ||
      typeof window.MediaRecorder !== 'function'
    ) {
      setSupported(false);
    }
  }, []);

  const reloadVoices = async () => {
    try {
      const { activeVoiceId, voices } = await api.listVoiceLibrary();
      setActiveVoiceId(activeVoiceId);
      setMyVoices(voices.filter((v) => !v.premade));
    } catch (err) {
      setError(err.message);
    }
  };
  useEffect(() => { reloadVoices(); }, []);

  // Pick the first MIME type the browser actually supports. Safari often
  // wants mp4/m4a; Chrome/Firefox prefer webm/opus.
  function pickMime() {
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4;codecs=mp4a.40.2',
      'audio/mp4',
    ];
    for (const m of candidates) {
      if (window.MediaRecorder?.isTypeSupported?.(m)) return m;
    }
    return ''; // let the browser pick
  }

  const startRecording = async () => {
    setError(null);
    setBlob(null);
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
      });
      streamRef.current = stream;
      const mime = pickMime();
      const rec = mime
        ? new MediaRecorder(stream, { mimeType: mime })
        : new MediaRecorder(stream);
      mediaRecorderRef.current = rec;
      chunksRef.current = [];
      rec.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
      };
      rec.onstop = () => {
        const type = rec.mimeType || 'audio/webm';
        const b = new Blob(chunksRef.current, { type });
        setBlob(b);
        setPreviewUrl(URL.createObjectURL(b));
        // Free the mic immediately.
        streamRef.current?.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      };
      rec.start();
      setRecording(true);
      startTsRef.current = Date.now();
      setElapsed(0);
      tickRef.current = setInterval(() => {
        const sec = (Date.now() - startTsRef.current) / 1000;
        setElapsed(sec);
        // Hard cap at 25s so we don't run forever.
        if (sec >= 25) stopRecording();
      }, 100);
    } catch (err) {
      setError(`Mic access failed: ${err.message}`);
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    if (tickRef.current) {
      clearInterval(tickRef.current);
      tickRef.current = null;
    }
    setRecording(false);
  };

  const discardTake = () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setBlob(null);
    setPreviewUrl(null);
    setElapsed(0);
  };

  const saveVoice = async () => {
    if (!blob) return;
    setSaving(true);
    setError(null);
    setSavedAt(null);
    try {
      const ext =
        blob.type.includes('webm') ? 'webm' :
        blob.type.includes('mp4') ? 'mp4' :
        blob.type.includes('ogg') ? 'ogg' : 'webm';
      const file = new File([blob], `recording.${ext}`, { type: blob.type });
      const fd = new FormData();
      fd.append('file', file);
      fd.append(
        'label',
        label.trim() || `My voice ${new Date().toLocaleDateString()}`
      );
      fd.append(
        'description',
        pitch === 0
          ? 'My voice — natural pitch'
          : `My voice · pitch ${pitch > 0 ? '+' : ''}${pitch} semitones (${pitchLabel(pitch)})`
      );
      fd.append('pitchSemitones', String(pitch));
      const res = await fetch('/api/voices/upload', { method: 'POST', body: fd });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error || 'upload failed');
      }
      const saved = await res.json();
      // Auto-select the new voice.
      await api.selectVoice(saved.id);
      setSavedAt(Date.now());
      setBlob(null);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
      setLabel('');
      await reloadVoices();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const onSelect = async (id) => {
    try {
      await api.selectVoice(id);
      await reloadVoices();
    } catch (err) {
      setError(err.message);
    }
  };

  const onDelete = async (id) => {
    if (!confirm('Delete this recording?')) return;
    try {
      await api.deleteVoice(id);
      await reloadVoices();
    } catch (err) {
      setError(err.message);
    }
  };

  if (!supported) {
    return (
      <div className="voice-studio">
        <h1>🎤 Voice Studio</h1>
        <div className="error">
          Your browser doesn't support audio recording (MediaRecorder API).
          Try Chrome, Firefox, or Safari 14.1+ — or upload a clip directly
          from Settings → Voice library.
        </div>
      </div>
    );
  }

  return (
    <div className="voice-studio">
      <h1>🎤 Voice Studio</h1>
      <p className="settings-hint">
        Record your own voice, optionally shift the pitch, and save it as a
        CosyVoice reference. The cleanest path to a custom narrator — you
        can legally clone yourself however you want. A pitch shift of
        <code> -3</code> to <code>-5</code> semitones lands a mid-pitch voice
        in the documentary-baritone register.
      </p>

      {error && <div className="error">{error}</div>}

      <section className="voice-studio-card">
        <h2>1 · Read this aloud</h2>
        <blockquote className="voice-studio-script">{SAMPLE_SCRIPT}</blockquote>
        <p className="hint">
          Speak slowly and clearly, at narrator pace — about 145 words per
          minute. Sit close to your mic. No music or background noise.
          Stop at the end of the second sentence. Aim for ~14 seconds.
        </p>
      </section>

      <section className="voice-studio-card">
        <h2>2 · Record</h2>
        <div className="voice-studio-record-row">
          {!recording && !blob && (
            <button onClick={startRecording}>● Start recording</button>
          )}
          {recording && (
            <>
              <button className="secondary danger" onClick={stopRecording}>
                ■ Stop ({elapsed.toFixed(1)} s)
              </button>
              <span className="hint">
                Capping automatically at 25 s — stop manually around 14 s.
              </span>
            </>
          )}
          {!recording && blob && (
            <>
              <audio controls src={previewUrl} className="voice-studio-audio" />
              <button className="secondary" onClick={discardTake}>
                ↺ Re-record
              </button>
            </>
          )}
        </div>
      </section>

      {blob && !recording && (
        <>
          <section className="voice-studio-card">
            <h2>3 · Optional pitch shift</h2>
            <p className="hint">
              {pitchLabel(pitch)}
              {pitch !== 0 && (
                <>
                  {' '}<span className="hint">({pitch > 0 ? '+' : ''}{pitch} semitones)</span>
                </>
              )}
            </p>
            <input
              type="range"
              min="-6"
              max="6"
              step="1"
              value={pitch}
              onChange={(e) => setPitch(Number(e.target.value))}
              className="voice-studio-pitch"
            />
            <div className="voice-studio-pitch-scale">
              <span>−6 deeper</span>
              <span>0 natural</span>
              <span>+6 higher</span>
            </div>
            <p className="hint">
              Pitch-shift is applied on save (via ffmpeg). The preview above
              is your raw take; the saved clip will reflect this slider.
            </p>
          </section>

          <section className="voice-studio-card">
            <h2>4 · Name + save</h2>
            <label className="block-label">
              Voice label
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. My voice (-3 semitones)"
                maxLength={60}
              />
            </label>
            <button onClick={saveVoice} disabled={saving}>
              {saving ? 'Saving…' : '💾 Save & set as active voice'}
            </button>
            {savedAt && (
              <span className="settings-saved" style={{ marginLeft: 12 }}>
                ✓ Saved — your new voice is now active
              </span>
            )}
          </section>
        </>
      )}

      <section className="voice-studio-card">
        <h2>Your recordings</h2>
        {myVoices.length === 0 ? (
          <p className="hint">
            No recordings yet. Record one above and it'll show up here.
          </p>
        ) : (
          <div className="voice-grid">
            {myVoices.map((v) => {
              const active = v.id === activeVoiceId;
              return (
                <div
                  key={v.id}
                  className={`voice-tile ${active ? 'voice-tile-active' : ''}`}
                >
                  <div className="voice-tile-head">
                    <span className="voice-tile-label">{v.label}</span>
                    {active && <span className="voice-tile-badge">✓ active</span>}
                    <button
                      type="button"
                      className="voice-tile-delete"
                      onClick={() => onDelete(v.id)}
                      title="Delete this recording"
                    >
                      ✕
                    </button>
                  </div>
                  <div className="voice-tile-desc">{v.description}</div>
                  <audio controls preload="none" src={v.url} className="voice-tile-audio" />
                  <button
                    type="button"
                    className={active ? '' : 'secondary'}
                    disabled={active}
                    onClick={() => onSelect(v.id)}
                  >
                    {active ? 'In use' : 'Use this voice'}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
