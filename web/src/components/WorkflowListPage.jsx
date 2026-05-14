import React, { useMemo, useState } from 'react';
import WorkflowSummaryRow from './WorkflowSummaryRow.jsx';

function bucketOf(w) {
  if (w.youtube?.status === 'uploaded') return 'uploaded';
  if (w.status === 'rendering' || w.status === 'done') return 'approved';
  if (w.status === 'failed') return 'failed';
  return 'new';
}

const STATUS_RANK = {
  failed: 0,
  scraping: 1,
  'script-ready': 2,
  ready: 3,
  rendering: 4,
  done: 5,
};

export default function WorkflowListPage({ workflows, activeProfile, onOpen, onNew }) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [sort, setSort] = useState('newest');

  const counts = useMemo(() => {
    const c = { all: workflows.length, new: 0, approved: 0, uploaded: 0, failed: 0 };
    for (const w of workflows) c[bucketOf(w)]++;
    return c;
  }, [workflows]);

  const filtered = useMemo(() => {
    let list = workflows;
    if (filter !== 'all') {
      list = list.filter((w) => bucketOf(w) === filter);
    }
    const q = search.trim().toLowerCase();
    if (q) {
      list = list.filter((w) => {
        if ((w.prompt || '').toLowerCase().includes(q)) return true;
        if ((w.storyContext?.character || '').toLowerCase().includes(q)) return true;
        if ((w.storyContext?.style || '').toLowerCase().includes(q)) return true;
        if ((w.rankingTopic || '').toLowerCase().includes(q)) return true;
        if ((w.metadata?.title || '').toLowerCase().includes(q)) return true;
        return (w.clips || []).some(
          (c) =>
            (c.title || '').toLowerCase().includes(q) ||
            (c.caption || '').toLowerCase().includes(q) ||
            (c.subreddit || '').toLowerCase().includes(q)
        );
      });
    }
    const sorted = [...list];
    if (sort === 'oldest') {
      sorted.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
    } else if (sort === 'status') {
      sorted.sort((a, b) => {
        const sa = STATUS_RANK[a.status] ?? 99;
        const sb = STATUS_RANK[b.status] ?? 99;
        if (sa !== sb) return sa - sb;
        return (b.createdAt || '').localeCompare(a.createdAt || '');
      });
    } else {
      sorted.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    }
    return sorted;
  }, [workflows, filter, search, sort]);

  const chip = (key, label) => (
    <button
      key={key}
      className={`chip ${filter === key ? 'active' : ''}`}
      onClick={() => setFilter(key)}
    >
      {label}
      {counts[key] > 0 && <span className="chip-count">{counts[key]}</span>}
    </button>
  );

  return (
    <div className="list-page">
      <div className="page-head">
        <div>
          <h1>🎬 Workflows</h1>
          <div className="page-sub">
            {activeProfile?.channelTitle} · {workflows.length} total
          </div>
        </div>
        <button onClick={onNew} disabled={!activeProfile}>
          ＋ New workflow
        </button>
      </div>

      <div className="list-controls">
        <input
          type="text"
          className="text-input list-search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search prompt, character, captions…"
        />
        <select
          className="list-sort"
          value={sort}
          onChange={(e) => setSort(e.target.value)}
          title="Sort order"
        >
          <option value="newest">Newest first</option>
          <option value="oldest">Oldest first</option>
          <option value="status">By status</option>
        </select>
      </div>

      <div className="filter-chips">
        {chip('all', 'All')}
        {chip('new', '🆕 New')}
        {chip('approved', '✅ Approved')}
        {chip('uploaded', '📺 Uploaded')}
        {chip('failed', '⚠️ Failed')}
      </div>

      {filtered.length === 0 ? (
        <div className="list-empty">
          {workflows.length === 0
            ? 'No workflows yet. Click ＋ New workflow to start.'
            : 'No workflows match the current filters.'}
        </div>
      ) : (
        <div className="workflow-rows">
          {filtered.map((w) => (
            <WorkflowSummaryRow key={w.id} workflow={w} onClick={() => onOpen(w.id)} />
          ))}
        </div>
      )}
    </div>
  );
}
