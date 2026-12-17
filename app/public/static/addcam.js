document.getElementById('f').addEventListener('submit', async e => {
  e.preventDefault();
  const g = i => document.getElementById(i).value, msg = document.getElementById('msg');
  msg.className = ''; msg.textContent = 'Saving...';
  try {
    const r = await fetch('/api/admin/cameras', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: g('id'), name: g('name'), live: g('live'), track: g('track'), direct: g('direct') }) });
    const j = await r.json().catch(() => ({}));
    msg.className = r.ok ? 'ok' : 'err';
    msg.textContent = r.ok ? 'Saved. The server applies it in about 20 seconds. Then open Live and press Ctrl+F5. Tick the camera for viewers in Admin.' : (j.error || 'Error ' + r.status);
    if (r.ok) document.getElementById('f').reset();
  } catch (err) { msg.className = 'err'; msg.textContent = 'Network error'; }
});
