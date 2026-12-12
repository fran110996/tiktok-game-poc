// =============================================================
// Guest passes (owner only): create, list, copy the message, delete
// =============================================================

(() => {
  const { api, esc, $, $$, toast, fmtDateTime, fmtLeft } = Copilot;
  Copilot.init('passes');

  let passes = [];

  const hoursText = (h) => (h === 1 ? '1 hour' : `${h} hours`);

  function message(p) {
    return [
      `Your Sales Copilot guest pass (${hoursText(p.hours)})`,
      '',
      `Link: ${location.origin}/copilot/login`,
      `Username: ${p.username}`,
      `Password: ${p.password}`,
      '',
      `Your ${hoursText(p.hours)} start when you sign in for the first time.`,
      'Use Chrome (computer) or Chrome/Safari (phone), tap Start and allow the microphone.',
      'Nothing is saved after the pass ends.',
    ].join('\n');
  }

  function stateHtml(p) {
    if (p.state === 'unused') return '<span class="pass-state unused">Not used yet</span>';
    if (p.state === 'active') return `<span class="pass-state active">Active · ${esc(fmtLeft(p.seconds_left))} left${p.live ? ' · 🎙 live' : ''}</span>`;
    return '<span class="pass-state expired">Ended</span>';
  }

  function render() {
    if (!passes.length) {
      $('#pass-list').innerHTML = '<p class="muted">No passes yet.</p>';
      return;
    }
    $('#pass-list').innerHTML = `
      <table class="pass-table">
        <thead><tr><th>Customer</th><th>Login</th><th>Time</th><th>Status</th><th class="hide-sm">Created</th><th></th></tr></thead>
        <tbody>${passes.map(p => `
          <tr>
            <td>${esc(p.label) || '<span class="muted">—</span>'}</td>
            <td><code>${esc(p.username)}</code><br><code>${esc(p.password)}</code></td>
            <td>${esc(hoursText(p.hours))}</td>
            <td>${stateHtml(p)}${p.expires_at ? `<div class="small muted">${p.state === 'active' ? 'ends' : 'ended'} ${esc(fmtDateTime(p.expires_at))}</div>` : ''}</td>
            <td class="hide-sm small muted">${esc(fmtDateTime(p.created_at))}</td>
            <td style="white-space:nowrap">
              ${p.state !== 'expired' ? `<button class="btn-ghost btn-sm" data-copy="${esc(message(p))}">Copy message</button>` : ''}
              <button class="btn-danger btn-sm" data-del="${p.id}">Delete</button>
            </td>
          </tr>`).join('')}
        </tbody>
      </table>`;
  }

  async function load() {
    try {
      passes = await api('/passes');
      render();
    } catch (err) {
      $('#pass-list').innerHTML = `<p class="notice error">${esc(err.message)}</p>`;
    }
  }

  $$('#hour-picks [data-hours]').forEach(b => b.addEventListener('click', () => {
    $('#hours').value = b.dataset.hours;
    $$('#hour-picks [data-hours]').forEach(x => { x.classList.toggle('btn-primary', x === b); x.classList.toggle('btn-ghost', x !== b); });
  }));

  $('#create-btn').addEventListener('click', async () => {
    const btn = $('#create-btn');
    btn.disabled = true;
    try {
      const p = await api('/passes', { method: 'POST', body: { hours: Number($('#hours').value), label: $('#label').value } });
      $('#created-msg').textContent = message(p);
      $('#created').classList.remove('hidden');
      $('#label').value = '';
      toast('Pass created');
      await load();
    } catch (err) {
      toast(err.message, 'error');
    }
    btn.disabled = false;
  });

  document.addEventListener('click', async (e) => {
    const del = e.target.closest('[data-del]');
    if (!del) return;
    const p = passes.find(x => x.id === del.dataset.del);
    if (!p) return;
    const warn = p.state === 'active' ? '\n\nThis pass is still active: the customer will be signed out now.' : '';
    if (!confirm(`Delete the pass ${p.username}?${warn}`)) return;
    try {
      await api(`/passes/${p.id}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#clear-expired').addEventListener('click', async () => {
    if (!passes.some(p => p.state === 'expired')) return toast('No ended passes');
    if (!confirm('Delete all ended passes?')) return;
    try {
      const r = await api('/passes/expired', { method: 'DELETE' });
      toast(`${r.removed} deleted`);
      await load();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  load();
  setInterval(load, 30 * 1000);
})();
