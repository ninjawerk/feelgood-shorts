import React, { useEffect, useState } from 'react';
import { api } from '../api.js';

export default function SettingsPage({ profile, onChange, onDisconnected }) {
  const [subsText, setSubsText] = useState('');
  const [pexelsEnabled, setPexelsEnabled] = useState(false);
  const [pexelsQuery, setPexelsQuery] = useState('');
  const [prompt, setPrompt] = useState('');
  const [rankingEnabled, setRankingEnabled] = useState(false);
  const [rankingTopic, setRankingTopic] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    setSubsText((profile.config?.sources?.reddit?.subreddits || []).join('\n'));
    setPexelsEnabled(profile.config?.sources?.pexels?.enabled || false);
    setPexelsQuery(profile.config?.sources?.pexels?.query || '');
    setPrompt(profile.config?.prompt || '');
    setRankingEnabled(profile.config?.rankingFormat?.enabled || false);
    setRankingTopic(profile.config?.rankingFormat?.topic || '');
    setError(null);
    setSaved(false);
  }, [profile.id]);

  const save = async () => {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const subreddits = subsText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      await api.updateProfile(profile.id, {
        config: {
          sources: {
            reddit: { subreddits },
            pexels: { enabled: pexelsEnabled, query: pexelsQuery },
          },
          prompt,
          rankingFormat: { enabled: rankingEnabled, topic: rankingTopic },
        },
      });
      await onChange?.();
      setSaved(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const disconnect = async () => {
    if (!confirm(`Disconnect "${profile.channelTitle}"? Workflows for this channel stay, but you won't be able to upload to it until you reconnect.`)) return;
    await api.deleteProfile(profile.id);
    onDisconnected?.();
  };

  return (
    <div className="settings-page">
      <div className="settings-head">
        {profile.channelThumbUrl && <img src={profile.channelThumbUrl} alt="" />}
        <div>
          <h1>{profile.channelTitle}</h1>
          <span className="settings-channel-id">{profile.channelId}</span>
        </div>
      </div>

      <section className="settings-section">
        <h2>🟠 Reddit — subreddits</h2>
        <p className="settings-hint">
          One per line. <code>r/</code> prefix optional. Only Reddit-hosted videos under 60s are
          considered. Top-of-week is fetched from each.
        </p>
        <textarea
          rows={8}
          value={subsText}
          onChange={(e) => setSubsText(e.target.value)}
          placeholder={'IllegallySmolCats\nCatswithjobs'}
          spellCheck={false}
        />
      </section>

      <section className="settings-section">
        <h2>
          🎬 Pexels — royalty-free stock videos{' '}
          <span className="optional">(optional)</span>
        </h2>
        <p className="settings-hint">
          Pulls vertical clips from Pexels matching the query. Stock content rather than
          internet-viral, but cleanly licensed.
        </p>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={pexelsEnabled}
            onChange={(e) => setPexelsEnabled(e.target.checked)}
          />
          Enable Pexels for this channel
        </label>
        <input
          type="text"
          className="text-input"
          value={pexelsQuery}
          disabled={!pexelsEnabled}
          onChange={(e) => setPexelsQuery(e.target.value)}
          placeholder="e.g. cats playing, japanese landmarks, world flags"
        />
      </section>

      <section className="settings-section">
        <h2>🏆 Ranking format <span className="optional">(Reddit-only workflows)</span></h2>
        <p className="settings-hint">
          Use a "Ranking Best <em>topic</em>" title banner with numbered list captions revealed
          progressively. Only applies when all 5 clips are Reddit-sourced — mixed/Pexels workflows
          fall back to the standard bottom caption.
        </p>
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={rankingEnabled}
            onChange={(e) => setRankingEnabled(e.target.checked)}
          />
          Use ranking format for this channel
        </label>
        <input
          type="text"
          className="text-input"
          value={rankingTopic}
          disabled={!rankingEnabled}
          onChange={(e) => setRankingTopic(e.target.value)}
          placeholder="e.g. cat moments, fail compilations, cut-off memes"
          maxLength={60}
        />
      </section>

      <section className="settings-section">
        <h2>🧠 Channel prompt <span className="optional">(optional)</span></h2>
        <p className="settings-hint">
          Passed to Gemini as channel context for every workflow on this channel. Use it to set
          tone and theme.
        </p>
        <textarea
          rows={4}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="e.g. Trivia channel — quizzes about world geography, friendly and family-safe tone."
        />
      </section>

      {error && <div className="error">{error}</div>}
      {saved && <div className="settings-saved">✓ Saved</div>}

      <div className="settings-actions">
        <button onClick={save} disabled={saving}>
          {saving ? 'Saving…' : 'Save settings'}
        </button>
        <button className="secondary danger" onClick={disconnect}>
          Disconnect this account
        </button>
      </div>
    </div>
  );
}
