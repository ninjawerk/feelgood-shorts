import React from 'react';
import TtsStatusBadge from './TtsStatusBadge.jsx';

export default function Sidebar({
  profiles,
  activeProfileId,
  view,
  workflowCount,
  longCount = 0,
  failedCount,
  onSelectProfile,
  onNavigate,
}) {
  const isActive = (page) => view.page === page;

  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <span className="brand-emoji">🐱✨</span>
        <span>Feel-Good Shorts</span>
      </div>

      <nav className="sidebar-section">
        <div className="sidebar-heading">Channels</div>
        <ul>
          {profiles.length === 0 && <li className="sidebar-empty">No accounts connected</li>}
          {profiles.map((p) => (
            <li
              key={p.id}
              className={`sidebar-channel ${p.id === activeProfileId ? 'active' : ''}`}
              onClick={() => onSelectProfile(p.id)}
            >
              {p.channelThumbUrl ? (
                <img src={p.channelThumbUrl} alt="" />
              ) : (
                <span className="avatar-placeholder">{p.channelTitle[0]}</span>
              )}
              <span className="sidebar-channel-name">{p.channelTitle}</span>
            </li>
          ))}
          <li className="sidebar-add">
            <a href="/auth/google">＋ Connect account</a>
          </li>
        </ul>
      </nav>

      {activeProfileId && (
        <nav className="sidebar-section">
          <div className="sidebar-heading">Channel</div>
          <ul>
            <li
              className={`sidebar-link ${isActive('workflows') ? 'active' : ''}`}
              onClick={() => onNavigate({ page: 'workflows' })}
            >
              <span className="sidebar-link-emoji">🎬</span>
              <span className="sidebar-link-label">Shorts</span>
              {workflowCount > 0 && <span className="sidebar-count">{workflowCount}</span>}
              {failedCount > 0 && <span className="sidebar-count failed">{failedCount}⚠</span>}
            </li>
            <li
              className={`sidebar-link ${isActive('workflows-long') ? 'active' : ''}`}
              onClick={() => onNavigate({ page: 'workflows-long' })}
            >
              <span className="sidebar-link-emoji">🎙</span>
              <span className="sidebar-link-label">Long-form</span>
              {longCount > 0 && <span className="sidebar-count">{longCount}</span>}
            </li>
            <li
              className={`sidebar-link ${isActive('analytics') ? 'active' : ''}`}
              onClick={() => onNavigate({ page: 'analytics' })}
            >
              <span className="sidebar-link-emoji">📊</span>
              <span className="sidebar-link-label">Analytics</span>
            </li>
            <li
              className={`sidebar-link ${isActive('voice') ? 'active' : ''}`}
              onClick={() => onNavigate({ page: 'voice' })}
            >
              <span className="sidebar-link-emoji">🎤</span>
              <span className="sidebar-link-label">Voice Studio</span>
            </li>
            <li
              className={`sidebar-link ${isActive('settings') ? 'active' : ''}`}
              onClick={() => onNavigate({ page: 'settings' })}
            >
              <span className="sidebar-link-emoji">⚙️</span>
              <span className="sidebar-link-label">Settings</span>
            </li>
          </ul>
        </nav>
      )}

      <div className="sidebar-footer">
        <TtsStatusBadge />
      </div>
    </aside>
  );
}
