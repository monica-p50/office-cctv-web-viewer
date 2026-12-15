'use strict';
const fs = require('fs');
const path = require('path');

const BASE = __dirname;
const CONFIG_FILE = path.join(BASE, 'config.json');

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

// Percent-encode only the characters that would break the userinfo part of a URL.
function encCred(s) {
  return String(s).replace(/[%@:\/?#\s]/g,
    ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

function rtspBase(cfg) {
  const d = cfg.dvr;
  return `rtsp://${encCred(d.user)}:${encCred(d.pass)}@${d.host}:${d.rtspPort || 554}`;
}

module.exports = { BASE, CONFIG_FILE, loadConfig, encCred, rtspBase };
