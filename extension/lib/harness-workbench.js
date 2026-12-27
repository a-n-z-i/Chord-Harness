/**
 * Chord Harness · 多 harness 协作工作台（纯函数）
 *
 * 输入：自然语言指令 + 录制包 + 已由隔离沙箱解析的多模态附件
 * 流程：Intake（解析清单）→ Planner（理解意图）→
 *       Script Engineer（Playwright 自动化脚本）/ API Engineer（API 调用方案 + 可执行回放）/
 *       Protocol Analyst（协议分析报告）/ Workflow Architect（可执行工作流 + 分析报告）
 *       → Executor（实际运行可执行的静态检查与覆盖率校验）
 *       → Verifier（独立验收）→ Fixer（定位缺陷、重建产物、复测，最多 2 轮）→ 收口
 *
 * 所有产物都是确定性编译的，即使没有配置模型也能生成、验证并交付；
 * 配置了模型时，AgentEngine 还会把产物摘要与完整附件交给模型继续推理、回答和调用浏览器工具实测。
 */

import { summarizeRecording } from './har.js';
import { recordingDigest } from './recording-bundle.js';
import { attachmentDigest, fmtBytes } from './file-sandbox.js';
import { visionCapability } from './model-capabilities.js';
import { SCOPE_LABEL, findResidualSecrets } from './redaction.js';

const TOKEN_SRC = '⟦CHORD:([a-z0-9]+):([a-z]+)⟧';
const tokenRe = () => new RegExp(TOKEN_SRC, 'g');
const uid = (p = 'wf') => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
const clone = (v) => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));
const str = (v) => (v == null ? '' : String(v));
const oneLine = (s, n = 160) => str(s).replace(/\s+/g, ' ').trim().slice(0, n);

/* ================================================================== */
/* 1. 意图理解                                                         */
/* ================================================================== */
export function detectIntent(text, attachments = []) {
  const raw = String(text || '');
  const lower = raw.toLowerCase();
  const recordings = attachments.filter((a) => a && (a.kind === 'recording' || a.recording || a.recordingId));
  const files = attachments.filter((a) => a && a.kind !== 'recording' && !a.recording);
  const hits = { automation: [], api: [], protocol: [], workflow: [] };
  const rules = {
    automation: [/自动化(?:脚本|流程|操作)?/, /浏览器(?:自动化|脚本)/, /playwright|puppeteer|selenium/i, /自动(?:点击|填写|登录|操作)/, /回放|重放/, /脚本/, /复现.*(?:操作|流程|步骤)/, /browser\s* automation/i, /(?:操作|动作).*(?:脚本|自动化)/],
    api: [/\bapi\b/i, /接口/, /curl/i, /\bfetch\b/i, /(?:调用|请求)(?:方案|脚本|集合|序列)/, /复刻.*(?:请求|接口)/, /重放.*(?:请求|接口)/, /http\s*(?:client|请求)/, /(?:接口|api).*(?:调用|请求|方案)/],
    protocol: [/协议/, /抓包/, /\bhar\b/i, /报文/, /请求分析|接口分析|流量分析|网络分析/, /分析.*(?:报告|请求|接口|网络|协议)/, /签名|sign(?:ature)?\b/i, /加密参数|参数.*(?:来源|规律)/, /联调/, /protocol/i],
    workflow: [/工作流/, /workflow/i, /编排/, /pipeline/i, /端到端/, /完整流程/, /可执行.*(?:流程|方案)/],
  };
  for (const [k, list] of Object.entries(rules)) for (const re of list) if (re.test(lower)) hits[k].push(String(re).slice(1, 40));
  let targets = [];
  const hasRecording = recordings.length > 0;
  if (hasRecording) {
    targets = Object.keys(hits).filter((k) => hits[k].length);
    const onlyReport = /(?:只|仅|只要|只需要).{0,12}(?:报告|分析|协议|抓包)|不要.{0,8}(?:脚本|自动化)|别写.{0,6}脚本/.test(lower);
    if (onlyReport) {
      if (hits.protocol.length) targets = ['protocol'];
      else if (hits.api.length) targets = ['api'];
      else targets = ['protocol'];
      hits._restricted = true;
    }
    if (!targets.length) targets = ['automation', 'api', 'protocol', 'workflow'];
    // workflow.json 总览始终生成，便于编排与复用；但只有用户明确要或默认全量时才作为主产物展示
    if (!targets.includes('workflow') && !hits._restricted) targets.push('workflow');
    if (files.length && !targets.includes('analysis')) targets.push('analysis');
  } else if (files.length) {
    targets = ['analysis'];
    // 只有文件没有录制时，仍然根据意图说明可执行方向，但不凭空生成录制的回放步骤
    for (const k of ['automation', 'api', 'protocol', 'workflow']) if (hits[k].length && k === 'workflow') targets.push('workflow');
  } else {
    targets = [];
  }
  const mapping = {
    automation: ['automation', '浏览器自动化脚本工程师 · Playwright'],
    api: ['api', 'API 调用方案工程师 · Node Fetch'],
    protocol: ['protocol', '网络协议分析工程师 · HAR / Schema'],
    workflow: ['workflow', '工作流编排工程师 · JSON DSL'],
    analysis: ['analysis', '附件取证与静态分析工程师 · Sandbox'],
  };
  const labels = targets.map((k) => mapping[k] || [k, k]);
  let summary;
  if (!hasRecording && files.length) summary = '识别到多模态附件但没有录制包：先做隔离解析与取证分析，再按你的文字指令给出可执行路线。';
  else if (hits._restricted) summary = `你希望聚焦「${labels.map((x) => x[1]).join('、')}」，不生成额外自动化脚本。`;
  else if (hasRecording && !Object.keys(hits).some((k) => k !== '_restricted' && hits[k]?.length)) summary = '你附带了操作录制但没有限定产物类型，工作台默认生成全套：自动化脚本、API 调用方案、协议分析报告与可执行工作流。';
  else summary = `从指令与附件识别到：${labels.map((x) => x[1]).join('、')}。`;
  const confidence = targets.length ? (hits._restricted || Object.values(hits).some((v) => v?.length) ? 0.92 : 0.75) : 0.3;
  const primary = targets.includes('automation') ? 'automation' : targets.includes('api') ? 'api' : targets.includes('protocol') ? 'protocol' : targets.includes('workflow') ? 'workflow' : hasRecording ? 'automation' : 'analysis';
  return { primary, targets, summary, confidence, reasons: Object.fromEntries(Object.entries(hits).filter(([k]) => k !== '_restricted').map(([k, v]) => [k, v.length])), requested: raw.slice(0, 1000), hasRecording, fileCount: files.length, recordingCount: recordings.length };
}

/* ================================================================== */
/* 2. 通用文本 / Token 处理                                            */
/* ================================================================== */
function collectTokenScopes(value) {
  const map = new Map();
  let s = '';
  try {
    s = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    s = '';
  }
  for (const m of s.matchAll(tokenRe())) if (!map.has(m[1])) map.set(m[1], m[2]);
  return map;
}

/** 把脱敏占位符换成人可读的环境变量引用（用于报告 / API 计划 / 工作流 DSL）。 */
export function toEnvPlaceholders(value) {
  return str(value).replace(tokenRe(), (_, id) => `{{CHORD_SECRET_${id}}}`);
}

function jsRaw(s) {
  return str(s).replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
}

/** 生成 JavaScript 字符串/模板字面量表达式；敏感占位符变成 secret('sN') 环境变量读取。 */
function jsExpr(value, usedSecrets) {
  if (value === null || value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'string') return JSON.stringify(value);
  if (!new RegExp(TOKEN_SRC).test(value)) return JSON.stringify(value);
  const re = tokenRe();
  let out = '`';
  let last = 0;
  let m;
  while ((m = re.exec(value))) {
    out += jsRaw(value.slice(last, m.index));
    usedSecrets?.add(m[1]);
    out += `\${secret(${JSON.stringify(m[1])})}`;
    last = m.index + m[0].length;
  }
  out += jsRaw(value.slice(last)) + '`';
  return out;
}

function commentSafe(s) {
  return oneLine(str(s).replace(/\*\//g, '* /').replace(tokenRe(), (_, id) => `{{CHORD_SECRET_${id}}}`), 180);
}

/* ================================================================== */
/* 3. 浏览器自动化脚本（Playwright，ESM）                              */
/* ================================================================== */
function locatorExprFor(target) {
  const chain = Array.isArray(target?.selectorChain) && target.selectorChain.length ? target.selectorChain : target?.selector ? String(target.selector).split(' >>> ').filter(Boolean) : [];
  if (chain.length) return `locatorFor(page, ${JSON.stringify(chain)})`;
  if (target?.role && target?.name) return `page.getByRole(${JSON.stringify(target.role)}, { name: ${JSON.stringify(target.name)} }).first()`;
  if (target?.text) return `page.getByText(${JSON.stringify(target.text)}, { exact: false }).first()`;
  if (target?.xpath) return `page.locator('xpath=' + ${JSON.stringify(target.xpath)}).first()`;
  if (target?.selector) return `locatorFor(page, [${JSON.stringify(target.selector)}])`;
  return null;
}

function describeActionComment(a) {
  const t = a.target || {};
  const who = t.name || t.text || t.ariaLabel || t.label || t.placeholder || t.tag || '';
  if (a.kind === 'navigate') return `导航 → ${a.url || ''}`;
  if (a.kind === 'click') return `点击 ${who || '(元素)'}${a.point ? ` @ (${a.point.x}, ${a.point.y})` : ''}`;
  if (a.kind === 'input') return `${a.redacted ? '输入凭证（脚本从环境变量读取，不落明文）' : '输入'} ${who || '(输入框)'}`;
  if (a.kind === 'change') return `更改 ${who || '(控件)'}${a.inputType ? ` · ${a.inputType}` : ''}`;
  if (a.kind === 'keydown') return `按键 ${a.key}`;
  if (a.kind === 'scroll') return `滚动到 (${a.scroll?.x ?? 0}, ${a.scroll?.y ?? 0})`;
  if (a.kind === 'submit') return '表单提交（由前面的点击 / 回车触发，回放时不重复触发）';
  if (a.kind === 'tab_created') return '新标签页打开（回放时由 Playwright 页面事件跟踪）';
  if (a.kind === 'tab_closed' || a.kind === 'tab_adopted') return '标签页事件';
  return a.kind;
}

/**
 * 把录制动作编译为可直接运行的 Playwright 脚本。
 * @returns {{name:string,content:string,lang:string,kind:string,meta:object}}
 */
export function compileAutomationScript(recording, { text = '', index = 1, baseName = 'automation.playwright.mjs' } = {}) {
  const actions = [...(recording.actions || [])].sort((a, b) => (a.seq || 0) - (b.seq || 0));
  const pages = recording.pages || [];
  const firstNav = actions.find((a) => a.kind === 'navigate' && a.url && !/^about:blank/i.test(a.url));
  const fallbackUrl = recording.startUrl || firstNav?.url || pages.find((p) => p.url && !/^about:blank/i.test(p.url))?.url || '';
  const usedSecrets = new Set();
  const usedEnv = new Set();
  const covered = [];
  const lines = [];
  lines.push('#!/usr/bin/env node');
  lines.push(`// file: ${baseName}`);
  lines.push('// Chord Harness · 由真实操作录制编译的 Playwright 自动化脚本（ESM）');
  lines.push(`// 来源录制：${commentSafe(recording.title || recording.id)} (${recording.id || 'unknown'})`);
  lines.push('// 运行前：npm i playwright && npx playwright install chromium');
  lines.push('// 用法：node ' + baseName + '   （可设 CHORD_START_URL / HEADLESS=0 / SLOW_MO=300）');
  lines.push('// 安全说明：密码、Cookie、令牌不会硬编码进脚本；脱敏字段通过 CHORD_SECRET_* 环境变量在运行时注入。');
  lines.push("import { chromium } from 'playwright';");
  lines.push('');
  lines.push(`const START_URL = process.env.CHORD_START_URL || ${jsExpr(fallbackUrl || 'about:blank', usedSecrets)};`);
  lines.push("const HEADLESS = process.env.HEADLESS !== '0';");
  lines.push('const SLOW_MO = Number(process.env.SLOW_MO || 0);');
  lines.push('const secrets = {};');
  lines.push('function secret(id) {');
  lines.push("  if (!(id in secrets)) secrets[id] = process.env['CHORD_SECRET_' + id] || '';");
  lines.push('  return secrets[id];');
  lines.push('}');
  lines.push('');
  lines.push('function locatorFor(page, chain) {');
  lines.push('  let target = page;');
  lines.push('  for (const part of chain) target = target.locator(part);');
  lines.push('  return target.first();');
  lines.push('}');
  lines.push('');
  lines.push("async function gotoIfNeeded(page, url, waitUntil = 'domcontentloaded') {");
  lines.push('  const target = String(url || "");');
  lines.push('  if (!target || target === "about:blank") return;');
  lines.push('  if (page.url() !== target) {');
  lines.push('    await page.goto(target, { waitUntil, timeout: Number(process.env.CHORD_NAV_TIMEOUT || 30000) });');
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('// 按录制节奏等待；上限 3000ms，避免回放被超长停顿拖住。');
  lines.push('async function settle(page, ms) {');
  lines.push('  if (Number.isFinite(ms) && ms >= 60) await page.waitForTimeout(Math.min(3000, Math.round(ms)));');
  lines.push('}');
  lines.push('');
  lines.push('async function main() {');
  lines.push('  const browser = await chromium.launch({ headless: HEADLESS, slowMo: SLOW_MO });');
  lines.push('  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });');
  lines.push('  const page = await context.newPage();');
  lines.push('  page.setDefaultTimeout(Number(process.env.CHORD_STEP_TIMEOUT || 15000));');
  lines.push('  try {');
  lines.push(`    await gotoIfNeeded(page, START_URL);`);
  lines.push('');
  let stepNo = 0;
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i];
    const next = actions.slice(i + 1).find((x) => x.tabId === a.tabId);
    const gap = next ? Math.max(0, (next.at || 0) - (a.at || 0)) : 0;
    const comment = `// [seq ${a.seq}] ${commentSafe(describeActionComment(a))}`;
    const target = a.target || {};
    let emitted = false;
    if (a.kind === 'navigate') {
      emitted = true;
      stepNo += 1;
      lines.push(`    ${comment}`);
      lines.push(`    await gotoIfNeeded(page, ${jsExpr(a.url || '', usedSecrets)});`);
      covered.push(a.seq);
    } else if (a.kind === 'click') {
      const loc = locatorExprFor(target);
      if (loc) {
        emitted = true;
        stepNo += 1;
        const opts = [];
        const buttonName = a.button === 2 ? 'right' : a.button === 1 ? 'middle' : 'left';
        if (buttonName !== 'left') opts.push(`button: '${buttonName}'`);
        if (Number(a.clickCount) > 1) opts.push(`clickCount: ${Number(a.clickCount)}`);
        if (Array.isArray(a.modifiers) && a.modifiers.length) opts.push(`modifiers: ${JSON.stringify(a.modifiers)}`);
        opts.push('timeout: Number(process.env.CHORD_STEP_TIMEOUT || 15000)');
        lines.push(`    ${comment}`);
        if (target.selector && !target.selectorChain?.length) lines.push(`    // 回退定位：${commentSafe(target.selector)}`);
        lines.push(`    await ${loc}.click({ ${opts.join(', ')} });`);
        covered.push(a.seq);
      }
    } else if (a.kind === 'input') {
      const loc = locatorExprFor(target);
      if (loc) {
        emitted = true;
        stepNo += 1;
        const valueExpr = jsExpr(a.value ?? '', usedSecrets);
        if (a.redacted) usedEnv.add('CHORD secret env');
        lines.push(`    ${comment}`);
        lines.push(`    await ${loc}.fill(${valueExpr});`);
        covered.push(a.seq);
      }
    } else if (a.kind === 'change') {
      const loc = locatorExprFor(target);
      if (loc) {
        emitted = true;
        stepNo += 1;
        const type = String(a.inputType || target.type || '').toLowerCase();
        lines.push(`    ${comment}`);
        if (type === 'select-one' || type === 'select-multiple') {
          const valExpr = Array.isArray(a.value) ? JSON.stringify(a.value) : jsExpr(a.value ?? '', usedSecrets);
          lines.push(`    await ${loc}.selectOption(${valExpr});`);
        } else if (type === 'checkbox' || type === 'radio') {
          lines.push(`    await ${loc}.setChecked(${a.checked ? 'true' : 'false'});`);
        } else if (type === 'file') {
          const envName = `CHORD_UPLOAD_${a.seq}`;
          usedEnv.add(envName);
          const names = (a.files || []).map((f) => f.name).join(', ');
          lines.push(`    // 录制时选择了：${commentSafe(names || '(文件)')}。出于安全不嵌入原始路径/内容，运行时用 ${envName} 指向本地文件。`);
          lines.push(`    if (process.env.${envName}) await ${loc}.setInputFiles(process.env.${envName});`);
          lines.push(`    else console.warn('[Chord] 跳过文件上传：未设置 ${envName}');`);
        } else {
          lines.push(`    await ${loc}.fill(${jsExpr(a.value ?? '', usedSecrets)});`);
        }
        covered.push(a.seq);
      }
    } else if (a.kind === 'keydown') {
      emitted = true;
      stepNo += 1;
      const loc = locatorExprFor(target);
      lines.push(`    ${comment}`);
      if (loc) lines.push(`    await ${loc}.press(${JSON.stringify(a.key)});`);
      else lines.push(`    await page.keyboard.press(${JSON.stringify(a.key)});`);
      covered.push(a.seq);
    } else if (a.kind === 'scroll') {
      emitted = true;
      stepNo += 1;
      lines.push(`    ${comment}`);
      lines.push(`    await page.evaluate(({ x, y }) => window.scrollTo(x, y), { x: ${Number(a.scroll?.x) || 0}, y: ${Number(a.scroll?.y) || 0} });`);
      covered.push(a.seq);
    } else if (a.kind === 'submit') {
      lines.push(`    ${comment}`);
    } else if (['tab_created', 'tab_closed', 'tab_adopted'].includes(a.kind)) {
      lines.push(`    ${comment}`);
    }
    if (emitted && gap >= 60) lines.push(`    await settle(page, ${Math.min(3000, gap)});`);
  }
  lines.push("    console.log('Chord automation replay finished.');");
  lines.push('  } finally {');
  lines.push('    await browser.close();');
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('main().catch((err) => {');
  lines.push("  console.error('[Chord] 自动化回放失败：', err);");
  lines.push('  process.exitCode = 1;');
  lines.push('});');
  lines.push('');
  const content = lines.join('\n');
  return {
    name: baseName,
    content,
    lang: 'javascript',
    kind: 'automation',
    meta: { coveredActionSeqs: covered, replayableActionSeqs: actions.filter((a) => ['navigate', 'click', 'input', 'change', 'keydown', 'scroll'].includes(a.kind) && a.kind !== 'submit').map((a) => a.seq), usedSecrets: [...usedSecrets], stepCount: stepNo },
  };
}

/* ================================================================== */
/* 4. API 调用方案 + 可执行回放脚本                                     */
/* ================================================================== */
const STATIC_TYPES = new Set(['image', 'stylesheet', 'script', 'font', 'media', 'manifest', 'texttrack', 'ping', 'csp_report', 'preflight']);
const STATIC_EXT_RE = /\.(png|jpe?g|gif|webp|svg|ico|bmp|css|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|map)(\?|$)/i;

export function isApiLikeEntry(e) {
  const type = String(e.type || '').toLowerCase();
  const mime = String(e.response?.mimeType || '').toLowerCase();
  const url = String(e.request?.url || '');
  if (type === 'xhr' || type === 'fetch') return true;
  if (type === 'websocket' || type === 'eventsource') return true;
  if (type === 'document') return /\/api\/|\/graphql|\.json(\?|$)/i.test(url) && /json/i.test(mime);
  if (STATIC_TYPES.has(type)) return false;
  if (STATIC_EXT_RE.test(url)) return false;
  if (/json|xml|graphql|javascript/.test(mime)) return true;
  return type === 'other' && /\/api\/|\/rest\/|\/v\d+\/|graphql/i.test(url);
}

function jsonSchema(value, depth = 0) {
  if (value === null) return { type: 'null' };
  if (Array.isArray(value)) {
    if (!value.length) return { type: 'array', items: {} };
    return { type: 'array', items: depth >= 4 ? {} : jsonSchema(value[0], depth + 1), length: value.length };
  }
  if (typeof value === 'object') {
    if (depth >= 4) return { type: 'object' };
    const properties = {};
    for (const k of Object.keys(value).slice(0, 40)) properties[k] = jsonSchema(value[k], depth + 1);
    return { type: 'object', properties };
  }
  if (typeof value === 'string') return { type: 'string' };
  if (typeof value === 'number') return { type: 'number' };
  if (typeof value === 'boolean') return { type: 'boolean' };
  return {};
}

function parseMaybeJson(text) {
  if (typeof text !== 'string') return undefined;
  const t = text.trim();
  if (!t || (t[0] !== '{' && t[0] !== '[')) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

function urlOrigin(u) {
  try {
    return new URL(u).origin;
  } catch {
    return '';
  }
}

function stripOrigin(u, origin) {
  if (origin && u.startsWith(origin)) return u.slice(origin.length) || '/';
  return u;
}

/**
 * 把录制里的接口请求整理为 API 调用方案。
 * @returns {{plan:object, replay:{name:string,content:string,lang:string,kind:string}}}
 */
export function compileApiPlan(recording, { index = 1 } = {}) {
  const entries = recording.network || [];
  const tokenScopes = collectTokenScopes(recording.network || []);
  const originCount = new Map();
  for (const e of entries) {
    if (!isApiLikeEntry(e)) continue;
    const raw = str(e.request?.url || '');
    const safe = toEnvPlaceholders(raw);
    const o = urlOrigin(safe);
    if (o) originCount.set(o, (originCount.get(o) || 0) + 1);
  }
  const origins = [...originCount.entries()].sort((a, b) => b[1] - a[1]).map(([o]) => o);
  const baseVars = {};
  origins.forEach((o, i) => {
    baseVars[i === 0 ? 'BASE_URL' : 'BASE_URL_' + (i + 1)] = { default: o, originalOrigin: o };
  });
  const varForOrigin = (o) => {
    const idx = origins.indexOf(o);
    return idx <= 0 ? '{{BASE_URL}}' : `{{BASE_URL_${idx + 1}}}`;
  };
  const steps = [];
  let seq = 0;
  for (const e of entries) {
    if (!isApiLikeEntry(e)) continue;
    const req = e.request || {};
    const res = e.response || {};
    const method = String(req.method || 'GET').toUpperCase();
    const rawConverted = toEnvPlaceholders(str(req.url || ''));
    const origin = urlOrigin(rawConverted);
    const pathAndQuery = stripOrigin(rawConverted, origin);
    const url = varForOrigin(origin) + (pathAndQuery.startsWith('/') ? pathAndQuery : '/' + pathAndQuery);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      if (String(k).startsWith(':')) continue;
      if (['content-length', 'host', 'connection', 'accept-encoding'].includes(String(k).toLowerCase())) continue;
      headers[k] = toEnvPlaceholders(str(v));
    }
    const query = {};
    let rawQuery = '';
    const qIdx = pathAndQuery.indexOf('?');
    if (qIdx >= 0) {
      rawQuery = pathAndQuery.slice(qIdx + 1).split('#')[0];
      for (const pair of rawQuery.split('&')) {
        if (!pair) continue;
        const eq = pair.indexOf('=');
        const k = decodeURIComponent((eq >= 0 ? pair.slice(0, eq) : pair).replace(/\+/g, ' '));
        let v = eq >= 0 ? pair.slice(eq + 1) : '';
        try {
          v = decodeURIComponent(v.replace(/\+/g, ' '));
        } catch {
          /* keep */
        }
        if (k in query) query[k] = Array.isArray(query[k]) ? [...query[k], v] : [query[k], v];
        else query[k] = v;
      }
    }
    let body;
    let bodyKind = 'none';
    if (req.postData && typeof req.postData.text === 'string' && req.postData.text.length) {
      const converted = toEnvPlaceholders(req.postData.text);
      const parsed = parseMaybeJson(converted);
      if (parsed !== undefined) {
        body = parsed;
        bodyKind = 'json';
      } else if (/x-www-form-urlencoded/i.test(req.postData.mimeType || '') || /^[^=&\s]+=[^&\s]*(&[^=&\s]+=[^&\s]*)*$/.test(converted) && !/\s/.test(converted)) {
        body = {};
        for (const pair of converted.split('&')) {
          const eq = pair.indexOf('=');
          if (eq < 0) continue;
          const k = decodeURIComponent(pair.slice(0, eq));
          let v = pair.slice(eq + 1);
          try {
            v = decodeURIComponent(v.replace(/\+/g, ' '));
          } catch {
            /* keep */
          }
          body[k] = v;
        }
        bodyKind = 'form';
      } else {
        body = converted;
        bodyKind = 'text';
      }
    }
    let resSchema;
    let resSample;
    if (typeof res.bodyText === 'string' && res.bodyEncoding !== 'base64') {
      const parsed = parseMaybeJson(res.bodyText);
      if (parsed !== undefined) {
        resSchema = jsonSchema(parsed);
        resSample = toEnvPlaceholders(JSON.stringify(parsed)).slice(0, 1600);
      } else if (res.bodyText) {
        resSchema = { type: 'string', preview: toEnvPlaceholders(res.bodyText).slice(0, 300) };
      }
    }
    seq += 1;
    steps.push({
      id: `api-${String(seq).padStart(2, '0')}`,
      name: `${method} ${(() => { try { return new URL(rawConverted.replace(/\{\{[^}]+\}\}/g, 'placeholder')).pathname; } catch { return pathAndQuery.split('?')[0]; } })()}`,
      method,
      url,
      path: pathAndQuery.split('?')[0],
      query,
      headers,
      cookies: (() => {
        const c = req.headers?.Cookie || req.headers?.cookie;
        return c ? toEnvPlaceholders(c) : undefined;
      })(),
      body,
      bodyKind,
      response: { observedStatus: Number(res.status) || 0, mimeType: res.mimeType || '', durationMs: Number(e.timeMs) || 0, sizeBytes: Number(res.bodySize) || 0, schema: resSchema, sample: resSample, error: e.errorText || undefined },
      triggeredByActionSeq: null,
      resourceType: e.type || '',
      recordedAt: e.startedAt || null,
      notes: Number(res.status) >= 400 || !res.status ? '录制时该请求失败或返回错误状态；回放时请重点核对。' : undefined,
    });
  }
  // 关联动作
  for (const step of steps) {
    const e = entries.find((x) => x.startedAt === step.recordedAt && String(x.request?.method || '').toUpperCase() === step.method);
    if (!e) continue;
    const acts = recording.actions || [];
    let best = null;
    for (const a of acts) if ((a.tabId == null || e.tabId == null || a.tabId === e.tabId) && (a.at || 0) <= (e.startedAt || 0) + 150 && (!best || (a.at || 0) > (best.at || 0))) best = a;
    if (best && (e.startedAt || 0) - (best.at || 0) <= 15000) step.triggeredByActionSeq = best.seq;
  }
  const plan0 = {
    format: 'chord.api-plan.v1',
    version: '0.13.0',
    generatedAt: Date.now(),
    source: { recordingId: recording.id, title: recording.title, recordedAt: recording.startedAt },
    baseUrlVariables: baseVars,
    variablesHelp: '{{BASE_URL}} 可在执行时用环境变量 CHORD_BASE_URL 覆盖；{{CHORD_SECRET_sN}} 来自录制时被脱敏的 Cookie / 令牌 / 密码，用同名环境变量注入。',
    steps,
    execution: { script: 'api-replay.mjs', defaultMode: 'dry-run', executeFlag: '--execute', node: '>=18' },
    notes: steps.length ? ['回放脚本默认只做 dry-run 打印，不会发出真实请求；显式加 --execute 才会发送。', '带副作用的 POST/PUT/PATCH/DELETE 请求执行前请确认目标环境。'] : ['录制中没有识别到 XHR / Fetch / JSON 接口请求；这通常是纯静态页面或导航请求。'],
  };
  // 声明实际被引用的凭证环境变量
  const referenced = new Set();
  const scan = (v) => {
    if (typeof v === 'string') for (const m of v.matchAll(/\{\{CHORD_SECRET_([a-z0-9]+)\}\}/g)) referenced.add(m[1]);
    else if (Array.isArray(v)) v.forEach(scan);
    else if (v && typeof v === 'object') Object.values(v).forEach(scan);
  };
  scan(steps);
  plan0.secrets = [...referenced].map((id) => ({ id, env: `CHORD_SECRET_${id}`, scope: tokenScopes.get(id) || 'tokens', scopeLabel: SCOPE_LABEL[tokenScopes.get(id) || 'tokens'] || '敏感凭证', note: '仅从环境变量读取；不要写入脚本或提交仓库' }));
  const plan = plan0;
  const baseName = index > 1 ? `api-replay-${index}.mjs` : 'api-replay.mjs';
  const planName = index > 1 ? `api-plan-${index}.json` : 'api-plan.json';
  const js = [];
  js.push('#!/usr/bin/env node');
  js.push(`// file: ${baseName}`);
  js.push('// Chord Harness · API 调用回放脚本（Node >= 18，使用内置 fetch）');
  js.push('// 默认 dry-run 只打印计划；加 --execute 才会真实发送请求。');
  js.push(`// 对应的调用方案：${planName}`);
  js.push("import { readFileSync } from 'node:fs';");
  js.push(`const plan = JSON.parse(readFileSync(new URL('./${planName}', import.meta.url), 'utf8'));`);
  js.push("const EXECUTE = process.argv.includes('--execute') || process.env.CHORD_EXECUTE === '1';");
  js.push('const PLACEHOLDER = /\\{\\{([A-Z0-9_]+)\\}\\}/g;');
  js.push('function valueFor(name) {');
  js.push("  if (name === 'BASE_URL' || /^BASE_URL_\\d+$/.test(name)) {");
  js.push("    const override = process.env.CHORD_BASE_URL;");
  js.push("    if (override && name === 'BASE_URL') return String(override).replace(/\\/+$/, '');");
  js.push('    const def = plan.baseUrlVariables?.[name]?.default || \'\';');
  js.push("    if (!def && EXECUTE) throw new Error('缺少 ' + name + '，请设置 CHORD_BASE_URL');");
  js.push("    return def || '{{' + name + '}}';");
  js.push('  }');
  js.push('  const v = process.env[name];');
  js.push("  if (v === undefined || v === '') {");
  js.push("    if (EXECUTE) throw new Error('缺少环境变量 ' + name + '（录制时脱敏的凭证需由你在运行时注入）');");
  js.push("    return '<' + name + '>';");
  js.push('  }');
  js.push('  return v;');
  js.push('}');
  js.push('function resolveString(input, encode = false) {');
  js.push("  return String(input ?? '').replace(PLACEHOLDER, (_, name) => { const v = valueFor(name); return encode ? encodeURIComponent(v) : v; });");
  js.push('}');
  js.push('function resolveDeep(value, encode = false) {');
  js.push("  if (typeof value === 'string') return resolveString(value, encode);");
  js.push('  if (Array.isArray(value)) return value.map((v) => resolveDeep(v, encode));');
  js.push("  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveDeep(v, encode)]));");
  js.push('  return value;');
  js.push('}');
  js.push('let ok = 0;');
  js.push('let failed = 0;');
  js.push('for (const [i, step] of plan.steps.entries()) {');
  js.push('  const label = String(i + 1).padStart(2, "0") + ". " + step.method + " " + step.name;');
  js.push('  try {');
  js.push('    // 先替换 BASE_URL，再对 URL 中的凭证占位符做 URL 编码；headers 和 body 保持原值');
  js.push("    const urlWithBase = String(step.url).replace(/\\{\\{(BASE_URL(?:_\\d+)?)\\}\\}/g, (_, name) => valueFor(name));");
  js.push("    const finalUrl = urlWithBase.replace(/\\{\\{(CHORD_[A-Z0-9_]+)\\}\\}/g, (_, name) => encodeURIComponent(valueFor(name)));");
  js.push('    const headers = resolveDeep(step.headers || {});');
  js.push('    let body;');
  js.push("    if (step.body !== undefined && !['GET', 'HEAD'].includes(step.method)) {");
  js.push("      const resolved = resolveDeep(step.body, step.bodyKind === 'form');");
  js.push("      body = step.bodyKind === 'json' ? JSON.stringify(resolved) : typeof resolved === 'string' ? resolved : JSON.stringify(resolved);");
  js.push("      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type') && step.bodyKind === 'json') headers['Content-Type'] = 'application/json';");
  js.push('    }');
  js.push("    if (!EXECUTE) {");
  js.push("      console.log('[DRY-RUN] ' + label + ' -> ' + finalUrl + ' headers=' + Object.keys(headers).join(',') + (body !== undefined ? ' body=' + body.length + ' bytes' : ''));");
  js.push('      ok += 1;');
  js.push('      continue;');
  js.push('    }');
  js.push("    const resp = await fetch(finalUrl, { method: step.method, headers, body, redirect: 'follow', signal: AbortSignal.timeout(Number(process.env.CHORD_API_TIMEOUT_MS || 30000)) });");
  js.push('    const text = await resp.text();');
  js.push("    console.log('[EXECUTE] ' + label + ' -> HTTP ' + resp.status + ' (' + text.length + ' chars)');");
  js.push('    if (!resp.ok) { failed += 1; console.error(text.slice(0, 300)); } else ok += 1;');
  js.push('  } catch (err) {');
  js.push('    failed += 1;');
  js.push("    console.error('[FAILED] ' + label + '：' + (err && err.message ? err.message : err));");
  js.push('  }');
  js.push('}');
  js.push("console.log((EXECUTE ? 'API 回放结果：' : 'API 调用方案 dry-run：') + ok + ' 成功 / ' + failed + ' 失败 / 共 ' + plan.steps.length + ' 个步骤');");
  js.push('if (failed) process.exitCode = 1;');
  js.push('');
  return { plan, planName, replay: { name: baseName, content: js.join('\n'), lang: 'javascript', kind: 'api', meta: { stepCount: steps.length } } };
}

/* ================================================================== */
/* 5. 网络协议分析报告                                                 */
/* ================================================================== */
function headerValue(headers, name) {
  const want = String(name).toLowerCase();
  for (const [k, v] of Object.entries(headers || {})) if (String(k).toLowerCase() === want) return str(v);
  return '';
}

function schemaToText(schema, indent = '') {
  if (!schema || !schema.type) return indent + 'unknown';
  if (schema.type === 'object' && schema.properties) {
    return Object.entries(schema.properties).map(([k, v]) => `${indent}${k}: ${schemaToText(v, indent + '  ').replace(/^\s+/, '')}`).join('\n');
  }
  if (schema.type === 'array') return `array<${schema.items?.type || 'unknown'}${schema.items?.properties ? ' { ' + Object.keys(schema.items.properties).join(', ') + ' }' : ''}>`;
  return schema.type;
}

export function analyzeProtocol(recording) {
  const entries = recording.network || [];
  const actions = recording.actions || [];
  const debug = recording.debug || [];
  const api = entries.map((e, i) => ({ e, i })).filter(({ e }) => isApiLikeEntry(e));
  const endpoints = [];
  for (const { e, i } of api) {
    const req = e.request || {};
    const res = e.response || {};
    const headers = req.headers || {};
    const resHeaders = res.headers || {};
    const authHeader = headerValue(headers, 'authorization');
    const authType = /^Bearer\s/i.test(authHeader) ? 'Bearer Token' : /^Basic\s/i.test(authHeader) ? 'HTTP Basic' : authHeader ? '自定义 Authorization' : headerValue(headers, 'cookie') ? 'Cookie 会话' : headerValue(headers, 'x-api-key') ? 'API Key Header' : '无明显认证头（可能是匿名接口或凭据在参数/自定义签名中）';
    let bodySchema;
    let bodyFields = [];
    if (req.postData?.text) {
      const parsed = parseMaybeJson(req.postData.text);
      if (parsed !== undefined) {
        bodySchema = jsonSchema(parsed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) bodyFields = Object.keys(parsed);
      } else {
        bodyFields = req.postData.text.split('&').map((p) => p.split('=')[0]).filter(Boolean).slice(0, 30);
      }
    }
    let resSchema;
    if (typeof res.bodyText === 'string' && res.bodyEncoding !== 'base64') {
      const parsed = parseMaybeJson(res.bodyText);
      if (parsed !== undefined) resSchema = jsonSchema(parsed);
    }
    const query = Object.fromEntries(parseQueryPairs(req.url || ''));
    const suspiciousParams = Object.keys({ ...query, ...Object.fromEntries(bodyFields.map((f) => [f, 1])) }).filter((k) => /^(sign|signature|sig|timestamp|ts|nonce|_t|_ts|token|hash|digest|encrypt|enc|key|iv|salt|rand|random)$/i.test(k));
    endpoints.push({
      index: i,
      method: req.method || 'GET',
      url: toEnvPlaceholders(req.url || ''),
      path: (() => { try { return new URL(toEnvPlaceholders(req.url || '').replace(/\{\{[^}]+\}\}/g, 'x')).pathname; } catch { return ''; } })(),
      resourceType: e.type || '',
      status: Number(res.status) || 0,
      statusText: res.statusText || '',
      mimeType: res.mimeType || '',
      durationMs: Number(e.timeMs) || 0,
      requestSize: req.postData?.text ? req.postData.text.length : 0,
      responseSize: Number(res.bodySize) || 0,
      authType,
      authHeaderPresent: !!authHeader || !!headerValue(headers, 'cookie') || !!headerValue(headers, 'x-api-key'),
      requestHeaderNames: Object.keys(headers).filter((k) => !String(k).startsWith(':')),
      responseHeaderNames: Object.keys(resHeaders).filter((k) => !String(k).startsWith(':')),
      query,
      bodyFields,
      bodySchema,
      responseSchema: resSchema,
      suspiciousParams,
      error: e.errorText || undefined,
      notes: res.bodyTruncated || res.bodyError ? [res.bodyError || '响应正文已截断'].join('；') : undefined,
    });
  }
  const allUrls = [...new Set(entries.map((e) => { try { return new URL(toEnvPlaceholders(e.request?.url || '').replace(/\{\{[^}]+\}\}/g, 'x')).origin; } catch { return ''; } }).filter(Boolean))];
  const counts = { requests: entries.length, api: api.length, actions: actions.length, console: debug.filter((d) => d.kind === 'console').length, exceptions: debug.filter((d) => d.kind === 'exception').length, logErrors: debug.filter((d) => d.kind === 'log' && d.level === 'error').length, websocketEvents: debug.filter((d) => String(d.kind).startsWith('websocket')).length };
  const slowest = [...entries].filter((e) => Number(e.timeMs) > 0).sort((a, b) => (b.timeMs || 0) - (a.timeMs || 0)).slice(0, 8).map((e) => ({ method: e.request?.method, url: toEnvPlaceholders(e.request?.url || ''), status: e.response?.status || 0, durationMs: e.timeMs || 0 }));
  const failed = entries.filter((e) => !e.response?.status || e.response.status >= 400).map((e) => ({ method: e.request?.method, url: toEnvPlaceholders(e.request?.url || ''), status: e.response?.status || 0, error: e.errorText || e.response?.statusText || '' }));
  const hints = [];
  if (endpoints.some((e) => e.suspiciousParams.length)) hints.push('请求参数中出现签名/时间戳/随机数类字段：' + [...new Set(endpoints.flatMap((e) => e.suspiciousParams))].join('、') + '。这些字段可能由前端脚本动态生成，静态抓包只能指出候选，需结合页面脚本与重放对照确认算法。');
  if (endpoints.some((e) => e.authType === 'Bearer Token')) hints.push('存在 Bearer Token 认证；令牌值已被脱敏，有效期、刷新接口与签发来源需进一步观察登录与刷新请求。');
  if (endpoints.some((e) => e.authType === 'Cookie 会话')) hints.push('存在 Cookie 会话认证；Cookie 值已脱敏，服务端下发的 Set-Cookie（HttpOnly / SameSite / 过期时间）见 HAR。');
  if (debug.some((d) => d.kind === 'websocket_created')) hints.push('检测到 WebSocket 通信，帧内容与握手头已记录在 debug.jsonl，可用于分析实时协议。');
  if (!endpoints.length) hints.push('录制中没有识别到 XHR/Fetch/JSON 接口；若页面确实调用了接口，请确认录制期间操作触发了请求，或接口使用了 WebSocket/SSE。');
  return { recordingId: recording.id, title: recording.title, generatedAt: Date.now(), counts, origins: allUrls, endpoints, slowest, failed, hints, debugKinds: debug.reduce((m, d) => { m[d.kind] = (m[d.kind] || 0) + 1; return m; }, {}), summary: summarizeRecording(recording) };
}

function parseQueryPairs(u) {
  const out = [];
  const idx = String(u).indexOf('?');
  if (idx < 0) return out;
  for (const pair of String(u).slice(idx + 1).split('#')[0].split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const k = eq >= 0 ? pair.slice(0, eq) : pair;
    let v = eq >= 0 ? pair.slice(eq + 1) : '';
    try {
      v = decodeURIComponent(v.replace(/\+/g, ' '));
    } catch {
      /* keep */
    }
    out.push([decodeURIComponent(k), v]);
  }
  return out;
}

export function compileProtocolReport(recording, analysis = analyzeProtocol(recording)) {
  const a = analysis;
  const actions = recording.actions || [];
  const lines = [];
  lines.push(`# 网络协议分析报告 · ${recording.title || recording.id}`);
  lines.push('');
  lines.push(`- 录制 ID：\`${recording.id}\` · 生成时间：${new Date(a.generatedAt).toLocaleString('zh-CN')}`);
  lines.push(`- 规模：${a.counts.actions} 个用户动作 · ${a.counts.requests} 个请求（其中 ${a.counts.api} 个接口候选）· ${a.counts.console} 条控制台日志 · ${a.counts.exceptions} 个异常 · ${a.counts.websocketEvents} 条 WebSocket 事件`);
  lines.push(`- 涉及源：${a.origins.join('、') || '（无）'}`);
  lines.push('- 说明：所有 Cookie、Authorization、密码、访问令牌在录制落盘时已脱敏；报告中的 `{{CHORD_SECRET_sN}}` 为环境变量引用，不包含原始凭据。');
  lines.push('');
  lines.push('## 1. 请求总览');
  lines.push('');
  if (!a.endpoints.length) {
    lines.push('（没有识别到接口候选请求。）');
  } else {
    lines.push('| # | 方法 | 状态 | 耗时 | 类型 | 认证方式 | 路径 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const ep of a.endpoints) lines.push(`| ${ep.index} | ${ep.method} | ${ep.status || '失败'} | ${ep.durationMs}ms | ${ep.resourceType || '—'} | ${ep.authType} | \`${ep.path || ep.url}\` |`);
  }
  lines.push('');
  lines.push('## 2. 调用时序与动作关联');
  lines.push('');
  const timeline = [];
  for (const act of actions) {
    timeline.push({ at: act.at, kind: 'action', text: `[${act.seq}] ${act.kind} ${act.target?.name || act.target?.text || act.url || ''}`.trim() });
  }
  for (const ep of a.endpoints) {
    const e = recording.network[ep.index];
    timeline.push({ at: e.startedAt || 0, kind: 'request', text: `${ep.method} ${ep.path || ep.url} → ${ep.status || '失败'}（${ep.durationMs}ms）` });
  }
  timeline.sort((x, y) => x.at - y.at);
  if (!timeline.length) lines.push('（无事件）');
  for (const item of timeline.slice(0, 160)) lines.push(`- ${new Date(item.at).toISOString()} · ${item.kind === 'action' ? '动作' : '请求'}：${item.text}`);
  lines.push('');
  lines.push('## 3. 接口明细');
  lines.push('');
  for (const ep of a.endpoints) {
    lines.push(`### ${ep.method} ${ep.path || ep.url}`);
    lines.push('');
    lines.push(`- 完整地址：\`${ep.url}\``);
    lines.push(`- 观测状态：${ep.status || '失败'} ${ep.statusText || ''} · 耗时 ${ep.durationMs}ms · MIME ${ep.mimeType || '未知'} · 响应 ${fmtBytes(ep.responseSize)}`);
    if (ep.error) lines.push(`- 失败原因：${ep.error}`);
    lines.push(`- 认证方式判断：${ep.authType}`);
    if (Object.keys(ep.query).length) {
      lines.push('- 查询参数：');
      for (const [k, v] of Object.entries(ep.query)) lines.push(`  - \`${k}\` = \`${oneLine(v, 160)}\``);
    }
    if (ep.bodyFields.length) {
      lines.push(`- 请求体字段（${ep.bodySchema ? 'JSON' : '表单/文本'}）：${ep.bodyFields.map((f) => '`' + f + '`').join('、')}`);
      if (ep.bodySchema) lines.push('```text\n' + schemaToText(ep.bodySchema) + '\n```');
    }
    if (ep.responseSchema) lines.push('- 响应结构：\n```text\n' + schemaToText(ep.responseSchema) + '\n```');
    if (ep.suspiciousParams.length) lines.push(`- 疑似动态签名 / 时间戳 / 随机数参数：${ep.suspiciousParams.map((p) => '`' + p + '`').join('、')}（待结合 JS 或重放验证）`);
    if (ep.notes) lines.push(`- 备注：${ep.notes}`);
    lines.push('');
  }
  lines.push('## 4. 异常、性能与调试联调');
  lines.push('');
  if (a.failed.length) {
    lines.push('### 失败或 4xx/5xx 请求');
    for (const f of a.failed) lines.push(`- ${f.method} ${f.url} → ${f.status || '失败'} ${f.error || ''}`);
    lines.push('');
  }
  if (a.slowest.length) {
    lines.push('### 最慢请求 Top ' + a.slowest.length);
    for (const s of a.slowest) lines.push(`- ${s.durationMs}ms · ${s.method} ${s.url} → ${s.status || '失败'}`);
    lines.push('');
  }
  const debugErrors = (recording.debug || []).filter((d) => d.kind === 'exception' || (d.kind === 'log' && d.level === 'error'));
  lines.push(`### 控制台 / 异常（${debugErrors.length}）`);
  if (!debugErrors.length) lines.push('（未捕获到异常或 error 级日志）');
  else for (const d of debugErrors.slice(0, 40)) lines.push(`- [${d.kind}] ${oneLine(d.text, 280)}`);
  lines.push('');
  lines.push('## 5. 协议观察与下一步');
  lines.push('');
  for (const h of a.hints) lines.push('- ' + h);
  lines.push('- 原始头、Cookie 属性、状态行与耗时详见 `network.har`；逐动作选择器、坐标与输入见 `actions.jsonl`；WebSocket/控制台/导航事件见 `debug.jsonl`。');
  lines.push('');
  const model = { format: 'chord.protocol-model.v1', version: '0.13.0', ...a };
  return { report: { name: 'protocol-report.md', content: lines.join('\n') + '\n', lang: 'markdown', kind: 'protocol' }, model: { name: 'protocol-model.json', content: JSON.stringify(model, null, 2), lang: 'json', kind: 'protocol' }, analysis: a };
}

/* ================================================================== */
/* 6. 可执行工作流 DSL                                                 */
/* ================================================================== */
export function compileWorkflowDoc({ id, text, intent, attachments = [], artifacts = [], verification = null }) {
  const recordings = attachments.filter((a) => a?.kind === 'recording' && a.recording);
  const files = attachments.filter((a) => a?.kind !== 'recording');
  const steps = [];
  let counter = 0;
  for (let ri = 0; ri < recordings.length; ri++) {
    const rec = recordings[ri].recording;
    const actions = [...(rec.actions || [])].sort((a, b) => (a.seq || 0) - (b.seq || 0));
    for (const a of actions) {
      const sid = `r${ri + 1}-s${a.seq}`;
      const selector = a.target?.selector;
      if (a.kind === 'navigate') steps.push({ id: sid, harness: 'browser', type: 'goto', url: toEnvPlaceholders(a.url || '') });
      else if (a.kind === 'click' && selector) steps.push({ id: sid, harness: 'browser', type: 'click', selector, selectorChain: a.target?.selectorChain, button: a.button ?? 0, clickCount: a.clickCount ?? 1, modifiers: a.modifiers || [], point: a.point || null, rect: a.rect || null });
      else if (a.kind === 'input' && selector) steps.push({ id: sid, harness: 'browser', type: 'fill', selector, selectorChain: a.target?.selectorChain, value: toEnvPlaceholders(a.value ?? ''), secret: !!a.redacted });
      else if (a.kind === 'change' && selector) steps.push({ id: sid, harness: 'browser', type: /^select/.test(a.inputType || '') ? 'select' : a.inputType === 'file' ? 'upload' : 'check', selector, selectorChain: a.target?.selectorChain, value: Array.isArray(a.value) ? a.value : a.value !== undefined ? toEnvPlaceholders(a.value) : a.checked, inputType: a.inputType, files: a.files?.map((f) => f.name) });
      else if (a.kind === 'keydown') steps.push({ id: sid, harness: 'browser', type: 'press', key: a.key, selector: selector || null });
      else if (a.kind === 'scroll') steps.push({ id: sid, harness: 'browser', type: 'scroll', x: a.scroll?.x || 0, y: a.scroll?.y || 0 });
    }
    counter = ri + 1;
  }
  for (const f of files) {
    counter += 1;
    steps.unshift({ id: `intake-${counter}`, harness: 'sandbox', type: 'inspect-artifact', artifact: f.name, sha256: f.sha256, category: f.category, riskLevel: f.risk?.level || 'low', executed: false });
  }
  const workflow = {
    format: 'chord.workflow.v1',
    version: '0.13.0',
    id,
    name: oneLine(text, 80) || '录制工作流',
    createdAt: Date.now(),
    intent: { primary: intent.primary, targets: intent.targets, summary: intent.summary, confidence: intent.confidence },
    source: { recordings: recordings.map((r) => ({ id: r.recordingId || r.recording?.id, title: r.recording?.title || r.title })), files: files.map((f) => ({ name: f.name, sha256: f.sha256, category: f.category })) },
    variables: {
      BASE_URL: { description: '目标站点源地址（Playwright 可用 CHORD_START_URL 覆盖；API 回放可用 CHORD_BASE_URL 覆盖）', required: false },
      CHORD_SECRET_SN: { description: '录制时被脱敏的凭证；执行前通过同名环境变量注入，禁止写入脚本', required: false },
    },
    steps,
    apiSteps: (() => {
      const apiArt = artifacts.find((x) => x.name === 'api-plan.json');
      if (!apiArt) return [];
      try {
        return (JSON.parse(apiArt.content).steps || []).map((s) => ({ id: s.id, harness: 'api', method: s.method, url: s.url, executesByDefault: false, script: 'api-replay.mjs' }));
      } catch {
        return [];
      }
    })(),
    verification: verification ? { passed: verification.passed, checks: verification.checks } : { passed: null, checks: [] },
    artifacts: artifacts.map((x) => x.name),
    runtime: { note: '可执行产物：automation*.playwright.mjs（Playwright / Node）与 api-replay.mjs（Node >=18）；本 DSL 描述步骤与校验，不直接发起网络或页面操作。' },
  };
  return { name: 'workflow.json', content: JSON.stringify(workflow, null, 2), lang: 'json', kind: 'workflow', meta: { stepCount: steps.length } };
}

/* ================================================================== */
/* 7. 多模态附件静态分析报告                                            */
/* ================================================================== */
function compileAttachmentReport(attachments, provider) {
  const files = attachments.filter((a) => a?.kind !== 'recording');
  const vision = visionCapability(provider);
  const lines = ['# 多模态附件隔离分析报告', '', `生成时间：${new Date().toLocaleString('zh-CN')} · 当前模型：${provider?.model || '未配置'} · 图片输入能力：${vision.supported ? '支持' : '不支持'}（${vision.reason}）`, '', '> 所有文件都在独立 Worker 沙箱中只读解析：不执行、不联网、不写磁盘。EXE 等可执行文件只做静态结构分析。', ''];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    lines.push(`## ${i + 1}. ${f.name}`);
    lines.push('');
    lines.push(`- 类型：${f.detected?.label || f.category || '未知'} · 大小：${fmtBytes(f.size || 0)} · 类别：${f.category || 'other'}`);
    lines.push(`- MIME：${f.mime || 'unknown'} · SHA-256：\`${f.sha256 || '—'}\``);
    lines.push(`- 风险评级：**${String(f.risk?.level || 'low').toUpperCase()}**（启发式评分 ${f.risk?.score || 0}/100）`);
    lines.push(`- 沙箱：隔离=${f.sandbox?.isolated !== false ? '是' : '否'} · 已执行=${f.sandbox?.executed ? '是' : '否'} · 联网=${f.sandbox?.network ? '是' : '否'} · 解析器 ${f.sandbox?.parser || '—'}`);
    if (f.risk?.findings?.length) {
      lines.push('- 发现：');
      for (const x of f.risk.findings) lines.push(`  - **[${x.severity}] ${x.title}**${x.detail ? '：' + x.detail : ''}`);
    }
    if (f.category === 'image') lines.push(`- 图片元数据：\`${JSON.stringify(f.metadata?.image || {})}\`；${vision.supported ? '将把原图以 image_url 形式发送给视觉模型。' : '当前模型不支持视觉输入，图片只提供元数据；可在「模型」页把图片输入设为开启或切换视觉模型。'}`);
    if (f.metadata?.pe && !f.metadata.pe.error) {
      const pe = f.metadata.pe;
      lines.push(`- PE：${pe.format} ${pe.machineName} ${pe.subsystem}；导入 ${pe.imports?.length || 0} 个 DLL / ${pe.importCount || 0} 个函数；节区 ${pe.sections?.length || 0}；签名证书表：${pe.signature?.present ? '存在' : '缺失'}`);
      if (pe.suspiciousApis?.length) lines.push('- 可疑 API：' + pe.suspiciousApis.map((x) => `${x.category}（${x.apis.join(', ')}）`).join('；'));
    }
    if (f.warnings?.length) lines.push('- 提示：' + f.warnings.join('；'));
    lines.push('');
    if (f.text) {
      lines.push('### 提取内容 / 静态结论');
      lines.push('');
      lines.push('```text');
      lines.push(String(f.text).slice(0, 14000) + (f.text.length > 14000 ? '\n…（报告仅展示前 14000 字符，完整提取内容随附件提供给模型）' : ''));
      lines.push('```');
      lines.push('');
    }
  }
  if (!files.length) {
    lines.push('未附带普通文件；录制包由 Script / API / Protocol 专属 Harness 处理。');
    lines.push('');
  }
  return { name: 'attachment-analysis.md', content: lines.join('\n'), lang: 'markdown', kind: 'analysis' };
}

/* ================================================================== */
/* 8. Executor / Verifier / Fixer                                      */
/* ================================================================== */
/** 轻量 JS 词法平衡检查（不依赖 eval / new Function，可用于 MV3 扩展页面）。 */
export function lintJavaScript(source, filename = 'script.js') {
  const s = String(source ?? '');
  const errors = [];
  if (!s.trim()) return { ok: false, errors: ['脚本为空'] };
  const stack = [];
  const pairs = { ')': '(', ']': '[', '}': '{' };
  let i = 0;
  let line = 1;
  let state = 'code';
  let quote = '';
  let tplDepth = null;
  while (i < s.length) {
    const c = s[i];
    const n = s[i + 1];
    if (c === '\n') line += 1;
    if (state === 'line') {
      if (c === '\n') state = 'code';
      i++;
      continue;
    }
    if (state === 'block') {
      if (c === '*' && n === '/') {
        state = 'code';
        i += 2;
      } else i++;
      continue;
    }
    if (state === 'string') {
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === quote) {
        state = 'code';
        i++;
        continue;
      }
      if (c === '\n' && quote !== '`') {
        errors.push(`第 ${line} 行：字符串未闭合`);
        state = 'code';
      }
      i++;
      continue;
    }
    if (state === 'template') {
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '`') {
        state = 'code';
        i++;
        continue;
      }
      i++;
      continue;
    }
    // code
    if (c === '/' && n === '/') {
      state = 'line';
      i += 2;
      continue;
    }
    if (c === '/' && n === '*') {
      state = 'block';
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      state = c === '`' ? 'template' : 'string';
      quote = c;
      i++;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      stack.push({ c, line });
      i++;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      const top = stack.pop();
      if (!top) errors.push(`第 ${line} 行：多余的 ${c}`);
      else if (top.c !== pairs[c]) errors.push(`第 ${line} 行：${c} 与第 ${top.line} 行的 ${top.c} 不匹配`);
      i++;
      continue;
    }
    i++;
  }
  if (state === 'string' || state === 'template') errors.push('文件结束时字符串 / 模板字面量未闭合');
  if (state === 'block') errors.push('文件结束时块注释未闭合');
  for (const left of stack) errors.push(`第 ${left.line} 行的 ${left.c} 未闭合`);
  return { ok: errors.length === 0, errors };
}

function check(name, pass, detail, stage = 'executor') {
  return { name, pass: !!pass, detail: String(detail || ''), stage };
}

function validateHar(har) {
  const errs = [];
  if (!har || !har.log) return ['缺少 HAR log'];
  if (har.log.version !== '1.2') errs.push('HAR version 不是 1.2');
  if (!har.log.creator?.name) errs.push('缺少 creator');
  if (!Array.isArray(har.log.entries)) errs.push('entries 不是数组');
  else {
    har.log.entries.forEach((e, i) => {
      for (const k of ['startedDateTime', 'time', 'request', 'response', 'cache', 'timings']) if (!(k in e)) errs.push(`entry[${i}] 缺少 ${k}`);
      if (!e.request?.method || !e.request?.url) errs.push(`entry[${i}] request 缺少 method/url`);
      if (typeof e.response?.status !== 'number') errs.push(`entry[${i}] response.status 不是数字`);
      if (!Array.isArray(e.request?.headers)) errs.push(`entry[${i}] request.headers 不是数组`);
    });
  }
  return errs;
}

/** 生成产物后运行的静态执行 / 校验。 */
export function runExecutor(artifacts, ctx) {
  const checks = [];
  const byName = new Map(artifacts.map((a) => [a.name, a]));
  const isJs = (a) => /\.(mjs|js|cjs)$/i.test(a.name) || a.lang === 'javascript';
  for (const a of artifacts) {
    if (isJs(a)) {
      const r = lintJavaScript(a.content, a.name);
      checks.push(check(`JS 词法平衡：${a.name}`, r.ok, r.ok ? '括号 / 字符串 / 注释平衡' : r.errors.join('；')));
      checks.push(check(`JS 可执行入口：${a.name}`, /\b(main\s*\(|for\s*\(|console\.log|fetch\()/.test(a.content), '包含可执行入口与收尾逻辑'));
    }
    if (/\.json$/i.test(a.name)) {
      let ok = false;
      let msg = 'JSON.parse 失败';
      try {
        const j = JSON.parse(a.content);
        ok = true;
        msg = 'JSON 解析成功';
        if (a.name === 'workflow.json') {
          checks.push(check('工作流格式：workflow.json', j.format === 'chord.workflow.v1' && Array.isArray(j.steps), `format=${j.format}, steps=${j.steps?.length ?? 'n/a'}`));
          checks.push(check('工作流步骤完整', (j.steps || []).every((s) => s.id && s.harness && s.type), '每个步骤都有 id / harness / type'));
        }
        if (a.name === 'api-plan.json') {
          checks.push(check('API 方案结构', j.format === 'chord.api-plan.v1' && Array.isArray(j.steps), `${j.steps?.length || 0} 个接口步骤`));
          const refs = new Set([...JSON.stringify(j.steps || []).matchAll(/\{\{CHORD_SECRET_([a-z0-9]+)\}\}/g)].map((m) => m[1]));
          const declared = new Set((j.secrets || []).map((s) => s.id));
          checks.push(check('API 凭证环境变量声明完整', [...refs].every((id) => declared.has(id)), `引用 ${refs.size} 个 / 声明 ${declared.size} 个`));
        }
        if (a.name.endsWith('.har')) errsHar(j);
      } catch (e) {
        ok = false;
        msg = String(e?.message || e);
      }
      checks.push(check(`JSON 可解析：${a.name}`, ok, msg));
    }
  }
  function errsHar(j) {
    const errs = validateHar(j);
    checks.push(check('HAR 1.2 规范', errs.length === 0, errs.length ? errs.slice(0, 3).join('；') : 'HAR 1.2 字段完整'));
  }
  // 覆盖率校验元数据
  for (const a of artifacts) {
    if (a.kind === 'automation' && a.meta) {
      const expected = a.meta.replayableActionSeqs || [];
      const covered = new Set(a.meta.coveredActionSeqs || []);
      const missing = expected.filter((s) => !covered.has(s));
      checks.push(check(`自动化动作覆盖率：${a.name}`, missing.length === 0, missing.length ? `缺少动作 seq ${missing.join(', ')}` : `${covered.size}/${expected.length} 个回放动作已覆盖`));
    }
    if (a.kind === 'api' && a.meta && a.name.endsWith('.mjs')) {
      checks.push(check(`API 回放入口：${a.name}`, /process\.argv\.includes\(['"]--execute['"]\)/.test(a.content) && /fetch\(finalUrl/.test(a.content), '默认 dry-run，--execute 才发送真实请求'));
      checks.push(check(`API 回放无明文原始占位符：${a.name}`, !a.content.includes('⟦CHORD:'), '凭证以环境变量名引用'));
    }
  }
  // 录制数据 HAR 与摘要
  if (ctx.recordings?.length) {
    checks.push(check('录制动作/网络数据可构建', true, `${ctx.recordings.reduce((n, r) => n + (r.actions?.length || 0), 0)} 个动作 / ${ctx.recordings.reduce((n, r) => n + (r.network?.length || 0), 0)} 个请求`));
  }
  return checks;
}

/** 独立验收：重新检查产物、覆盖度、敏感信息残留与意图目标。 */
export function runVerifier(artifacts, ctx, intent) {
  const defects = [];
  const checks = [];
  const names = new Set();
  for (const a of artifacts) {
    if (!a || !a.name) {
      defects.push({ code: 'ARTIFACT_INVALID', message: '产物缺少名称' });
      continue;
    }
    if (names.has(a.name)) defects.push({ code: 'DUPLICATE_ARTIFACT', artifact: a.name, message: `产物重名：${a.name}` });
    names.add(a.name);
    if (!a.content || !String(a.content).trim()) defects.push({ code: 'EMPTY_ARTIFACT', artifact: a.name, message: `产物为空：${a.name}` });
    if (/\.(mjs|js)$/i.test(a.name)) {
      const lint = lintJavaScript(a.content, a.name);
      if (!lint.ok) defects.push({ code: 'JS_SYNTAX', artifact: a.name, message: lint.errors.join('；') });
      if (a.kind === 'automation' || a.kind === 'api') {
        if (findResidualSecrets(a.content).length) defects.push({ code: 'SECRET_RESIDUE', artifact: a.name, message: `疑似未脱敏凭证（${findResidualSecrets(a.content).join('、')}）` });
        if (a.kind === 'automation' && a.content.includes('⟦CHORD:')) defects.push({ code: 'RAW_PLACEHOLDER', artifact: a.name, message: '自动化脚本中仍是内部占位符，未转换为环境变量读取' });
      }
    }
    if (/\.json$/i.test(a.name)) {
      try {
        JSON.parse(a.content);
      } catch (e) {
        defects.push({ code: 'JSON_INVALID', artifact: a.name, message: `JSON 无效：${String(e?.message || e)}` });
      }
    }
  }
  if (ctx.recordings?.length) {
    if (intent.targets.includes('automation')) {
      const scripts = artifacts.filter((a) => a.kind === 'automation');
      checks.push(check('已生成自动化脚本', scripts.length > 0, `${scripts.length} 个`, 'verifier'));
      if (!scripts.length) defects.push({ code: 'MISSING_ARTIFACT', kind: 'automation', message: '缺少自动化脚本' });
      for (const s of scripts) {
        const lint = lintJavaScript(s.content, s.name);
        checks.push(check(`自动化脚本语法：${s.name}`, lint.ok, lint.errors.join('；') || '通过', 'verifier'));
        const m = s.meta || {};
        const expected = m.replayableActionSeqs || [];
        const covered = new Set(m.coveredActionSeqs || []);
        const missing = expected.filter((seq) => !covered.has(seq));
        checks.push(check(`动作覆盖：${s.name}`, missing.length === 0, missing.length ? '缺少 ' + missing.join(',') : `${expected.length} 个动作全部覆盖`, 'verifier'));
        if (missing.length) defects.push({ code: 'AUTOMATION_COVERAGE', artifact: s.name, kind: 'automation', message: `自动化脚本漏掉动作 seq ${missing.join(', ')}` });
        if (!/browser\.close\(\)/.test(s.content)) defects.push({ code: 'AUTOMATION_CLEANUP', artifact: s.name, kind: 'automation', message: '脚本没有在 finally 中关闭浏览器' });
      }
    }
    if (intent.targets.includes('api')) {
      const planArt = artifacts.find((a) => a.name === 'api-plan.json');
      const replay = artifacts.find((a) => a.name === 'api-replay.mjs');
      checks.push(check('已生成 API 调用方案', !!planArt, planArt ? 'api-plan.json' : '缺失', 'verifier'));
      checks.push(check('已生成 API 回放脚本', !!replay, replay ? 'api-replay.mjs' : '缺失', 'verifier'));
      if (!planArt) defects.push({ code: 'MISSING_ARTIFACT', kind: 'api', message: '缺少 API 调用方案' });
      if (!replay) defects.push({ code: 'MISSING_ARTIFACT', kind: 'api', message: '缺少 API 回放脚本' });
      if (planArt) {
        try {
          const plan = JSON.parse(planArt.content);
          const expected = replay?.meta?.stepCount ?? plan.steps.length;
          checks.push(check('API 步骤覆盖', plan.steps.length === expected, `${plan.steps.length} 个步骤`, 'verifier'));
          if (plan.steps.some((s) => !s.method || !s.url)) defects.push({ code: 'API_STEP_INVALID', artifact: 'api-plan.json', kind: 'api', message: 'API 步骤缺少 method/url' });
          for (const s of plan.steps) if (/\{\{(BASE_URL(_\d+)?)\}\}/.test(s.url) === false) defects.push({ code: 'API_URL_VARIABLE', artifact: 'api-plan.json', kind: 'api', message: `步骤 ${s.id} URL 未使用 BASE_URL 变量` });
        } catch {
          /* JSON defect already recorded */
        }
      }
      if (replay) {
        const lint = lintJavaScript(replay.content, replay.name);
        if (!lint.ok) defects.push({ code: 'API_REPLAY_SYNTAX', artifact: replay.name, kind: 'api', message: lint.errors.join('；') });
        if (!/AbortSignal\.timeout/.test(replay.content)) defects.push({ code: 'API_REPLAY_TIMEOUT', artifact: replay.name, kind: 'api', message: '回放脚本缺少请求超时' });
      }
    }
    if (intent.targets.includes('protocol')) {
      const rep = artifacts.find((a) => a.name === 'protocol-report.md');
      checks.push(check('已生成协议分析报告', !!rep, rep ? `${rep.content.length} 字符` : '缺失', 'verifier'));
      if (!rep) defects.push({ code: 'MISSING_ARTIFACT', kind: 'protocol', message: '缺少协议分析报告' });
      else {
        const a = ctx.protocolAnalysis;
        const every = !a || a.endpoints.every((ep) => rep.content.includes(ep.path || ep.url));
        checks.push(check('协议报告覆盖全部接口', every, a ? `${a.endpoints.length} 个接口` : '无接口', 'verifier'));
        if (!every) defects.push({ code: 'PROTOCOL_COVERAGE', artifact: 'protocol-report.md', kind: 'protocol', message: '报告未覆盖全部接口路径' });
      }
    }
    const wf = artifacts.find((a) => a.name === 'workflow.json');
    checks.push(check('已生成可执行工作流描述', !!wf, wf ? 'workflow.json' : '缺失', 'verifier'));
    if (!wf) defects.push({ code: 'MISSING_ARTIFACT', kind: 'workflow', message: '缺少 workflow.json' });
    else {
      try {
        const doc = JSON.parse(wf.content);
        const bad = doc.artifacts.filter((n) => !names.has(n));
        if (bad.length) defects.push({ code: 'WORKFLOW_ARTIFACT_REF', artifact: 'workflow.json', kind: 'workflow', message: '工作流引用了不存在的产物：' + bad.join(', ') });
        const browserSteps = doc.steps.filter((s) => s.harness === 'browser');
        const expected = ctx.recordings.reduce((n, r) => n + (r.actions || []).filter((a) => ['navigate', 'click', 'input', 'change', 'keydown', 'scroll'].includes(a.kind) && (a.kind === 'navigate' || a.target?.selector)).length, 0);
        checks.push(check('工作流浏览器步骤覆盖', browserSteps.length >= expected, `${browserSteps.length} / ${expected}`, 'verifier'));
        if (browserSteps.length < expected) defects.push({ code: 'WORKFLOW_COVERAGE', artifact: 'workflow.json', kind: 'workflow', message: `工作流漏掉 ${expected - browserSteps.length} 个浏览器步骤` });
      } catch {
        /* already */
      }
    }
  }
  if (ctx.files?.length) {
    const rep = artifacts.find((a) => a.name === 'attachment-analysis.md');
    checks.push(check('已生成多模态附件分析报告', !!rep, rep ? `${ctx.files.length} 个文件` : '缺失', 'verifier'));
    if (!rep) defects.push({ code: 'MISSING_ARTIFACT', kind: 'analysis', message: '缺少附件分析报告' });
    else {
      for (const f of ctx.files) if (!rep.content.includes(f.name) || !rep.content.includes(f.sha256 || '__missing__')) defects.push({ code: 'ATTACHMENT_COVERAGE', artifact: 'attachment-analysis.md', kind: 'analysis', message: `附件报告缺少 ${f.name} 的名称或哈希` });
    }
  }
  return { passed: defects.length === 0, defects, checks };
}

/** 修复器：根据缺陷定位，重建对应产物；可修复的写入 repairs 记录，然后进入下一轮验收。 */
export function repairArtifacts(defects, artifacts, ctx, intent) {
  const repairs = [];
  let list = [...artifacts];
  const kindsToRebuild = new Set();
  for (const d of defects) {
    if (['JS_SYNTAX', 'RAW_PLACEHOLDER', 'SECRET_RESIDUE', 'AUTOMATION_COVERAGE', 'AUTOMATION_CLEANUP', 'JSON_INVALID', 'API_STEP_INVALID', 'API_URL_VARIABLE', 'API_REPLAY_SYNTAX', 'API_REPLAY_TIMEOUT', 'PROTOCOL_COVERAGE', 'WORKFLOW_ARTIFACT_REF', 'WORKFLOW_COVERAGE', 'ATTACHMENT_COVERAGE', 'MISSING_ARTIFACT', 'EMPTY_ARTIFACT'].includes(d.code)) {
      if (d.artifact?.startsWith('automation') || d.kind === 'automation') kindsToRebuild.add('automation');
      else if (d.artifact?.startsWith('api-') || d.kind === 'api') kindsToRebuild.add('api');
      else if (d.artifact === 'protocol-report.md' || d.kind === 'protocol') kindsToRebuild.add('protocol');
      else if (d.artifact === 'workflow.json' || d.kind === 'workflow') kindsToRebuild.add('workflow');
      else if (d.artifact === 'attachment-analysis.md' || d.kind === 'analysis') kindsToRebuild.add('analysis');
    }
  }
  for (const kind of kindsToRebuild) {
    try {
      if (kind === 'automation') {
        const rebuilt = ctx.recordings.map((rec, i) => compileAutomationScript(rec, { text: ctx.text, index: i + 1, baseName: i === 0 ? 'automation.playwright.mjs' : `automation-${i + 1}.playwright.mjs` }));
        list = list.filter((a) => a.kind !== 'automation');
        list.push(...rebuilt);
        repairs.push({ issue: '自动化脚本未通过语法 / 覆盖 / 清理检查', action: 'Script Engineer 从录制原始动作重新编译，并再次执行词法、覆盖率与 finally 清理校验', resolved: true });
      } else if (kind === 'api') {
        const rec = ctx.recordings[0];
        if (rec) {
          const rebuilt = compileApiPlan(rec, { index: 1 });
          list = list.filter((a) => a.kind !== 'api');
          list.push(rebuilt.replay, { name: rebuilt.planName, content: JSON.stringify(rebuilt.plan, null, 2), lang: 'json', kind: 'api', meta: { stepCount: rebuilt.plan.steps.length } });
          repairs.push({ issue: 'API 方案或回放脚本校验失败', action: 'API Engineer 重新生成方案与回放脚本，并重做 JSON / JS / 环境变量声明校验', resolved: true });
        }
      } else if (kind === 'protocol' && ctx.recordings[0]) {
        const r = compileProtocolReport(ctx.recordings[0]);
        list = list.filter((a) => a.kind !== 'protocol');
        list.push(r.report, r.model);
        repairs.push({ issue: '协议报告未覆盖全部接口或缺失', action: 'Protocol Analyst 重新生成报告与协议模型并复验覆盖率', resolved: true });
      } else if (kind === 'workflow') {
        const built = compileWorkflowDoc({ id: ctx.workflowId, text: ctx.text, intent, attachments: ctx.attachments, artifacts: list, verification: null });
        list = list.filter((a) => a.name !== 'workflow.json');
        list.push(built);
        repairs.push({ issue: '工作流描述缺失或引用/覆盖不完整', action: 'Workflow Architect 重新编排并核对引用产物与步骤覆盖', resolved: true });
      } else if (kind === 'analysis') {
        const built = compileAttachmentReport(ctx.attachments, ctx.provider);
        list = list.filter((a) => a.name !== 'attachment-analysis.md');
        list.push(built);
        repairs.push({ issue: '附件分析报告缺失或缺少文件指纹', action: 'Sandbox Analyst 重新生成报告并核对每个附件名称与 SHA-256', resolved: true });
      }
    } catch (e) {
      repairs.push({ issue: `修复 ${kind} 失败`, action: String(e?.message || e), resolved: false });
    }
  }
  return { artifacts: list, repairs };
}

/* ================================================================== */
/* 9. 主入口                                                           */
/* ================================================================== */
function makeStage(id, name, role, fn) {
  const startedAt = Date.now();
  let outputs = [];
  let detail = '';
  try {
    const r = fn();
    outputs = Array.isArray(r?.outputs) ? r.outputs : [];
    detail = r?.detail || '';
    return { stage: { id, name, role, status: 'done', startedAt, finishedAt: Date.now(), outputs, detail }, value: r };
  } catch (e) {
    return { stage: { id, name, role, status: 'failed', startedAt, finishedAt: Date.now(), outputs: [], detail: String(e?.message || e) }, value: null, error: e };
  }
}

/**
 * @param {{text:string, attachments?:Array, provider?:object, onStage?:Function}} params
 */
export async function runHarnessWorkbench({ text = '', attachments = [], provider = null, onStage = null } = {}) {
  const startedAt = Date.now();
  const workflowId = uid('wf');
  const normalized = (Array.isArray(attachments) ? attachments : []).filter(Boolean).map((a, i) => ({ ...a, _index: i }));
  const recordings = normalized.filter((a) => a.kind === 'recording' && a.recording).map((a) => a.recording);
  const files = normalized.filter((a) => a.kind !== 'recording');
  const stages = [];
  const artifacts = [];
  const notify = (s) => {
    try {
      onStage?.(s);
    } catch {
      /* ignore */
    }
  };
  const pushStage = (s) => {
    stages.push(s);
    notify(s);
  };

  // 1. Intake
  let intake = makeStage('intake', 'Intake · 解析输入与附件清单', 'intake', () => {
    const inventory = normalized.map((a, i) => (a.kind === 'recording' ? `${i + 1}. 录制：${a.title || a.recording?.title || a.recordingId}（${a.recording?.actions?.length || 0} 动作 / ${a.recording?.network?.length || 0} 请求）` : `${i + 1}. 文件：${a.name}（${a.category || 'other'} · ${fmtBytes(a.size || 0)} · ${a.risk?.level || 'low'}）`));
    return { outputs: inventory, detail: `${recordings.length} 个录制包，${files.length} 个文件附件` };
  });
  pushStage(intake.stage);
  // 2. Planner
  let intent = detectIntent(text, normalized);
  const planner = makeStage('planner', 'Planner · 理解操作意图与验收目标', 'planner', () => ({
    outputs: [`主意图：${intent.primary}`, `产物目标：${intent.targets.join(' / ') || '（无）'}`, `置信度：${intent.confidence}`],
    detail: intent.summary,
  }));
  pushStage(planner.stage);

  const ctx = { text, attachments: normalized, recordings, files, provider, workflowId, protocolAnalysis: null };

  try {
    // 3. Specialist authors
    if (recordings.length) {
      if (intent.targets.includes('automation')) {
        const st = makeStage('script-engineer', 'Script Engineer · 编译 Playwright 自动化脚本', 'script-engineer', () => {
          const built = recordings.map((rec, i) => compileAutomationScript(rec, { text, index: i + 1, baseName: i === 0 ? 'automation.playwright.mjs' : `automation-${i + 1}.playwright.mjs` }));
          artifacts.push(...built);
          return { outputs: built.map((a) => `${a.name}（${a.meta.stepCount} 步，覆盖 ${a.meta.coveredActionSeqs.length}/${a.meta.replayableActionSeqs.length} 个回放动作）`), detail: `输出 ${built.length} 个可运行脚本` };
        });
        pushStage(st.stage);
      }
      if (intent.targets.includes('api')) {
        const st = makeStage('api-engineer', 'API Engineer · 编译调用方案与回放脚本', 'api-engineer', () => {
          const built = recordings.map((rec, i) => compileApiPlan(rec, { index: i + 1 }));
          for (let i = 0; i < built.length; i++) {
            const b = built[i];
            artifacts.push(b.replay, { name: b.planName, content: JSON.stringify(b.plan, null, 2), lang: 'json', kind: 'api', meta: { stepCount: b.plan.steps.length } });
          }
          return { outputs: built.map((b) => `${b.planName}（${b.plan.steps.length} 个接口）`), detail: `共 ${built.reduce((n, b) => n + b.plan.steps.length, 0)} 个接口步骤，${built.reduce((n, b) => n + b.plan.secrets.length, 0)} 个凭证环境变量引用` };
        });
        pushStage(st.stage);
      }
      if (intent.targets.includes('protocol')) {
        const st = makeStage('protocol-analyst', 'Protocol Analyst · 生成网络协议分析报告', 'protocol-analyst', () => {
          const outs = [];
          for (let i = 0; i < recordings.length; i++) {
            const r = compileProtocolReport(recordings[i]);
            if (i === 0) ctx.protocolAnalysis = r.analysis;
            const suffix = recordings.length > 1 ? `-${i + 1}` : '';
            outs.push({ ...r.report, name: i === 0 ? 'protocol-report.md' : `protocol-report-${i + 1}.md` }, { ...r.model, name: i === 0 ? 'protocol-model.json' : `protocol-model-${i + 1}.json` });
          }
          artifacts.push(...outs);
          return { outputs: outs.map((x) => x.name), detail: `${outs.length} 个报告文件` };
        });
        pushStage(st.stage);
      }
    }
    if (files.length || (!recordings.length && normalized.length)) {
      const st = makeStage('sandbox-analyst', 'Sandbox Analyst · 整理多模态附件取证结论', 'sandbox-analyst', () => {
        const rep = compileAttachmentReport(normalized, provider);
        artifacts.push(rep);
        return { outputs: [rep.name], detail: `${files.length} 个文件已纳入报告；不执行任何附件` };
      });
      pushStage(st.stage);
    }
    // workflow.json 始终生成（编排与交付清单）
    {
      const st = makeStage('workflow-architect', 'Workflow Architect · 编排可执行工作流与产物引用', 'workflow-architect', () => {
        const built = compileWorkflowDoc({ id: workflowId, text, intent, attachments: normalized, artifacts, verification: null });
        artifacts.push(built);
        return { outputs: [`${built.name}（${built.meta.stepCount} 个步骤）`], detail: '声明式工作流 + 产物引用' };
      });
      pushStage(st.stage);
    }

    // 4. Executor → Verifier → Fixer 循环
    const maxRepairRounds = 2;
    let checks = [];
    let verification = { passed: false, defects: [], checks: [] };
    const repairs = [];
    let rounds = 0;
    for (let round = 0; round <= maxRepairRounds; round++) {
      rounds = round + 1;
      const execStarted = Date.now();
      checks = runExecutor(artifacts, ctx);
      const execStage = { id: 'executor' + (round ? '-' + round : ''), name: round ? `Executor · 第 ${round + 1} 轮复测` : 'Executor · 执行静态校验与覆盖检查', role: 'executor', status: 'done', startedAt: execStarted, finishedAt: Date.now(), outputs: checks.map((c) => `${c.pass ? '✓' : '✗'} ${c.name}`), detail: `${checks.filter((c) => c.pass).length}/${checks.length} 项通过` };
      stages.push(execStage);
      notify(execStage);
      const verStarted = Date.now();
      verification = runVerifier(artifacts, ctx, intent);
      const verStage = { id: 'verifier' + (round ? '-' + round : ''), name: round ? `Independent Verifier · 第 ${round + 1} 轮复验` : 'Independent Verifier · 独立验收产物', role: 'verifier', status: verification.passed ? 'done' : 'failed', startedAt: verStarted, finishedAt: Date.now(), outputs: verification.checks.map((c) => `${c.pass ? '✓' : '✗'} ${c.name}`), detail: verification.passed ? '全部验收项通过，无缺陷' : `${verification.defects.length} 个缺陷：${verification.defects.map((d) => d.message).slice(0, 3).join('；')}` };
      stages.push(verStage);
      notify(verStage);
      if (verification.passed || round >= maxRepairRounds) break;
      const fixStarted = Date.now();
      const fixed = repairArtifacts(verification.defects, artifacts, ctx, intent);
      artifacts.length = 0;
      artifacts.push(...fixed.artifacts);
      repairs.push(...fixed.repairs);
      const fixStage = { id: 'fixer' + (round ? '-' + round : ''), name: 'Fixer · 定位缺陷并修复重建', role: 'fixer', status: fixed.repairs.every((r) => r.resolved) ? 'done' : 'failed', startedAt: fixStarted, finishedAt: Date.now(), outputs: fixed.repairs.map((r) => `${r.resolved ? '已修复' : '未修复'}：${r.issue} → ${r.action}`), detail: `${fixed.repairs.length} 项修复，进入下一轮验证` };
      stages.push(fixStage);
      notify(fixStage);
    }

    // 最终把验收结果写回 workflow.json
    const wfIndex = artifacts.findIndex((a) => a.name === 'workflow.json');
    if (wfIndex >= 0) {
      try {
        const doc = JSON.parse(artifacts[wfIndex].content);
        doc.verification = { passed: verification.passed, checks: verification.checks, defects: verification.defects };
        doc.repairs = repairs;
        artifacts[wfIndex] = { ...artifacts[wfIndex], content: JSON.stringify(doc, null, 2), meta: { stepCount: doc.steps.length } };
      } catch {
        /* ignore */
      }
    }
    // 收口：最终一轮复验
    if (!verification.passed && rounds > maxRepairRounds) {
      verification = runVerifier(artifacts, ctx, intent);
      rounds += 1;
    }
    const totalChecks = [...checks, ...verification.checks];
    const passedCount = totalChecks.filter((c) => c.pass).length;
    const workflow = {
      id: workflowId,
      title: oneLine(text, 80) || '录制工作流',
      createdAt: startedAt,
      finishedAt: Date.now(),
      status: verification.passed ? 'completed' : 'completed_with_defects',
      intent,
      input: { text, attachments: normalized.map((a) => (a.kind === 'recording' ? { kind: 'recording', id: a.recordingId || a.recording?.id, title: a.title, counts: a.recording?.summary?.counts || summarizeRecording(a.recording).counts } : { kind: 'file', id: a.id, name: a.name, category: a.category, size: a.size, sha256: a.sha256, risk: a.risk?.level || 'low' })) },
      stages,
      harnesses: stages.map((s) => ({ role: s.role, name: s.name, status: s.status, durationMs: s.finishedAt - s.startedAt, outputs: s.outputs })),
      checks: verification.checks,
      repairs,
      verification: { passed: verification.passed, rounds, defects: verification.defects, totalChecks: totalChecks.length, passedChecks: passedCount, score: totalChecks.length ? Math.round((passedCount / totalChecks.length) * 100) : 100 },
      artifacts: artifacts.map((a) => ({ name: a.name, kind: a.kind, lang: a.lang || '', bytes: new TextEncoder().encode(a.content).length })),
    };
    return { workflow, artifacts, intent, digest: buildAttachmentDigest(normalized, provider), summary: workbenchSummary(workflow, artifacts) };
  } catch (e) {
    const workflow = { id: workflowId, title: oneLine(text, 80) || '工作台执行', status: 'failed', error: String(e?.message || e), createdAt: startedAt, finishedAt: Date.now(), intent, stages, harnesses: stages.map((s) => ({ role: s.role, name: s.name, status: s.status })), checks: [], repairs: [], verification: { passed: false, rounds: 1, defects: [{ code: 'WORKBENCH_ERROR', message: String(e?.message || e) }], totalChecks: 0, passedChecks: 0, score: 0 }, artifacts: artifacts.map((a) => ({ name: a.name, kind: a.kind })) };
    return { workflow, artifacts, intent, digest: buildAttachmentDigest(normalized, provider), summary: workbenchSummary(workflow, artifacts) };
  }
}

/* ================================================================== */
/* 10. 摘要与给模型的上下文                                             */
/* ================================================================== */
export function buildAttachmentDigest(attachments = [], provider = null) {
  const parts = [];
  let fileIndex = 0;
  for (const a of attachments) {
    if (a?.kind === 'recording' && a.recording) {
      const d = recordingDigest(a.recording);
      parts.push(`【录制包：${d.title || d.recordingId}】\n` + `页面：${d.pages.map((p) => `${p.title || '(无标题)'} ${p.url}`).join(' → ') || '（无）'}\n动作：${JSON.stringify(d.actionKinds)}；请求：${JSON.stringify(d.methods)}；状态码：${JSON.stringify(d.statuses)}；来源：${d.origins.join(', ') || '—'}；脱敏：${d.redactions.total} 处。\n` + `操作序列：${d.actions.slice(0, 80).map((x) => `[${x.seq}]${x.kind}${x.target?.selector ? '(' + x.target.selector + ')' : ''}${x.url ? '→' + x.url : ''}`).join(' ; ')}\n接口候选：${d.apiCandidates.slice(0, 20).map((c) => `${c.method} ${c.url} → ${c.status}`).join(' ; ') || '无'}`);
    } else if (a && a.kind !== 'recording') {
      fileIndex += 1;
      parts.push(attachmentDigest(a, fileIndex));
    }
  }
  return parts.join('\n\n');
}

/** 给 Agent 模型的工作台上下文（工具循环开始前注入）。 */
export function workbenchPromptContext(result, { provider } = {}) {
  const w = result.workflow;
  const lines = [];
  lines.push('【Chord 多 harness 工作台 · 已自动完成的分析与产物】');
  lines.push(`工作流 ID：${w.id}；状态：${w.status}；意图：${w.intent?.summary || ''}`);
  lines.push(`协作角色：${w.harnesses.map((h) => `${h.name}[${h.status}]`).join(' → ')}`);
  lines.push(`验收：${w.verification.passed ? '通过' : '存在缺陷'}（${w.verification.passedChecks}/${w.verification.totalChecks}，${w.verification.rounds} 轮）；修复记录 ${w.repairs.length} 条。`);
  if (w.repairs.length) for (const r of w.repairs) lines.push(`- 修复：${r.issue} → ${r.action}`);
  for (const c of w.checks || []) if (!c.pass) lines.push(`- 未通过：${c.name}：${c.detail}`);
  lines.push('已生成产物（UI 会自动展示下载，无需在回答里重复粘贴全文）：');
  for (const a of result.artifacts) lines.push(`- ${a.name}（${a.kind}，${a.content.length} 字符）`);
  if (result.intent?.targets?.includes('protocol') && result.artifacts.some((a) => a.name === 'protocol-report.md')) {
    const rep = result.artifacts.find((a) => a.name === 'protocol-report.md').content;
    lines.push('协议分析报告摘录：\n' + rep.slice(0, 4000));
  }
  if (w.intent?.targets?.includes('automation')) lines.push('自动化脚本已经由编译器从录制动作生成并验证；如需运行，请告知用户需要 Node/Playwright 环境与 CHORD_SECRET_* 环境变量。');
  if (w.intent?.targets?.includes('api')) lines.push('API 回放默认 dry-run；只有显式 --execute 才发送真实请求。');
  lines.push('请基于以上真实产物与下面的附件摘要回应用户；需要实测时继续调用浏览器工具。');
  lines.push('');
  lines.push('【附件与录制摘要】');
  lines.push(result.digest || '（无）');
  return lines.join('\n');
}

export function workbenchSummary(workflow, artifacts) {
  const w = workflow;
  const lines = [];
  if (w.status === 'failed') {
    lines.push('## 多 harness 工作台执行失败');
    lines.push('');
    lines.push(`原因：${w.error || '未知错误'}`);
    lines.push('');
    return lines.join('\n');
  }
  lines.push(`## 多 harness 工作台交付 · ${w.intent?.primary || 'workflow'}`);
  lines.push('');
  lines.push(`**意图理解**：${w.intent?.summary || ''}`);
  lines.push('');
  lines.push(`**协作链路**：${w.harnesses.map((h) => `${h.name}${h.status === 'done' ? '' : '（' + h.status + '）'}`).join(' → ')}`);
  lines.push('');
  lines.push(`**执行与验收**：${w.verification.passed ? '全部通过' : '仍有缺陷'} · ${w.verification.passedChecks}/${w.verification.totalChecks} 项检查 · ${w.verification.rounds} 轮（含修复复测）${w.repairs.length ? ` · 实际修复 ${w.repairs.length} 项` : ''}`);
  lines.push('');
  lines.push('### 已生成可复用产物');
  for (const a of artifacts) {
    const label = { automation: '浏览器自动化脚本', api: 'API 调用方案 / 回放脚本', protocol: '协议分析报告 / 模型', workflow: '可执行工作流 DSL', analysis: '多模态附件取证报告' }[a.kind] || a.kind;
    lines.push(`- **${a.name}** · ${label} · ${a.content.length} 字符`);
  }
  lines.push('');
  if (w.repairs.length) {
    lines.push('### 协作修复记录');
    for (const r of w.repairs) lines.push(`- ${r.resolved ? '✓' : '✗'} ${r.issue} → ${r.action}`);
    lines.push('');
  }
  const failedChecks = (w.checks || []).filter((c) => !c.pass);
  if (failedChecks.length) {
    lines.push('### 未通过项');
    for (const c of failedChecks) lines.push(`- ${c.name}：${c.detail}`);
    lines.push('');
  }
  lines.push('### 使用提示');
  if (artifacts.some((a) => a.kind === 'automation')) lines.push('- 自动化脚本：安装 Node 与 Playwright 后运行 `node automation.playwright.mjs`；脱敏凭证用 `CHORD_SECRET_sN` 环境变量注入，脚本不含明文密码。');
  if (artifacts.some((a) => a.kind === 'api')) lines.push('- API 回放：`node api-replay.mjs` 默认只做 dry-run；确认目标环境后再加 `--execute`。');
  if (artifacts.some((a) => a.kind === 'analysis')) lines.push('- 附件均在隔离沙箱中静态解析，EXE 等可执行文件没有被运行；高风险项请结合动态沙箱复核。');
  lines.push('- 所有产物已进入上方「交付文件」与任务快照，可单独下载；录制包可在「系统 → 录制与产物」中导出或重新附加。');
  lines.push('');
  return lines.join('\n');
}

export { clone };
