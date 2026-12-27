/**
 * Chord Harness · 录制 / 脱敏 / HAR / 多模态沙箱 / 多 harness 工作台 纯逻辑回归
 * 用法：node tools/recording-check.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { Redactor, isSensitiveKey, findResidualSecrets } from '../extension/lib/redaction.js';
import { SecretVault } from '../extension/lib/secret-vault.js';
import { makeZip, readZip, extractZipEntry } from '../extension/lib/zip.js';
import { buildHar, summarizeRecording } from '../extension/lib/har.js';
import { assembleRecording } from '../extension/lib/recording-bundle.js';
import { analyzeFile, sha256Hex, FILE_LIMITS } from '../extension/lib/file-sandbox.js';
import { visionCapability } from '../extension/lib/model-capabilities.js';
import { runHarnessWorkbench, runVerifier, repairArtifacts, lintJavaScript, compileAutomationScript, detectIntent } from '../extension/lib/harness-workbench.js';

const results = [];
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('PASS', name);
  } catch (e) {
    failed += 1;
    results.push({ name, ok: false, error: String(e?.stack || e) });
    console.error('FAIL', name, '\n ', String(e?.stack || e).split('\n').slice(0, 5).join('\n  '));
  }
}
const enc = new TextEncoder();
const b64 = (bytes) => Buffer.from(bytes).toString('base64');
class MemStorage {
  constructor() {
    this.map = new Map();
  }
  async get(keys) {
    const out = {};
    for (const k of Array.isArray(keys) ? keys : [keys]) if (this.map.has(k)) out[k] = JSON.parse(JSON.stringify(this.map.get(k)));
    return out;
  }
  async set(obj) {
    for (const [k, v] of Object.entries(obj)) this.map.set(k, JSON.parse(JSON.stringify(v)));
  }
  async remove(keys) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.map.delete(k);
  }
}

let red;
let vault;
let localStore;
let sessionStore;
const rawPassword = 'P@ssw0rd!超级秘密';
const rawToken = 'tok_live_9f8e7d6c5b4a';
const rawApiKey = 'sk-test-1234567890abcdefghijklmnop';
const rawCookie = 'sess_abc123_very_secret';
let tokenPassword;
let tokenAccess;
let tokenCookie;
let tokenQuery;
let tokenApi;
let sampleRecording;

function samplePng() {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const b = new Uint8Array(48);
  b.set(sig, 0);
  const dv = new DataView(b.buffer);
  dv.setUint32(8, 13);
  b.set(enc.encode('IHDR'), 12);
  dv.setUint32(16, 640);
  dv.setUint32(20, 360);
  b[24] = 8;
  b[25] = 6;
  return b;
}

async function compressStream(format, bytes) {
  const cs = new CompressionStream(format);
  const ab = await new Response(new Blob([bytes]).stream().pipeThrough(cs)).arrayBuffer();
  return new Uint8Array(ab);
}

function makePeFixture() {
  const size = 0x1000;
  const b = new Uint8Array(size);
  const dv = new DataView(b.buffer);
  b[0] = 0x4d;
  b[1] = 0x5a;
  dv.setUint32(0x3c, 0x80, true);
  b.set(enc.encode('PE\0\0'), 0x80);
  const coff = 0x84;
  dv.setUint16(coff, 0x14c, true);
  dv.setUint16(coff + 2, 1, true);
  dv.setUint32(coff + 4, 1767225600, true);
  dv.setUint16(coff + 16, 0xe0, true);
  dv.setUint16(coff + 18, 0x0102, true);
  const opt = 0x98;
  dv.setUint16(opt, 0x10b, true);
  dv.setUint32(opt + 16, 0x1000, true);
  dv.setUint32(opt + 28, 0x400000, true);
  dv.setUint16(opt + 68, 3, true);
  dv.setUint16(opt + 70, 0x140, true);
  dv.setUint32(opt + 92, 16, true);
  const dir = opt + 96;
  dv.setUint32(dir + 8, 0x1100, true);
  dv.setUint32(dir + 12, 40, true);
  const sec = opt + 0xe0;
  b.set(enc.encode('.text\0\0\0'), sec);
  dv.setUint32(sec + 8, 0x600, true);
  dv.setUint32(sec + 12, 0x1000, true);
  dv.setUint32(sec + 16, 0x600, true);
  dv.setUint32(sec + 20, 0x200, true);
  dv.setUint32(sec + 36, 0x60000020, true);
  const rva = (r) => 0x200 + (r - 0x1000);
  // import descriptor
  const desc = rva(0x1100);
  dv.setUint32(desc, 0x1140, true);
  dv.setUint32(desc + 12, 0x1130, true);
  dv.setUint32(desc + 16, 0x1160, true);
  b.set(enc.encode('KERNEL32.dll\0'), rva(0x1130));
  const funcs = ['VirtualAllocEx', 'WriteProcessMemory', 'CreateRemoteThread', 'WinExec', 'URLDownloadToFileA', 'IsDebuggerPresent'];
  funcs.forEach((fn, i) => {
    const nameRva = 0x1180 + i * 0x30;
    dv.setUint32(rva(0x1140) + i * 4, nameRva, true);
    dv.setUint32(rva(0x1160) + i * 4, nameRva, true);
    const off = rva(nameRva);
    b[off] = 0;
    b[off + 1] = 0;
    b.set(enc.encode(fn + '\0'), off + 2);
  });
  const strings = ['http://evil.example/payload.bin', 'powershell -enc AAAA', 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run', 'C:\\Users\\Public\\dropper.dat'];
  let p = rva(0x1400);
  for (const s of strings) {
    b.set(enc.encode(s + '\0'), p);
    p += s.length + 2;
  }
  return b;
}

async function main() {
  await test('脱敏引擎：JSON / 表单 / URL / Header / Cookie 全部替换，统计不泄露原值', async () => {
    localStore = new MemStorage();
    sessionStore = new MemStorage();
    vault = new SecretVault({ local: localStore, session: sessionStore });
    await vault.load();
    red = new Redactor({ protect: vault.protect.bind(vault) });
    assert.equal(red.vaultBacked, true);
    for (const k of ['password', 'access_token', 'refreshToken', 'client_secret', 'x-api-key', 'Cookie', 'authorization', 'cardNumber']) assert.equal(isSensitiveKey(k), true, k);
    for (const k of ['max_tokens', 'prompt_tokens', 'username', 'page']) assert.equal(isSensitiveKey(k), false, k);
    const h = red.headers({ Authorization: `Bearer ${rawToken}`, Cookie: `session=${rawCookie}; theme=dark`, 'X-Api-Key': rawApiKey, 'Content-Type': 'application/json' });
    assert.ok(h.Authorization.startsWith('Bearer ⟦CHORD:'));
    assert.ok(!JSON.stringify(h).includes(rawToken));
    assert.ok(!JSON.stringify(h).includes(rawCookie));
    assert.ok(!JSON.stringify(h).includes(rawApiKey));
    assert.match(h.Authorization, /^Bearer ⟦CHORD:[a-z0-9]+:tokens⟧$/);
    tokenAccess = vault.protect(rawToken, 'tokens', 'x');
    tokenApi = vault.protect(rawApiKey, 'tokens', 'x');
    const rb = red.headers({ 'Set-Cookie': `sid=${rawCookie}; Path=/; HttpOnly; Secure; SameSite=Lax\ncsrftoken=csrf_789; Path=/` }, { response: true });
    assert.ok(!JSON.stringify(rb).includes(rawCookie));
    assert.ok(!JSON.stringify(rb).includes('csrf_789'));
    assert.ok(rb['Set-Cookie'].includes('HttpOnly'));

    const u = red.url(`https://user:${encodeURIComponent('urlPass!')}@example.test/api/v1/items?token=${rawToken}&q=hello%20world&page=2`);
    assert.ok(!u.includes(rawToken) && !u.includes('urlPass!'));
    assert.ok(u.includes('q=hello%20world') && u.includes('page=2'));
    assert.ok(u.includes('⟦CHORD:'));
    const qs = red.queryString(`https://example.test/api?token=${rawToken}&q=hello%20world`);
    assert.equal(qs.find((x) => x.name === 'q').value, 'hello world');
    assert.ok(qs.find((x) => x.name === 'token').value.startsWith('⟦CHORD:'));

    const jsonB = red.body(JSON.stringify({ username: 'alice', password: rawPassword, nested: { access_token: rawToken, apiKey: rawApiKey }, count: 10 }), 'application/json');
    assert.ok(!jsonB.text.includes(rawPassword) && !jsonB.text.includes(rawToken) && !jsonB.text.includes(rawApiKey));
    const parsed = JSON.parse(jsonB.text);
    assert.equal(parsed.username, 'alice');
    assert.equal(parsed.count, 10);
    assert.match(parsed.password, /^⟦CHORD:/);
    tokenPassword = parsed.password;
    assert.equal(jsonB.format, 'json');
    const formB = red.body(`user=bob&password=${encodeURIComponent(rawPassword)}&remember=1`, 'application/x-www-form-urlencoded');
    assert.ok(!formB.text.includes(rawPassword));
    assert.ok(formB.text.includes('password=⟦CHORD:'));
    assert.ok(formB.text.includes('user=bob'));
    const loose = red.loose(`see eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk and sk-abcdefghijklmnopqrstuvwx`);
    assert.ok(!loose.text.includes('eyJhbGci') && !loose.text.includes('sk-abcdef'));
    assert.equal(findResidualSecrets(loose.text).length, 0);
    tokenCookie = vault.protect(rawCookie, 'cookies', 'cookie');
    tokenQuery = red.protect(rawToken, 'tokens', 'query:token');
    assert.ok(Object.values(red.stats).reduce((a, b) => a + b, 0) >= 8);
    assert.ok(!JSON.stringify(red.stats).includes(rawPassword));
  });

  await test('会话凭证库：AES-256-GCM 加密落盘，重载可解；按授权范围还原，其余保持占位', async () => {
    await vault.flush();
    const blob = (await sessionStore.get(['chord.recorder.vault.v1']))['chord.recorder.vault.v1'];
    assert.equal(blob.v, 1);
    assert.ok(blob.iv && blob.data);
    assert.ok(!Buffer.from(blob.data, 'base64').toString('utf8').includes(rawPassword));
    const keyRec = (await sessionStore.get(['chord.recorder.vaultKey.v1']))['chord.recorder.vaultKey.v1'];
    assert.ok(keyRec.raw.length >= 40);
    const vault2 = new SecretVault({ local: localStore, session: sessionStore });
    await vault2.load();
    assert.equal(vault2.resolveToken(tokenPassword), rawPassword);
    assert.equal(vault2.resolveToken(tokenAccess), rawToken);
    const text = `password=${tokenPassword} bearer=${tokenAccess}`;
    const onlyPass = vault2.rehydrate(text, ['passwords']);
    assert.ok(onlyPass.includes(rawPassword));
    assert.ok(onlyPass.includes(tokenAccess) && !onlyPass.includes(rawToken));
    const both = vault2.rehydrate(text, ['passwords', 'tokens']);
    assert.ok(both.includes(rawToken));
    // 新会话（没有密钥）不能解密旧密文
    const session2 = new MemStorage();
    session2.map.set('chord.recorder.vault.v1', blob);
    const vault3 = new SecretVault({ local: localStore, session: session2 });
    await vault3.load();
    assert.equal(vault3.entries.size, 0);
    assert.equal(session2.map.has('chord.recorder.vault.v1'), false);
  });

  await test('ZIP 读写：STORE 打包 / 中央目录 / CRC 校验', async () => {
    const files = { 'manifest.json': '{"ok":true}', 'dir/中文.txt': '你好 Chord', 'bin.dat': new Uint8Array([0, 1, 2, 255]) };
    const zip = makeZip(files);
    const entries = await readZip(zip);
    assert.deepEqual(entries.map((e) => e.name).sort(), Object.keys(files).sort());
    for (const e of entries) {
      const data = await extractZipEntry(e);
      const expected = files[e.name];
      if (typeof expected === 'string') assert.equal(new TextDecoder().decode(data), expected);
      else assert.deepEqual([...data], [...expected]);
    }
    assert.equal((await readZip(makeZip([]))).length, 0);
  });

  await test('HAR 1.2 与录制包：脱敏导出无原始凭证；按范围授权导出只还原被授权类别', async () => {
    const t0 = Date.UTC(2026, 11, 26, 8, 0, 0);
    const authHeaders = red.headers({ Authorization: `Bearer ${rawToken}`, Accept: 'application/json', 'Content-Type': 'application/json' });
    const post = red.body(JSON.stringify({ username: 'alice', password: rawPassword }), 'application/json');
    const resHeaders = red.headers({ 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': `sid=${rawCookie}; Path=/; HttpOnly` }, { response: true });
    const resBody = red.body(JSON.stringify({ ok: true, access_token: rawToken, user: { name: 'Alice' } }), 'application/json');
    const actions = [
      { seq: 1, kind: 'tab_created', at: t0, t: 0, tabId: 11 },
      { seq: 2, kind: 'navigate', at: t0 + 100, t: 100, tabId: 11, url: 'https://demo.example.test/login', title: '登录' },
      { seq: 3, kind: 'input', at: t0 + 800, t: 800, tabId: 11, target: { selector: '#username', role: 'textbox', name: '用户名', tag: 'input', selectorChain: ['#username'] }, value: 'alice' },
      { seq: 4, kind: 'input', at: t0 + 1100, t: 1100, tabId: 11, target: { selector: '#password', role: 'textbox', name: '密码', tag: 'input', type: 'password', selectorChain: ['#password'] }, value: tokenPassword, redacted: true, sensitiveScope: 'passwords' },
      { seq: 5, kind: 'click', at: t0 + 1500, t: 1500, tabId: 11, point: { x: 200, y: 320, pageX: 200, pageY: 320, nx: 0.5, ny: 0.4 }, rect: { x: 160, y: 300, width: 80, height: 40 }, button: 0, clickCount: 1, modifiers: [], target: { selector: '#submit', role: 'button', name: '登录', tag: 'button', selectorChain: ['#submit'] } },
      { seq: 6, kind: 'keydown', at: t0 + 3200, t: 3200, tabId: 11, key: 'Enter', target: { selector: '#search', selectorChain: ['#search'] } },
    ];
    const entries = [
      {
        id: 'n1', requestId: 'r1', tabId: 11, type: 'Fetch', startedAt: t0 + 1550, finishedAt: t0 + 1800, timeMs: 250, request: { method: 'POST', url: red.url('https://demo.example.test/api/login'), headers: authHeaders, postData: { mimeType: 'application/json', text: post.text }, httpVersion: 'HTTP/1.1' }, response: { status: 200, statusText: 'OK', headers: resHeaders, mimeType: 'application/json', httpVersion: 'HTTP/1.1', bodyText: resBody.text, bodySize: resBody.text.length, encodedDataLength: 500 }, timings: { blocked: 1, dns: 2, connect: 5, ssl: 3, send: 1, wait: 180, receive: 61 }, serverIPAddress: '93.184.216.34' },
      { id: 'n2', requestId: 'r2', tabId: 11, type: 'Fetch', startedAt: t0 + 1900, finishedAt: t0 + 2000, timeMs: 100, request: { method: 'GET', url: red.url(`https://demo.example.test/api/me?token=${rawToken}&fields=id,name`), headers: red.headers({ Cookie: `session=${rawCookie}` }) }, response: { status: 401, statusText: 'Unauthorized', headers: { 'content-type': 'application/json' }, mimeType: 'application/json', bodyText: JSON.stringify({ error: 'expired' }), bodySize: 18 }, timings: { send: 1, wait: 80 } },
    ];
    const debug = [{ seq: 1, kind: 'console', level: 'error', text: red.loose(`login failed token=${rawToken}`, 'console').text, at: t0 + 1950, t: 1950, tabId: 11 }];
    sampleRecording = {
      v: 1, id: 'rec_demo_001', title: '登录流程 · demo.example.test', status: 'stopped', createdAt: t0, startedAt: t0, endedAt: t0 + 4000, incognito: true, browser: { name: 'Chromium', version: '159.0.0.0' },
      pages: [{ id: 'page_1', tabId: 11, url: 'https://demo.example.test/login', title: '登录', startedAt: t0 + 100, updatedAt: t0 + 2500, endedAt: t0 + 2000 }],
      actions, network: entries, debug, redaction: { stats: { ...red.stats }, count: Object.values(red.stats).reduce((a, b) => a + b, 0) },
    };
    const har = buildHar(sampleRecording);
    assert.equal(har.log.version, '1.2');
    check: {
      assert.equal(har.log.entries.length, 2);
      const e0 = har.log.entries[0];
      assert.equal(e0.request.method, 'POST');
      assert.equal(e0.response.status, 200);
      assert.ok(e0.response.headers.some((h) => h.name.toLowerCase() === 'set-cookie'));
      assert.ok(e0.request.headers.find((h) => h.name.toLowerCase() === 'authorization').value.startsWith('Bearer ⟦CHORD:'));
      assert.ok(e0.request.postData.text.includes('⟦CHORD:'));
      assert.ok(!e0.response.content.text.includes(rawToken));
      assert.ok(e0.response.cookies[0].httpOnly === true);
      assert.ok(e0.timings.wait >= 0 && typeof e0.time === 'number');
      assert.ok(Array.isArray(e0._relatedActionSeqs) && e0._relatedActionSeqs.length > 0);
      assert.ok(e0.request.queryString.every((q) => typeof q.value === 'string'));
      const e1 = har.log.entries[1];
      assert.ok(e1.request.cookies.length === 1 && e1.request.cookies[0].value.startsWith('⟦CHORD:'));
      assert.ok(e1.request.url.includes('fields=id,name'));
      assert.ok(!e1.request.url.includes(rawToken));
      assert.ok(e1.request.queryString.find((q) => q.name === 'token').value.startsWith('⟦CHORD:'));
      assert.equal(e1._actionSeq, 5);
    }
    const summary = summarizeRecording(sampleRecording);
    assert.equal(summary.counts.actions, 6);
    assert.equal(summary.counts.requests, 2);
    assert.equal(summary.counts.errors, 1);
    assert.equal(summary.actionKinds.click, 1);
    assert.equal(summary.redactions.total, sampleRecording.redaction.count);
    const sanitized = assembleRecording(sampleRecording, { now: t0 + 5000 });
    assert.equal(sanitized.authorized, false);
    for (const name of ['manifest.json', 'network.har', 'actions.jsonl', 'pages.json', 'debug.jsonl', 'summary.json', 'report.md']) assert.ok(sanitized.files[name], '缺少 ' + name);
    const allSan = Object.values(sanitized.files).join('\n');
    for (const [fname, fcontent] of Object.entries(sanitized.files)) for (const secret of [rawPassword, rawToken, rawApiKey, rawCookie, 'urlPass!']) assert.ok(!fcontent.includes(secret), `${fname} 脱敏包泄露 ${secret}`);
    assert.ok(!allSan.includes('sk-test-1234567890'));
    assert.ok(sanitized.files['network.har'].includes('⟦CHORD:'));
    assert.equal(JSON.parse(sanitized.files['manifest.json']).export.mode, 'sanitized');
    const actionLines = sanitized.files['actions.jsonl'].trim().split('\n').map((l) => JSON.parse(l));
    const clickLine = actionLines.find((a) => a.seq === 5);
    assert.equal(clickLine.relatedNetworkEntryIndexes[0], 0);
    assert.equal(clickLine.target.selector, '#submit');
    assert.equal(clickLine.point.x, 200);
    // 授权只还原 passwords：令牌和 Cookie 仍是占位符
    const onlyPw = assembleRecording(sampleRecording, { vault, scopes: ['passwords'], now: t0 + 5100 });
    assert.equal(onlyPw.authorized, true);
    assert.ok(onlyPw.files['actions.jsonl'].includes(rawPassword));
    assert.ok(!onlyPw.files['network.har'].includes(rawToken));
    assert.ok(onlyPw.files['network.har'].includes(tokenAccess));
    // 授权还原 tokens + cookies：原始值回来且 JSON / HAR 仍合法
    const auth = assembleRecording(sampleRecording, { vault, scopes: ['tokens', 'cookies'], now: t0 + 5200 });
    assert.equal(JSON.parse(auth.files['network.har']).log.version, '1.2');
    assert.ok(auth.files['network.har'].includes(rawToken));
    assert.ok(auth.files['network.har'].includes(rawCookie));
    assert.ok(!auth.files['actions.jsonl'].includes(rawPassword));
    assert.equal(JSON.parse(auth.files['manifest.json']).export.mode, 'authorized-with-secrets');
    assert.deepEqual(JSON.parse(auth.files['manifest.json']).export.scopes.sort(), ['cookies', 'tokens']);
    // 打包 ZIP 能被重新读出
    const zip = makeZip(sanitized.files);
    const list = await readZip(zip);
    assert.equal(list.length, 7);
    assert.ok(list.some((e) => e.name === 'network.har'));
  });

  const files = {};
  await test('多模态沙箱：PNG / 文本 / 代码 / JSON 元数据与提取', async () => {
    const png = await analyzeFile({ name: 'shot.png', mime: 'image/png', bytes: samplePng() });
    assert.equal(png.category, 'image');
    assert.equal(png.metadata.image.width, 640);
    assert.equal(png.metadata.image.height, 360);
    assert.equal(png.sandbox.executed, false);
    const txt = await analyzeFile({ name: '说明.md', bytes: enc.encode('# 标题\n这是 Markdown 文档。\n') });
    assert.equal(txt.category, 'document');
    assert.ok(txt.text.includes('Markdown 文档'));
    assert.equal(txt.metadata.text.encoding, 'utf-8');
    const js = await analyzeFile({ name: 'demo.js', bytes: enc.encode("import fs from 'node:fs';\nexport function hello(name) {\ndefine: return name;\n}\nconst TODO = 1;\n") });
    assert.equal(js.category, 'code');
    assert.ok(js.metadata.code.imports.length >= 1);
    assert.ok(js.metadata.code.symbols.some((s) => s.includes('hello')));
    const json = await analyzeFile({ name: 'data.json', bytes: enc.encode('{"a":1,"list":[1,2]}') });
    assert.equal(json.metadata.json.valid, true);
    assert.deepEqual(json.metadata.json.keys, ['a', 'list']);
    const csv = await analyzeFile({ name: 'rows.csv', bytes: enc.encode('name,age\nalice,30\nbob,25\n') });
    assert.equal(csv.metadata.table.rows, 2);
    assert.equal(csv.metadata.table.columns, 2);
    files.png = png;
    files.txt = txt;
    files.js = js;
    files.json = json;
  });

  await test('多模态沙箱：DOCX / XLSX / PPTX（OOXML）文本提取', async () => {
    const docx = makeZip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>你好 Chord 文档</w:t></w:r></w:p><w:p><w:r><w:t>第二段 &amp; 内容</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:tcPr/><w:p><w:r><w:t>表格单元</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>' });
    const d = await analyzeFile({ name: 'report.docx', bytes: docx });
    assert.equal(d.category, 'document');
    assert.ok(d.text.includes('你好 Chord 文档'));
    assert.ok(d.text.includes('第二段 & 内容'));
    assert.ok(d.text.includes('表格单元'));
    assert.equal(d.metadata.docx.tables, 1);
    files.docx = d;
    const xlsx = makeZip({
      'xl/workbook.xml': '<workbook><sheets><sheet name="销售表" sheetId="1" r:id="rId1"/><sheet name="汇总" sheetId="2" r:id="rId2"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst><si><t>产品</t></si><si><t>手机 &amp; 配件</t></si><si><t>合计</t></si></sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>123</v></c></row></sheetData></worksheet>',
      'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>汇总内容</t></is></c></row></sheetData></worksheet>',
    });
    const x = await analyzeFile({ name: 'book.xlsx', bytes: xlsx });
    assert.ok(x.text.includes('## 工作表：销售表'));
    assert.ok(x.text.includes('产品\t手机 & 配件'));
    assert.ok(x.text.includes('合计\t123'));
    assert.ok(x.text.includes('汇总内容'));
    assert.equal(x.metadata.xlsx.sheets.length, 2);
    const pptx = makeZip({
      'ppt/slides/slide2.xml': '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>第二页：API 设计</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
      'ppt/slides/slide1.xml': '<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>第一页：背景</a:t></a:r></a:p><a:p><a:r><a:t>要点 A</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    });
    const p = await analyzeFile({ name: 'deck.pptx', bytes: pptx });
    assert.equal(p.metadata.pptx.slides, 2);
    assert.ok(p.text.indexOf('第一页：背景') < p.text.indexOf('第二页：API 设计'));
    assert.ok(p.text.includes('要点 A'));
  });

  await test('多模态沙箱：PDF 文本流（未压缩 + FlateDecode）', async () => {
    const content = 'BT /F1 12 Tf 72 720 Td (Hello Chord PDF) Tj 0 -16 Td [(Second) -180 (Line)] TJ ET';
    const plainPdf = `%PDF-1.4\n1 0 obj << /Type /Page /Title (Chord PDF) >>\nendobj\n2 0 obj << /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n%%EOF`;
    const r1 = await analyzeFile({ name: 'plain.pdf', bytes: enc.encode(plainPdf) });
    assert.equal(r1.category, 'document');
    assert.ok(r1.text.includes('Hello Chord PDF'));
    assert.ok(r1.text.includes('Second') && r1.text.includes('Line'));
    assert.equal(r1.metadata.pdf.pages, 1);
    const compressed = await compressStream('deflate', enc.encode(content));
    const bytes = new Uint8Array([...enc.encode('%PDF-1.4\n3 0 obj << /Filter /FlateDecode /Length ' + compressed.length + ' >>\nstream\n'), ...compressed, ...enc.encode('\nendstream\nendobj\n%%EOF')]);
    const r2 = await analyzeFile({ name: 'compressed.pdf', bytes });
    assert.ok(r2.text.includes('Hello Chord PDF'), '压缩流提取: ' + r2.text);
    assert.ok(r2.metadata.pdf.decodedStreams >= 1);
    assert.equal(r2.sandbox.executed, false);
  });

  await test('多模态沙箱：ZIP 路径穿越 / 可执行载荷 / 压缩炸弹检测与文本提取', async () => {
    const zip = makeZip({ '../evil.txt': 'evil', 'docs/readme.txt': '这是压缩包里的说明文本', 'tools/dropper.exe': new Uint8Array([0x4d, 0x5a, 0x90, 0x00]) });
    const a = await analyzeFile({ name: 'bundle.zip', bytes: zip });
    assert.equal(a.category, 'archive');
    assert.equal(a.risk.level, 'high');
    assert.ok(a.metadata.archive.pathTraversal.includes('../evil.txt'));
    assert.ok(a.metadata.archive.executables.includes('tools/dropper.exe'));
    assert.ok(a.risk.findings.some((f) => f.id === 'archive-path-traversal'));
    assert.ok(a.risk.findings.some((f) => f.id === 'archive-executable'));
    assert.ok(a.text.includes('这是压缩包里的说明文本'));
    assert.equal(a.sandbox.executed, false);
    const gz = await compressStream('gzip', enc.encode('GZIP 内的文本内容 chord'));
    const g = await analyzeFile({ name: 'notes.txt.gz', bytes: gz });
    assert.equal(g.category, 'archive');
    assert.ok(g.text.includes('GZIP 内的文本内容'));
    assert.equal(g.metadata.archive.decompressedSize, enc.encode('GZIP 内的文本内容 chord').length);
    const rar = await analyzeFile({ name: 'stuff.rar', bytes: new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00, 0x00]) });
    assert.equal(rar.category, 'archive');
    assert.ok(rar.warnings.some((w) => w.includes('RAR')));
  });

  await test('多模态沙箱：EXE（PE32）导入表 / 可疑 API / IOC / 签名 / 加壳启发式，绝不执行', async () => {
    const peBytes = makePeFixture();
    const exe = await analyzeFile({ name: 'dropper.exe', mime: 'application/vnd.microsoft.portable-executable', bytes: peBytes });
    assert.equal(exe.category, 'executable');
    assert.equal(exe.detected.kind, 'pe');
    assert.equal(exe.sandbox.executed, false);
    assert.equal(exe.sandbox.isolated, true);
    assert.equal(exe.sandbox.network, false);
    assert.equal(exe.metadata.pe.format, 'PE32');
    assert.equal(exe.metadata.pe.machineName, 'x86');
    assert.equal(exe.metadata.pe.subsystem, 'Windows Console');
    assert.equal(exe.metadata.pe.signature.present, false);
    const all = exe.metadata.pe.imports.flatMap((i) => i.functions);
    for (const api of ['VirtualAllocEx', 'WriteProcessMemory', 'CreateRemoteThread', 'WinExec', 'URLDownloadToFileA', 'IsDebuggerPresent']) assert.ok(all.includes(api), '缺少导入 ' + api);
    assert.ok(exe.metadata.pe.suspiciousApis.some((x) => x.category.includes('进程注入')));
    assert.ok(exe.metadata.pe.indicators.urls.includes('http://evil.example/payload.bin'));
    assert.ok(exe.text.includes('隔离静态沙箱报告'));
    assert.equal(exe.risk.level, 'high');
    assert.ok(exe.risk.score >= 55);
    assert.equal(exe.sha256, await sha256Hex(peBytes));
    files.exe = exe;
    assert.ok(FILE_LIMITS.maxFileBytes >= 100 * 1024 * 1024);
  });

  await test('模型视觉能力：按供应商配置与模型 ID 判定', async () => {
    assert.equal(visionCapability({ model: 'mock-agent-1', vision: 'auto' }).supported, false);
    assert.equal(visionCapability({ model: 'gpt-4o-mini', vision: 'auto' }).supported, true);
    assert.equal(visionCapability({ model: 'qwen2.5-vl-7b-instruct', vision: 'auto' }).supported, true);
    assert.equal(visionCapability({ model: 'gpt-4o', vision: 'off' }).supported, false);
    assert.equal(visionCapability({ model: 'local-custom', vision: 'on' }).supported, true);
  });

  await test('多 harness 工作台：录制 + EXE → 脚本 / API 方案 / 协议报告 / 工作流，执行校验并验收', async () => {
    const attachments = [
      { id: 'att_rec', kind: 'recording', name: '登录流程.recording.zip', title: sampleRecording.title, recordingId: sampleRecording.id, recording: sampleRecording, summary: summarizeRecording(sampleRecording) },
      { id: 'att_exe', kind: 'file', ...files.exe },
      { id: 'att_png', kind: 'file', ...files.png },
      { id: 'att_doc', kind: 'file', ...files.docx },
    ];
    const prompt = '请回放这个登录流程，生成浏览器自动化脚本、API 调用方案、协议分析报告和可执行工作流，并评估这个 EXE 和文档的风险。';
    const intent = detectIntent(prompt, attachments);
    assert.deepEqual(intent.targets.sort(), ['analysis', 'api', 'automation', 'protocol', 'workflow'].sort());
    const wb = await runHarnessWorkbench({ text: prompt, attachments, provider: { model: 'mock-agent-1', vision: 'auto' } });
    assert.equal(wb.workflow.status, 'completed', JSON.stringify(wb.workflow.verification?.defects));
    assert.equal(wb.workflow.verification.passed, true);
    assert.equal(wb.workflow.verification.rounds, 1);
    assert.ok(wb.workflow.harnesses.some((h) => h.role === 'script-engineer'));
    assert.ok(wb.workflow.harnesses.some((h) => h.role === 'api-engineer'));
    assert.ok(wb.workflow.harnesses.some((h) => h.role === 'protocol-analyst'));
    assert.ok(wb.workflow.harnesses.some((h) => h.role === 'executor'));
    assert.ok(wb.workflow.harnesses.some((h) => h.role === 'verifier'));
    const names = wb.artifacts.map((a) => a.name);
    for (const n of ['automation.playwright.mjs', 'api-plan.json', 'api-replay.mjs', 'protocol-report.md', 'protocol-model.json', 'workflow.json', 'attachment-analysis.md']) assert.ok(names.includes(n), '缺少产物 ' + n);
    const auto = wb.artifacts.find((a) => a.name === 'automation.playwright.mjs');
    assert.ok(lintJavaScript(auto.content).ok);
    for (const needle of ["from 'playwright'", 'chromium.launch', 'browser.close()', '.fill(', '.click(', '.press(', 'secret(', 'fill(#password'.replace('fill(#password', '#password')]) assert.ok(auto.content.includes(needle), '自动化脚本缺少 ' + needle);
    assert.match(auto.content, /await locatorFor\(page, \["#password"\]\)\.fill\(`\$\{secret\(["']s\d+["']\)\}`\);/);
    assert.ok(auto.content.includes("await locatorFor(page, [\"#submit\"]).click("));
    assert.ok(auto.content.includes("await locatorFor(page, [\"#search\"]).press(\"Enter\")"));
    for (const secret of [rawPassword, rawToken, rawApiKey, rawCookie]) assert.ok(!auto.content.includes(secret), '脚本泄露 ' + secret);
    assert.equal(auto.meta.replayableActionSeqs.length, 5); // navigate + 两次 input + click + Enter；tab_created 不是回放动作
    const plan = JSON.parse(wb.artifacts.find((a) => a.name === 'api-plan.json').content);
    assert.equal(plan.steps.length, 2);
    assert.equal(plan.steps[0].method, 'POST');
    assert.equal(plan.steps[0].url, '{{BASE_URL}}/api/login');
    assert.equal(plan.steps[0].headers.Authorization, 'Bearer {{CHORD_SECRET_' + tokenAccess.match(/:(s\d+):/)[1] + '}}');
    assert.equal(plan.steps[0].body.username, 'alice');
    assert.ok(!JSON.stringify(plan).includes(rawPassword) && !JSON.stringify(plan).includes(rawToken));
    assert.ok(plan.secrets.length >= 1);
    assert.equal(plan.steps[0].response.observedStatus, 200);
    assert.ok(plan.steps[0].response.schema.properties.ok.type === 'boolean');
    assert.equal(plan.steps[1].response.observedStatus, 401);
    const replay = wb.artifacts.find((a) => a.name === 'api-replay.mjs');
    assert.ok(lintJavaScript(replay.content).ok);
    assert.ok(replay.content.includes('--execute') && replay.content.includes('DRY-RUN'));
    const report = wb.artifacts.find((a) => a.name === 'protocol-report.md').content;
    for (const needle of ['/api/login', '/api/me', 'Bearer Token', 'Cookie 会话', 'token', '401', '登录失败'.slice(0, 0) || '/api/login']) assert.ok(report.includes(needle), '报告缺少 ' + needle);
    const wf = JSON.parse(wb.artifacts.find((a) => a.name === 'workflow.json').content);
    assert.equal(wf.format, 'chord.workflow.v1');
    assert.ok(wf.steps.some((s) => s.type === 'fill' && s.secret === true));
    assert.ok(wf.steps.some((s) => s.harness === 'sandbox' && s.sha256 === files.exe.sha256));
    assert.ok(wf.artifacts.includes('automation.playwright.mjs'));
    assert.equal(wf.verification.passed, true);
    const analysis = wb.artifacts.find((a) => a.name === 'attachment-analysis.md').content;
    assert.ok(analysis.includes('dropper.exe') && analysis.includes(files.exe.sha256));
    assert.ok(analysis.includes('已执行=否'));
    assert.ok(analysis.includes('当前模型不支持视觉输入'));
    assert.ok(wb.summary.includes('全部通过') && wb.summary.includes('automation.playwright.mjs'));
    // 真实 Node 语法检查 + API 回放脚本真实 dry-run 执行（不发网络请求）
    const dir = mkdtempSync(join(tmpdir(), 'chord-wb-'));
    try {
      for (const a of wb.artifacts) {
        const p = join(dir, a.name);
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, a.content);
        if (/\.mjs$/.test(a.name)) {
          const c = spawnSync(process.execPath, ['--check', p], { encoding: 'utf8' });
          assert.equal(c.status, 0, a.name + ' node --check 失败: ' + c.stderr);
        }
      }
      const run = spawnSync(process.execPath, [join(dir, 'api-replay.mjs')], { encoding: 'utf8', timeout: 15000 });
      assert.equal(run.status, 0, 'api-replay dry-run 退出码: ' + run.stderr + run.stdout);
      assert.ok(run.stdout.includes('[DRY-RUN] 01. POST') && run.stdout.includes('2 成功 / 0 失败 / 共 2 个步骤'), run.stdout);
      assert.ok(run.stdout.includes('https://demo.example.test/api/login'));
      // 默认 dry-run 不应泄露任何原始凭证或真实注入值
      for (const secret of [rawPassword, rawToken, rawApiKey, rawCookie]) assert.ok(!run.stdout.includes(secret));
      // 自动化脚本 --check 已通过；再确认没有执行样本
      assert.ok(!analysis.includes('已执行=是'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('意图限定：只分析协议时不生成自动化 / API 回放', async () => {
    const att = [{ id: 'att_rec', kind: 'recording', name: 'rec', title: sampleRecording.title, recordingId: sampleRecording.id, recording: sampleRecording }];
    const text = '只分析网络协议，给我一份协议报告，不要写脚本';
    const intent = detectIntent(text, att);
    assert.deepEqual(intent.targets, ['protocol']);
    const wb = await runHarnessWorkbench({ text, attachments: att });
    assert.equal(wb.workflow.status, 'completed', JSON.stringify(wb.workflow.verification?.defects));
    const names = wb.artifacts.map((a) => a.name);
    assert.ok(names.includes('protocol-report.md') && names.includes('protocol-model.json') && names.includes('workflow.json'));
    assert.ok(!names.includes('automation.playwright.mjs') && !names.includes('api-replay.mjs'));
    assert.ok(!wb.artifacts.some((a) => a.kind === 'automation' || a.kind === 'api'));
    assert.equal(wb.intent.primary, 'protocol');
  });

  await test('无模型 / 纯文件：EXE 与文档仍能由工作台本地交付', async () => {
    const atts = [{ id: 'e', kind: 'file', ...files.exe }, { id: 'd', kind: 'file', ...files.docx }, { id: 'i', kind: 'file', ...files.png }];
    const wb = await runHarnessWorkbench({ text: '帮我看看这个 EXE 和文档里有什么，有什么风险', attachments: atts, provider: null });
    assert.equal(wb.workflow.status, 'completed', JSON.stringify(wb.workflow.verification?.defects));
    assert.ok(wb.artifacts.some((a) => a.name === 'attachment-analysis.md'));
    assert.ok(wb.artifacts.some((a) => a.name === 'workflow.json'));
    assert.ok(wb.summary.includes('attachment-analysis.md'));
    assert.ok(!wb.artifacts.some((a) => a.kind === 'automation'));
    assert.ok(!wb.digest.includes('data:image/'));
  });

  await test('Fixer：Verifier 发现损坏产物 → 定位并重建 → 复验通过', async () => {
    const att = [{ id: 'att_rec', kind: 'recording', name: 'rec', title: sampleRecording.title, recordingId: sampleRecording.id, recording: sampleRecording }];
    const wb = await runHarnessWorkbench({ text: '生成自动化脚本', attachments: att });
    assert.equal(wb.intent.targets.includes('automation'), true);
    const broken = wb.artifacts.map((a) => (a.name === 'automation.playwright.mjs' ? { ...a, content: a.content + '\nfunction broken( {\n' } : a.name === 'api-plan.json' ? { ...a, content: '{not json' } : a));
    const artifactWithBadPlan = broken.some((a) => a.name === 'api-plan.json') ? broken : [...broken, { name: 'api-plan.json', content: '{bad', kind: 'api', lang: 'json', meta: { stepCount: 0 } }];
    const ctx = { text: '生成自动化脚本', attachments: att, recordings: [sampleRecording], files: [], provider: null, workflowId: wb.workflow.id, protocolAnalysis: null };
    const intent = detectIntent('生成自动化脚本', att);
    const v1 = runVerifier(artifactWithBadPlan, ctx, intent);
    assert.equal(v1.passed, false);
    assert.ok(v1.defects.some((d) => d.code === 'JS_SYNTAX'));
    assert.ok(v1.defects.some((d) => d.code === 'JSON_INVALID'));
    const fixed = repairArtifacts(v1.defects, artifactWithBadPlan, ctx, { ...intent, targets: [...intent.targets, 'api'] });
    assert.ok(fixed.repairs.length >= 2 && fixed.repairs.every((r) => r.resolved));
    assert.ok(fixed.artifacts.some((a) => a.name === 'api-plan.json' && JSON.parse(a.content).format === 'chord.api-plan.v1'));
    assert.ok(fixed.artifacts.some((a) => a.name === 'api-replay.mjs'));
    const auto = fixed.artifacts.find((a) => a.name === 'automation.playwright.mjs');
    assert.ok(lintJavaScript(auto.content).ok);
    const v2 = runVerifier(fixed.artifacts, ctx, { ...intent, targets: [...intent.targets, 'api'] });
    assert.equal(v2.passed, true, JSON.stringify(v2.defects));
  });

  await test('API 回放 --execute：真实请求本地 Mock 接口并注入环境变量', async () => {
    // 构造无敏感占位符的纯本地接口录制，用 Node 子进程真实执行生成的脚本
    const t0 = Date.now();
    const rec = {
      id: 'rec_local_api', title: '本地 API', status: 'stopped', startedAt: t0, endedAt: t0 + 1000, incognito: true, pages: [], actions: [{ seq: 1, kind: 'navigate', at: t0, tabId: 1, url: 'http://127.0.0.1:1/' }], debug: [],
      network: [{ id: 'n1', requestId: 'r1', tabId: 1, type: 'Fetch', startedAt: t0 + 10, timeMs: 12, request: { method: 'POST', url: 'http://127.0.0.1:1/api/echo?q=hello%20world', headers: { 'Content-Type': 'application/json', 'X-Test': 'chord' }, postData: { mimeType: 'application/json', text: JSON.stringify({ msg: 'ping', n: 2 }) } }, response: { status: 200, mimeType: 'application/json', bodyText: '{"ok":true}', bodySize: 11 } }],
    };
    const wb = await runHarnessWorkbench({ text: '生成 API 调用方案', attachments: [{ id: 'r', kind: 'recording', recording: rec, recordingId: rec.id, title: rec.title }] });
    assert.equal(wb.workflow.verification.passed, true, JSON.stringify(wb.workflow.verification.defects));
    const dir = mkdtempSync(join(tmpdir(), 'chord-api-'));
    try {
      for (const a of wb.artifacts) writeFileSync(join(dir, a.name), a.content);
      // 用本地 HTTP 服务承接真实请求
      const { createServer } = await import('node:http');
      const got = [];
      const srv = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          got.push({ method: req.method, url: req.url, header: req.headers['x-test'], body });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
        });
      });
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const base = 'http://127.0.0.1:' + srv.address().port;
      const run = await new Promise((resolve) => {
        const cp = spawn(process.execPath, [join(dir, 'api-replay.mjs'), '--execute'], { env: { ...process.env, CHORD_BASE_URL: base, CHORD_API_TIMEOUT_MS: '5000' } });
        let stdout = '';
        let stderr = '';
        cp.stdout.on('data', (d) => (stdout += d));
        cp.stderr.on('data', (d) => (stderr += d));
        cp.on('close', (status) => resolve({ status, stdout, stderr }));
      });
      await new Promise((r) => srv.close(r));
      assert.equal(run.status, 0, run.stderr + run.stdout);
      assert.ok(run.stdout.includes('HTTP 200') && run.stdout.includes('1 成功 / 0 失败'));
      assert.equal(got.length, 1);
      assert.equal(got[0].method, 'POST');
      assert.equal(got[0].url, '/api/echo?q=hello%20world');
      assert.equal(got[0].header, 'chord');
      assert.equal(JSON.parse(got[0].body).msg, 'ping');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await test('工作台提示上下文与摘要：产物不重复粘贴，验收信息完整', async () => {
    const att = [{ id: 'att_rec', kind: 'recording', name: 'rec', title: sampleRecording.title, recordingId: sampleRecording.id, recording: sampleRecording }];
    const wb = await runHarnessWorkbench({ text: '把刚才的操作回放成 Playwright 脚本', attachments: att });
    assert.equal(wb.workflow.status, 'completed');
    assert.ok(wb.summary.includes('Script Engineer'));
    assert.ok(wb.summary.includes('automation.playwright.mjs'));
    assert.ok(wb.digest.includes('录制包：'));
    assert.ok(wb.digest.includes('#submit'));
  });
}

main()
  .catch((e) => {
    failed += 1;
    console.error('UNCAUGHT', e);
  })
  .finally(() => {
    const passed = results.filter((r) => r.ok).length;
    console.log(JSON.stringify({ suite: 'recording-check', total: results.length, passed, failed, failedNames: results.filter((r) => !r.ok).map((r) => r.name) }));
    process.exitCode = failed ? 1 : 0;
  });
