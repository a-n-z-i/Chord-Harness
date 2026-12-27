/**
 * Chord Harness · 录制产物整理（纯函数）
 * 把动作、HAR、页面信息与调试事件整理成可直接给 Agent 读取、也可导出的结构化文件。
 */

import { buildHar, correlateActions, summarizeRecording } from './har.js';
import { redactionSummary, SCOPE_LABEL, SENSITIVE_SCOPES } from './redaction.js';
import { makeZip } from './zip.js';

export const BUNDLE_VERSION = '0.13.0';
export const RECORDING_FORMAT = 'chord.recording.v1';

const clone = (v) => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));

/** 在结构化对象上还原被授权的占位符（先还原再序列化，保证 JSON 转义正确）。 */
export function revealDeep(value, vault, scopes) {
  if (!vault || !Array.isArray(scopes) || !scopes.length) return value;
  const walk = (v) => {
    if (typeof v === 'string') return v.includes('⟦CHORD:') ? vault.rehydrate(v, scopes) : v;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) out[k] = walk(val);
      return out;
    }
    return v;
  };
  return walk(value);
}

function sanitizeTitle(s) {
  return String(s || 'recording').replace(/[\u0000-\u001f\\/:*?"<>|]+/g, '_').slice(0, 80) || 'recording';
}

export function exportBaseName(recording) {
  const d = new Date(recording.startedAt || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `chord-recording-${stamp}-${String(recording.id || '').slice(-6)}`;
}

function actionLabel(a) {
  const t = a.target || {};
  const name = t.role || t.name || t.text || t.ariaLabel || t.tag || t.selector || '';
  const uniq = String(name).replace(/\s+/g, ' ').slice(0, 48);
  if (a.kind === 'navigate') return `导航 → ${a.url || ''}`;
  if (a.kind === 'click') return `点击 ${uniq || '(元素)'}`;
  if (a.kind === 'input') return `输入 ${uniq || '(输入框)'}${a.redacted ? '（凭证已脱敏）' : ''}`;
  if (a.kind === 'change') return `更改 ${uniq || '(控件)'}`;
  if (a.kind === 'keydown') return `按键 ${a.key || ''}`;
  if (a.kind === 'scroll') return `滚动到 (${a.scroll?.x ?? 0}, ${a.scroll?.y ?? 0})`;
  if (a.kind === 'submit') return `提交表单 ${t.formSelector || ''}`.trim();
  if (a.kind === 'tab_created') return '打开新标签页';
  if (a.kind === 'tab_closed') return '关闭标签页';
  return a.kind || 'action';
}

export function buildRecordingReport(recording, summary) {
  const s = summary || summarizeRecording(recording);
  const lines = [];
  lines.push(`# Chord 录制报告 · ${recording.title || recording.id}`);
  lines.push('');
  lines.push(`- 录制 ID：\`${recording.id}\``);
  lines.push(`- 时间：${new Date(recording.startedAt).toLocaleString('zh-CN')} → ${recording.endedAt ? new Date(recording.endedAt).toLocaleString('zh-CN') : '录制中'}`);
  lines.push(`- 隔离方式：无痕窗口（incognito），录制结束自动关闭`);
  lines.push(`- 规模：${s.counts.actions} 个动作 · ${s.counts.requests} 个网络请求 · ${s.counts.pages} 个页面 · ${s.counts.debugEvents} 条调试事件`);
  lines.push(`- 凭证保护：${redactionSummary(s.redactions.byScope).label}；原始值仅存于会话级加密凭证库`);
  lines.push('');
  lines.push('## 页面路径');
  lines.push('');
  if (!s.pages.length) lines.push('（无页面记录）');
  else {
    lines.push('| # | 标题 | URL |');
    lines.push('|---|---|---|');
    s.pages.forEach((p, i) => lines.push(`| ${i + 1} | ${String(p.title || '').replace(/\|/g, '\\|')} | ${String(p.url || '').replace(/\|/g, '\\|')} |`));
  }
  lines.push('');
  lines.push('## 操作时间线');
  lines.push('');
  if (!recording.actions?.length) lines.push('（无用户动作）');
  else {
    lines.push('| 序号 | 相对时间 | 动作 | 选择器 / 说明 | 坐标 |');
    lines.push('|---|---|---|---|---|');
    const t0 = recording.startedAt || 0;
    for (const a of recording.actions) {
      const pt = a.point ? `(${a.point.x}, ${a.point.y})` : '';
      const sel = String(a.target?.selector || a.target?.formSelector || a.url || '').replace(/\|/g, '\\|').slice(0, 100);
      lines.push(`| ${a.seq} | +${a.at - t0}ms | ${actionLabel(a).replace(/\|/g, '\\|')} | \`${sel}\` | ${pt} |`);
    }
  }
  lines.push('');
  lines.push('## 网络请求（API 候选）');
  lines.push('');
  if (!s.apiCandidates.length) lines.push('（未发现 XHR / Fetch 或接口类请求）');
  else {
    lines.push('| HAR 序号 | 方法 | 状态 | 类型 | URL | 耗时 |');
    lines.push('|---|---|---|---|---|---|');
    for (const c of s.apiCandidates) lines.push(`| ${c.index} | ${c.method} | ${c.status || '失败'} | ${c.type || '—'} | ${String(c.url).replace(/\|/g, '\\|').slice(0, 160)} | ${c.timeMs}ms |`);
  }
  lines.push('');
  if (s.counts.errors) {
    lines.push(`## 异常请求（${s.counts.errors}）`);
    lines.push('');
    for (const e of recording.network.filter((x) => !x.response?.status || x.response.status >= 400)) {
      lines.push(`- ${e.request?.method || 'GET'} ${e.request?.url || ''} → ${e.response?.status || e.errorText || '失败'}${e.errorText ? ' · ' + e.errorText : ''}`);
    }
    lines.push('');
  }
  const debugErrors = (recording.debug || []).filter((d) => /error|exception|log-error/i.test(d.kind || '') || d.level === 'error');
  if (debugErrors.length) {
    lines.push('## 调试异常');
    lines.push('');
    for (const d of debugErrors.slice(0, 40)) lines.push(`- [${d.kind}] ${String(d.text || d.message || '').replace(/\s+/g, ' ').slice(0, 280)}`);
    lines.push('');
  }
  lines.push('## 产物说明');
  lines.push('');
  lines.push('- `network.har`：HAR 1.2，含请求/响应头、查询参数、请求体、响应体、状态码、耗时与动作关联；');
  lines.push('- `actions.jsonl`：按操作顺序排列，含 DOM 选择器、XPath、按钮坐标、视口归一化坐标、输入值（凭证为占位符）；');
  lines.push('- `pages.json`：页面标题、URL、视口、DOM 概要；');
  lines.push('- `debug.jsonl`：控制台、异常、导航生命周期、WebSocket 帧等联调事件；');
  lines.push('- `summary.json` / `manifest.json`：机器可读摘要与产物清单。');
  return lines.join('\n') + '\n';
}

/**
 * 生成完整录制包文本文件。
 * @param {object} recording 录制数据（已脱敏）
 * @param {{vault?:object, scopes?:string[], now?:number}} opts scopes 非空表示已获授权的原始凭证导出
 * @returns {{files:Record<string,string>, manifest:object, summary:object, har:object, authorized:boolean}}
 */
export function assembleRecording(recording, { vault = null, scopes = [], now = Date.now() } = {}) {
  const allowed = (Array.isArray(scopes) ? scopes : []).filter((s) => SENSITIVE_SCOPES.includes(s));
  const authorized = allowed.length > 0 && !!vault;
  const data = authorized ? revealDeep(clone(recording), vault, allowed) : clone(recording);
  data.title = data.title || '未命名录制';
  const summary = summarizeRecording(data);
  const har = buildHar(data, { authorized });
  const { corr } = correlateActions(data.actions || [], data.network || []);
  const actions = (data.actions || []).map((a) => {
    const indexes = corr.get(a.seq) || [];
    return {
      ...a,
      description: actionLabel(a),
      relatedNetworkEntryIndexes: indexes,
      relatedHarEntryIds: indexes.map((i) => har.log.entries[i]?._chordId).filter(Boolean),
    };
  });
  const pages = { recordingId: data.id, title: data.title, startedAt: data.startedAt, endedAt: data.endedAt, pages: data.pages || [] };
  const exportedAt = now;
  const files = {};
  files['network.har'] = JSON.stringify(har, null, 2);
  files['actions.jsonl'] = actions.map((a) => JSON.stringify(a)).join('\n') + (actions.length ? '\n' : '');
  files['pages.json'] = JSON.stringify(pages, null, 2);
  files['debug.jsonl'] = (data.debug || []).map((d) => JSON.stringify(d)).join('\n') + (data.debug?.length ? '\n' : '');
  files['summary.json'] = JSON.stringify(summary, null, 2);
  files['report.md'] = buildRecordingReport(data, summary);
  const manifest = {
    format: RECORDING_FORMAT,
    bundleVersion: BUNDLE_VERSION,
    id: data.id,
    title: data.title,
    createdAt: recording.createdAt || recording.startedAt || exportedAt,
    startedAt: recording.startedAt,
    endedAt: recording.endedAt || null,
    incognito: true,
    export: {
      mode: authorized ? 'authorized-with-secrets' : 'sanitized',
      scopes: authorized ? allowed : [],
      exportedAt,
      note: authorized
        ? '本次导出经用户显式授权，仅还原了所选凭证类别；请按敏感级材料保管。'
        : '所有 Cookie、密码、令牌与敏感输入均已脱敏为占位符；凭证库密文不随包导出。',
    },
    redaction: { total: summary.redactions.total, byScope: summary.redactions.byScope, schemes: Object.fromEntries(Object.keys(summary.redactions.byScope).map((k) => [k, SCOPE_LABEL[k] || k])) },
    counts: summary.counts,
    files: [],
  };
  for (const [name, content] of Object.entries(files)) {
    manifest.files.push({ path: name, bytes: new TextEncoder().encode(content).length, mediaType: name.endsWith('.json') || name.endsWith('.har') ? 'application/json' : name.endsWith('.jsonl') ? 'application/x-ndjson' : 'text/markdown' });
  }
  files['manifest.json'] = JSON.stringify(manifest, null, 2);
  return { files, manifest, summary, har, authorized };
}

/** 打包成 ZIP 字节。 */
export function bundleZip(files) {
  return makeZip(files);
}

export function bundleFileName(recording, format = 'zip', authorized = false) {
  const base = exportBaseName(recording);
  const suffix = authorized ? '-authorized' : '-redacted';
  if (format === 'har') return `${base}${suffix}.har`;
  if (format === 'report') return `${base}${suffix}.md`;
  if (format === 'json') return `${base}${suffix}.json`;
  return `${base}${suffix}.zip`;
}

/** 给 Agent 的紧凑摘要（不含原始大字段）。 */
export function recordingDigest(recording) {
  const s = summarizeRecording(recording);
  return {
    recordingId: recording.id,
    title: recording.title,
    pages: s.pages,
    counts: s.counts,
    actionKinds: s.actionKinds,
    methods: s.methods,
    statuses: s.statuses,
    origins: s.origins,
    redactions: s.redactions,
    apiCandidates: s.apiCandidates.slice(0, 50),
    actions: (recording.actions || []).slice(0, 200).map((a) => ({
      seq: a.seq,
      kind: a.kind,
      t: a.at,
      tabId: a.tabId,
      target: a.target ? { selector: a.target.selector, role: a.target.role, name: a.target.name, text: a.target.text, tag: a.target.tag, type: a.target.type } : undefined,
      point: a.point,
      value: a.redacted ? '(已脱敏，导出时可用环境变量注入)' : a.value,
      url: a.url,
      key: a.key,
    })),
    exits: recording.actions?.filter((a) => a.kind === 'navigate').map((a) => a.url) || [],
    sanitizeTitle: sanitizeTitle(recording.title),
  };
}
