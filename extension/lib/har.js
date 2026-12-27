/**
 * Chord Harness · HAR 1.2 构建与录制摘要（纯函数）
 * 输入为 RecorderManager 已经脱敏的录制数据，不接触原始凭证。
 */

export const HAR_CREATOR = { name: 'Chord Harness Recorder', version: '0.13.0' };

const enc = new TextEncoder();

function iso(ms) {
  const n = Number(ms);
  return new Date(Number.isFinite(n) && n > 0 ? n : Date.now()).toISOString();
}

function byteLength(s) {
  try {
    return enc.encode(String(s ?? '')).length;
  } catch {
    return String(s ?? '').length;
  }
}

export function parseQuery(rawUrl) {
  const s = String(rawUrl || '');
  const q = s.indexOf('?');
  const out = [];
  if (q < 0) return out;
  let query = s.slice(q + 1);
  const hash = query.indexOf('#');
  if (hash >= 0) query = query.slice(0, hash);
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const k = eq >= 0 ? pair.slice(0, eq) : pair;
    const v = eq >= 0 ? pair.slice(eq + 1) : '';
    const dec = (x) => {
      try {
        return decodeURIComponent(x.replace(/\+/g, ' '));
      } catch {
        return x;
      }
    };
    out.push({ name: dec(k), value: dec(v) });
  }
  return out;
}

/** 从已脱敏的 Cookie 请求头解析成 HAR cookies。 */
export function parseRequestCookies(sanitizedCookieHeader) {
  const out = [];
  for (const part of String(sanitizedCookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    out.push({ name, value: part.slice(idx + 1).trim() });
  }
  return out;
}

/** 从已脱敏的 Set-Cookie 响应头解析成 HAR cookies。 */
export function parseResponseCookies(sanitizedSetCookie) {
  const out = [];
  for (const line of String(sanitizedSetCookie || '').split(/\r?\n/)) {
    const first = line.split(';')[0] || '';
    const idx = first.indexOf('=');
    if (idx < 0) continue;
    const name = first.slice(0, idx).trim();
    if (!name) continue;
    const cookie = { name, value: first.slice(idx + 1).trim() };
    for (const rawAttr of line.split(';').slice(1)) {
      const attr = rawAttr.trim();
      const ai = attr.indexOf('=');
      const k = (ai >= 0 ? attr.slice(0, ai) : attr).trim().toLowerCase();
      const v = ai >= 0 ? attr.slice(ai + 1).trim() : '';
      if (k === 'path') cookie.path = v;
      else if (k === 'domain') cookie.domain = v;
      else if (k === 'expires') {
        const t = Date.parse(v);
        if (Number.isFinite(t)) cookie.expires = new Date(t).toISOString();
      } else if (k === 'httponly') cookie.httpOnly = true;
      else if (k === 'secure') cookie.secure = true;
      else if (k === 'samesite') cookie.sameSite = v;
    }
    out.push(cookie);
  }
  return out;
}

export function headersToArray(headers) {
  const out = [];
  if (!headers) return out;
  if (Array.isArray(headers)) {
    for (const h of headers) {
      if (Array.isArray(h)) out.push({ name: String(h[0]), value: String(h[1] ?? '') });
      else if (h && h.name !== undefined) out.push({ name: String(h.name), value: String(h.value ?? '') });
    }
    return out;
  }
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) for (const v of value) out.push({ name, value: String(v) });
    else out.push({ name, value: String(value) });
  }
  return out;
}

export function findHeader(headers, name) {
  const want = String(name || '').toLowerCase();
  for (const h of headersToArray(headers)) {
    if (String(h.name).toLowerCase() === want) return h.value;
  }
  return '';
}

function nonNeg(n, fallback = -1) {
  const v = Number(n);
  return Number.isFinite(v) && v >= 0 ? Math.round(v * 1000) / 1000 : fallback;
}

function normalizeTimings(t = {}, totalMs = -1) {
  const out = {
    blocked: nonNeg(t.blocked, -1),
    dns: nonNeg(t.dns, -1),
    connect: nonNeg(t.connect, -1),
    send: nonNeg(t.send, 0),
    wait: nonNeg(t.wait, 0),
    receive: nonNeg(t.receive, 0),
  };
  if (t.ssl !== undefined) out.ssl = nonNeg(t.ssl, -1);
  if (totalMs >= 0) out._total = nonNeg(totalMs, 0);
  return out;
}

/**
 * 将一条录制网络记录转换为 HAR 1.2 entry。
 * @param {object} e 已脱敏的网络捕获记录
 * @param {number} index
 * @param {{seqs?:number[]}} corr
 */
export function buildHarEntry(e, index = 0, corr = {}) {
  const req = e.request || {};
  const res = e.response || {};
  const reqHeaders = req.headers || {};
  const resHeaders = res.headers || {};
  const reqHeaderArr = headersToArray(reqHeaders);
  const resHeaderArr = headersToArray(resHeaders);
  const url = String(req.url || '');
  const method = String(req.method || 'GET').toUpperCase();
  const startedAt = Number(e.startedAt) || Date.now();
  const timeMs = Number.isFinite(Number(e.timeMs)) ? Math.max(0, Math.round(Number(e.timeMs))) : 0;
  const mimeType = String(res.mimeType || findHeader(resHeaders, 'content-type') || '').split(';')[0].trim();
  const bodyText = res.bodyText;
  const hasBody = typeof bodyText === 'string' && bodyText.length > 0;
  const content = {
    size: Number.isFinite(Number(res.bodySize)) ? Number(res.bodySize) : hasBody ? (res.bodyEncoding === 'base64' ? Math.max(0, Math.round(bodyText.length * 0.75)) : byteLength(bodyText)) : 0,
    mimeType: res.mimeType || mimeType || 'application/octet-stream',
  };
  if (hasBody) {
    content.text = bodyText;
    if (res.bodyEncoding === 'base64') content.encoding = 'base64';
  }
  if (res.bodyTruncated) content._truncated = true;
  if (res.bodyError) content._unavailable = String(res.bodyError).slice(0, 200);
  const postText = req.postData && typeof req.postData.text === 'string' ? req.postData.text : undefined;
  const request = {
    method,
    url,
    httpVersion: req.httpVersion || 'HTTP/1.1',
    cookies: parseRequestCookies(findHeader(reqHeaders, 'cookie')),
    headers: reqHeaderArr,
    queryString: parseQuery(url),
    headersSize: -1,
    bodySize: postText !== undefined ? byteLength(postText) : 0,
  };
  if (postText !== undefined) {
    request.postData = { mimeType: req.postData.mimeType || findHeader(reqHeaders, 'content-type') || 'application/octet-stream', text: postText };
  }
  const status = Number(res.status) || 0;
  const response = {
    status,
    statusText: res.statusText || '',
    httpVersion: res.httpVersion || 'HTTP/1.1',
    cookies: parseResponseCookies(findHeader(resHeaders, 'set-cookie')),
    headers: resHeaderArr,
    content,
    redirectURL: findHeader(resHeaders, 'location') || '',
    headersSize: -1,
    bodySize: Number.isFinite(Number(res.encodedDataLength)) ? Number(res.encodedDataLength) : -1,
    _error: e.errorText || (e.failed ? 'request failed' : undefined),
    _fromDiskCache: !!e.fromDiskCache,
    _fromServiceWorker: !!e.fromServiceWorker,
  };
  if (!response._error) delete response._error;
  const entry = {
    startedDateTime: iso(startedAt),
    time: timeMs,
    request,
    response,
    cache: e.cache && typeof e.cache === 'object' ? e.cache : {},
    timings: normalizeTimings(e.timings, timeMs),
    _resourceType: e.type || 'other',
    _chordId: e.id || 'n' + (index + 1),
    _tabId: e.tabId ?? null,
    _frameId: e.frameId || undefined,
    _requestId: e.requestId || undefined,
    _actionSeq: corr.actionSeq ?? null,
    _relatedActionSeqs: corr.seqs || [],
  };
  if (e.serverIPAddress) entry.serverIPAddress = e.serverIPAddress;
  if (e.connection) entry.connection = String(e.connection);
  if (e.initiator) entry._initiator = e.initiator;
  if (e.blockedReason) entry._blockedReason = e.blockedReason;
  if (e.corsError) entry._corsError = e.corsError;
  if (e.pageRef) entry.pageref = e.pageRef;
  if (e.finishedAt) entry._finishedAt = iso(e.finishedAt);
  if (e.extra) entry._extra = e.extra;
  return entry;
}

/**
 * 对动作与网络请求做时间窗关联。
 * @returns {{corr:Map<number,number[]>, byIndex:Array<{actionSeq:number|null,seqs:number[]}>}}
 */
export function correlateActions(actions = [], entries = []) {
  const sorted = [...actions].sort((a, b) => (a.at || 0) - (b.at || 0) || (a.seq || 0) - (b.seq || 0));
  const corr = new Map();
  const nearest = new Array(entries.length).fill(null);
  for (const a of sorted) corr.set(a.seq, []);
  entries.forEach((e, idx) => {
    const start = Number(e.startedAt) || 0;
    const tab = e.tabId;
    // 同一标签页里，最近一个不晚于请求开始（或开始前 150ms 内）的用户动作即为触发动作
    let best = null;
    for (const a of sorted) {
      if (tab != null && a.tabId != null && a.tabId !== tab) continue;
      if ((a.at || 0) <= start + 150 && (!best || (a.at || 0) > (best.at || 0))) best = a;
    }
    if (best && start - (best.at || 0) <= 15000) {
      nearest[idx] = best.seq;
      corr.get(best.seq)?.push(idx);
    }
  });
  // 逐个动作：把动作之后到下一动作（或 8 秒内）同标签页的请求也归到它名下
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    const nextAt = sorted.slice(i + 1).find((x) => x.tabId === a.tabId)?.at ?? Infinity;
    const end = Math.min(nextAt, (a.at || 0) + 8000);
    entries.forEach((e, idx) => {
      if (a.tabId != null && e.tabId != null && e.tabId !== a.tabId) return;
      const s = Number(e.startedAt) || 0;
      if (s >= (a.at || 0) - 150 && s < end + 100 && !corr.get(a.seq).includes(idx)) corr.get(a.seq).push(idx);
    });
  }
  const byIndex = entries.map((_, idx) => ({ actionSeq: nearest[idx], seqs: [] }));
  for (const [seq, list] of corr) for (const idx of list) byIndex[idx]?.seqs.push(seq);
  return { corr, byIndex };
}

/** 构建 HAR 1.2 文档。 */
export function buildHar(recording, { authorized = false } = {}) {
  const entriesIn = Array.isArray(recording.network) ? recording.network : [];
  const actions = Array.isArray(recording.actions) ? recording.actions : [];
  const { corr, byIndex } = correlateActions(actions, entriesIn);
  const entries = entriesIn.map((e, i) => buildHarEntry(e, i, byIndex[i] || {}));
  const pages = (Array.isArray(recording.pages) ? recording.pages : []).map((p, i) => ({
    id: p.id || 'page_' + (i + 1),
    startedDateTime: iso(p.startedAt || recording.startedAt),
    title: p.title || p.url || '',
    pageTimings: { onContentLoad: nonNeg(p.onContentLoad, -1), onLoad: nonNeg(p.onLoad, -1) },
    _url: p.url || '',
    _tabId: p.tabId ?? null,
    _endedAt: p.endedAt ? iso(p.endedAt) : undefined,
  }));
  const byAction = {};
  for (const [seq, list] of corr) byAction[seq] = list;
  const log = {
    version: '1.2',
    creator: { ...HAR_CREATOR, ...(authorized ? { comment: 'authorized export with decrypted secrets' } : {}) },
    browser: { name: recording.browser?.name || 'Chromium', version: String(recording.browser?.version || '') },
    pages,
    entries,
    _chord: {
      recordingId: recording.id || '',
      title: recording.title || '',
      startedAt: iso(recording.startedAt),
      endedAt: recording.endedAt ? iso(recording.endedAt) : null,
      incognito: true,
      redaction: recording.redaction || { stats: {}, count: 0 },
      authorizedExport: !!authorized,
      actionRequestMap: byAction,
    },
  };
  return { log };
}

export function summarizeRecording(recording) {
  const actions = Array.isArray(recording.actions) ? recording.actions : [];
  const network = Array.isArray(recording.network) ? recording.network : [];
  const pages = Array.isArray(recording.pages) ? recording.pages : [];
  const debug = Array.isArray(recording.debug) ? recording.debug : [];
  const kinds = {};
  for (const a of actions) kinds[a.kind || 'unknown'] = (kinds[a.kind || 'unknown'] || 0) + 1;
  const methods = {};
  const statuses = {};
  const origins = new Set();
  const apiCandidates = [];
  let errors = 0;
  let totalMs = 0;
  for (const e of network) {
    const m = String(e.request?.method || 'GET').toUpperCase();
    methods[m] = (methods[m] || 0) + 1;
    const s = Number(e.response?.status) || 0;
    statuses[s] = (statuses[s] || 0) + 1;
    if (!s || s >= 400) errors += 1;
    totalMs += Number(e.timeMs) || 0;
    try {
      origins.add(new URL(e.request?.url || '').origin);
    } catch {
      /* ignore */
    }
    const type = String(e.type || '').toLowerCase();
    const mime = String(e.response?.mimeType || '');
    const url = String(e.request?.url || '');
    const staticAsset = ['image', 'stylesheet', 'script', 'font', 'media'].includes(type) || /\.(png|jpe?g|gif|webp|svg|ico|css|woff2?|ttf|eot|mp4|mp3)(\?|$)/i.test(url);
    if (!staticAsset || type === 'xhr' || type === 'fetch') {
      apiCandidates.push({ index: network.indexOf(e), method: m, url, status: s, type: e.type || '', mimeType: mime, startedAt: e.startedAt, timeMs: Number(e.timeMs) || 0, size: Number(e.response?.bodySize) || 0 });
    }
  }
  const debugKinds = {};
  for (const d of debug) debugKinds[d.kind || 'event'] = (debugKinds[d.kind || 'event'] || 0) + 1;
  const stats = recording.redaction?.stats || {};
  const redactions = Object.values(stats).reduce((a, b) => a + (Number(b) || 0), 0);
  return {
    recordingId: recording.id || '',
    title: recording.title || '',
    status: recording.status || 'stopped',
    startedAt: recording.startedAt || 0,
    endedAt: recording.endedAt || 0,
    durationMs: Math.max(0, (recording.endedAt || Date.now()) - (recording.startedAt || Date.now())),
    incognito: recording.incognito !== false,
    counts: { actions: actions.length, requests: network.length, pages: pages.length, debugEvents: debug.length, apiCandidates: apiCandidates.length, errors },
    actionKinds: kinds,
    methods,
    statuses,
    origins: [...origins],
    totalNetworkMs: Math.round(totalMs),
    debugKinds,
    redactions: { total: redactions, byScope: stats },
    apiCandidates,
    pages: pages.map((p) => ({ id: p.id, url: p.url, title: p.title, tabId: p.tabId })),
    generatedAt: Date.now(),
  };
}
