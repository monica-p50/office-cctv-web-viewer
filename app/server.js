'use strict';
const express = require('express');
const cookieSession = require('cookie-session');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { BASE, loadConfig, rtspBase } = require('./common');

const CFG = loadConfig();
const DATA = path.join(BASE, 'data');
const CLIPS = path.join(BASE, 'clips');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(CLIPS, { recursive: true });
const USERS_FILE = path.join(DATA, 'users.json');
const LOG_FILE = path.join(DATA, 'access.log');
const G2R = 'http://127.0.0.1:1984';
const PORT = CFG.port || 3100;
const CAMS = CFG.cameras;
const MAX_CLIP_MIN = CFG.maxClipMinutes || 10;
const MAX_PLAYBACK = CFG.maxPlayback || 2;

/* ---------------- VPS recordings (5-minute MP4 segments written by cctv-rec@<cam>) ---------------- */
const REC_MODE = CFG.recordSource === 'vps';
const REC_DIR = CFG.recDir || '/opt/cctv/rec';
const SEG_RE = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})\.mp4$/;
const pad2 = n => String(n).padStart(2, '0');
const fmtLocal = ms => { const d = new Date(ms); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; };
function listSegments(cam, date) {
  const dir = path.join(REC_DIR, cam);
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return []; }
  const now = Date.now();
  const out = [];
  for (const f of files) {
    const m = f.match(SEG_RE);
    if (!m || (date && m[1] !== date)) continue;
    let st;
    try { st = fs.statSync(path.join(dir, f)); } catch { continue; }
    if (st.size < 20000 || now - st.mtimeMs < 30000) continue; // skip the segment still being written
    const start = `${m[1]}T${m[2]}:${m[3]}:${m[4]}`;
    let end = fmtLocal(st.mtimeMs);
    const cap = addSec(start, 15 * 60);
    if (end > cap || end < start) end = cap;
    out.push({ file: f, start, end, size: st.size, mtime: st.mtimeMs });
  }
  out.sort((a, b) => a.start.localeCompare(b.start));
  for (let i = 0; i + 1 < out.length; i++) if (out[i].end > out[i + 1].start) out[i].end = out[i + 1].start;
  return out;
}

/* ---------------- users ---------------- */
function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch { return { users: [] }; }
}
function saveUsers(d) {
  fs.writeFileSync(USERS_FILE + '.tmp', JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.renameSync(USERS_FILE + '.tmp', USERS_FILE);
}
const findUser = u => loadUsers().users.find(x => x.username === u);
const camById = id => CAMS.find(c => c.id === id);
const allowedCams = u => (u.role === 'admin' ? CAMS.map(c => c.id) : (u.cams || []).filter(camById));
const canSee = (u, id) => allowedCams(u).includes(id);
const publicUser = u => ({ username: u.username, role: u.role, cams: u.role === 'admin' ? CAMS.map(c => c.id) : (u.cams || []), disabled: !!u.disabled });

/* ---------------- audit log ---------------- */
function audit(req, action, extra = {}) {
  const line = JSON.stringify({ t: new Date().toISOString(), user: (req.session && req.session.user) || extra.user || '-', ip: req.ip, action, ...extra });
  fs.appendFile(LOG_FILE, line + '\n', () => {
    fs.stat(LOG_FILE, (e, st) => { if (!e && st.size > 5 * 1024 * 1024) fs.rename(LOG_FILE, LOG_FILE + '.1', () => {}); });
  });
}
const scrub = s => String(s).replace(/rtsp:\/\/[^@\s]+@/g, 'rtsp://***@');

/* ---------------- DVR (ISAPI with digest auth) ---------------- */
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
async function digestFetch(url, opts = {}) {
  const o = { ...opts, signal: AbortSignal.timeout(10000) };
  let r = await fetch(url, o);
  if (r.status !== 401) return r;
  const h = r.headers.get('www-authenticate') || '';
  const p = {};
  h.replace(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g, (m, k, v1, v2) => { p[k] = v1 !== undefined ? v1 : v2; });
  const u = new URL(url);
  const uri = u.pathname + u.search;
  const method = (opts.method || 'GET').toUpperCase();
  const { user, pass } = CFG.dvr;
  const ha1 = md5(`${user}:${p.realm}:${pass}`);
  const ha2 = md5(`${method}:${uri}`);
  const qop = p.qop ? p.qop.split(',')[0].trim() : null;
  const nc = '00000001';
  const cnonce = crypto.randomBytes(8).toString('hex');
  const response = qop ? md5(`${ha1}:${p.nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${p.nonce}:${ha2}`);
  let auth = `Digest username="${user}", realm="${p.realm}", nonce="${p.nonce}", uri="${uri}", response="${response}"`;
  if (qop) auth += `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"`;
  if (p.opaque) auth += `, opaque="${p.opaque}"`;
  return fetch(url, { ...o, signal: AbortSignal.timeout(10000), headers: { ...(opts.headers || {}), Authorization: auth } });
}
const isapi = p => `http://${CFG.dvr.host}:${CFG.dvr.httpPort || 80}${p}`;

/* ---------------- time helpers (DVR local time, no TZ math) ---------------- */
function normLocal(s) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(s)) return null;
  return s.length === 16 ? s + ':00' : s;
}
function addSec(local, sec) {
  const d = new Date(local + 'Z');
  d.setUTCSeconds(d.getUTCSeconds() + sec);
  return d.toISOString().slice(0, 19);
}
const hikTime = local => local.replace(/[-:]/g, '').slice(0, 15) + 'Z';
const playbackURL = (c, start, end) => `${rtspBase(CFG)}/Streaming/tracks/${c.track}/?starttime=${hikTime(start)}&endtime=${hikTime(end)}`;

/* ---------------- app ---------------- */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(cookieSession({
  name: 'cctv',
  keys: [CFG.sessionSecret],
  maxAge: 12 * 3600 * 1000,
  httpOnly: true,
  sameSite: 'lax',
  secure: CFG.cookieSecure !== false,
}));
app.use((req, res, next) => {
  res.set('X-Frame-Options', 'DENY');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  next();
});

function currentUser(req) {
  if (!req.session || !req.session.user) return null;
  const u = findUser(req.session.user);
  if (!u || u.disabled || (u.ver || 0) !== (req.session.ver || 0)) return null;
  return u;
}
function needAuth(req, res, next) {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: 'Login required' });
  req.user = u;
  next();
}
function needAdmin(req, res, next) {
  needAuth(req, res, () => (req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' })));
}

/* ---- pages ---- */
const PUB = path.join(BASE, 'public');
app.get('/', (req, res) => (currentUser(req) ? res.sendFile(path.join(PUB, 'index.html')) : res.redirect('/login')));
app.get('/login', (req, res) => res.sendFile(path.join(PUB, 'login.html')));
app.use('/static', express.static(path.join(PUB, 'static'), { maxAge: '1h' }));

/* ---- auth ---- */
const fails = new Map();
app.post('/api/login', express.json({ limit: '10kb' }), async (req, res) => {
  const f = fails.get(req.ip) || { n: 0, until: 0 };
  if (f.until > Date.now()) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  const { username, password } = req.body || {};
  const u = typeof username === 'string' ? findUser(username.trim()) : null;
  const ok = !!u && !u.disabled && typeof password === 'string' && await bcrypt.compare(password, u.hash);
  if (!ok) {
    f.n += 1;
    if (f.n >= 5) { f.until = Date.now() + 15 * 60e3; f.n = 0; }
    fails.set(req.ip, f);
    audit(req, 'login_failed', { user: String(username || '').slice(0, 50) });
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  fails.delete(req.ip);
  req.session = { user: u.username, ver: u.ver || 0 };
  audit(req, 'login', { user: u.username });
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { if (req.session && req.session.user) audit(req, 'logout'); req.session = null; res.json({ ok: true }); });
app.get('/api/me', needAuth, (req, res) => {
  res.json({
    username: req.user.username,
    role: req.user.role,
    cams: allowedCams(req.user).map(id => { const c = camById(id); return { id: c.id, name: c.name }; }),
    maxClipMinutes: MAX_CLIP_MIN,
    recordSource: REC_MODE ? 'vps' : 'dvr',
    recDays: CFG.recDays || 3,
  });
});
app.post('/api/password', needAuth, express.json({ limit: '10kb' }), async (req, res) => {
  const { current, next: nw } = req.body || {};
  if (!(await bcrypt.compare(String(current || ''), req.user.hash))) return res.status(400).json({ error: 'Current password is wrong' });
  if (typeof nw !== 'string' || nw.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
  const d = loadUsers();
  const u = d.users.find(x => x.username === req.user.username);
  u.hash = await bcrypt.hash(nw, 12);
  u.ver = (u.ver || 0) + 1;
  saveUsers(d);
  req.session = { user: u.username, ver: u.ver };
  audit(req, 'password_changed');
  res.json({ ok: true });
});

/* ---- WebRTC signalling (proxied to go2rtc, only after permission check) ---- */
const pbSessions = new Map(); // id -> { name, user, cam, created }
app.post('/api/webrtc', needAuth, express.text({ type: () => true, limit: '200kb' }), async (req, res) => {
  let src;
  if (req.query.cam) {
    const c = camById(String(req.query.cam));
    if (!c || !canSee(req.user, c.id)) return res.status(403).json({ error: 'No access to this camera' });
    src = c.id;
    audit(req, 'live', { cam: c.id });
  } else if (req.query.pb) {
    const s = pbSessions.get(String(req.query.pb));
    if (!s || s.user !== req.user.username) return res.status(403).json({ error: 'Playback session not found' });
    src = s.name;
  } else {
    return res.status(400).json({ error: 'cam or pb required' });
  }
  try {
    const r = await fetch(`${G2R}/api/webrtc?src=${encodeURIComponent(src)}`, {
      method: 'POST',
      headers: { 'Content-Type': req.get('content-type') || 'application/sdp' },
      body: req.body,
      signal: AbortSignal.timeout(20000),
    });
    const txt = await r.text();
    res.status(r.status).type(r.headers.get('content-type') || 'application/sdp').send(txt);
  } catch {
    res.status(502).json({ error: 'Stream server not responding' });
  }
});

/* ---- recordings search ---- */
app.get('/api/recordings', needAuth, async (req, res) => {
  const c = camById(String(req.query.cam || ''));
  if (!c || !canSee(req.user, c.id)) return res.status(403).json({ error: 'No access to this camera' });
  const date = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'Pick a date' });
  if (REC_MODE) {
    const items = listSegments(c.id, date).map(x => ({ start: x.start, end: x.end, file: x.file }));
    audit(req, 'search', { cam: c.id, date });
    return res.json({ items, source: 'vps' });
  }
  const xml = '<?xml version="1.0" encoding="utf-8"?><CMSearchDescription>'
    + `<searchID>${crypto.randomUUID().toUpperCase()}</searchID>`
    + `<trackList><trackID>${c.track}</trackID></trackList>`
    + `<timeSpanList><timeSpan><startTime>${date}T00:00:00Z</startTime><endTime>${date}T23:59:59Z</endTime></timeSpan></timeSpanList>`
    + '<maxResults>200</maxResults><searchResultPostion>0</searchResultPostion>'
    + '<metadataList><metadataDescriptor>//recordType.meta.std-cgi.com</metadataDescriptor></metadataList>'
    + '</CMSearchDescription>';
  try {
    const r = await digestFetch(isapi('/ISAPI/ContentMgmt/search'), { method: 'POST', headers: { 'Content-Type': 'application/xml' }, body: xml });
    const t = await r.text();
    if (r.status === 401 || r.status === 403) return res.status(502).json({ error: 'DVR refused the search. Give the DVR user "Remote: Playback" permission.' });
    if (!r.ok) return res.status(502).json({ error: `DVR returned HTTP ${r.status}` });
    const items = [];
    const re = /<searchMatchItem>([\s\S]*?)<\/searchMatchItem>/g;
    let m;
    while ((m = re.exec(t))) {
      const s = (m[1].match(/<startTime>([^<]+)</) || [])[1];
      const e = (m[1].match(/<endTime>([^<]+)</) || [])[1];
      if (s && e) items.push({ start: s.replace('Z', '').slice(0, 19), end: e.replace('Z', '').slice(0, 19) });
    }
    items.sort((a, b) => a.start.localeCompare(b.start));
    audit(req, 'search', { cam: c.id, date });
    res.json({ items });
  } catch {
    res.status(502).json({ error: 'DVR not reachable' });
  }
});

/* ---- VPS segment file (played directly by the browser) ---- */
app.get('/api/rec/:cam/:file', needAuth, (req, res) => {
  const c = camById(req.params.cam);
  if (!REC_MODE || !c || !canSee(req.user, c.id)) return res.status(403).send('No access');
  if (!SEG_RE.test(req.params.file)) return res.status(404).send('Not found');
  const p = path.join(REC_DIR, c.id, req.params.file);
  if (!fs.existsSync(p)) return res.status(404).send('Recording no longer available');
  const range = req.headers.range || '';
  if (!range || /^bytes=0-/.test(range)) audit(req, 'playback', { cam: c.id, start: req.params.file.replace('.mp4', '') });
  res.sendFile(p, { headers: { 'Cache-Control': 'private, max-age=300' } });
});

/* ---- playback ---- */
async function closePb(id) {
  const s = pbSessions.get(id);
  if (!s) return;
  pbSessions.delete(id);
  await fetch(`${G2R}/api/streams?src=${encodeURIComponent(s.name)}`, { method: 'DELETE' }).catch(() => {});
}
app.post('/api/playback/start', needAuth, express.json({ limit: '10kb' }), async (req, res) => {
  const c = camById(String((req.body || {}).cam || ''));
  if (!c || !canSee(req.user, c.id)) return res.status(403).json({ error: 'No access to this camera' });
  const start = normLocal(String((req.body || {}).start || ''));
  if (!start) return res.status(400).json({ error: 'Pick a start time' });
  for (const [id, s] of pbSessions) if (s.user === req.user.username) await closePb(id);
  if (pbSessions.size >= MAX_PLAYBACK) return res.status(429).json({ error: 'Too many people are using playback right now. Try again shortly.' });
  const id = crypto.randomBytes(8).toString('hex');
  const name = 'pb_' + id;
  const w = CFG.playbackWidth || 0;
  const endReq = normLocal(String((req.body || {}).end || ''));
  const pbEnd = endReq && endReq > start ? endReq : addSec(start, 6 * 3600);
  const src = `ffmpeg:${playbackURL(c, start, pbEnd)}#video=h264${w ? `#width=${w}` : ''}`;
  const r = await fetch(`${G2R}/api/streams?name=${encodeURIComponent(name)}&src=${encodeURIComponent(src)}`, { method: 'PUT' }).catch(() => null);
  if (!r || !r.ok) return res.status(502).json({ error: 'Could not start playback' });
  pbSessions.set(id, { name, user: req.user.username, cam: c.id, created: Date.now() });
  audit(req, 'playback', { cam: c.id, start });
  res.json({ id });
});
app.post('/api/playback/stop', needAuth, express.json({ limit: '10kb' }), async (req, res) => {
  const id = String((req.body || {}).id || '');
  const s = pbSessions.get(id);
  if (s && s.user === req.user.username) await closePb(id);
  res.json({ ok: true });
});
setInterval(() => { for (const [id, s] of pbSessions) if (Date.now() - s.created > 2 * 3600e3) closePb(id); }, 60e3);

/* ---- clips (MP4 download, copied straight from the DVR recording) ---- */
const jobs = new Map();
app.post('/api/clips', needAuth, express.json({ limit: '10kb' }), (req, res) => {
  const b = req.body || {};
  const c = camById(String(b.cam || ''));
  if (!c || !canSee(req.user, c.id)) return res.status(403).json({ error: 'No access to this camera' });
  const start = normLocal(String(b.start || ''));
  const dur = Math.round(Number(b.minutes) * 60);
  if (!start || !(dur >= 5 && dur <= MAX_CLIP_MIN * 60)) return res.status(400).json({ error: `Clip must be between 5 seconds and ${MAX_CLIP_MIN} minutes` });
  if ([...jobs.values()].filter(j => j.status === 'running').length >= 2) return res.status(429).json({ error: 'Two clips are already being prepared. Wait for them to finish.' });
  const id = crypto.randomBytes(8).toString('hex');
  const file = path.join(CLIPS, `${c.id}_${start.replace(/[-:]/g, '').replace('T', '_')}_${id}.mp4`);
  let args;
  if (REC_MODE) {
    const endT = addSec(start, dur);
    const segs = listSegments(c.id, null).filter(x => x.end > start && x.start < endT);
    if (!segs.length) return res.status(404).json({ error: 'No VPS recording for that time' });
    const list = path.join(CLIPS, id + '.txt');
    fs.writeFileSync(list, segs.map(x => `file '${path.join(REC_DIR, c.id, x.file)}'`).join('\n') + '\n');
    const offset = Math.max(0, (Date.parse(start + 'Z') - Date.parse(segs[0].start + 'Z')) / 1000);
    args = ['-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list,
      '-ss', String(offset), '-t', String(dur), '-map', '0:v:0', '-c', 'copy', '-movflags', '+faststart', '-y', file];
  } else {
    args = ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp',
      '-i', playbackURL(c, start, addSec(start, dur)), '-t', String(dur), '-map', '0:v:0', '-c', 'copy',
      '-movflags', '+faststart', '-y', file];
  }
  const ff = spawn('ffmpeg', args);
  const job = { id, user: req.user.username, cam: c.id, start, minutes: Math.round(dur / 6) / 10, status: 'running', file, created: Date.now(), error: '' };
  jobs.set(id, job);
  let err = '';
  ff.stderr.on('data', d => { err = (err + d).slice(-4000); });
  ff.on('error', e => { err += String(e); });
  const killer = setTimeout(() => ff.kill('SIGINT'), (dur + 180) * 1000);
  ff.on('close', () => {
    clearTimeout(killer);
    try { fs.unlinkSync(path.join(CLIPS, id + '.txt')); } catch { /* none */ }
    let size = 0;
    try { size = fs.statSync(file).size; } catch { /* none */ }
    if (size > 20000) { job.status = 'ready'; job.size = size; } else {
      job.status = 'failed';
      job.error = scrub(err.split('\n').filter(Boolean).pop() || 'No recording found for that time');
      try { fs.unlinkSync(file); } catch { /* none */ }
    }
  });
  audit(req, 'clip_request', { cam: c.id, start, minutes: dur / 60 });
  res.json({ id });
});
app.get('/api/clips', needAuth, (req, res) => {
  const list = [...jobs.values()]
    .filter(j => req.user.role === 'admin' || j.user === req.user.username)
    .sort((a, b) => b.created - a.created)
    .map(j => ({ id: j.id, user: j.user, cam: j.cam, camName: (camById(j.cam) || {}).name, start: j.start, minutes: j.minutes, status: j.status, error: j.error, size: j.size || 0 }));
  res.json({ clips: list });
});
app.get('/api/clips/:id/file', needAuth, (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j || j.status !== 'ready' || (req.user.role !== 'admin' && j.user !== req.user.username)) return res.status(404).send('Clip not found');
  audit(req, 'clip_download', { cam: j.cam, start: j.start });
  res.download(j.file, path.basename(j.file).replace(/_[0-9a-f]{16}\.mp4$/, '.mp4'));
});
setInterval(() => {
  for (const [id, j] of jobs) {
    if (j.status !== 'running' && Date.now() - j.created > 24 * 3600e3) { try { fs.unlinkSync(j.file); } catch { /* gone */ } jobs.delete(id); }
  }
  for (const f of fs.readdirSync(CLIPS)) {
    const p = path.join(CLIPS, f);
    try { if (Date.now() - fs.statSync(p).mtimeMs > 26 * 3600e3) fs.unlinkSync(p); } catch { /* ignore */ }
  }
}, 3600e3);

/* ---- status ---- */
let statusCache = { t: 0, data: null };
async function buildStatus() {
  const out = { time: new Date().toISOString(), dvr: { online: false }, cams: {}, recMode: REC_MODE ? 'vps' : 'dvr' };
  try {
    const r = await digestFetch(isapi('/ISAPI/System/deviceInfo'));
    const t = await r.text();
    out.dvr.online = r.status < 500;
    out.dvr.model = (t.match(/<model>([^<]+)</) || [])[1] || '';
  } catch { out.dvr.online = false; }
  let proxy = null;
  if (out.dvr.online) {
    try {
      const r = await digestFetch(isapi('/ISAPI/ContentMgmt/InputProxy/channels/status'));
      if (r.ok) proxy = await r.text();
      else out.dvr.note = 'IP camera status needs the DVR user permission "Remote: Log Search / Interrogate Working Status"';
    } catch { /* ignore */ }
  }
  let streams = {};
  try { streams = await (await fetch(`${G2R}/api/streams`, { signal: AbortSignal.timeout(5000) })).json(); } catch { /* ignore */ }
  for (const c of CAMS) {
    const s = { id: c.id, name: c.name, online: null };
    if (!out.dvr.online) s.online = false;
    else if (c.ip && proxy) {
      const block = proxy.split(/<InputProxyChannelStatus[\s>]/).slice(1).find(b => b.includes(`<ipAddress>${c.ip}<`));
      if (block) s.online = /<online>true<\/online>/.test(block);
    }
    const st = streams && streams[c.id];
    s.viewers = st && Array.isArray(st.consumers) ? st.consumers.length : 0;
    if (REC_MODE) {
      let newest = 0, bytes = 0, n = 0;
      try {
        for (const f of fs.readdirSync(path.join(REC_DIR, c.id))) {
          const fst = fs.statSync(path.join(REC_DIR, c.id, f));
          bytes += fst.size; n += 1;
          if (fst.mtimeMs > newest) newest = fst.mtimeMs;
        }
      } catch { /* no folder yet */ }
      s.recAgeSec = newest ? Math.round((Date.now() - newest) / 1000) : null;
      s.recGB = +(bytes / 1073741824).toFixed(1);
      s.recOldest = null;
      if (n) { const segs = listSegments(c.id, null); if (segs.length) s.recOldest = segs[0].start; }
    }
    out.cams[c.id] = s;
  }
  return out;
}
app.get('/api/status', needAuth, async (req, res) => {
  if (!statusCache.data || Date.now() - statusCache.t > 20000) statusCache = { t: Date.now(), data: await buildStatus() };
  const d = statusCache.data;
  const allowed = allowedCams(req.user);
  let disk = null;
  if (REC_MODE) { try { const f = fs.statfsSync(REC_DIR); disk = { freeGB: Math.round(f.bavail * f.bsize / 1073741824) }; } catch { /* ignore */ } }
  res.json({ time: d.time, dvr: d.dvr, recMode: d.recMode, recDays: CFG.recDays || 3, recMaxGB: CFG.recMaxGB || 90, disk, cams: allowed.map(id => d.cams[id]).filter(Boolean) });
});

/* ---- admin: users + access log ---- */
const validName = s => typeof s === 'string' && /^[A-Za-z0-9._-]{3,32}$/.test(s);
const cleanCams = a => (Array.isArray(a) ? a.filter(id => camById(id)) : []);
app.get('/api/admin/users', needAdmin, (req, res) => res.json({ users: loadUsers().users.map(publicUser), cameras: CAMS.map(c => ({ id: c.id, name: c.name })) }));
app.post('/api/admin/users', needAdmin, express.json({ limit: '10kb' }), async (req, res) => {
  const { username, password, role, cams } = req.body || {};
  if (!validName(username)) return res.status(400).json({ error: 'Username: 3-32 letters, numbers, dot, dash or underscore' });
  if (typeof password !== 'string' || password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  const d = loadUsers();
  if (d.users.some(u => u.username === username)) return res.status(400).json({ error: 'User already exists' });
  d.users.push({ username, hash: await bcrypt.hash(password, 12), role: role === 'admin' ? 'admin' : 'viewer', cams: cleanCams(cams), ver: 0 });
  saveUsers(d);
  audit(req, 'user_created', { target: username });
  res.json({ ok: true });
});
app.put('/api/admin/users/:u', needAdmin, express.json({ limit: '10kb' }), async (req, res) => {
  const d = loadUsers();
  const u = d.users.find(x => x.username === req.params.u);
  if (!u) return res.status(404).json({ error: 'No such user' });
  const b = req.body || {};
  const admins = d.users.filter(x => x.role === 'admin' && !x.disabled);
  const losingAdmin = u.role === 'admin' && ((b.role && b.role !== 'admin') || b.disabled === true);
  if (losingAdmin && admins.length <= 1) return res.status(400).json({ error: 'Keep at least one active admin' });
  if (b.password !== undefined) {
    if (typeof b.password !== 'string' || b.password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    u.hash = await bcrypt.hash(b.password, 12);
    u.ver = (u.ver || 0) + 1;
  }
  if (b.role) u.role = b.role === 'admin' ? 'admin' : 'viewer';
  if (b.cams) u.cams = cleanCams(b.cams);
  if (b.disabled !== undefined) { u.disabled = !!b.disabled; u.ver = (u.ver || 0) + 1; }
  saveUsers(d);
  audit(req, 'user_updated', { target: u.username, changed: Object.keys(b).filter(k => k !== 'password').concat(b.password ? ['password'] : []) });
  res.json({ ok: true });
});
app.delete('/api/admin/users/:u', needAdmin, (req, res) => {
  const d = loadUsers();
  const u = d.users.find(x => x.username === req.params.u);
  if (!u) return res.status(404).json({ error: 'No such user' });
  if (u.username === req.user.username) return res.status(400).json({ error: 'You cannot delete yourself' });
  if (u.role === 'admin' && d.users.filter(x => x.role === 'admin' && !x.disabled).length <= 1) return res.status(400).json({ error: 'Keep at least one active admin' });
  d.users = d.users.filter(x => x !== u);
  saveUsers(d);
  audit(req, 'user_deleted', { target: u.username });
  res.json({ ok: true });
});
// ---- add camera (admin only) ----
const CAM_CFG = path.join(__dirname, 'config.json');
const CAM_TRIGGER = path.join(__dirname, 'apply.trigger');
function validRtsp(u) {
  if (typeof u !== 'string' || u.length > 300 || /[\s'"`\\;|&$<>#]/.test(u)) return false;
  let x; try { x = new URL(u); } catch (e) { return false; }
  if (x.protocol !== 'rtsp:') return false;
  const m = x.hostname.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/); if (!m) return false;
  const a = +m[1], b = +m[2];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
app.get('/admin/cameras', needAdmin, (req, res) => res.sendFile(path.join(PUB, 'addcam.html')));
app.post('/api/admin/cameras', needAdmin, express.json({ limit: '10kb' }), (req, res) => {
  const b = req.body || {};
  const id = String(b.id || '').toLowerCase().trim(), name = String(b.name || '').trim();
  const live = String(b.live || '').trim(), track = String(b.track || '').trim(), direct = String(b.direct || '').trim();
  const bad = m => res.status(400).json({ error: m });
  if (!/^[a-z][a-z0-9]{0,11}$/.test(id)) return bad('ID: 1-12 lowercase letters or digits, starting with a letter');
  if (!name || name.length > 60 || /[\u0000-\u001f]/.test(name)) return bad('Name: 1-60 characters');
  if (!live && !direct) return bad('Give a DVR channel or a direct RTSP address');
  if (live && (!/^\d{3,4}$/.test(live) || (track && !/^\d{3,4}$/.test(track)))) return bad('DVR channels must be 3-4 digits, for example 1202');
  if (direct && !validRtsp(direct)) return bad('Direct address must be rtsp://user:password@private-IP:port/path. No spaces or # ; | & $ < > quotes; write & in a password as %26');
  let cfg; try { cfg = JSON.parse(fs.readFileSync(CAM_CFG, 'utf8')); } catch (e) { return res.status(500).json({ error: 'Cannot read config' }); }
  if (cfg.cameras.some(c => c.id === id)) return res.status(409).json({ error: 'That ID already exists' });
  if (cfg.cameras.length >= 16) return bad('Limit of 16 cameras reached');
  const cam = { id, name };
  if (live) { cam.live = live; cam.track = track || live.slice(0, -1) + '1'; }
  if (direct) cam.direct = direct;
  cfg.cameras.push(cam);
  const tmp = CAM_CFG + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 }); fs.renameSync(tmp, CAM_CFG);
  fs.writeFileSync(CAM_TRIGGER, String(Date.now()));
  audit(req, 'camera_add', { id, name });
  res.json({ ok: true });
});
app.get('/api/admin/log', needAdmin, (req, res) => {
  let text = '';
  try {
    const st = fs.statSync(LOG_FILE);
    const len = Math.min(st.size, 512 * 1024);
    const fd = fs.openSync(LOG_FILE, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    text = buf.toString('utf8');
  } catch { /* empty */ }
  const lines = text.split('\n').filter(Boolean).slice(-500).reverse();
  res.json({ entries: lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) });
});

app.use((err, req, res, next) => { console.error(scrub(err && err.stack || err)); res.status(500).json({ error: 'Server error' }); });

app.listen(PORT, '127.0.0.1', () => console.log(`CCTV web app on 127.0.0.1:${PORT} (${CAMS.length} cameras)`));
