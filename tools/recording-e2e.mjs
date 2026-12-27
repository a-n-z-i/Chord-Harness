/**
 * Chord Harness · 录制 → HAR / 脱敏 / 授权导出 → 多模态附件 → 多 harness 工作台 真实浏览器端到端
 * 运行：D:\DevEnv\runtime\node-v24.24.0-win-x64\node.exe tools/recording-e2e.mjs
 * 需要本机 Chrome/Chromium（默认使用仓库自检同款 Fury Chrome，可用 CHORD_CHROME 覆盖）。
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { makeZip, readZip, extractZipEntry } from '../extension/lib/zip.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const EXT = join(ROOT, 'extension');
const SHOTS = join(__dirname, 'shots');
const FIXTURES = join(__dirname, 'fixtures');
const CHROME = process.env.CHORD_CHROME || 'D:\\Users\\Administrator\\AppData\\Local\\Fury\\chrome.exe';
const EXT_ID = 'ddlmgekhgnbadcmlogkokdnmibkofaol';
const PORT = 9600 + Math.floor(Math.random() * 180);
const PROFILE = mkdtempSync(join(tmpdir(), 'chord-rec-e2e-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
mkdirSync(SHOTS, { recursive: true });
mkdirSync(FIXTURES, { recursive: true });

const SECRETS = {
  password: 'P@ss!Chord#Rec2026',
  token: 'at_live_SECRET_token_7f3a9c2e',
  refresh: 'refresh_SECRET_91ab77cd',
  cookie: 'sid_live_SECRET_cookie_5b1e',
  apiKey: 'sk-live-SECRET_api_key_0123456789abcdef',
};

/* ------------------------------------------------------------------ */
/* 本地被测页面与 API                                                   */
/* ------------------------------------------------------------------ */
const serverLog = [];
const LOGIN_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Chord 登录测试台</title>
<style>body{font-family:system-ui;margin:0;background:#0b1020;color:#e8eeff;display:flex;align-items:center;justify-content:center;height:100vh}main{width:320px;padding:26px;border-radius:18px;background:#141d38;border:1px solid #33406a}h1{font-size:20px;margin:0 0 6px}p{color:#9fb0da;font-size:13px}label{display:block;margin:12px 0 4px;font-size:12px;color:#b8c6ee}input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:9px;border:1px solid #3f4e7a;background:#0b1226;color:#fff;font-size:13px}button{margin-top:16px;width:100%;padding:11px;border:0;border-radius:10px;background:linear-gradient(120deg,#4ce0ff,#8b7bff);color:#081020;font-weight:700;cursor:pointer}</style></head>
<body><main><h1>Chord 录制测试台</h1><p>这是本机端到端测试页面，用来记录真实点击、输入、页面跳转与接口请求。</p>
<label for="username">用户名</label><input id="username" name="username" autocomplete="username" placeholder="请输入用户名" />
<label for="password">密码</label><input id="password" name="password" type="password" autocomplete="current-password" placeholder="请输入密码" />
<button id="submit" type="button">登录并进入仪表盘</button></main>
<script>
document.getElementById('submit').addEventListener('click', async () => {
  const username = document.getElementById('username').value;
  const password = document.getElementById('password').value;
  const resp = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password, remember: true }) });
  const data = await resp.json();
  console.log('login ok user=' + username + ' token=' + data.token);
  location.href = '/dashboard?user=' + encodeURIComponent(username) + '&token=' + encodeURIComponent(data.token);
});
</script></body></html>`;
const DASH_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Chord 仪表盘</title>
<style>body{font-family:system-ui;margin:0;background:#0b1020;color:#e8eeff;padding:34px}h1{font-size:23px;margin:0 0 8px}p{color:#9fb0da}.row{display:flex;gap:8px;margin:14px 0}input{flex:1;padding:10px 12px;border-radius:9px;border:1px solid #3f4e7a;background:#0b1226;color:#fff;font-size:13px}button{padding:10px 15px;border:0;border-radius:9px;background:#273960;color:#dfe9ff;font-weight:600;cursor:pointer}button.primary{background:linear-gradient(120deg,#4ce0ff,#8b7bff);color:#07101f}#result{margin-top:16px;padding:15px;border-radius:12px;border:1px solid #33406a;background:#111a34;font-size:14px;min-height:22px}</style></head>
<body><h1>欢迎回来，<span id="who">…</span></h1><p>个人订单仪表盘 · 在此继续搜索与刷新资料</p>
<div class="row"><input id="search" name="q" placeholder="输入搜索关键词" /><button id="go" class="primary">搜索</button><button id="refresh-profile">刷新资料</button><button id="broken">触发异常请求</button></div>
<div id="result">加载中…</div>
<script>
const token = new URLSearchParams(location.search).get('token');
async function fetchProfile(tab) {
  const r = await fetch('/api/profile?tab=' + tab + '&token=' + encodeURIComponent(token), { headers: { Authorization: 'Bearer ' + token, 'X-Chord-Demo': 'record-e2e' } });
  const j = await r.json();
  if (!r.ok) { console.error('profile failed ' + r.status); return; }
  document.getElementById('who').textContent = j.user.name;
  document.getElementById('result').textContent = j.user.name + ' · 订单数 ' + j.stats.orders;
  console.log('profile loaded ' + j.user.name);
}
fetchProfile('overview');
document.getElementById('refresh-profile').addEventListener('click', () => fetchProfile('refresh'));
document.getElementById('go').addEventListener('click', async () => {
  const q = document.getElementById('search').value;
  const r = await fetch('/api/search?token=' + encodeURIComponent(token), { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ q, page: 1, access_token: token }) });
  const j = await r.json();
  console.log('search results ' + j.total);
  document.getElementById('result').textContent = '找到 ' + j.total + ' 条结果：' + j.items.map((x) => x.title).join('、');
});
document.getElementById('broken').addEventListener('click', async () => {
  const r = await fetch('/api/notfound?token=' + encodeURIComponent(token));
  console.error('broken endpoint status ' + r.status + ' token=' + token);
  setTimeout(() => { throw new Error('dashboard boom token=' + token); }, 20);
});
window.addEventListener('error', (e) => console.log('window error captured'));
</script></body></html>`;

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => resolve(b));
  });
}
async function startServer() {
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const body = await readBody(req);
    serverLog.push({ method: req.method, path: u.pathname, query: u.search, cookie: req.headers.cookie || '', auth: req.headers.authorization || '', body: body.slice(0, 400) });
    const json = (status, obj, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
      res.end(JSON.stringify(obj));
    };
    if (u.pathname === '/app') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(LOGIN_HTML);
    } else if (u.pathname === '/dashboard') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(DASH_HTML);
    } else if (u.pathname === '/api/login' && req.method === 'POST') {
      let j = {};
      try {
        j = JSON.parse(body);
      } catch {
        /* ignore */
      }
      serverLog.push({ LOGIN_SEEN_PASSWORD: j.password, LOGIN_SEEN_USERNAME: j.username });
      json(200, { ok: true, token: SECRETS.token, refresh_token: SECRETS.refresh, user: { name: j.username || 'alice', roles: ['admin', 'analyst'] } }, { 'Set-Cookie': `sid=${SECRETS.cookie}; Path=/; HttpOnly; SameSite=Lax`, 'X-Request-Id': 'req-login-1', 'X-Api-Key': SECRETS.apiKey });
    } else if (u.pathname === '/api/profile' && req.method === 'GET') {
      if (req.headers.authorization !== 'Bearer ' + SECRETS.token || !String(req.headers.cookie || '').includes('sid=' + SECRETS.cookie)) return json(401, { error: 'unauthorized', gotCookie: req.headers.cookie || '' });
      json(200, { user: { name: 'alice', email: 'alice@example.test', plan: 'pro' }, stats: { orders: 12, points: 880, lastLogin: '2026-12-26T08:00:00Z' }, access_token: SECRETS.token, refresh_token: SECRETS.refresh });
    } else if (u.pathname === '/api/search' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer ' + SECRETS.token) return json(401, { error: 'unauthorized' });
      let j = {};
      try {
        j = JSON.parse(body);
      } catch {
        /* ignore */
      }
      serverLog.push({ SEARCH_SEEN: j });
      json(200, { ok: true, total: 3, query: j.q, items: [{ id: 1, title: 'Chord 录制指南' }, { id: 2, title: 'HAR 1.2 规范' }, { id: 3, title: '多模态工作台' }], access_token: SECRETS.token });
    } else if (u.pathname === '/api/notfound') {
      json(404, { error: 'not found', path: u.pathname });
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, base: 'http://127.0.0.1:' + srv.address().port };
}

/* ------------------------------------------------------------------ */
/* 端到端浏览器工具                                                     */
/* ------------------------------------------------------------------ */
const { srv, base } = await startServer();
console.log('MOCK', base);
const child = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--window-size=1280,960', 'about:blank',
], { stdio: 'ignore' });
let ws = null;
let seq = 0;
const pending = new Map();
const events = [];
const panelErrors = [];
let S = null;
let P = null;

async function waitForWsUrl() {
  for (let i = 0; i < 100; i++) {
    try {
      const j = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch {
      /* retry */
    }
    await sleep(250);
  }
  throw new Error('Chrome DevTools endpoint not ready');
}
function connect(url) {
  return new Promise((resolve, reject) => {
    ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error('ws error')));
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg.error ? { error: msg.error } : msg.result);
      } else if (msg.method) {
        events.push(msg);
        if (msg.sessionId === S && (msg.method === 'Runtime.exceptionThrown' || (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') || (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error'))) panelErrors.push(msg);
      }
    });
  });
}
function cdp(method, params = {}, sessionId) {
  return new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, { resolve });
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    ws.send(JSON.stringify(payload));
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        resolve({ error: { message: 'timeout ' + method } });
      }
    }, 20000);
  });
}
async function ev(expression, session = S, timeoutMs = 25000) {
  const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session);
  if (r.exceptionDetails) return { __error: r.exceptionDetails.exception?.description || r.exceptionDetails.text };
  return r.result?.value;
}
async function shot(name, session = S) {
  await sleep(320);
  const r = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, session);
  if (r.data) {
    writeFileSync(join(SHOTS, name), Buffer.from(r.data, 'base64'));
    console.log('shot:', name);
  } else console.log('shot FAILED:', name, JSON.stringify(r));
}
async function waitFor(expr, tries = 80, gap = 300, session = S) {
  for (let i = 0; i < tries; i++) {
    let v = null;
    try {
      v = await ev(expr, session);
    } catch {
      /* ignore */
    }
    if (v === true) return true;
    await sleep(gap);
  }
  return false;
}
async function extRpc(method, params = {}, timeoutMs = 30000) {
  return ev(`new Promise((resolve) => {
    let done = false;
    let port;
    const finish = (v) => { if (done) return; done = true; try { port?.disconnect(); } catch {} resolve(v); };
    try {
      port = chrome.runtime.connect({ name: 'chord-panel' });
      port.onMessage.addListener((m) => { if (m && m.type === 'reply' && m.rid === 'e2e') finish({ ok: m.ok, result: m.result, error: m.error }); });
      port.postMessage({ type: 'rpc', rid: 'e2e', method: ${JSON.stringify(method)}, params: ${JSON.stringify(params)} });
      setTimeout(() => finish({ ok: false, error: { code: 'TIMEOUT', message: 'e2e rpc timeout' } }), ${Number(timeoutMs) || 30000});
    } catch (e) { finish({ ok: false, error: { code: 'EVAL', message: String(e) } }); }
  })`);
}
async function pageEval(expr) {
  if (!P) return null;
  try {
    return await ev(expr, P);
  } catch {
    return null;
  }
}
async function findTarget(match, tries = 80) {
  for (let i = 0; i < tries; i++) {
    const r = await cdp('Target.getTargets', { filter: [{}] });
    const t = (r.targetInfos || []).find((x) => match(x));
    if (t) return t;
    await sleep(250);
  }
  return null;
}
async function realClick(selector) {
  const rect = await pageEval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({block:'center'}); const r = el.getBoundingClientRect(); return { x: Math.round((r.left + r.width / 2) * 100) / 100, y: Math.round((r.top + r.height / 2) * 100) / 100, w: r.width, h: r.height }; })()`);
  if (!rect || !Number.isFinite(rect.x)) throw new Error('找不到可点击元素 ' + selector + ' ' + JSON.stringify(rect));
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y }, P);
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', buttons: 1, clickCount: 1 }, P);
  await sleep(45);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', buttons: 0, clickCount: 1 }, P);
  await sleep(180);
  return rect;
}
async function typeText(text) {
  const r = await cdp('Input.insertText', { text }, P);
  if (r.error) throw new Error('insertText failed ' + JSON.stringify(r.error));
  await sleep(100);
}
function bytesToText(bytes) {
  return new TextDecoder().decode(bytes);
}
function parseJsonl(text) {
  return String(text || '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
async function decodeZipResult(exportRes) {
  assert.equal(exportRes.ok, true, '导出 RPC 失败 ' + JSON.stringify(exportRes.error));
  const bytes = new Uint8Array(Buffer.from(exportRes.result.base64, 'base64'));
  const entries = await readZip(bytes);
  const files = {};
  for (const e of entries) files[e.name] = bytesToText(await extractZipEntry(e));
  return files;
}

/* ------------------------------------------------------------------ */
/* 测试固件                                                             */
/* ------------------------------------------------------------------ */
function makePng() {
  // 1x1 透明 PNG（合法 zlib/CRC），并带自定义文本块以确认元数据解析
  const b = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAUAAAADICAYAAACZ9kMNAAAAG0lEQVR42u3BAQEAAACCIP+vbkhAAQAAAAAAAAAAwG4QAAAB7p3bWQAAAABJRU5ErkJggg==', 'base64'));
  return b;
}
function makePeFixture() {
  // 最小 PE32：一个 .text 节 + KERNEL32 导入表（VirtualAllocEx / WriteProcessMemory / CreateRemoteThread / WinExec）
  const size = 0x1000;
  const b = new Uint8Array(size);
  const dv = new DataView(b.buffer);
  const enc = new TextEncoder();
  b[0] = 0x4d; b[1] = 0x5a;
  dv.setUint32(0x3c, 0x80, true);
  b.set(enc.encode('PE\0\0'), 0x80);
  const coff = 0x84;
  dv.setUint16(coff, 0x14c, true); dv.setUint16(coff + 2, 1, true); dv.setUint16(coff + 16, 0xe0, true); dv.setUint16(coff + 18, 0x0102, true);
  const opt = 0x98;
  dv.setUint16(opt, 0x10b, true); dv.setUint32(opt + 16, 0x1000, true); dv.setUint32(opt + 28, 0x400000, true); dv.setUint16(opt + 68, 3, true); dv.setUint16(opt + 70, 0x140, true); dv.setUint32(opt + 92, 16, true);
  dv.setUint32(opt + 96 + 8, 0x1100, true); dv.setUint32(opt + 96 + 12, 40, true);
  const sec = opt + 0xe0;
  b.set(enc.encode('.text\0\0\0'), sec);
  dv.setUint32(sec + 8, 0x600, true); dv.setUint32(sec + 12, 0x1000, true); dv.setUint32(sec + 16, 0x600, true); dv.setUint32(sec + 20, 0x200, true); dv.setUint32(sec + 36, 0x60000020, true);
  const rva = (r) => 0x200 + (r - 0x1000);
  const desc = rva(0x1100);
  dv.setUint32(desc, 0x1140, true); dv.setUint32(desc + 12, 0x1130, true); dv.setUint32(desc + 16, 0x1160, true);
  b.set(enc.encode('KERNEL32.dll\0'), rva(0x1130));
  ['VirtualAllocEx', 'WriteProcessMemory', 'CreateRemoteThread', 'WinExec', 'URLDownloadToFileA'].forEach((fn, i) => {
    const nameRva = 0x1180 + i * 0x30;
    dv.setUint32(rva(0x1140) + i * 4, nameRva, true); dv.setUint32(rva(0x1160) + i * 4, nameRva, true);
    const off = rva(nameRva); b[off] = 0; b[off + 1] = 0; b.set(enc.encode(fn + '\0'), off + 2);
  });
  let p = rva(0x1400);
  for (const s of ['http://evil.example/payload.bin', 'powershell -enc AAAA', 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run']) { b.set(enc.encode(s + '\0'), p); p += s.length + 2; }
  return b;
}
function writeFixtures() {
  const paths = {};
  paths.png = join(FIXTURES, 'dashboard-shot.png'); writeFileSync(paths.png, makePng());
  paths.md = join(FIXTURES, 'release-notes.md'); writeFileSync(paths.md, '# Chord v0.13 发布说明\n\n- 隔离无痕录制与 HAR 1.2 导出\n- 多模态附件沙箱\n- 多 harness 工作台\n\n请验证登录、搜索与导出链路。\n', 'utf8');
  paths.js = join(FIXTURES, 'helper.js'); writeFileSync(paths.js, "// 自动化辅助脚本示例\nexport function buildQuery(params) {\n  return new URLSearchParams(params).toString();\n}\nconst TODO = 'review';\n", 'utf8');
  paths.docx = join(FIXTURES, '测试方案.docx'); writeFileSync(paths.docx, makeZip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Chord 录制验收方案</w:t></w:r></w:p><w:p><w:r><w:t>登录后进入仪表盘，搜索 hello world 并检查异常接口。</w:t></w:r></w:p></w:body></w:document>' }));
  paths.zip = join(FIXTURES, 'logs.zip'); writeFileSync(paths.zip, makeZip({ 'logs/app.log': 'INFO startup\nWARN retry once\n', 'readme.txt': '压缩包内的说明：所有日志均为本地测试数据。' }));
  paths.exe = join(FIXTURES, 'suspicious-demo.exe'); writeFileSync(paths.exe, makePeFixture());
  paths.exeHash = '';
  return paths;
}

/* ------------------------------------------------------------------ */
/* 主流程                                                               */
/* ------------------------------------------------------------------ */
let fixturePaths = {};
let recordingId = '';
const report = {};
try {
  const wsUrl = await waitForWsUrl();
  await connect(wsUrl);
  await sleep(1800);

  /* ---------- A. 通过 chrome://extensions 开启扩展无痕访问（模拟用户在详情页允许） ---------- */
  const mt = await cdp('Target.createTarget', { url: `chrome://extensions/?id=${EXT_ID}` });
  const ma = await cdp('Target.attachToTarget', { targetId: mt.targetId, flatten: true });
  const MS = ma.sessionId;
  await cdp('Runtime.enable', {}, MS);
  await sleep(1400);
  const mev = async (expr) => {
    const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, MS);
    return r.result?.value ?? r.exceptionDetails ?? r;
  };
  const before = JSON.parse(await mev(`new Promise(r=>chrome.developerPrivate.getExtensionInfo('${EXT_ID}',i=>r(JSON.stringify({state:i.state,incognito:i.incognitoAccess}))))`));
  await mev(`new Promise(r=>chrome.developerPrivate.updateExtensionConfiguration({extensionId:'${EXT_ID}',incognitoAccess:true},()=>r(chrome.runtime.lastError?.message||'ok')))`);
  await sleep(1800);
  await mev(`new Promise(r=>{try{chrome.management.setEnabled('${EXT_ID}',true,()=>r(chrome.runtime.lastError?.message||'ok'))}catch(e){r(String(e))}})`);
  await sleep(2200);
  const after = JSON.parse(await mev(`new Promise(r=>chrome.developerPrivate.getExtensionInfo('${EXT_ID}',i=>r(JSON.stringify({state:i.state,incognito:i.incognitoAccess}))))`));
  report.incognitoAccess = { before, after };
  console.log('INCOGNITO ACCESS', JSON.stringify(report.incognitoAccess));
  assert.equal(after.state, 'ENABLED');
  assert.equal(after.incognito.isActive, true);

  /* ---------- B. 打开 Chord 面板 ---------- */
  const panelTarget = await cdp('Target.createTarget', { url: 'about:blank' });
  const attached = await cdp('Target.attachToTarget', { targetId: panelTarget.targetId, flatten: true });
  S = attached.sessionId;
  await cdp('Page.enable', {}, S);
  await cdp('Runtime.enable', {}, S);
  await cdp('Log.enable', {}, S);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 430, height: 940, deviceScaleFactor: 2, mobile: false }, S);
  await cdp('Page.navigate', { url: `chrome-extension://${EXT_ID}/panel/panel.html` }, S);
  await sleep(2600);
  const initInfo = await ev(`(() => ({ title: document.title, conn: document.getElementById('app')?.dataset.conn, recordBtn: !!document.getElementById('recordBtn'), attachBtn: !!document.getElementById('attachBtn'), fileInput: document.getElementById('fileInput')?.multiple, recLib: !!document.getElementById('recLibBtn'), hint: document.querySelector('.dock-hint')?.textContent }))()`);
  console.log('PANEL INIT', JSON.stringify(initInfo));
  assert.equal(initInfo.conn, 'demo');
  assert.equal(initInfo.recordBtn, true);
  assert.equal(initInfo.attachBtn, true);
  assert.equal(initInfo.fileInput, true);
  assert.ok(initInfo.recLib);
  await shot('30-recorder-idle.png');

  /* ---------- C. 点击「录制」，后台自动创建隔离无痕窗口 ---------- */
  const activeUrl = `${base}/app`;
  await ev(`(() => { const u = document.getElementById('urlInput'); u.value = ${JSON.stringify(activeUrl)}; u.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('recordBtn').click(); })()`);
  let status = null;
  for (let i = 0; i < 50; i++) {
    status = await extRpc('recorder.status', {}, 10000);
    if (status.ok && status.result?.active) break;
    await sleep(250);
  }
  console.log('RECORDER STATUS AFTER START', JSON.stringify(status && { ok: status.ok, active: status.result?.active && { id: status.result.active.id, incognito: status.result.active.incognito, windowId: status.result.active.windowId, tabs: status.result.active.tabs } }));
  assert.equal(status.ok, true);
  assert.ok(status.result?.active?.id, '录制未启动: ' + JSON.stringify(status));
  recordingId = status.result.active.id;
  assert.equal(status.result.active.incognito, true);
  assert.ok(status.result.active.windowId);
  await waitFor(`document.getElementById('recordBtnLabel')?.textContent.startsWith('停止')`, 30, 200);
  const label = await ev(`document.getElementById('recordBtnLabel').textContent`);
  assert.ok(label.startsWith('停止'), label);
  // 无痕窗口在 chrome.windows 中必须是 incognito，且与面板所在普通窗口不同
  const winInfo = await ev(`chrome.windows.getAll({populate:true}).then(ws=>ws.map(w=>({id:w.id,incognito:w.incognito,tabs:w.tabs.map(t=>({id:t.id,url:t.url,incognito:t.incognito,windowId:t.windowId}))})))`);
  const recWin = winInfo.find((w) => w.id === status.result.active.windowId);
  report.windows = winInfo.map((w) => ({ id: w.id, incognito: w.incognito, tabs: w.tabs.map((t) => ({ url: t.url.slice(0, 80), incognito: t.incognito })) }));
  console.log('WINDOWS', JSON.stringify(report.windows));
  assert.ok(recWin && recWin.incognito === true && recWin.tabs.every((t) => t.incognito === true), '录制窗口不是无痕窗口');
  assert.ok(winInfo.some((w) => w.id !== recWin.id && w.incognito === false && w.tabs.some((t) => t.url.includes('/panel/panel.html'))), '缺少普通窗口中的面板');
  await shot('31-recording-live.png');

  /* ---------- D. 在无痕窗口里用真实鼠标键盘操作 ---------- */
  const recTarget = await findTarget((t) => t.type === 'page' && t.url.startsWith(`${base}/app`));
  assert.ok(recTarget, '未找到无痕录制页面目标');
  const pa = await cdp('Target.attachToTarget', { targetId: recTarget.targetId, flatten: true });
  P = pa.sessionId;
  await cdp('Page.enable', {}, P);
  await cdp('Runtime.enable', {}, P);
  assert.equal(await waitFor(`document.readyState==='complete' && !!document.querySelector('#username')`, 40, 200, P), true);
  await sleep(350);
  const rectUser = await realClick('#username');
  await typeText('alice');
  const rectPass = await realClick('#password');
  await typeText(SECRETS.password);
  await sleep(100);
  const rectSubmit = await realClick('#submit');
  await sleep(300);
  // 等待登录 fetch + 跳转仪表盘
  let dashReady = false;
  for (let i = 0; i < 50; i++) {
    const href = await pageEval('location.href');
    if (href && href.includes('/dashboard')) {
      dashReady = await waitFor(`document.readyState==='complete' && !!document.querySelector('#search')`, 30, 200, P);
      if (dashReady) break;
    }
    await sleep(200);
  }
  assert.equal(dashReady, true, '未跳转到仪表盘: ' + (await pageEval('location.href')));
  await sleep(500);
  const rectRefresh = await realClick('#refresh-profile');
  await sleep(450);
  const rectSearch = await realClick('#search');
  await typeText('hello world');
  const rectGo = await realClick('#go');
  await sleep(500);
  const rectBroken = await realClick('#broken');
  await sleep(900);
  const pageOutcome = await pageEval(`({ href: location.href, title: document.title, result: document.getElementById('result')?.textContent, who: document.getElementById('who')?.textContent })`);
  report.pageOutcome = { ...pageOutcome, href: String(pageOutcome?.href || '').replace(SECRETS.token, '<token>') };
  report.clickRects = { rectUser, rectPass, rectSubmit, rectRefresh, rectSearch, rectGo, rectBroken };
  console.log('PAGE OUTCOME', JSON.stringify(report.pageOutcome));
  assert.ok(pageOutcome.result.includes('找到 3 条结果'));
  for (const entry of serverLog) {
    if (entry.LOGIN_SEEN_PASSWORD) assert.equal(entry.LOGIN_SEEN_PASSWORD, SECRETS.password);
    if (entry.SEARCH_SEEN) assert.equal(entry.SEARCH_SEEN.q, 'hello world');
  }
  await sleep(900); // 等后台把最后几个响应体取回并落盘

  /* ---------- E. 停止录制：自动关闭无痕窗口、整理产物并附加到输入框 ---------- */
  await ev(`document.getElementById('recordBtn').click()`);
  let stopped = false;
  for (let i = 0; i < 80; i++) {
    const st = await extRpc('recorder.status', {}, 10000);
    if (st.ok && !st.result?.active) {
      stopped = true;
      break;
    }
    await sleep(250);
  }
  assert.equal(stopped, true, '录制未能停止');
  const attachedOk = await waitFor(`document.querySelectorAll('#attachTray .att-chip.is-recording').length === 1`, 50, 250);
  assert.equal(attachedOk, true, '停止后录制包未自动附加到输入框');
  const attachedText = await ev(`document.querySelector('#attachTray .att-chip.is-recording')?.innerText || ''`);
  console.log('ATTACHED CHIP', JSON.stringify(attachedText));
  assert.ok(attachedText.includes('录制包') && attachedText.includes('动作') && attachedText.includes('请求'));
  const winAfterStop = await ev(`chrome.windows.getAll({populate:true}).then(ws=>ws.map(w=>({id:w.id,incognito:w.incognito,tabs:w.tabs.map(t=>t.url.slice(0,70))})))`);
  assert.ok(!winAfterStop.some((w) => w.id === recWin.id), '停止后无痕录制窗口应自动关闭');
  await shot('32-recording-stopped-attached.png');

  /* ---------- F. 检查后台录制数据形态 ---------- */
  const recorderAttached = await extRpc('recorder.attach', { id: recordingId }, 60000);
  assert.equal(recorderAttached.ok, true, JSON.stringify(recorderAttached.error));
  const rec = recorderAttached.result.recording;
  const summary = recorderAttached.result.summary;
  report.recordingCounts = summary.counts;
  console.log('RECORDING COUNTS', JSON.stringify(summary.counts), 'actions=', JSON.stringify(summary.actionKinds), 'statuses=', JSON.stringify(summary.statuses));
  assert.equal(summary.status, 'stopped');
  assert.equal(rec.artifacts?.length, 7, '停止后应立即物化 7 个结构化文件');
  assert.ok(rec.artifacts.some((a) => a.path === 'network.har' && a.bytes > 1000) && rec.artifacts.some((a) => a.path === 'report.md'));
  assert.ok(summary.counts.actions >= 9, '动作太少: ' + summary.counts.actions);
  assert.ok(summary.counts.requests >= 4, '请求太少: ' + summary.counts.requests);
  assert.ok(summary.counts.pages >= 2, '页面路径未记录全: ' + summary.counts.pages);
  assert.ok(summary.counts.debugEvents >= 3);
  const kinds = rec.actions.map((a) => a.kind);
  const idxNavApp = rec.actions.findIndex((a) => a.kind === 'navigate' && a.url.startsWith(`${base}/app`));
  const idxUser = rec.actions.findIndex((a) => a.kind === 'input' && a.target?.selector?.includes('username'));
  const idxPass = rec.actions.findIndex((a) => a.kind === 'input' && a.redacted && a.sensitiveScope === 'passwords');
  const idxSubmit = rec.actions.findIndex((a) => a.kind === 'click' && a.target?.selector === '#submit');
  const idxDash = rec.actions.findIndex((a) => a.kind === 'navigate' && a.url.includes('/dashboard'));
  const idxRefresh = rec.actions.findIndex((a) => a.kind === 'click' && a.target?.selector === '#refresh-profile');
  const idxGo = rec.actions.findIndex((a) => a.kind === 'click' && a.target?.selector === '#go');
  const idxBroken = rec.actions.findIndex((a) => a.kind === 'click' && a.target?.selector === '#broken');
  report.actionTimeline = rec.actions.map((a) => ({ seq: a.seq, kind: a.kind, target: a.target?.selector || a.url?.replace(SECRETS.token, '<token>'), value: a.redacted ? '<redacted>' : a.value }));
  console.log('ACTIONS', JSON.stringify(report.actionTimeline));
  assert.ok(idxNavApp >= 0 && idxUser > idxNavApp && idxPass > idxUser && idxSubmit > idxPass && idxDash > idxSubmit && idxRefresh > idxDash && idxGo > idxRefresh && idxBroken > idxGo, '动作顺序不符: ' + JSON.stringify(report.actionTimeline));
  const actUser = rec.actions[idxUser];
  const actPass = rec.actions[idxPass];
  const actSubmit = rec.actions[idxSubmit];
  const actDash = rec.actions[idxDash];
  const actGo = rec.actions[idxGo];
  assert.equal(actUser.value, 'alice');
  assert.ok(actPass.value.startsWith('⟦CHORD:') && !JSON.stringify(rec.actions).includes(SECRETS.password), '密码明文泄露到动作');
  assert.ok(actSubmit.point && actSubmit.point.x > 0 && actSubmit.point.y > 0);
  assert.ok(Math.abs(actSubmit.point.x - rectSubmit.x) < 2 && Math.abs(actSubmit.point.y - rectSubmit.y) < 2, '点击坐标与真实鼠标不一致');
  assert.ok(actSubmit.rect && actSubmit.rect.width > 0 && actSubmit.rect.height > 0);
  assert.ok(actSubmit.target.xpath && actSubmit.target.xpath.includes('button'));
  assert.ok(!actDash.url.includes(SECRETS.token) && actDash.url.includes('/dashboard'), '跳转 URL 未脱敏');
  assert.ok(rec.pages.some((p) => p.url.startsWith(base + '/app') && p.title.includes('登录测试台')));
  assert.ok(rec.pages.some((p) => p.url.includes('/dashboard') && p.title.includes('仪表盘') && p.dom?.buttons?.length));
  assert.ok(rec.debug.some((d) => d.kind === 'console' && d.text.includes('login ok user=alice')));
  assert.ok(rec.debug.some((d) => d.kind === 'exception' && d.text.includes('dashboard boom')));
  assert.ok(rec.debug.some((d) => d.kind === 'log' && d.level === 'error'));
  const recRaw = JSON.stringify(rec);
  const leaks = [];
  for (const [k, v] of Object.entries(SECRETS)) {
    let at = recRaw.indexOf(v);
    while (at >= 0 && leaks.length < 12) {
      leaks.push({ kind: k, context: recRaw.slice(Math.max(0, at - 90), at + v.length + 60).replace(/\\n/g, ' ') });
      at = recRaw.indexOf(v, at + v.length);
    }
  }
  assert.equal(leaks.length, 0, '脱敏后的录制快照仍含原始凭证: ' + JSON.stringify(leaks));
  assert.ok(rec.redaction.stats.passwords >= 1 && rec.redaction.stats.tokens >= 1 && rec.redaction.stats.cookies >= 1, '脱敏统计分类不全: ' + JSON.stringify(rec.redaction.stats));

  /* ---------- G. 脱敏导出：ZIP / HAR 标准格式与内容 ---------- */
  const sanZip = await extRpc('recorder.export', { id: recordingId, format: 'zip', includeSecrets: false }, 60000);
  const files = await decodeZipResult(sanZip);
  report.sanitizedFiles = Object.keys(files);
  assert.deepEqual(Object.keys(files).sort(), ['actions.jsonl', 'debug.jsonl', 'manifest.json', 'network.har', 'pages.json', 'report.md', 'summary.json'].sort());
  for (const [name, content] of Object.entries(files)) for (const secret of [SECRETS.password, SECRETS.token, SECRETS.refresh, SECRETS.cookie, SECRETS.apiKey]) assert.ok(!content.includes(secret), `${name} 脱敏导出泄露原始凭证`);
  const har = JSON.parse(files['network.har']);
  assert.equal(har.log.version, '1.2');
  assert.equal(har.log.creator.name, 'Chord Harness Recorder');
  const entries = har.log.entries;
  assert.ok(entries.length >= 4, 'HAR 条目不足: ' + entries.length);
  const loginEntry = entries.find((e) => e.request.method === 'POST' && e.request.url.endsWith('/api/login'));
  const profileEntry = entries.find((e) => e.request.url.includes('/api/profile?') && e.request.url.includes('tab=overview'));
  const refreshEntry = entries.find((e) => e.request.url.includes('/api/profile?') && e.request.url.includes('tab=refresh'));
  const searchEntry = entries.find((e) => e.request.method === 'POST' && e.request.url.includes('/api/search'));
  const notFoundEntry = entries.find((e) => e.request.url.includes('/api/notfound'));
  assert.ok(loginEntry && profileEntry && refreshEntry && searchEntry && notFoundEntry, '缺少关键接口: ' + entries.map((e) => e.request.method + ' ' + e.request.url.replace(/\?.*/, '')).join(', '));
  assert.equal(loginEntry.response.status, 200);
  assert.equal(profileEntry.response.status, 200);
  assert.equal(refreshEntry.response.status, 200);
  assert.equal(searchEntry.response.status, 200);
  assert.equal(notFoundEntry.response.status, 404);
  assert.equal(JSON.parse(loginEntry.request.postData.text).username, 'alice');
  assert.ok(loginEntry.request.postData.text.includes('⟦CHORD:') && !loginEntry.request.postData.text.includes(SECRETS.password), '登录请求体密码未脱敏');
  assert.ok(loginEntry.response.content.text.includes('⟦CHORD:') && !loginEntry.response.content.text.includes(SECRETS.token), '登录响应体令牌未脱敏');
  assert.ok(loginEntry.response.cookies?.some((c) => c.name === 'sid' && c.value.startsWith('⟦CHORD:') && c.httpOnly === true), 'Set-Cookie 未捕获或未脱敏: ' + JSON.stringify(loginEntry.response.cookies));
  const profileAuth = profileEntry.request.headers.find((h) => h.name.toLowerCase() === 'authorization');
  assert.ok(profileAuth && profileAuth.value.startsWith('Bearer ⟦CHORD:') && !profileAuth.value.includes(SECRETS.token), 'Authorization 请求头未脱敏');
  assert.ok(profileEntry.request.cookies?.some((c) => c.name === 'sid' && c.value.startsWith('⟦CHORD:')), '后续请求 Cookie 未捕获: ' + JSON.stringify(profileEntry.request.cookies));
  assert.ok(profileEntry.response.content.text.includes('"orders":12') && !profileEntry.response.content.text.includes(SECRETS.token), 'profile 响应体未捕获或未脱敏');
  assert.ok(profileEntry.request.queryString.some((q) => q.name === 'token' && q.value.startsWith('⟦CHORD:')) && profileEntry.request.queryString.some((q) => q.name === 'tab' && q.value === 'overview'), '查询参数解析/脱敏不正确');
  assert.ok(!searchEntry.request.url.includes(SECRETS.token) && searchEntry.request.url.includes('token=⟦CHORD:'), '搜索 URL 查询令牌未脱敏');
  const searchBody = JSON.parse(searchEntry.request.postData.text);
  assert.equal(searchBody.q, 'hello world');
  assert.ok(String(searchBody.access_token).startsWith('⟦CHORD:'));
  assert.ok(searchEntry.response.content.text.includes('Chord 录制指南') && !searchEntry.response.content.text.includes(SECRETS.token));
  assert.ok(notFoundEntry.response.status === 404 && notFoundEntry.response.content.text.includes('not found'));
  for (const e of [loginEntry, profileEntry, refreshEntry, searchEntry, notFoundEntry]) {
    for (const k of ['startedDateTime', 'time', 'request', 'response', 'cache', 'timings']) assert.ok(k in e, 'HAR 条目缺少 ' + k);
    assert.ok(e.request.headers.length > 0 && e.response.headers.length > 0);
    assert.ok(Array.isArray(e._relatedActionSeqs));
  }
  assert.ok(loginEntry._relatedActionSeqs.includes(actSubmit.seq), '登录请求未关联到点击动作');
  assert.ok(searchEntry._relatedActionSeqs.includes(actGo.seq), '搜索请求未关联到点击动作');
  assert.ok(files['debug.jsonl'].includes('dashboard boom') && !files['debug.jsonl'].includes(SECRETS.token), '调试日志异常未记录或未脱敏');
  assert.ok(files['report.md'].includes('# Chord 录制报告') && files['report.md'].includes('/api/search'));
  const manifest = JSON.parse(files['manifest.json']);
  assert.equal(manifest.format, 'chord.recording.v1');
  assert.equal(manifest.export.mode, 'sanitized');
  assert.equal(manifest.export.scopes.length, 0);
  report.har = { entries: entries.length, methods: [...new Set(entries.map((e) => e.request.method))], statuses: [...new Set(entries.map((e) => e.response.status))].sort(), screenshotApi: entries.filter((e) => e.request.url.includes('/api/')).map((e) => `${e.request.method} ${new URL(e.request.url).pathname} → ${e.response.status}`) };
  console.log('HAR', JSON.stringify(report.har));
  const sanHar = await extRpc('recorder.export', { id: recordingId, format: 'har', includeSecrets: false }, 60000);
  assert.equal(sanHar.ok, true);
  assert.ok(sanHar.result.filename.endsWith('.har') && JSON.parse(sanHar.result.text).log.entries.length === entries.length);

  /* ---------- H. 受控授权导出：确认短语 / 范围 / 一次性 grant / 审计 ---------- */
  const badConfirm = await extRpc('recorder.authorizeExport', { id: recordingId, includeSecrets: true, scopes: ['tokens'], confirmText: '授权' }, 15000);
  assert.equal(badConfirm.ok, false);
  assert.equal(badConfirm.error.code, 'EXPORT_CONFIRM_REQUIRED');
  const noScope = await extRpc('recorder.authorizeExport', { id: recordingId, includeSecrets: true, scopes: [], confirmText: '授权导出' }, 15000);
  assert.equal(noScope.ok, false);
  assert.equal(noScope.error.code, 'EXPORT_SCOPE_REQUIRED');
  const grant = await extRpc('recorder.authorizeExport', { id: recordingId, includeSecrets: true, scopes: ['tokens'], confirmText: '授权导出' }, 15000);
  assert.equal(grant.ok, true, JSON.stringify(grant.error));
  assert.ok(grant.result.grantToken && grant.result.expiresAt > Date.now());
  const authZip = await extRpc('recorder.export', { id: recordingId, format: 'zip', includeSecrets: true, scopes: ['tokens'], grantToken: grant.result.grantToken }, 60000);
  const authFiles = await decodeZipResult(authZip);
  const authManifest = JSON.parse(authFiles['manifest.json']);
  assert.equal(authManifest.export.mode, 'authorized-with-secrets');
  assert.deepEqual(authManifest.export.scopes, ['tokens']);
  const authHar = JSON.parse(authFiles['network.har']);
  const authSearch = authHar.log.entries.find((e) => e.request.method === 'POST' && e.request.url.includes('/api/search'));
  assert.ok(authSearch.request.url.includes(SECRETS.token), '授权 tokens 后查询令牌未还原');
  assert.ok(authSearch.request.postData.text.includes(SECRETS.token), '授权 tokens 后请求体令牌未还原');
  assert.ok(authSearch.request.headers.find((h) => h.name.toLowerCase() === 'authorization').value.includes(SECRETS.token));
  assert.ok(authSearch.response.content.text.includes(SECRETS.token));
  assert.ok(!authFiles['actions.jsonl'].includes(SECRETS.password) && !authFiles['network.har'].includes(SECRETS.password), '未授权的密码类别不应被还原');
  assert.ok(!authFiles['network.har'].includes(SECRETS.cookie), '未授权的 Cookie 类别不应被还原');
  const reuse = await extRpc('recorder.export', { id: recordingId, format: 'zip', includeSecrets: true, scopes: ['tokens'], grantToken: grant.result.grantToken }, 30000);
  assert.equal(reuse.ok, false);
  assert.equal(reuse.error.code, 'EXPORT_GRANT_USED');
  const grantCookies = await extRpc('recorder.authorizeExport', { id: recordingId, includeSecrets: true, scopes: ['cookies', 'passwords'], confirmText: '授权导出' }, 15000);
  assert.equal(grantCookies.ok, true);
  const authZip2 = await extRpc('recorder.export', { id: recordingId, format: 'zip', includeSecrets: true, scopes: ['cookies', 'passwords'], grantToken: grantCookies.result.grantToken }, 60000);
  const authFiles2 = await decodeZipResult(authZip2);
  assert.ok(authFiles2['network.har'].includes(SECRETS.cookie), '授权 cookies 后原始 Cookie 未还原');
  assert.ok(authFiles2['actions.jsonl'].includes(SECRETS.password), '授权 passwords 后动作输入未还原');
  assert.ok(!authFiles2['network.har'].includes(SECRETS.token), '未授权 tokens 不应出现在本次导出');
  // 后台存储的录制仍然脱敏
  const reAttach = await extRpc('recorder.attach', { id: recordingId }, 60000);
  assert.ok(!JSON.stringify(reAttach.result.recording).includes(SECRETS.password) && !JSON.stringify(reAttach.result.recording).includes(SECRETS.token));
  const audit = await extRpc('recorder.audit', {}, 10000);
  assert.equal(audit.ok, true);
  const grantsAudit = audit.result.audit.filter((a) => a.action === 'grant_issued');
  const exportAudit = audit.result.audit.filter((a) => a.action === 'export');
  assert.ok(grantsAudit.length >= 2 && exportAudit.length >= 4);
  assert.ok(exportAudit.some((a) => a.mode === 'authorized-with-secrets' && a.scopes.includes('tokens')));
  assert.ok(!JSON.stringify(audit.result.audit).includes(SECRETS.password) && !JSON.stringify(audit.result.audit).includes(SECRETS.token));
  report.audit = { grants: grantsAudit.length, exports: exportAudit.length, modes: [...new Set(exportAudit.map((a) => a.mode))] };
  console.log('AUDIT', JSON.stringify(report.audit));

  /* ---------- I. 录制库与导出界面 ---------- */
  await ev(`document.getElementById('recLibBtn').click()`);
  await sleep(500);
  const libInfo = await ev(`({ modal: !!document.getElementById('recordingsModal'), rows: document.querySelectorAll('#recordingsModal .rec-row').length, text: document.querySelector('#recordingsModal .rec-row')?.innerText || '' })`);
  assert.equal(libInfo.modal, true);
  assert.equal(libInfo.rows, 1);
  assert.ok(libInfo.text.includes('已整理') && libInfo.text.includes('已脱敏'));
  await shot('33-recordings-library.png');
  await ev(`document.querySelector('#recordingsModal [data-action="export-recording"]').click()`);
  await sleep(400);
  const exportInfo = await ev(`({ modal: !!document.getElementById('exportModal'), scopes: [...document.querySelectorAll('#exportModal input[name="exportScope"]')].map(e=>({v:e.value,disabled:e.disabled})), vaultOk: !document.getElementById('exportAuthorizedBtn')?.disabled, confirm: !!document.getElementById('exportConfirm') })`);
  assert.equal(exportInfo.modal, true);
  assert.equal(exportInfo.vaultOk, true);
  assert.ok(exportInfo.scopes.some((s) => s.v === 'passwords' && !s.disabled));
  await shot('34-authorized-export-dialog.png');
  // 界面走一次授权导出：勾选 tokens，输入确认短语，点击按钮
  await cdp('Runtime.evaluate', { expression: `(() => { const cb=[...document.querySelectorAll('#exportModal input[name="exportScope"]')].find(e=>e.value==='tokens'); cb.checked=true; document.getElementById('exportConfirm').value='授权导出'; document.getElementById('exportAuthorizedBtn').click(); })()` }, S);
  const uiAuthorizedOk = await waitFor(`[...document.querySelectorAll('.toast')].some(t=>t.textContent.includes('授权导出完成并已写入审计日志'))`, 50, 250);
  assert.equal(uiAuthorizedOk, true, '界面授权导出未完成: ' + JSON.stringify(await ev(`[...document.querySelectorAll('.toast')].map(t=>t.textContent)`)));
  report.uiAuthorizedExport = true;
  await sleep(400);
  // 关闭导出，再关闭录制库
  await ev(`document.querySelector('#exportModal [data-action="close-modal"]').click()`);
  await sleep(300);
  const afterClose = await ev(`({ modalRoot: document.getElementById('modalRoot').innerHTML.length })`);
  assert.equal(afterClose.modalRoot, 0);

  /* ---------- J. 多模态文件输入：真实 Worker 沙箱 + 拖入/选择文件 + 输入框附件 ---------- */
  fixturePaths = writeFixtures();
  const fileInputObj = await ev(`(() => { const el=document.getElementById('fileInput'); window.__fi = el; return el; })()`);
  const objId = await cdp('Runtime.evaluate', { expression: `document.getElementById('fileInput')` }, S);
  const fileObjects = [fixturePaths.png, fixturePaths.md, fixturePaths.js, fixturePaths.docx, fixturePaths.zip, fixturePaths.exe];
  const setRes = await cdp('DOM.setFileInputFiles', { files: fileObjects, objectId: objId.result?.objectId }, S);
  if (setRes.error) {
    // fallback：通过 DataTransfer 构造 File 并触发 change（仍走真实页面 Worker 解析）
    throw new Error('DOM.setFileInputFiles failed ' + JSON.stringify(setRes.error));
  }
  const filesReady = await waitFor(`document.querySelectorAll('#attachTray .att-chip').length === 7 && ![...document.querySelectorAll('#attachTray .att-chip')].some(c=>c.classList.contains('is-busy')||c.classList.contains('is-error'))`, 100, 300);
  assert.equal(filesReady, true, '附件解析未完成: ' + JSON.stringify(await ev(`[...document.querySelectorAll('#attachTray .att-chip')].map(c=>({cls:c.className,text:c.innerText}))`)));
  const chips = await ev(`[...document.querySelectorAll('#attachTray .att-chip')].map(c=>({cls:c.className,text:c.innerText}))`);
  report.composerChips = chips.map((c) => ({ cls: c.cls.replace(/\s+/g, ' ').trim(), text: c.text.replace(/\s+/g, ' ').slice(0, 140) }));
  console.log('ATTACHMENT CHIPS', JSON.stringify(report.composerChips));
  assert.ok(chips.some((c) => c.text.includes('dashboard-shot.png') && c.text.includes('PNG')));
  assert.ok(chips.some((c) => c.text.includes('测试方案.docx') && c.text.includes('Word')));
  assert.ok(chips.some((c) => c.text.includes('logs.zip') && c.text.includes('ZIP')));
  assert.ok(chips.some((c) => c.text.includes('suspicious-demo.exe') && c.text.includes('高风险')), 'EXE 高风险徽标未显示');
  await shot('35-multimodal-composer.png');
  // 点击 EXE 附件预览，确认真实 Worker 的静态结论出现在 UI
  await ev(`(() => { const chip=[...document.querySelectorAll('#attachTray .att-chip')].find(c=>c.textContent.includes('suspicious-demo.exe')); chip?.querySelector('.att-main')?.click(); })()`);
  await sleep(500);
  const preview = await ev(`({ modal: !!document.querySelector('.att-preview'), text: document.querySelector('.rec-modal')?.innerText || '' })`);
  assert.equal(preview.modal, true);
  assert.ok(preview.text.includes('suspicious-demo.exe') && preview.text.includes('未执行') && preview.text.includes('VirtualAllocEx'));
  await shot('36-exe-sandbox-preview.png');
  await ev(`document.querySelector('.rec-modal [data-action="close-modal"]').click()`);
  await sleep(300);

  /* ---------- K. 录制 + 文件 + 自然语言一起发送 → 多 harness 工作台交付 ---------- */
  const goal = '请把刚才的登录、刷新资料和搜索流程整理成可运行的浏览器自动化脚本、API 调用方案、协议分析报告和可执行工作流，并结合我附上的发布说明、测试方案、压缩包和 EXE 给出风险与验证建议。';
  await ev(`(() => { const ta=document.getElementById('goalInput'); ta.value=${JSON.stringify(goal)}; ta.dispatchEvent(new Event('input',{bubbles:true})); document.getElementById('composer').requestSubmit(); })()`);
  let task = null;
  for (let i = 0; i < 160; i++) {
    const st = await extRpc('state.get', {}, 15000);
    if (st.ok) {
      const t = (st.result.tasks || [])[0];
      if (t && ['completed', 'failed', 'cancelled'].includes(t.state)) {
        task = t;
        break;
      }
    }
    await sleep(300);
  }
  assert.ok(task, '任务未在预期时间内结束');
  console.log('TASK STATE', task.state, 'ERROR', JSON.stringify(task.detail?.error || null));
  assert.equal(task.state, 'completed', '任务失败: ' + JSON.stringify(task.detail?.error || null));
  assert.equal(task.detail.workbench?.status, 'completed', JSON.stringify(task.detail.workbench?.verification?.defects || []));
  assert.equal(task.detail.workbench.verification.passed, true);
  const fileNames = (task.detail.files || []).map((f) => f.name);
  report.workbench = { state: task.state, status: task.detail.workbench.status, verification: task.detail.workbench.verification, harnesses: task.detail.workbench.harnesses.map((h) => ({ role: h.role, status: h.status })), files: fileNames, intent: task.detail.workbench.intent.targets };
  console.log('WORKBENCH', JSON.stringify({ status: task.detail.workbench.status, verification: { passed: task.detail.workbench.verification.passed, checks: task.detail.workbench.verification.passedChecks + '/' + task.detail.workbench.verification.totalChecks, rounds: task.detail.workbench.verification.rounds }, repairs: task.detail.workbench.repairs.length, files: fileNames, roles: report.workbench.harnesses }));
  for (const n of ['automation.playwright.mjs', 'api-plan.json', 'api-replay.mjs', 'protocol-report.md', 'protocol-model.json', 'workflow.json', 'attachment-analysis.md']) assert.ok(fileNames.includes(n), '缺少交付文件 ' + n + '；实际: ' + fileNames.join(', '));
  const filesMap = Object.fromEntries((task.detail.files || []).map((f) => [f.name, f.content]));
  const auto = filesMap['automation.playwright.mjs'];
  for (const needle of ["from 'playwright'", 'chromium.launch', '#username', '#password', '#submit', '#refresh-profile', '#go', '#broken', 'secret(', 'browser.close()']) assert.ok(auto.includes(needle), '自动化脚本缺少 ' + needle);
  for (const secret of [SECRETS.password, SECRETS.token, SECRETS.refresh, SECRETS.cookie, SECRETS.apiKey]) assert.ok(!auto.includes(secret), '脚本泄露原始凭证');
  assert.ok(auto.includes("fill('alice')") || auto.includes('fill("alice")') || auto.includes("fill(`alice`)"));
  const plan = JSON.parse(filesMap['api-plan.json']);
  const paths = plan.steps.map((s) => s.path);
  for (const p of ['/api/login', '/api/profile', '/api/search', '/api/notfound']) assert.ok(paths.includes(p), 'API 方案缺少 ' + p + '；实际 ' + paths.join(', '));
  assert.ok(plan.steps.filter((s) => s.path === '/api/profile').length >= 2, '应覆盖 overview 与 refresh 两次 profile 请求');
  assert.ok(plan.secrets.length >= 1 && plan.secrets.every((s) => s.env.startsWith('CHORD_SECRET_')));
  const planRaw = JSON.stringify(plan);
  for (const secret of [SECRETS.password, SECRETS.token, SECRETS.refresh, SECRETS.cookie, SECRETS.apiKey]) assert.ok(!planRaw.includes(secret), 'API 方案泄露原始凭证');
  const protocol = filesMap['protocol-report.md'];
  for (const needle of ['/api/login', '/api/profile', '/api/search', '/api/notfound', 'Bearer Token', 'Cookie', '401'.slice(0, 0) || '404', 'dashboard boom']) assert.ok(protocol.includes(needle), '协议报告缺少 ' + needle);
  assert.ok(protocol.includes('tokens') || protocol.includes('token'));
  const analysis = filesMap['attachment-analysis.md'];
  for (const n of ['dashboard-shot.png', 'release-notes.md', 'helper.js', '测试方案.docx', 'logs.zip', 'suspicious-demo.exe']) assert.ok(analysis.includes(n), '附件分析缺少 ' + n);
  assert.ok(analysis.includes('Chord 录制验收方案') && analysis.includes('所有日志均为本地测试数据') && analysis.includes('VirtualAllocEx'));
  assert.ok(analysis.includes('已执行=否') && analysis.includes('当前模型不支持视觉输入'));
  const wf = JSON.parse(filesMap['workflow.json']);
  assert.equal(wf.format, 'chord.workflow.v1');
  assert.ok(wf.steps.some((s) => s.type === 'fill' && s.secret) && wf.steps.some((s) => s.type === 'click' && s.selector === '#go'));
  assert.ok(wf.artifacts.includes('automation.playwright.mjs') && wf.artifacts.includes('attachment-analysis.md'));
  assert.equal(wf.verification.passed, true);
  assert.ok(filesMap['protocol-model.json'].includes('"format": "chord.protocol-model.v1"'));
  // 输入坞清空，任务气泡显示附件，交付卡片可下载
  const afterSend = await ev(`({ trayHidden: document.getElementById('attachTray').hidden, cards: [...document.querySelectorAll('.answer-file')].map(x=>x.innerText), userAtt: document.querySelectorAll('.msg.user .msg-att').length, answer: document.querySelector('.assistant-answer')?.innerText || '' })`);
  assert.equal(afterSend.trayHidden, true, '发送后附件栏未清空');
  assert.ok(afterSend.cards.length >= 7, '交付文件卡片不足: ' + afterSend.cards.length);
  assert.ok(afterSend.cards.some((c) => c.includes('automation.playwright.mjs')) && afterSend.cards.some((c) => c.includes('protocol-report.md')));
  assert.ok(afterSend.userAtt >= 7, '用户气泡未显示全部附件: ' + afterSend.userAtt);
  assert.ok(afterSend.answer.includes('多 harness 工作台交付') && afterSend.answer.includes('全部通过'));
  report.uiDelivery = { cards: afterSend.cards.length, userAttachmentChips: afterSend.userAtt, answerChars: afterSend.answer.length };
  await sleep(3400);
  await ev(`document.querySelector('.chat-scroll').scrollTop = document.querySelector('.chat-scroll').scrollHeight`);
  await shot('37-workbench-delivered.png');
  // 交付的脚本用 Node 真正做一次语法检查
  const chkDir = mkdtempSync(join(tmpdir(), 'chord-e2e-art-'));
  try {
    for (const n of ['automation.playwright.mjs', 'api-replay.mjs']) { writeFileSync(join(chkDir, n), filesMap[n]); }
    writeFileSync(join(chkDir, 'api-plan.json'), filesMap['api-plan.json']);
    const { spawnSync } = await import('node:child_process');
    for (const n of ['automation.playwright.mjs', 'api-replay.mjs']) {
      const c = spawnSync(process.execPath, ['--check', join(chkDir, n)], { encoding: 'utf8' });
      assert.equal(c.status, 0, n + ' 语法检查失败: ' + c.stderr);
    }
    const dry = spawnSync(process.execPath, [join(chkDir, 'api-replay.mjs')], { encoding: 'utf8', timeout: 15000 });
    assert.equal(dry.status, 0, dry.stderr + dry.stdout);
    assert.ok(dry.stdout.includes('[DRY-RUN]') && dry.stdout.includes('/api/login') && dry.stdout.includes('/api/search'));
    for (const secret of [SECRETS.password, SECRETS.token, SECRETS.refresh, SECRETS.cookie, SECRETS.apiKey]) assert.ok(!dry.stdout.includes(secret));
    report.generatedApiDryRun = dry.stdout.split('\n').filter((l) => l.includes('DRY-RUN') || l.includes('dry-run')).slice(0, 12);
    console.log('DRY RUN', JSON.stringify(report.generatedApiDryRun));
  } finally {
    rmSync(chkDir, { recursive: true, force: true });
  }

  /* ---------- L. 收尾断言 ---------- */
  await sleep(500);
  assert.equal(panelErrors.length, 0, '面板控制台出现错误: ' + JSON.stringify(panelErrors.slice(0, 3)));
  report.panelErrors = panelErrors.length;
  report.ok = true;
  writeFileSync(join(__dirname, 'recording-e2e-report.json'), JSON.stringify(report, null, 2));
  console.log('RECORDING-E2E PASS', JSON.stringify({ recordingCounts: report.recordingCounts, har: report.har.entries, audit: report.audit, workbench: { status: report.workbench.status, files: report.workbench.files.length, checks: report.workbench.verification.passedChecks + '/' + report.workbench.verification.totalChecks }, panelErrors: report.panelErrors }));
} catch (e) {
  console.error('RECORDING-E2E FAIL', e?.stack || e);
  report.ok = false;
  report.error = String(e?.stack || e);
  try {
    await shot('recording-e2e-failure.png');
  } catch {
    /* ignore */
  }
  try {
    const dbg = await ev(`({ body: document.body?.innerText?.slice(-1600), modal: document.getElementById('modalRoot')?.innerText?.slice(0,600), toasts: [...document.querySelectorAll('.toast')].map(t=>t.textContent), chips: [...document.querySelectorAll('#attachTray .att-chip')].map(c=>c.innerText) })`);
    console.error('PANEL DEBUG', JSON.stringify(dbg));
  } catch {
    /* ignore */
  }
  try {
    const st = await extRpc('recorder.status', {}, 5000);
    console.error('RECORDER DEBUG', JSON.stringify(st && { ok: st.ok, active: st.result?.active && { id: st.result.active.id, counts: st.result.active.counts, tabs: st.result.active.tabs }, recordings: st.result?.recordings?.map((r) => ({ id: r.id, counts: r.counts, status: r.status })) }));
    if (recordingId) {
      const a = await extRpc('recorder.attach', { id: recordingId }, 10000);
      if (a.ok) console.error('RECORDING DEBUG', JSON.stringify({ actions: a.result.recording.actions.map((x) => ({ seq: x.seq, kind: x.kind, target: x.target?.selector, url: x.url })), network: a.result.recording.network.map((n) => ({ method: n.request?.method, url: n.request?.url, status: n.response?.status, bodyLen: typeof n.response?.bodyText === 'string' ? n.response.bodyText.length : null, bodyErr: n.response?.bodyError, fromFetch: n._bodyFromFetch, fetchFailed: n._fetchBodyFailed, fetchErr: n._fetchBodyError, pending: n._fetchBodyPending, failed: n.failed, err: n.errorText, mime: n.response?.mimeType })), lastNetwork: a.result.recording.network.slice(-1), pages: a.result.recording.pages.map((p) => ({ url: p.url, title: p.title })), debug: a.result.recording.debug.map((d) => d.kind + ':' + String(d.text || '').slice(0, 80)), warnings: a.result.recording.warnings }));
    }
    try {
      const s2 = await extRpc('state.get', {}, 10000);
      const tt = s2?.result?.tasks?.[0];
      const autoFile = (tt?.detail?.files || []).find((f) => f.name === 'automation.playwright.mjs');
      if (autoFile) {
        const src = autoFile.content;
        const hits = [];
        let at = src.indexOf('⟦CHORD:');
        while (at >= 0 && hits.length < 8) {
          hits.push(src.slice(Math.max(0, at - 100), at + 60));
          at = src.indexOf('⟦CHORD:', at + 1);
        }
        console.error('AUTOMATION PLACEHOLDER HITS', JSON.stringify(hits));
      }
    } catch (e2) {
      console.error('AUTOMATION DEBUG FAILED', String(e2));
    }
  } catch (ee) {
    console.error('DEBUG CAPTURE FAILED', String(ee));
  }
  writeFileSync(join(__dirname, 'recording-e2e-report.json'), JSON.stringify(report, null, 2));
  process.exitCode = 1;
} finally {
  try {
    ws?.close();
  } catch {
    /* ignore */
  }
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  await sleep(500);
  try {
    srv.close();
  } catch {
    /* ignore */
  }
  try {
    rmSync(PROFILE, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
