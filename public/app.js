const list = document.getElementById('workflows');
const tpl = document.getElementById('card-tpl');
const newBtn = document.getElementById('new-workflow');

newBtn.addEventListener('click', async () => {
  newBtn.disabled = true;
  try {
    const res = await fetch('/api/workflows', { method: 'POST' });
    if (!res.ok) throw new Error(await res.text());
    await refresh();
  } catch (err) {
    alert(`Failed to start workflow: ${err.message}`);
  } finally {
    newBtn.disabled = false;
  }
});

async function refresh() {
  const res = await fetch('/api/workflows');
  const workflows = await res.json();
  render(workflows);
}

function render(workflows) {
  list.innerHTML = '';
  if (!workflows.length) {
    list.innerHTML = '<p style="color:#888">No workflows yet. Click "New workflow" to start.</p>';
    return;
  }
  for (const w of workflows) list.appendChild(card(w));
}

function card(w) {
  const node = tpl.content.cloneNode(true);
  const article = node.querySelector('.card');
  article.dataset.id = w.id;
  const status = node.querySelector('.status');
  status.textContent = w.status;
  status.classList.add(w.status);
  node.querySelector('.created').textContent = new Date(w.createdAt).toLocaleString();

  const clipsEl = node.querySelector('.clips');
  const expected = 5;
  for (let i = 0; i < expected; i++) {
    const c = w.clips[i];
    const div = document.createElement('div');
    if (!c) {
      div.className = 'clip empty';
      div.textContent = '…';
    } else {
      div.className = 'clip';
      div.innerHTML = `
        <img src="${c.thumbUrl}" alt="" />
        <div class="clip-meta"><b>${i + 1}.</b> ${escapeHtml(c.caption)}</div>
      `;
      div.title = `${c.title}\nr/${c.subreddit} • u/${c.author}`;
    }
    clipsEl.appendChild(div);
  }

  if (w.error) node.querySelector('.error').textContent = w.error;

  const actions = node.querySelector('.actions');
  if (w.status === 'ready') {
    const approve = btn('Approve & render', 'primary', async (b) => {
      b.disabled = true;
      await fetch(`/api/workflows/${w.id}/approve`, { method: 'POST' });
      await refresh();
    });
    const reject = btn('Reject', 'secondary', async (b) => {
      if (!confirm('Discard this workflow and its clips?')) return;
      b.disabled = true;
      await fetch(`/api/workflows/${w.id}/reject`, { method: 'POST' });
      await refresh();
    });
    actions.append(approve, reject);
  } else if (w.status === 'done') {
    const video = document.createElement('video');
    video.className = 'preview';
    video.controls = true;
    video.src = w.outputUrl;
    article.insertBefore(video, actions);
    const download = document.createElement('a');
    download.href = w.outputUrl;
    download.download = `${w.id}.mp4`;
    download.textContent = 'Download mp4';
    download.style.cssText =
      'background:#f5c542;color:#0f1115;padding:10px 18px;border-radius:8px;font-weight:600;text-decoration:none;';
    actions.appendChild(download);
    const reject = btn('Delete', 'secondary', async (b) => {
      if (!confirm('Delete this workflow and its video?')) return;
      b.disabled = true;
      await fetch(`/api/workflows/${w.id}/reject`, { method: 'POST' });
      await refresh();
    });
    actions.appendChild(reject);
  } else if (w.status === 'failed') {
    const reject = btn('Dismiss', 'secondary', async (b) => {
      b.disabled = true;
      await fetch(`/api/workflows/${w.id}/reject`, { method: 'POST' });
      await refresh();
    });
    actions.appendChild(reject);
  }

  return node;
}

function btn(text, kind, onClick) {
  const b = document.createElement('button');
  b.textContent = text;
  if (kind === 'secondary') b.classList.add('secondary');
  b.addEventListener('click', () => onClick(b));
  return b;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

setInterval(refresh, 3000);
refresh();
