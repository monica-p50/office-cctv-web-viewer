'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let ME = null;
let view = 'live';
let cols = Number(localStorage.getItem('cols') || 0);

async function api(url, opts = {}) {
  const r = await fetch(url, { credentials: 'same-origin', ...opts });
  if (r.status === 401) { location.href = '/login'; throw new Error('login'); }
  return r;
}
const postJSON = (url, body, method = 'POST') => api(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/* ---------------- WebRTC ---------------- */
async function webrtc(video, url, onState) {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], bundlePolicy: 'max-bundle' });
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.ontrack = e => { video.srcObject = e.streams[0] || new MediaStream([e.track]); video.play().catch(() => {}); };
  pc.onconnectionstatechange = () => onState && onState(pc.connectionState);
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise(res => {
    if (pc.iceGatheringState === 'complete') return res();
    const t = setTimeout(res, 1500);
    pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
  });
  const r = await api(url, { method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: pc.localDescription.sdp });
  if (!r.ok) { pc.close(); throw new Error('HTTP ' + r.status); }
  let sdp = await r.text();
  if (sdp.trim().startsWith('{')) sdp = JSON.parse(sdp).sdp;
  await pc.setRemoteDescription({ type: 'answer', sdp });
  return pc;
}

const conns = new Map();
function stopConn(key) {
  const c = conns.get(key);
  if (!c) return;
  c.stopped = true;
  clearTimeout(c.t);
  try { c.pc && c.pc.close(); } catch { /* closed */ }
  if (c.video) c.video.srcObject = null;
  conns.delete(key);
}
function stopAll(prefix = '') { for (const k of [...conns.keys()]) if (k.startsWith(prefix)) stopConn(k); }
async function connect(key, video, url, st, retry = true) {
  stopConn(key);
  const c = { stopped: false, video };
  conns.set(key, c);
  const show = txt => { if (st) { st.textContent = txt; st.hidden = !txt; } };
  const again = () => {
    if (c.stopped) return;
    if (!retry) { show('Stream ended'); return; }
    show('reconnecting…');
    clearTimeout(c.t);
    c.t = setTimeout(() => { if (!c.stopped) connect(key, video, url, st, retry); }, 4000);
  };
  show('connecting…');
  try {
    c.pc = await webrtc(video, url, s => {
      if (c.stopped) return;
      if (s === 'connected') show('');
      else if (s === 'failed' || s === 'disconnected') again();
    });
    if (c.stopped) c.pc.close();
  } catch (e) {
    if (e.message !== 'login') again();
  }
}

/* ---------------- navigation ---------------- */
function setView(v) {
  if (view === 'live' && v !== 'live') stopAll('live');
  if (view === 'pb' && v !== 'pb') pbStop();
  view = v;
  document.querySelectorAll('#nav button').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  ['live', 'pb', 'status', 'admin'].forEach(x => { $('#v-' + x).hidden = x !== v; });
  if (v === 'live') renderLive();
  if (v === 'pb') clipsRefresh();
  if (v === 'status') statusRefresh();
  if (v === 'admin') { usersRefresh(); logRefresh(); }
}
document.querySelectorAll('#nav button').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));

/* ---------------- live ---------------- */
function renderLive() {
  $('#single').hidden = true;
  const g = $('#grid');
  g.hidden = false;
  stopAll('live');
  g.innerHTML = '';
  const n = cols || (ME.cams.length <= 1 ? 1 : ME.cams.length <= 4 ? 2 : 3);
  g.style.gridTemplateColumns = `repeat(${n}, 1fr)`;
  document.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', Number(b.dataset.cols) === n));
  if (!ME.cams.length) { g.innerHTML = '<p class="muted">No cameras are assigned to your account.</p>'; return; }
  for (const cam of ME.cams) {
    const t = document.createElement('div');
    t.className = 'tile';
    t.innerHTML = `<video muted autoplay playsinline></video><div class="lbl">${esc(cam.name)}</div><div class="st">connecting…</div>`;
    t.addEventListener('click', () => openSingle(cam));
    g.appendChild(t);
    connect('live:' + cam.id, t.querySelector('video'), '/api/webrtc?cam=' + encodeURIComponent(cam.id), t.querySelector('.st'));
  }
}
function openSingle(cam) {
  stopAll('live');
  $('#grid').hidden = true;
  $('#single').hidden = false;
  $('#singleName').textContent = cam.name;
  connect('live:single', $('#singleVideo'), '/api/webrtc?cam=' + encodeURIComponent(cam.id), $('#singleSt'));
}
$('#btnBack').addEventListener('click', renderLive);
document.querySelectorAll('.seg-btn').forEach(b => b.addEventListener('click', () => {
  cols = Number(b.dataset.cols);
  localStorage.setItem('cols', cols);
  renderLive();
}));
let hideTimer;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hideTimer = setTimeout(() => stopAll('live'), 60000);
  else { clearTimeout(hideTimer); if (view === 'live' && ![...conns.keys()].some(k => k.startsWith('live'))) renderLive(); }
});

/* ---------------- playback ---------------- */
let pbId = null;
let pbItems = [];
let pbKey = '';
function timeValue(sel) {
  const m = $(sel).value.trim().match(/^(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?$/);
  if (!m || +m[1] > 23 || +m[2] > 59 || +(m[3] || 0) > 59 || !$('#pbDate').value) return null;
  return `${$('#pbDate').value}T${m[1].padStart(2, '0')}:${m[2]}:${m[3] || '00'}`;
}
const pbStartValue = () => timeValue('#pbTime');
function pbEndValue() {            // '' = no end time, null = invalid
  if (!$('#pbEnd').value.trim()) return '';
  return timeValue('#pbEnd');
}
let pbEndAt = '';
const today = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
async function pbSearch() {
  const list = $('#pbList');
  list.textContent = 'Searching…';
  try {
    const r = await api(`/api/recordings?cam=${encodeURIComponent($('#pbCam').value)}&date=${encodeURIComponent($('#pbDate').value)}`);
    const j = await r.json();
    if (!r.ok) { list.textContent = j.error || 'Search failed'; return; }
    pbItems = j.items;
    pbKey = $('#pbCam').value + '|' + $('#pbDate').value;
    if (!j.items.length) { list.textContent = ME.recordSource === 'vps' ? `No VPS recordings for this day (the VPS keeps the last ${ME.recDays} days).` : 'No recordings found for this day.'; return; }
    list.innerHTML = '';
    for (const it of j.items) {
      const b = document.createElement('button');
      b.className = 'seg';
      b.textContent = `${it.start.slice(11, 16)}–${it.end.slice(11, 16)}`;
      b.title = 'Use this start time';
      b.addEventListener('click', () => { $('#pbTime').value = it.start.slice(11, 19); $('#pbEnd').value = it.end.slice(11, 19); });
      list.appendChild(b);
    }
    $('#pbTime').value = j.items[0].start.slice(11, 19);
  } catch (e) { if (e.message !== 'login') list.textContent = 'Search failed'; }
}
const secs = (a, b) => (Date.parse(a + 'Z') - Date.parse(b + 'Z')) / 1000;
const addS = (a, n) => new Date(Date.parse(a + 'Z') + n * 1000).toISOString().slice(0, 19);
function playVps(idx, offset) {
  const it = pbItems[idx];
  const v = $('#pbVideo');
  stopConn('pb');
  v.srcObject = null;
  $('#pbSt').hidden = true;
  v.onloadedmetadata = () => { if (offset > 0 && offset < v.duration) v.currentTime = offset; v.play().catch(() => {}); };
  v.ontimeupdate = () => {
    if (pbEndAt && addS(it.start, v.currentTime) >= pbEndAt) {
      v.pause(); v.onended = null; v.ontimeupdate = null;
      $('#pbMsg').textContent = `Stopped at end time ${pbEndAt.slice(11, 19)}.`;
    }
  };
  v.onended = () => {
    const nxt = pbItems[idx + 1];
    if (nxt && (!pbEndAt || nxt.start < pbEndAt)) playVps(idx + 1, 0);
    else $('#pbMsg').textContent = nxt ? `Stopped at end time ${pbEndAt.slice(11, 19)}.` : 'End of recordings for this day.';
  };
  v.onerror = () => { $('#pbMsg').textContent = 'This recording could not be played (it may have been deleted).'; };
  v.src = `/api/rec/${encodeURIComponent($('#pbCam').value)}/${encodeURIComponent(it.file)}`;
  $('#pbMsg').textContent = `Playing from ${it.start.slice(11, 19)}${pbEndAt ? ' until ' + pbEndAt.slice(11, 19) : ' (continues automatically)'}`;
}
async function pbPlay() {
  await pbStop();
  const start = pbStartValue();
  if (!start) { $('#pbMsg').textContent = 'Enter the time as HH:MM:SS (24-hour), e.g. 14:30:00'; return; }
  const end = pbEndValue();
  if (end === null) { $('#pbMsg').textContent = 'End time must be HH:MM:SS (24-hour), or leave it empty'; return; }
  if (end && end <= start) { $('#pbMsg').textContent = 'End time must be after the start time'; return; }
  pbEndAt = end;
  if (ME.recordSource === 'vps') {
    if (pbKey !== $('#pbCam').value + '|' + $('#pbDate').value) { const keep = $('#pbTime').value; await pbSearch(); $('#pbTime').value = keep; }
    let idx = pbItems.findIndex(it => it.start <= start && it.end > start);
    if (idx < 0) idx = pbItems.findIndex(it => it.start >= start);
    if (idx < 0) { $('#pbMsg').textContent = 'No VPS recording at or after that time.'; return; }
    playVps(idx, Math.max(0, secs(start, pbItems[idx].start)));
    return;
  }
  $('#pbMsg').textContent = 'Starting playback…';
  const r = await postJSON('/api/playback/start', { cam: $('#pbCam').value, start, end: pbEndAt || undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { $('#pbMsg').textContent = j.error || 'Playback failed'; return; }
  pbId = j.id;
  $('#pbMsg').textContent = 'Playback can take 5–10 seconds to start.';
  connect('pb', $('#pbVideo'), '/api/webrtc?pb=' + pbId, $('#pbSt'), false);
}
async function pbStop() {
  stopConn('pb');
  const v = $('#pbVideo');
  if (v.getAttribute('src')) { v.onended = null; v.onerror = null; v.ontimeupdate = null; v.pause(); v.removeAttribute('src'); v.load(); }
  $('#pbSt').hidden = true;
  if (pbId) { const id = pbId; pbId = null; await postJSON('/api/playback/stop', { id }).catch(() => {}); }
}
$('#btnSearch').addEventListener('click', pbSearch);
$('#btnPlay').addEventListener('click', pbPlay);
$('#btnStop').addEventListener('click', () => { pbStop(); $('#pbMsg').textContent = ''; });
window.addEventListener('beforeunload', () => { if (pbId) navigator.sendBeacon && navigator.sendBeacon('/api/playback/stop', new Blob([JSON.stringify({ id: pbId })], { type: 'application/json' })); });

/* ---------------- clips ---------------- */
let clipTimer;
async function clipCreate() {
  const start = pbStartValue();
  const end = pbEndValue();
  if (!start || !end) { $('#clipMsg').textContent = 'Enter both start and end time (HH:MM:SS, 24-hour)'; return; }
  const minutes = secs(end, start) / 60;
  if (minutes <= 0) { $('#clipMsg').textContent = 'End time must be after the start time'; return; }
  if (minutes > ME.maxClipMinutes) { $('#clipMsg').textContent = `A clip can be at most ${ME.maxClipMinutes} minutes - shorten the range`; return; }
  const r = await postJSON('/api/clips', { cam: $('#pbCam').value, start, minutes });
  const j = await r.json().catch(() => ({}));
  $('#clipMsg').textContent = r.ok ? 'Preparing clip… it will appear below.' : (j.error || 'Failed');
  clipsRefresh();
}
async function clipsRefresh() {
  clearTimeout(clipTimer);
  try {
    const j = await (await api('/api/clips')).json();
    const rows = j.clips.map(c => {
      const st = c.status === 'ready' ? '<span class="pill ok">Ready</span>'
        : c.status === 'running' ? '<span class="pill warn">Preparing…</span>'
          : `<span class="pill bad" title="${esc(c.error)}">Failed</span> <span class="muted small">${esc(c.error)}</span>`;
      const act = c.status === 'ready' ? `<a href="/api/clips/${esc(c.id)}/file"><button>Download (${(c.size / 1048576).toFixed(1)} MB)</button></a>` : '';
      const who = ME.role === 'admin' && c.user !== ME.username ? ` <span class="muted small">by ${esc(c.user)}</span>` : '';
      return `<tr><td>${esc(c.camName)}${who}</td><td>${esc(c.start.replace('T', ' '))}</td><td>${esc(c.minutes)}</td><td>${st}</td><td>${act}</td></tr>`;
    });
    $('#clipRows').innerHTML = rows.join('') || '<tr><td colspan="5" class="muted">No clips yet.</td></tr>';
    if (j.clips.some(c => c.status === 'running') && view === 'pb') clipTimer = setTimeout(clipsRefresh, 5000);
  } catch { /* ignore */ }
}
$('#btnClip').addEventListener('click', clipCreate);

/* ---------------- status ---------------- */
let statusTimer;
async function statusRefresh() {
  clearTimeout(statusTimer);
  try {
    const j = await (await api('/api/status')).json();
    $('#dvrState').innerHTML = j.dvr.online ? `<span class="pill ok">Online</span> <span class="muted small">${esc(j.dvr.model || '')}</span>` : '<span class="pill bad">Offline</span>';
    const vps = j.recMode === 'vps';
    $('#dvrNote').textContent = (j.dvr.note || '') + (vps ? `  Recording on the VPS: keeps ${j.recDays} days, max ${j.recMaxGB} GB${j.disk ? `, ${j.disk.freeGB} GB free on the server` : ''}.` : '');
    $('#recHead').hidden = !vps;
    $('#statusRows').innerHTML = j.cams.map(c => {
      const s = c.online === true ? '<span class="pill ok">Online</span>' : c.online === false ? '<span class="pill bad">Offline</span>' : (j.dvr.online ? '<span class="pill warn">On recorder</span>' : '<span class="pill bad">Unknown</span>');
      let rec = '';
      if (vps) {
        const r = c.recAgeSec == null ? '<span class="pill bad">Not recording</span>'
          : c.recAgeSec < 120 ? '<span class="pill ok">Recording</span>'
            : `<span class="pill bad">Stopped ${Math.round(c.recAgeSec / 60)} min ago</span>`;
        rec = `<td>${r} <span class="muted small">${esc(c.recGB)} GB${c.recOldest ? ' · from ' + esc(c.recOldest.replace('T', ' ').slice(0, 16)) : ''}</span></td>`;
      }
      return `<tr><td>${esc(c.name)}</td><td>${s}</td><td>${esc(c.viewers)}</td>${rec}</tr>`;
    }).join('');
  } catch { /* ignore */ }
  if (view === 'status') statusTimer = setTimeout(statusRefresh, 30000);
}

/* ---------------- admin ---------------- */
let CAMLIST = [];
const camBoxes = (selected = []) => CAMLIST.map(c => `<label><input type="checkbox" name="cam" value="${esc(c.id)}" ${selected.includes(c.id) ? 'checked' : ''}> ${esc(c.name)}</label>`).join('');
async function usersRefresh() {
  const j = await (await api('/api/admin/users')).json();
  CAMLIST = j.cameras;
  if (!$('#addCams').dataset.done) { $('#addCams').innerHTML = camBoxes([]); $('#addCams').dataset.done = 1; }
  const name = id => (CAMLIST.find(c => c.id === id) || {}).name || id;
  $('#userRows').innerHTML = j.users.map(u => `<tr>
    <td>${esc(u.username)}</td><td>${esc(u.role)}</td>
    <td class="small">${u.role === 'admin' ? 'All' : esc(u.cams.map(name).join(', ') || '—')}</td>
    <td>${u.disabled ? '<span class="pill bad">Disabled</span>' : '<span class="pill ok">Active</span>'}</td>
    <td><button class="ghost" data-act="edit" data-u="${esc(u.username)}">Edit</button><button class="ghost" data-act="pw" data-u="${esc(u.username)}">Reset password</button><button class="ghost" data-act="toggle" data-u="${esc(u.username)}" data-d="${u.disabled ? 1 : 0}">${u.disabled ? 'Enable' : 'Disable'}</button><button class="ghost" data-act="del" data-u="${esc(u.username)}">Delete</button></td>
  </tr>`).join('');
  $('#userRows').querySelectorAll('button').forEach(b => b.addEventListener('click', () => userAction(b.dataset.act, b.dataset.u, j.users.find(x => x.username === b.dataset.u), b.dataset.d === '1')));
}
function dialog(title, bodyHTML, onOk) {
  $('#dlgTitle').textContent = title;
  $('#dlgBody').innerHTML = bodyHTML;
  $('#dlgMsg').textContent = '';
  const d = $('#dlg');
  const handler = async e => {
    if (e.submitter && e.submitter.value === 'cancel') return;
    e.preventDefault();
    const err = await onOk($('#dlgForm'));
    if (err) $('#dlgMsg').textContent = err; else d.close();
  };
  $('#dlgForm').onsubmit = handler;
  d.showModal();
}
async function userAction(act, username, u, disabled) {
  const done = async r => { const j = await r.json().catch(() => ({})); if (!r.ok) return j.error || 'Failed'; usersRefresh(); return null; };
  if (act === 'pw') {
    dialog(`New password for ${username}`, '<label>New password<input name="pw" type="password" minlength="8" required></label>',
      f => postJSON('/api/admin/users/' + encodeURIComponent(username), { password: f.pw.value }, 'PUT').then(done));
  } else if (act === 'edit') {
    dialog(`Edit ${username}`, `<label>Role<select name="role"><option value="viewer" ${u.role === 'viewer' ? 'selected' : ''}>Viewer</option><option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin (all cameras)</option></select></label><div class="cams">${camBoxes(u.cams)}</div>`,
      f => postJSON('/api/admin/users/' + encodeURIComponent(username), { role: f.role.value, cams: [...f.querySelectorAll('input[name=cam]:checked')].map(x => x.value) }, 'PUT').then(done));
  } else if (act === 'toggle') {
    const r = await postJSON('/api/admin/users/' + encodeURIComponent(username), { disabled: !disabled }, 'PUT');
    const err = await done(r); if (err) alert(err);
  } else if (act === 'del') {
    if (!confirm(`Delete user ${username}?`)) return;
    const err = await done(await api('/api/admin/users/' + encodeURIComponent(username), { method: 'DELETE' })); if (err) alert(err);
  }
}
$('#addUser').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target;
  const r = await postJSON('/api/admin/users', { username: f.username.value.trim(), password: f.password.value, role: f.role.value, cams: [...f.querySelectorAll('input[name=cam]:checked')].map(x => x.value) });
  const j = await r.json().catch(() => ({}));
  $('#addMsg').textContent = r.ok ? 'User added' : (j.error || 'Failed');
  if (r.ok) { f.reset(); usersRefresh(); }
});
async function logRefresh() {
  const j = await (await api('/api/admin/log')).json();
  $('#logRows').innerHTML = j.entries.map(e => {
    const detail = [e.cam && `cam ${e.cam}`, e.start, e.date, e.minutes && `${e.minutes} min`, e.target && `user ${e.target}`].filter(Boolean).join(' · ');
    return `<tr><td class="small">${esc(new Date(e.t).toLocaleString())}</td><td>${esc(e.user)}</td><td>${esc(e.action)}</td><td class="small">${esc(detail)}</td><td class="small muted">${esc(e.ip)}</td></tr>`;
  }).join('') || '<tr><td colspan="5" class="muted">No entries.</td></tr>';
}
$('#btnLog').addEventListener('click', logRefresh);

/* ---------------- account ---------------- */
$('#btnLogout').addEventListener('click', async () => { stopAll(); await pbStop(); await fetch('/api/logout', { method: 'POST' }); location.href = '/login'; });
$('#btnPw').addEventListener('click', () => dialog('Change your password',
  '<label>Current password<input name="cur" type="password" required></label><label>New password (min 8)<input name="nw" type="password" minlength="8" required></label>',
  async f => { const r = await postJSON('/api/password', { current: f.cur.value, next: f.nw.value }); const j = await r.json().catch(() => ({})); return r.ok ? null : (j.error || 'Failed'); }));

/* ---------------- start ---------------- */
(async () => {
  ME = await (await api('/api/me')).json();
  $('#who').textContent = `${ME.username} (${ME.role})`;
  $('#navAdmin').hidden = ME.role !== 'admin';
  $('#pbCam').innerHTML = ME.cams.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  $('#pbDate').value = today();
  setView('live');
})();
