/**
 * Chord Harness · 隔离无痕录制管理器（后台 Service Worker 侧）
 *
 * - 在独立的 incognito 窗口里录制：与普通窗口的 Cookie、缓存、登录态隔离；
 * - 通过 chrome.debugger(CDP) 采集网络与调试事件，通过 recorder-content.js 采集用户动作；
 * - 所有落盘数据在写入前经 Redactor 脱敏；原始凭证只进 SecretVault（AES-GCM，会话内存存储）；
 * - 停止录制后自动整理为 HAR 1.2 / actions.jsonl / pages.json / debug.jsonl / summary.json / report.md；
 * - 导出必须显式选择格式；带原始凭证的导出需先申请一次性授权（确认短语 + 范围 + 5 分钟有效）并记审计日志。
 */

import { Redactor, SENSITIVE_SCOPES, redactionSummary } from './redaction.js';
import { SecretVault, bytesToB64 } from './secret-vault.js';
import { assembleRecording, bundleFileName, bundleZip, revealDeep } from './recording-bundle.js';
import { summarizeRecording } from './har.js';

const INDEX_KEY = 'chord.recordings.index.v2';
const ACTIVE_KEY = 'chord.recordings.active.v1';
const REC_PREFIX = 'chord.recording.v2.';
const FILES_PREFIX = 'chord.recording.files.v2.';
const AUDIT_KEY = 'chord.recordings.audit.v1';
const GRANT_TTL_MS = 5 * 60 * 1000;
const MAX_DEBUG_EVENTS = 6000;
const MAX_ACTIONS = 20000;

const clone = (v) => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));
const uid = (prefix = 'rec') => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
const now = () => Date.now();
const isWebUrl = (u) => /^https?:/i.test(String(u || ''));
const isRecordableUrl = (u) => /^(https?|file|data|blob|ftp):/i.test(String(u || ''));

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

export class RecorderManager {
  /**
   * @param {{chromeApi?:object, onChange?:Function, onUpdate?:Function, bodyLimit?:number, totalBodyLimit?:number}} opts
   */
  constructor({ chromeApi = globalThis.chrome, onChange, onUpdate, bodyLimit = 2 * 1024 * 1024, totalBodyLimit = 32 * 1024 * 1024 } = {}) {
    this.chrome = chromeApi;
    this.onChange = onChange || onUpdate || (() => {});
    this.bodyLimit = bodyLimit;
    this.totalBodyLimit = totalBodyLimit;
    this.vault = new SecretVault({ local: chromeApi?.storage?.local, session: chromeApi?.storage?.session });
    this.redactor = new Redactor({ protect: this.vault.protect.bind(this.vault) });
    this.index = [];
    this.recording = null;
    this.tabState = new Map();
    this.reqMap = new Map();
    this.pendingBodies = new Set();
    this.grants = new Map();
    this.audit = [];
    this.actionSeq = 0;
    this.netSeq = 0;
    this.debugSeq = 0;
    this.pageSeq = 0;
    this.bodyBytesTotal = 0;
    this._persistTimer = null;
    this._emitTimer = null;
    this._persistBusy = false;
    this._persistAgain = false;
    this.ready = this._init();
    this.ready.catch(() => {});
    this._bound = null;
  }

  /* ------------------------------------------------------------------ */
  /* 持久化与初始化                                                      */
  /* ------------------------------------------------------------------ */
  async _init() {
    try {
      await this.vault.load();
    } catch {
      /* vault 不可用时仍可录制，但凭证只能保留占位符，无法授权还原 */
    }
    try {
      const got = await this.chrome.storage.local.get([INDEX_KEY, ACTIVE_KEY, AUDIT_KEY]);
      this.index = Array.isArray(got?.[INDEX_KEY]) ? got[INDEX_KEY] : [];
      this.audit = Array.isArray(got?.[AUDIT_KEY]) ? got[AUDIT_KEY] : [];
      const activeId = got?.[ACTIVE_KEY];
      if (activeId && typeof activeId === 'string') {
        const rec = await this._readRecording(activeId);
        if (rec && rec.status === 'recording') {
          this.recording = rec;
          this.redactor.stats = { ...(rec.redaction?.stats || {}) };
          this.redactor.count = Object.values(this.redactor.stats).reduce((a, b) => a + (Number(b) || 0), 0);
          this.actionSeq = (rec.actions || []).reduce((m, a) => Math.max(m, Number(a.seq) || 0), 0);
          this.netSeq = (rec.network || []).reduce((m, n) => Math.max(m, Number(String(n.id || '').replace(/^n/, '')) || 0), 0);
          this.debugSeq = (rec.debug || []).reduce((m, d) => Math.max(m, Number(d.seq) || 0), 0);
          this.pageSeq = (rec.pages || []).length;
          this.bodyBytesTotal = (rec.network || []).reduce((n, e) => n + (Number(e.response?.bodySize) || 0), 0);
          for (const t of rec.tabsTracked || []) {
            this.tabState.set(t.tabId, { ...t, attached: false });
          }
          // Service Worker 重启后尽力重新附加调试器并激活已加载页面里的采集脚本
          for (const tabId of this.tabState.keys()) await this._resumeTab(tabId);
        }
      }
    } catch {
      /* 存储异常时以空状态运行 */
    }
  }

  async _readRecording(id) {
    const key = REC_PREFIX + id;
    const got = await this.chrome.storage.local.get(key);
    return got?.[key] || null;
  }

  bind() {
    if (this._bound || !this.chrome) return;
    const c = this.chrome;
    this._handlers = {
      debuggerEvent: (source, method, params) => this._onDebuggerEvent(source, method, params),
      debuggerDetach: (source, reason) => this._onDebuggerDetach(source, reason),
      tabUpdated: (tabId, changeInfo, tab) => this._onTabUpdated(tabId, changeInfo, tab).catch(() => {}),
      tabCreated: (tab) => this._onTabCreated(tab).catch(() => {}),
      tabRemoved: (tabId, info) => this._onTabRemoved(tabId, info).catch(() => {}),
      windowRemoved: (windowId) => this._onWindowRemoved(windowId).catch(() => {}),
      runtimeMessage: (msg, sender, sendResponse) => this._onRuntimeMessage(msg, sender, sendResponse),
    };
    c.debugger?.onEvent?.addListener(this._handlers.debuggerEvent);
    c.debugger?.onDetach?.addListener(this._handlers.debuggerDetach);
    c.tabs?.onUpdated?.addListener(this._handlers.tabUpdated);
    c.tabs?.onCreated?.addListener(this._handlers.tabCreated);
    c.tabs?.onRemoved?.addListener(this._handlers.tabRemoved);
    c.windows?.onRemoved?.addListener(this._handlers.windowRemoved);
    c.runtime?.onMessage?.addListener(this._handlers.runtimeMessage);
    this._bound = true;
  }

  _schedulePersist() {
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this._persistNow().catch(() => {});
    }, 260);
  }

  async _persistNow() {
    const rec = this.recording;
    if (!rec || rec.status !== 'recording') return;
    if (this._persistBusy) {
      this._persistAgain = true;
      return;
    }
    this._persistBusy = true;
    try {
      rec.redaction = { stats: { ...this.redactor.stats }, count: this.redactor.count };
      rec.tabsTracked = [...this.tabState.values()].map((t) => ({ tabId: t.tabId, windowId: t.windowId, lastUrl: this._safeUrl(t.lastUrl), title: this._sanitizeText(t.title, 200), currentPageId: t.currentPageId || null, openerTabId: t.openerTabId || null }));
      await this.chrome.storage.local.set({ [REC_PREFIX + rec.id]: rec, [ACTIVE_KEY]: rec.id });
    } catch {
      /* 存储配额等问题不阻断录制 */
    } finally {
      this._persistBusy = false;
      if (this._persistAgain) {
        this._persistAgain = false;
        this._schedulePersist();
      }
    }
  }

  async _flushPersist() {
    clearTimeout(this._persistTimer);
    this._persistTimer = null;
    await this._persistNow();
  }

  _emitNow() {
    clearTimeout(this._emitTimer);
    this._emitTimer = null;
    try {
      this.onChange(this.publicState());
    } catch {
      /* ignore */
    }
  }

  _emitSoon() {
    if (this._emitTimer) return;
    this._emitTimer = setTimeout(() => {
      this._emitTimer = null;
      try {
        this.onChange(this.publicState());
      } catch {
        /* ignore */
      }
    }, 140);
  }

  /* ------------------------------------------------------------------ */
  /* 公共视图                                                            */
  /* ------------------------------------------------------------------ */
  publicState() {
    const rec = this.recording;
    const active = rec && rec.status === 'recording'
      ? {
          id: rec.id,
          title: rec.title,
          status: rec.status,
          startedAt: rec.startedAt,
          windowId: rec.windowId,
          incognito: true,
          counts: { actions: rec.actions?.length || 0, requests: rec.network?.length || 0, pages: rec.pages?.length || 0, debugEvents: rec.debug?.length || 0 },
          redactions: redactionSummary(rec.redaction?.stats || this.redactor.stats),
          tabs: [...this.tabState.values()].map((t) => ({ tabId: t.tabId, url: this._safeUrl(t.lastUrl), title: this._sanitizeText(t.title, 200), attached: !!t.attached })),
        }
      : null;
    return { available: true, active, recordings: this.index.map((x) => ({ ...x })), vault: { available: this.vault.available, entries: this.vault.entries.size, ephemeral: true } };
  }

  _indexItem(rec, summary) {
    const s = summary || summarizeRecording(rec);
    return { id: rec.id, title: rec.title, status: rec.status, startedAt: rec.startedAt, endedAt: rec.endedAt || null, incognito: true, counts: s.counts, actionKinds: s.actionKinds, methods: s.methods, statuses: s.statuses, origins: s.origins, redactions: { total: s.redactions.total, byScope: s.redactions.byScope }, artifacts: (rec.artifacts || []).map((a) => a.path) };
  }

  async _saveIndex(rec, summary) {
    if (rec) {
      const item = this._indexItem(rec, summary);
      const i = this.index.findIndex((x) => x.id === rec.id);
      if (i >= 0) this.index.splice(i, 1, item);
      else this.index.unshift(item);
      this.index.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    }
    // 最多保留 40 条录制索引；超出的旧录制数据一并清理
    while (this.index.length > 40) {
      const old = this.index.pop();
      if (old && old.status !== 'recording') {
        try {
          await this.chrome.storage.local.remove([REC_PREFIX + old.id, FILES_PREFIX + old.id]);
        } catch {
          /* ignore */
        }
      }
    }
    try {
      await this.chrome.storage.local.set({ [INDEX_KEY]: this.index });
    } catch {
      /* ignore */
    }
  }

  validUrl(raw) {
    if (!raw) return '';
    let u;
    try {
      u = new URL(String(raw));
    } catch {
      throw fail('START_URL_INVALID', '起始地址不是合法 URL');
    }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw fail('START_URL_INVALID', '起始地址必须是 http(s) URL，且不能包含账号密码');
    return u.href;
  }

  /* ------------------------------------------------------------------ */
  /* 启动 / 停止                                                         */
  /* ------------------------------------------------------------------ */
  async start(params = {}) {
    await this.ready;
    if (this.recording && this.recording.status === 'recording') throw fail('RECORDING_ACTIVE', '已有录制正在进行，请先停止当前录制');
    const startUrl = this.validUrl(String(params.startUrl || '').trim());
    let win;
    try {
      win = await this.chrome.windows.create({ incognito: true, focused: true, type: 'normal', url: 'about:blank', width: 1280, height: 860 });
    } catch (e) {
      throw fail('INCOGNITO_UNAVAILABLE', '无法创建无痕窗口：请在 chrome://extensions 打开 Chord Harness 的详情，开启「允许在无痕模式下运行」；若扩展被浏览器停用，请重新启用后再试。原始信息：' + (e?.message || e));
    }
    if (!win || !win.incognito) {
      if (win?.id) {
        try {
          await this.chrome.windows.remove(win.id);
        } catch {
          /* ignore */
        }
      }
      throw fail('INCOGNITO_UNAVAILABLE', '无法创建无痕窗口：请在 chrome://extensions 打开 Chord Harness 的详情，开启「允许在无痕模式下运行」；若扩展被浏览器停用，请重新启用后再试。');
    }
    let tabs = Array.isArray(win.tabs) ? win.tabs : [];
    if (!tabs.length) {
      try {
        tabs = await this.chrome.tabs.query({ windowId: win.id });
      } catch {
        tabs = [];
      }
    }
    const tab = tabs[0];
    if (!tab || tab.id == null) {
      try {
        await this.chrome.windows.remove(win.id);
      } catch {
        /* ignore */
      }
      throw fail('RECORDER_TAB_FAILED', '无痕窗口已创建，但没有可录制的标签页');
    }
    const t = now();
    this.redactor.stats = {};
    this.redactor.count = 0;
    this.tabState.clear();
    this.reqMap.clear();
    this.pendingBodies.clear();
    this.actionSeq = 0;
    this.netSeq = 0;
    this.debugSeq = 0;
    this.pageSeq = 0;
    this.bodyBytesTotal = 0;
    const rec = {
      v: 1,
      id: uid('rec'),
      title: `录制 ${new Date(t).toLocaleString('zh-CN', { hour12: false })}`,
      titleAuto: true,
      status: 'recording',
      createdAt: t,
      startedAt: t,
      endedAt: null,
      windowId: win.id,
      initialTabId: tab.id,
      incognito: true,
      startUrl: startUrl || '',
      browser: { name: 'Chromium', version: (String(navigator.userAgent || '').match(/Chrome\/([\d.]+)/) || [])[1] || '' },
      userAgent: String(navigator.userAgent || ''),
      pages: [],
      actions: [],
      network: [],
      debug: [],
      redaction: { stats: {}, count: 0 },
      tabsTracked: [],
      warnings: [],
    };
    this.recording = rec;
    try {
      await this._armTab(tab.id, { windowId: win.id, url: 'about:blank', newTab: true });
      if (startUrl) await this.chrome.tabs.update(tab.id, { url: startUrl });
    } catch (e) {
      rec.warnings.push('初始标签页附加失败：' + String(e?.message || e).slice(0, 200));
    }
    await this._saveIndex(rec);
    await this._flushPersist();
    this._emitNow();
    return { ok: true, active: this.publicState().active, recordingId: rec.id, incognito: true, windowId: win.id, tabId: tab.id };
  }

  async _resumeTab(tabId) {
    let tab;
    try {
      tab = await this.chrome.tabs.get(tabId);
    } catch {
      return;
    }
    const st = this.tabState.get(tabId);
    if (!st) return;
    st.lastUrl = tab.url || st.lastUrl;
    st.title = tab.title || st.title;
    if (st.lastUrl && isRecordableUrl(st.lastUrl)) {
      await this._attachDebugger(tabId);
      await this._injectRecorder(tabId);
    }
  }

  async _injectRecorder(tabId) {
    try {
      await this.chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['lib/recorder-content.js'] });
      await this.chrome.tabs.sendMessage(tabId, { source: 'chord-recorder-cmd', type: 'arm', sessionId: this.recording?.id }).catch(() => {});
    } catch {
      /* chrome:// 等受限页面无法注入，导航到普通页面后清单会再次注入 */
    }
  }

  async _armTab(tabId, { windowId, url = '', title = '', newTab = false, openerTabId = null } = {}) {
    if (!this.recording || this.tabState.has(tabId)) return;
    const st = { tabId, windowId, lastUrl: url || '', title: this._sanitizeText(title, 200), attached: false, currentPageId: null, openerTabId: openerTabId ?? null };
    this.tabState.set(tabId, st);
    if (this.recording.actions.length < MAX_ACTIONS) {
      this._pushAction({ kind: newTab ? 'tab_created' : 'tab_adopted', at: now(), tabId, frameId: 0, url: this._safeUrl(url), openerTabId: openerTabId ?? undefined, windowId });
    }
    await this._attachDebugger(tabId);
    if (url && isRecordableUrl(url)) await this._injectRecorder(tabId);
  }

  async _attachDebugger(tabId) {
    const st = this.tabState.get(tabId);
    if (!st || st.attached) return;
    try {
      await this.chrome.debugger.attach({ tabId }, '1.3');
      st.attached = true;
    } catch (e) {
      const msg = String(e?.message || e);
      if (/Another debugger is already attached|already attached/i.test(msg)) {
        // 可能是本扩展在 Service Worker 重启后残留的附加；尝试继续发命令确认
        try {
          await this.chrome.debugger.sendCommand({ tabId }, 'Network.enable');
          st.attached = true;
        } catch {
          st.attached = false;
          this.recording?.warnings?.push(`标签页 ${tabId} 已被其他调试器占用，无法采集网络`);
          return;
        }
      } else {
        st.attached = false;
        this.recording?.warnings?.push(`标签页 ${tabId} 调试器附加失败：${msg.slice(0, 140)}`);
        return;
      }
    }
    const send = (method, params = {}) => this.chrome.debugger.sendCommand({ tabId }, method, params).catch(() => {});
    await send('Network.enable', { maxPostDataSize: 1024 * 1024, maxResourceBufferSize: 8 * 1024 * 1024, maxTotalBufferSize: 32 * 1024 * 1024 });
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    // 对 XHR / Fetch 的响应阶段做拦截：在页面消费完响应、发生跳转之前把响应体读走，
    // 解决「登录成功后立刻 location.href 跳转，Network.getResponseBody 已找不到资源」的竞态。
    await send('Fetch.enable', {
      patterns: [
        { urlPattern: '*', resourceType: 'XHR', requestStage: 'Response' },
        { urlPattern: '*', resourceType: 'Fetch', requestStage: 'Response' },
      ],
    });
  }

  async _waitPendingBodies(timeoutMs = 1800) {
    if (!this.pendingBodies.size) return;
    await Promise.race([Promise.allSettled([...this.pendingBodies]), new Promise((r) => setTimeout(r, timeoutMs))]);
  }

  async stop(params = {}) {
    await this.ready;
    const rec = this.recording;
    if (!rec || rec.status !== 'recording') return { stopped: false, active: null };
    const reason = String(params.reason || 'user');
    rec.status = 'stopping';
    await this._waitPendingBodies(1800);
    rec.endedAt = now();
    rec.stopReason = reason;
    rec.status = 'stopped';
    rec.redaction = { stats: { ...this.redactor.stats }, count: this.redactor.count };
    rec.tabsTracked = [...this.tabState.values()].map((t) => ({ tabId: t.tabId, windowId: t.windowId, lastUrl: this._safeUrl(t.lastUrl), title: this._sanitizeText(t.title, 200), currentPageId: t.currentPageId || null }));
    try {
      await this.vault.flush();
    } catch {
      /* ignore */
    }
    for (const tabId of this.tabState.keys()) {
      try {
        await this.chrome.tabs.sendMessage(tabId, { source: 'chord-recorder-cmd', type: 'disarm' });
      } catch {
        /* ignore */
      }
      try {
        await this.chrome.debugger.detach({ tabId });
      } catch {
        /* ignore */
      }
    }
    this.tabState.clear();
    this.reqMap.clear();
    this.pendingBodies.clear();
    this.recording = null;
    const summary = summarizeRecording(rec);
    rec.summary = summary;
    // 停止后立即物化结构化产物：network.har / actions.jsonl / pages.json / debug.jsonl / summary.json / report.md / manifest.json。
    // 后续导出、附加给 Agent、工作台解析都复用这份脱敏数据；授权导出只按范围还原，绝不改写这里。
    let preparedFiles = null;
    try {
      const assembled = assembleRecording(rec, { now: rec.endedAt });
      preparedFiles = assembled.files;
      rec.artifacts = [
        { path: 'manifest.json', bytes: new TextEncoder().encode(assembled.files['manifest.json']).length, mediaType: 'application/json' },
        ...assembled.manifest.files.map((f) => ({ path: f.path, bytes: f.bytes, mediaType: f.mediaType })),
      ];
      rec.artifactFormat = assembled.manifest.format;
    } catch (e) {
      rec.warnings.push('结构化产物整理失败：' + String(e?.message || e).slice(0, 160));
    }
    try {
      await this.chrome.storage.local.set({ [REC_PREFIX + rec.id]: rec, ...(preparedFiles ? { [FILES_PREFIX + rec.id]: preparedFiles } : {}) });
      await this._saveIndex(rec, summary);
      await this.chrome.storage.local.remove(ACTIVE_KEY);
    } catch {
      /* ignore */
    }
    if (params.closeWindow !== false && rec.windowId != null) {
      try {
        await this.chrome.windows.remove(rec.windowId);
      } catch {
        /* 窗口可能已被用户关闭 */
      }
    }
    this._emitNow();
    return { stopped: true, recordingId: rec.id, summary, active: null };
  }

  async _onWindowRemoved(windowId) {
    const rec = this.recording;
    if (!rec || rec.status !== 'recording' || rec.windowId !== windowId) return;
    // 用户手动关闭了录制窗口：自动收尾（窗口已不存在）
    await this.stop({ reason: 'window_closed', closeWindow: false });
  }

  /* ------------------------------------------------------------------ */
  /* 标签页与内容脚本                                                    */
  /* ------------------------------------------------------------------ */
  _isRecordedSender(sender) {
    const rec = this.recording;
    if (!rec || rec.status !== 'recording' || !sender?.tab) return false;
    const tabId = sender.tab.id;
    return this.tabState.has(tabId) || sender.tab.windowId === rec.windowId || sender.tab.incognito && tabId === rec.initialTabId;
  }

  _onRuntimeMessage(msg, sender, sendResponse) {
    if (!msg || msg.source !== 'chord-recorder') return undefined;
    if (msg.type === 'hello') {
      this.ready.then(async () => {
        try {
          if (!this._isRecordedSender(sender)) return sendResponse({ active: false });
          const tabId = sender.tab.id;
          if (!this.tabState.has(tabId)) {
            await this._armTab(tabId, { windowId: sender.tab.windowId, url: sender.tab.url || msg.href || '', title: sender.tab.title || '', newTab: true, openerTabId: sender.tab.openerTabId || null });
          }
          sendResponse({ active: true, sessionId: this.recording.id });
        } catch {
          sendResponse({ active: false });
        }
      });
      return true;
    }
    if (msg.type === 'event') {
      this.ready.then(() => {
        try {
          if (this._isRecordedSender(sender)) this._onContentEvent(sender, msg.event || {});
        } catch {
          /* ignore */
        }
      });
      return undefined;
    }
    if (msg.type === 'page') {
      this.ready.then(() => {
        try {
          if (this._isRecordedSender(sender)) this._onPageInfo(sender, msg.page || {});
        } catch {
          /* ignore */
        }
      });
      return undefined;
    }
    return undefined;
  }

  async _onTabCreated(tab) {
    await this.ready;
    const rec = this.recording;
    if (!rec || rec.status !== 'recording' || !tab || tab.id == null) return;
    const inWindow = tab.windowId === rec.windowId;
    const fromTracked = tab.openerTabId != null && this.tabState.has(tab.openerTabId);
    if (!inWindow && !fromTracked) return;
    if (this.tabState.has(tab.id)) return;
    await this._armTab(tab.id, { windowId: tab.windowId, url: tab.url || tab.pendingUrl || '', title: tab.title || '', newTab: true, openerTabId: tab.openerTabId || null });
    // 新标签页可能已经开始加载，稍后再尝试注入采集脚本
    setTimeout(() => {
      if (this.recording && this.tabState.has(tab.id)) this._injectRecorder(tab.id).catch(() => {});
    }, 500);
    await this._flushPersist();
  }

  async _onTabUpdated(tabId, changeInfo, tab) {
    await this.ready;
    const rec = this.recording;
    if (!rec || rec.status !== 'recording' || !tab) return;
    const st = this.tabState.get(tabId);
    if (!st) {
      if (tab.windowId === rec.windowId || tab.incognito && tabId === rec.initialTabId) {
        await this._armTab(tabId, { windowId: tab.windowId, url: tab.url || '', title: tab.title || '', newTab: true, openerTabId: tab.openerTabId || null });
      } else return;
    }
    const state = this.tabState.get(tabId);
    const url = changeInfo.url || tab.url || '';
    if (changeInfo.url && url && url !== state.lastUrl) {
      const from = state.lastUrl;
      state.lastUrl = url;
      this._recordNavigation(tabId, url, { fromUrl: from, title: tab.title || '', at: now() });
    }
    if (changeInfo.title || tab.title) {
      state.title = this._sanitizeText(changeInfo.title || tab.title || state.title, 200);
      const pg = rec.pages.find((p) => p.id === state.currentPageId);
      if (pg) pg.title = state.title;
    }
    if (changeInfo.status === 'complete') {
      const pg = rec.pages.find((p) => p.id === state.currentPageId);
      if (pg && !pg.loadedAt) pg.loadedAt = now();
      if (this.tabState.has(tabId) && isRecordableUrl(url)) this._injectRecorder(tabId).catch(() => {});
    }
    if (changeInfo.status || changeInfo.title || changeInfo.url) this._schedulePersist();
  }

  async _onTabRemoved(tabId) {
    await this.ready;
    const rec = this.recording;
    if (!rec || rec.status !== 'recording') return;
    const st = this.tabState.get(tabId);
    if (!st) return;
    this._pushAction({ kind: 'tab_closed', at: now(), tabId, frameId: 0, url: this._safeUrl(st.lastUrl), title: st.title });
    this.tabState.delete(tabId);
    const pg = rec.pages.find((p) => p.id === st.currentPageId);
    if (pg && !pg.endedAt) pg.endedAt = now();
    this._schedulePersist();
  }

  _safeUrl(raw) {
    try {
      return this.redactor.url(String(raw || ''));
    } catch {
      return '';
    }
  }

  /** 标题、标签页标题等自由文本：可能是带查询令牌的 URL，也可能是普通标题；一律先脱敏。 */
  _sanitizeText(raw, max = 300) {
    const s = String(raw ?? '');
    if (!s) return '';
    try {
      if (/^https?:\/\//i.test(s.trim())) return this._safeUrl(s.trim()).slice(0, max);
      return this.redactor.loose(s, 'title').text.slice(0, max);
    } catch {
      return '';
    }
  }

  _sanitizeDeep(value, max = 2000) {
    if (typeof value === 'string') return this.redactor.loose(value, 'page').text.slice(0, max);
    if (Array.isArray(value)) return value.map((v) => this._sanitizeDeep(v, max));
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = this._sanitizeDeep(v, max);
      return out;
    }
    return value;
  }

  _pushAction(action) {
    const rec = this.recording;
    if (!rec || rec.status !== 'recording') return null;
    if (rec.actions.length >= MAX_ACTIONS) return null;
    const at = Number(action.at) || now();
    const a = { ...action, seq: ++this.actionSeq, at, t: Math.max(0, at - rec.startedAt) };
    rec.actions.push(a);
    rec.redaction = { stats: { ...this.redactor.stats }, count: this.redactor.count };
    return a;
  }

  _recordNavigation(tabId, url, { fromUrl = '', title = '', at = now() } = {}) {
    const rec = this.recording;
    if (!rec || rec.status !== 'recording') return;
    const st = this.tabState.get(tabId);
    if (!st) return;
    const safeUrl = this._safeUrl(url);
    const safeTitle = this._sanitizeText(title);
    if (!safeUrl || safeUrl === this._safeUrl(fromUrl)) return;
    // 被浏览器内部重定向到 chrome://newtab 等页面不记入操作路径
    if (/^(chrome|chrome-extension|devtools|view-source):/i.test(url)) {
      st.lastUrl = url;
      return;
    }
    const prevPage = rec.pages.find((p) => p.id === st.currentPageId);
    if (prevPage && !prevPage.endedAt) prevPage.endedAt = at;
    const pg = { id: `page_${++this.pageSeq}`, tabId, url: safeUrl, title: safeTitle, startedAt: at, updatedAt: at, endedAt: null, loadedAt: null };
    rec.pages.push(pg);
    st.currentPageId = pg.id;
    st.lastUrl = url;
    if (safeTitle) st.title = safeTitle;
    this._pushAction({ kind: 'navigate', at, tabId, frameId: 0, url: safeUrl, fromUrl: this._safeUrl(fromUrl) || undefined, title: safeTitle });
    if (rec.titleAuto && isWebUrl(url)) {
      try {
        const host = new URL(url).hostname.replace(/^www\./, '');
        rec.title = safeTitle ? `${safeTitle} · ${host}` : host;
      } catch {
        /* ignore */
      }
    }
    this._schedulePersist();
    this._emitSoon();
  }

  _sanitizeTarget(target) {
    if (!target || typeof target !== 'object') return {};
    const out = { ...target };
    for (const k of ['name', 'text', 'ariaLabel', 'placeholder', 'title', 'label']) {
      if (typeof out[k] === 'string') out[k] = this.redactor.loose(out[k], 'target').text.slice(0, 200);
    }
    if (out.attrs && typeof out.attrs === 'object') {
      const attrs = { ...out.attrs };
      if (attrs.href) attrs.href = this._safeUrl(attrs.href);
      out.attrs = attrs;
    }
    if (out.formAction) out.formAction = this._safeUrl(out.formAction);
    if (out.formSelector) out.formSelector = String(out.formSelector).slice(0, 500);
    return out;
  }

  _onContentEvent(sender, ev) {
    const rec = this.recording;
    if (!rec || rec.status !== 'recording') return;
    const st = this.tabState.get(sender.tab?.id);
    const kind = String(ev.kind || '').slice(0, 32);
    if (!kind) return;
    let arrival = now();
    let at = Number(ev.at);
    if (!Number.isFinite(at) || at < rec.startedAt - 5000 || at > arrival + 5000) at = arrival;
    const base = {
      kind,
      at,
      tabId: sender.tab.id,
      frameId: Number.isInteger(sender.frameId) ? sender.frameId : 0,
      frameUrl: sender.frameId ? this._safeUrl(sender.url || '') : undefined,
      pageUrl: this._safeUrl(sender.tab.url || st?.lastUrl || ''),
      pageTitle: this._sanitizeText(sender.tab.title || st?.title || '', 160),
      pageRef: st?.currentPageId || undefined,
    };
    for (const k of ['point', 'rect', 'viewport', 'modifiers', 'button', 'buttons', 'clickCount', 'pointerType', 'inputType', 'key', 'code', 'repeat', 'checked', 'isTrusted', 'passive', 'scroll', 'valueLength', 'truncated', 'files']) {
      if (ev[k] !== undefined) base[k] = ev[k];
    }
    if (ev.target) base.target = this._sanitizeTarget(ev.target);
    if (ev.clicked) base.clicked = this._sanitizeTarget(ev.clicked);
    if (ev.text !== undefined) base.text = this.redactor.loose(String(ev.text).slice(0, 160), 'text').text;
    if (kind === 'input') {
      const raw = String(ev.value ?? '');
      const scope = SENSITIVE_SCOPES.includes(ev.sensitiveScope) ? ev.sensitiveScope : '';
      if (scope && raw) {
        base.value = this.redactor.protect(raw, scope, 'input:' + (ev.target?.selector || ev.target?.name || 'field'));
        base.redacted = true;
        base.sensitiveScope = scope;
        base.valueLength = raw.length;
      } else if (raw) {
        const loose = this.redactor.loose(raw.length > 20000 ? raw.slice(0, 20000) : raw, 'input');
        base.value = loose.text;
        base.redacted = loose.changed;
        if (loose.changed) base.sensitiveScope = 'tokens';
        if (raw.length > 20000) base.truncated = true;
      } else {
        base.value = '';
        base.cleared = true;
      }
    } else if (kind === 'change') {
      if (typeof ev.value === 'string') {
        const loose = this.redactor.loose(ev.value.slice(0, 2000), 'change');
        base.value = loose.text;
        if (loose.changed) base.redacted = true;
      } else if (ev.value !== undefined) base.value = ev.value;
      if (ev.selectedText) base.selectedText = ev.selectedText.map((s) => this.redactor.loose(String(s), 'text').text.slice(0, 100));
    }
    // 兼容兜底：即使页面脚本伪造事件，也对所有字符串字段做一遍令牌形态扫描
    // （普通文本不会被改动；JWT / Bearer / 私钥 / 常见 API Key 即使出现在非敏感字段也会被替换）
    if (base.value && typeof base.value === 'string' && !base.redacted) {
      const loose = this.redactor.loose(base.value, 'value');
      if (loose.changed) {
        base.value = loose.text;
        base.redacted = true;
      }
    }
    const saved = this._pushAction(base);
    if (saved) {
      this._schedulePersist();
      this._emitSoon();
    }
  }

  _onPageInfo(sender, page) {
    const rec = this.recording;
    if (!rec || rec.status !== 'recording' || !page) return;
    const tabId = sender.tab?.id;
    let st = this.tabState.get(tabId);
    if (!st) return;
    const url = String(page.url || sender.url || sender.tab.url || '');
    if (!url) return;
    if (url !== st.lastUrl) {
      this._recordNavigation(tabId, url, { fromUrl: st.lastUrl, title: page.title || '', at: Number(page.at) || now() });
      st = this.tabState.get(tabId);
    }
    const at = now();
    const safeUrl = this._safeUrl(url);
    let pg = rec.pages.find((p) => p.id === st.currentPageId);
    if (!pg) {
      pg = { id: `page_${++this.pageSeq}`, tabId, url: safeUrl, title: '', startedAt: at, updatedAt: at, endedAt: null };
      rec.pages.push(pg);
      st.currentPageId = pg.id;
    }
    if (!page.isTop && page.isTop !== undefined) {
      pg.frames = Array.isArray(pg.frames) ? pg.frames : [];
      if (pg.frames.length < 40) {
        pg.frames.push({ frameUrl: safeUrl, title: this._sanitizeText(page.title || '', 160), viewport: page.viewport || null });
      }
      this._schedulePersist();
      return;
    }
    pg.updatedAt = at;
    pg.lastSeenAt = at;
    if (page.title) {
      pg.title = this._sanitizeText(page.title, 300);
      st.title = pg.title;
    }
    pg.url = safeUrl;
    pg.referrer = this._safeUrl(page.referrer || '');
    pg.lang = String(page.lang || '').slice(0, 32);
    pg.charset = String(page.charset || '').slice(0, 32);
    pg.readyState = String(page.readyState || '').slice(0, 24);
    pg.viewport = page.viewport || null;
    pg.meta = this._sanitizeDeep(page.meta || {}, 400);
    pg.dom = page.dom ? this._sanitizeDeep(page.dom, 1600) : pg.dom || null;
    pg.bodyTextExcerpt = this.redactor.loose(String(page.bodyTextExcerpt || '').slice(0, 1200), 'page').text;
    if (rec.titleAuto && pg.title && isWebUrl(url)) {
      try {
        rec.title = `${pg.title} · ${new URL(url).hostname.replace(/^www\./, '')}`;
      } catch {
        rec.title = pg.title;
      }
    }
    this._schedulePersist();
    this._emitSoon();
  }

  /* ------------------------------------------------------------------ */
  /* CDP 事件分发                                                        */
  /* ------------------------------------------------------------------ */
  _onDebuggerEvent(source, method, params) {
    if (!source || source.tabId == null) return;
    this.ready.then(() => {
      try {
        const rec = this.recording;
        if (!rec || rec.status !== 'recording' || !this.tabState.has(source.tabId)) return;
        if (String(method).startsWith('Network.')) this._onNetworkEvent(source.tabId, method, params || {});
        else this._onOtherDebugEvent(source.tabId, method, params || {});
      } catch {
        /* 录制不能因单条事件异常而中断 */
      }
    });
  }

  _onDebuggerDetach(source, reason) {
    if (!source || source.tabId == null) return;
    const st = this.tabState.get(source.tabId);
    if (st) st.attached = false;
    if (this.recording && this.recording.status === 'recording' && reason && reason !== 'target_closed') {
      this.recording.warnings?.push(`标签页 ${source.tabId} 调试会话结束：${reason}`);
      this._schedulePersist();
    }
  }

  _recordDebug(kind, fields = {}, tabId = null) {
    const rec = this.recording;
    if (!rec || rec.status !== 'recording') return;
    if (rec.debug.length >= MAX_DEBUG_EVENTS) return;
    const at = Number(fields.at) || now();
    const item = { seq: ++this.debugSeq, kind, at, t: Math.max(0, at - rec.startedAt), tabId, ...fields };
    delete item.at;
    item.at = at;
    rec.debug.push(item);
  }

  _formatRemote(arg) {
    if (!arg || typeof arg !== 'object') return String(arg ?? '');
    if (arg.type === 'string') return String(arg.value ?? '');
    if ('value' in arg) return typeof arg.value === 'object' ? JSON.stringify(arg.value) : String(arg.value);
    if (arg.unserializableValue) return String(arg.unserializableValue);
    if (arg.preview && Array.isArray(arg.preview.properties)) {
      const props = arg.preview.properties.slice(0, 30).map((p) => `${p.name}: ${p.value ?? p.type}`).join(', ');
      return `${arg.description || arg.className || arg.type}{${props}}`;
    }
    return String(arg.description || arg.className || arg.type || '');
  }

  _sanitizeStack(stack) {
    if (!stack || !Array.isArray(stack.callFrames)) return undefined;
    return stack.callFrames.slice(0, 16).map((f) => ({
      functionName: String(f.functionName || '').slice(0, 120),
      url: this._safeUrl(f.url || ''),
      lineNumber: f.lineNumber,
      columnNumber: f.columnNumber,
    }));
  }

  _onOtherDebugEvent(tabId, method, p) {
    if (method === 'Fetch.requestPaused') {
      this._onFetchRequestPaused(tabId, p);
      return;
    }
    if (method === 'Runtime.consoleAPICalled') {
      const rawText = (p.args || []).map((a) => this._formatRemote(a)).join(' ');
      const text = this.redactor.loose(rawText.slice(0, 8000), 'console').text;
      this._recordDebug('console', { level: p.type || 'log', text, argsCount: (p.args || []).length, stack: this._sanitizeStack(p.stackTrace) }, tabId);
    } else if (method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails || {};
      const ex = d.exception || {};
      const raw = ex.description || (ex.value !== undefined ? String(ex.value) : '') || d.text || 'Uncaught exception';
      this._recordDebug('exception', { level: 'error', text: this.redactor.loose(String(raw).slice(0, 8000), 'exception').text, url: this._safeUrl(d.url || ''), lineNumber: d.lineNumber, columnNumber: d.columnNumber, stack: this._sanitizeStack(d.stackTrace) }, tabId);
    } else if (method === 'Log.entryAdded') {
      const e = p.entry || {};
      this._recordDebug('log', { level: e.level || 'info', source: e.source || 'other', text: this.redactor.loose(String(e.text || '').slice(0, 8000), 'log').text, url: this._safeUrl(e.url || ''), lineNumber: e.lineNumber, stack: this._sanitizeStack(e.stackTrace) }, tabId);
    } else if (method === 'Page.frameNavigated') {
      const f = p.frame || {};
      if (!f.parentId) {
        this._recordDebug('frame_navigated', { url: this._safeUrl(f.url || ''), title: this._sanitizeText(f.name || '', 160) }, tabId);
      }
    } else if (method === 'Page.loadEventFired') {
      this._recordDebug('page_load', { at: Math.round((Number(p.timestamp) || Date.now() / 1000) * 1000) }, tabId);
    } else if (method === 'Page.domContentEventFired') {
      this._recordDebug('dom_content_loaded', { at: Math.round((Number(p.timestamp) || Date.now() / 1000) * 1000) }, tabId);
    } else if (method === 'Network.webSocketCreated') {
      this._recordDebug('websocket_created', { requestId: p.requestId, url: this._safeUrl(p.url || ''), initiator: p.initiator ? { type: p.initiator.type, url: this._safeUrl(p.initiator.url || '') } : undefined }, tabId);
    } else if (method === 'Network.webSocketWillSendHandshakeRequest') {
      const r = p.request || {};
      this._recordDebug('websocket_handshake_request', { requestId: p.requestId, method: r.method, url: this._safeUrl(r.url || ''), headers: this.redactor.headers(r.headers || {}) }, tabId);
    } else if (method === 'Network.webSocketHandshakeResponseReceived') {
      const r = p.response || {};
      this._recordDebug('websocket_handshake_response', { requestId: p.requestId, status: r.status, statusText: r.statusText || '', headers: this.redactor.headers(r.headers || {}, { response: true }) }, tabId);
    } else if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
      const r = p.response || {};
      const payload = String(r.payloadData ?? '');
      this._recordDebug(method === 'Network.webSocketFrameSent' ? 'websocket_frame_sent' : 'websocket_frame_received', { requestId: p.requestId, opcode: r.opcode, payload: this.redactor.loose(payload.slice(0, 20000), 'ws').text, truncated: payload.length > 20000 }, tabId);
    } else if (method === 'Network.webSocketClosed') {
      this._recordDebug('websocket_closed', { requestId: p.requestId }, tabId);
    }
  }

  /* ------------------------------------------------------------------ */
  /* 网络采集                                                            */
  /* ------------------------------------------------------------------ */
  _onNetworkEvent(tabId, method, p) {
    const key = tabId + '\0' + p.requestId;
    if (method === 'Network.requestWillBeSent') return this._onRequestWillBeSent(tabId, key, p);
    if (method === 'Network.requestWillBeSentExtraInfo') return this._onRequestExtra(tabId, key, p);
    const entry = this.reqMap.get(key);
    if (method === 'Network.responseReceived') return this._onResponseReceived(entry, p);
    if (method === 'Network.responseReceivedExtraInfo') return this._onResponseExtra(entry, p);
    if (method === 'Network.loadingFinished') return this._onLoadingFinished(tabId, key, entry, p);
    if (method === 'Network.loadingFailed') return this._onLoadingFailed(entry, p);
    if (method === 'Network.requestServedFromCache' && entry) entry.fromDiskCache = true;
  }

  _inferMimeFromHeaders(headers, fallback = '') {
    const lc = {};
    for (const [k, v] of Object.entries(headers || {})) lc[String(k).toLowerCase()] = String(v);
    return String(lc['content-type'] || fallback || '').split(';')[0].trim();
  }

  _sanitizeInitiator(init) {
    if (!init || typeof init !== 'object') return undefined;
    const out = { type: init.type || '' };
    if (init.url) out.url = this._safeUrl(init.url);
    if (init.lineNumber !== undefined) out.lineNumber = init.lineNumber;
    if (init.columnNumber !== undefined) out.columnNumber = init.columnNumber;
    if (init.stack && Array.isArray(init.stack.callFrames)) {
      out.stack = init.stack.callFrames.slice(0, 12).map((f) => ({ functionName: String(f.functionName || '').slice(0, 120), url: this._safeUrl(f.url || ''), lineNumber: f.lineNumber, columnNumber: f.columnNumber }));
    }
    if (init.requestId) out.requestId = init.requestId;
    return out;
  }

  _newCaptureEntry(tabId, requestId, p, st) {
    const req = p.request || {};
    const rawUrl = String(req.url || '');
    const headers = this.redactor.headers(req.headers || {});
    const contentType = this._inferMimeFromHeaders(req.headers || {});
    let postData;
    if (typeof req.postData === 'string' && req.postData.length) {
      const raw = req.postData.length > 1024 * 1024 ? req.postData.slice(0, 1024 * 1024) : req.postData;
      const red = this.redactor.body(raw, contentType);
      postData = { mimeType: contentType || 'application/octet-stream', text: red.text, format: red.format };
      if (req.postData.length > 1024 * 1024) postData.truncated = true;
    }
    const entry = {
      id: 'n' + ++this.netSeq,
      requestId,
      tabId,
      frameId: p.frameId || 0,
      loaderId: p.loaderId || '',
      type: p.type || 'Other',
      pageRef: st?.currentPageId || null,
      startedAt: Math.round((Number(p.wallTime) || Date.now() / 1000) * 1000),
      _monoStart: Number(p.timestamp) || null,
      finishedAt: 0,
      timeMs: 0,
      request: { method: String(req.method || 'GET').toUpperCase(), url: this._safeUrl(rawUrl) || rawUrl, headers, httpVersion: 'HTTP/1.1', postData },
      response: { status: 0, statusText: '', httpVersion: '', headers: {}, mimeType: '', remoteIPAddress: '', remotePort: 0, encodedDataLength: 0, bodyText: undefined, bodyEncoding: undefined, bodySize: 0, bodyTruncated: false },
      timings: { blocked: -1, dns: -1, connect: -1, send: 0, wait: 0, receive: 0 },
      cache: {},
      serverIPAddress: '',
      connection: p.connection ? String(p.connection) : '',
      initiator: this._sanitizeInitiator(p.initiator),
      fromDiskCache: false,
      fromServiceWorker: false,
      errorText: '',
    };
    entry._hasPostData = !!req.hasPostData && !postData;
    if (entry._hasPostData) {
      // 某些版本 CDP 只在 requestWillBeSent 里给 hasPostData，需要额外拉取
      const tab = tabId;
      this.pendingBodies.add(
        this.chrome.debugger.sendCommand({ tab }, 'Network.getRequestPostData', { requestId }).then((res) => {
          if (!res || typeof res.postData !== 'string') return;
          const mime = this._inferMimeFromHeaders(req.headers || {});
          const raw = res.postData.slice(0, 1024 * 1024);
          entry.request.postData = { mimeType: mime || 'application/octet-stream', text: this.redactor.body(raw, mime).text };
          this._updateRedaction();
          this._schedulePersist();
        }).catch(() => {}),
      );
    }
    return entry;
  }

  _applyResponseHeaders(entry, headersRaw, { fromExtra = false } = {}) {
    if (!entry || !headersRaw) return;
    const clean = {};
    for (const [k, v] of Object.entries(headersRaw)) {
      if (String(k).startsWith(':')) continue;
      if (v === undefined || v === null) continue;
      clean[k] = String(v);
    }
    const red = this.redactor.headers(clean, { response: true });
    if (fromExtra) entry.response.headers = { ...entry.response.headers, ...red };
    else entry.response.headers = { ...red, ...entry.response.headers };
    this._updateRedaction();
  }

  _onRequestWillBeSent(tabId, key, p) {
    const st = this.tabState.get(tabId);
    const prev = this.reqMap.get(key);
    if (p.redirectResponse && prev) {
      const rr = p.redirectResponse;
      prev.response.status = Number(rr.status) || prev.response.status;
      prev.response.statusText = rr.statusText || prev.response.statusText;
      prev.response.httpVersion = rr.protocol || prev.response.httpVersion || 'HTTP/1.1';
      prev.response.mimeType = rr.mimeType || prev.response.mimeType || '';
      prev.response.remoteIPAddress = rr.remoteIPAddress || prev.response.remoteIPAddress || '';
      prev.response.remotePort = rr.remotePort || prev.response.remotePort || 0;
      this._applyResponseHeaders(prev, rr.headers || {});
      prev.redirect = true;
      prev.finishedAt = prev.finishedAt || now();
      if (prev._monoStart != null && Number.isFinite(Number(p.timestamp))) prev.timeMs = Math.max(0, Math.round((Number(p.timestamp) - prev._monoStart) * 1000));
    }
    const entry = this._newCaptureEntry(tabId, p.requestId, p, st);
    this.recording.network.push(entry);
    this.reqMap.set(key, entry);
    this._updateRedaction();
    this._schedulePersist();
  }

  _onRequestExtra(tabId, key, p) {
    const entry = this.reqMap.get(key);
    if (!entry) return;
    const headers = {};
    for (const [k, v] of Object.entries(p.headers || {})) {
      if (String(k).startsWith(':')) continue;
      headers[k] = v;
    }
    const red = this.redactor.headers(headers, { response: false });
    entry.request.headers = { ...red, ...entry.request.headers };
    // 额外信息里的 Cookie 已由 redact 处理；关联 Cookie 只保留名称，不落值
    if (Array.isArray(p.associatedCookies) && p.associatedCookies.length) {
      entry.request.cookieNames = p.associatedCookies.map((c) => c.cookie?.name || c.name).filter(Boolean).slice(0, 100);
    }
    this._updateRedaction();
    this._schedulePersist();
  }

  _timingsFromCdp(timing) {
    const t = timing || {};
    const dns = t.dnsStart >= 0 && t.dnsEnd >= 0 ? Math.max(0, t.dnsEnd - t.dnsStart) : -1;
    const connect = t.connectStart >= 0 && t.connectEnd >= 0 ? Math.max(0, t.connectEnd - t.connectStart) : -1;
    const ssl = t.sslStart >= 0 && t.sslEnd >= 0 ? Math.max(0, t.sslEnd - t.sslStart) : undefined;
    const send = t.sendStart >= 0 && t.sendEnd >= 0 ? Math.max(0, t.sendEnd - t.sendStart) : 0;
    const wait = t.receiveHeadersEnd >= 0 && t.sendEnd >= 0 ? Math.max(0, t.receiveHeadersEnd - t.sendEnd) : -1;
    const blocked = t.dnsStart >= 0 ? Math.max(0, t.dnsStart) : -1;
    const out = { blocked, dns, connect, send, wait: wait >= 0 ? wait : 0, receive: 0 };
    if (ssl !== undefined) out.ssl = ssl;
    return out;
  }

  _onResponseReceived(entry, p) {
    if (!entry) return;
    const r = p.response || {};
    entry.type = p.type || entry.type;
    entry.response.status = Number(r.status) || 0;
    entry.response.statusText = r.statusText || '';
    entry.response.httpVersion = r.protocol || 'HTTP/1.1';
    entry.response.mimeType = r.mimeType || '';
    entry.response.remoteIPAddress = r.remoteIPAddress || '';
    entry.response.remotePort = r.remotePort || 0;
    entry.response.encodedDataLength = Number(r.encodedDataLength) || 0;
    entry.serverIPAddress = r.remoteIPAddress || '';
    entry.fromDiskCache = !!r.fromDiskCache;
    entry.fromServiceWorker = !!r.fromServiceWorker;
    entry._hasExtraResponseInfo = !!p.hasExtraInfo;
    this._applyResponseHeaders(entry, r.headers || {});
    if (r.timing) {
      const t = this._timingsFromCdp(r.timing);
      entry.timings = { ...entry.timings, ...t, _cdpRequestTime: r.timing.requestTime };
    }
    if (r.securityDetails) entry._security = { protocol: r.securityDetails.protocol || '', keyExchange: r.securityDetails.keyExchange || '', cipher: r.securityDetails.cipher || '', subjectName: r.securityDetails.subjectName || '', issuer: r.securityDetails.issuer || '' };
    this._updateRedaction();
    this._schedulePersist();
  }

  _onResponseExtra(entry, p) {
    if (!entry) return;
    if (p.statusCode) entry.response.status = Number(p.statusCode) || entry.response.status;
    this._applyResponseHeaders(entry, p.headers || {}, { fromExtra: true });
    // responseReceivedExtraInfo 的 headersText 可能包含明文 set-cookie，这里不存储原文，避免绕过脱敏
    if (p.blockedCookies?.length) entry._blockedCookies = p.blockedCookies.length;
    this._schedulePersist();
  }

  _computeFinish(entry, timestampWall) {
    if (!entry.finishedAt) entry.finishedAt = timestampWall || now();
    if (entry._monoStart != null && Number.isFinite(Number(timestampWall)) && timestampWall < 1e11) {
      // 调用方传的是 CDP 单调时钟秒
    }
    const elapsed = entry.finishedAt - entry.startedAt;
    if (!entry.timeMs) entry.timeMs = Math.max(0, Math.round(elapsed));
    const fixed = Math.max(0, Number(entry.timings.blocked) || 0) + Math.max(0, Number(entry.timings.dns) || 0) + Math.max(0, Number(entry.timings.connect) || 0) + Math.max(0, Number(entry.timings.send) || 0) + Math.max(0, Number(entry.timings.wait) || 0);
    entry.timings.receive = Math.max(0, Math.round(entry.timeMs - fixed));
  }

  /** 统一处理 CDP 返回的响应体（Network / Fetch 两个来源）：大小限制、解码、脱敏后落盘。 */
  _applyResponseBody(entry, res) {
    if (!entry || !res || typeof res.body !== 'string') return false;
    if (entry.response.bodyText !== undefined) return false;
    const mime = entry.response.mimeType || '';
    let body = res.body;
    const base64 = !!res.base64Encoded;
    const textLike = /json|text|xml|javascript|ecmascript|html|x-www-form-urlencoded|graphql|yaml|csv|ndjson/i.test(mime);
    let rawText = body;
    let bytesLen = body.length;
    if (base64) {
      if (textLike) {
        try {
          const bin = atob(body);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          bytesLen = bytes.length;
          rawText = new TextDecoder('utf-8').decode(bytes);
        } catch {
          rawText = body;
        }
      } else {
        bytesLen = Math.max(0, Math.floor((body.length * 3) / 4) - (body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0));
      }
    } else {
      try {
        bytesLen = new TextEncoder().encode(body).length;
      } catch {
        bytesLen = body.length;
      }
    }
    if (this.bodyBytesTotal >= this.totalBodyLimit) {
      entry.response.bodyError = 'total body capture limit reached';
      return false;
    }
    entry.response.bodyError = undefined;
    entry.response.bodySize = bytesLen;
    if (bytesLen > this.bodyLimit) {
      entry.response.bodyTruncated = true;
      if (base64 && !textLike) {
        body = body.slice(0, Math.floor((this.bodyLimit * 4) / 3));
      } else {
        rawText = rawText.slice(0, this.bodyLimit);
        body = rawText;
      }
      this.bodyBytesTotal += this.bodyLimit;
    } else {
      this.bodyBytesTotal += bytesLen;
    }
    if (base64 && !textLike) {
      entry.response.bodyText = body;
      entry.response.bodyEncoding = 'base64';
    } else {
      const red = this.redactor.body(rawText, mime);
      entry.response.bodyText = red.text;
      entry.response.bodyFormat = red.format;
      if (red.changed) entry.response.bodyRedacted = true;
    }
    return true;
  }

  /**
   * Fetch 响应阶段拦截：对 XHR / Fetch 在页面拿到响应前读取响应体，随后立即放行。
   * 这是登录成功后马上跳转时仍能完整记录响应体的关键。
   */
  _onFetchRequestPaused(tabId, p) {
    const requestId = p.requestId;
    const networkId = p.networkId || requestId;
    let entry = this.reqMap.get(tabId + '\0' + requestId) || this.reqMap.get(tabId + '\0' + networkId);
    if (!entry && this.recording) {
      entry = [...this.recording.network].reverse().find((n) => n.tabId === tabId && (n.requestId === requestId || n.requestId === networkId));
    }
    // 响应阶段必须用 continueResponse 放行；continueRequest 在部分版本里只放行头部、不结束响应体加载。
    const continueRequest = () =>
      this.chrome.debugger
        .sendCommand({ tabId }, 'Fetch.continueResponse', { requestId })
        .catch(() => this.chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', { requestId }))
        .catch(() => {});
    if (!entry || p.responseErrorReason || p.responseStatusCode === undefined || entry._bodyFromFetch || entry._fetchBodyPending || entry.response.bodyText !== undefined) {
      continueRequest();
      return;
    }
    // Fetch 的响应阶段事件可能早于 Network.responseReceived：先从拦截事件里拿状态和 Content-Type，
    // 这样才知道该把响应体按 JSON / 文本解码并脱敏，而不是当成未知二进制 base64 保存。
    if (!entry.response.status && p.responseStatusCode) entry.response.status = Number(p.responseStatusCode) || 0;
    if (!entry.response.mimeType && Array.isArray(p.responseHeaders)) {
      const ct = p.responseHeaders.find((h) => String(h.name || '').toLowerCase() === 'content-type');
      if (ct?.value) entry.response.mimeType = String(ct.value);
    }
    entry._fetchBodyPending = true;
    const bodyTask = Promise.race([
      this.chrome.debugger.sendCommand({ tabId }, 'Fetch.getResponseBody', { requestId }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Fetch.getResponseBody timeout')), 1500)),
    ])
      .then((res) => {
        if (res && typeof res.body === 'string') {
          if (this._applyResponseBody(entry, res)) entry._bodyFromFetch = true;
          else entry._fetchBodyFailed = true;
        } else {
          entry._fetchBodyFailed = true;
          entry._fetchBodyError = 'empty Fetch.getResponseBody result';
        }
      })
      .catch((e) => {
        entry._fetchBodyFailed = true;
        entry._fetchBodyError = String(e?.message || e).slice(0, 160);
      });
    const task = bodyTask
      .finally(() => {
        entry._fetchBodyPending = false;
        if (!entry.finishedAt) {
          entry.finishedAt = now();
          entry.timeMs = Math.max(0, entry.finishedAt - entry.startedAt);
          this._computeFinish(entry, entry.finishedAt);
        }
        return continueRequest();
      })
      .finally(() => {
        this.pendingBodies.delete(task);
        this._updateRedaction();
        this._schedulePersist();
      });
    this.pendingBodies.add(task);
  }

  _onLoadingFinished(tabId, key, entry, p) {
    if (!entry) return;
    const wall = now();
    entry.finishedAt = wall;
    if (entry._monoStart != null && Number.isFinite(Number(p.timestamp))) entry.timeMs = Math.max(0, Math.round((Number(p.timestamp) - entry._monoStart) * 1000));
    if (p.encodedDataLength != null) entry.response.encodedDataLength = Number(p.encodedDataLength) || entry.response.encodedDataLength;
    this._computeFinish(entry, wall);
    if (entry._bodyFromFetch || entry._fetchBodyPending || entry.response.bodyText !== undefined) {
      this._schedulePersist();
      return;
    }
    const requestId = p.requestId;
    const mime = entry.response.mimeType || '';
    const decodedLength = Number(p.encodedDataLength) || 0;
    if (this.bodyBytesTotal >= this.totalBodyLimit) {
      entry.response.bodyError = 'total body capture limit reached';
      this._schedulePersist();
      return;
    }
    if (decodedLength > this.bodyLimit * 8 && !/json|text|xml|javascript|form/i.test(mime)) {
      entry.response.bodyError = 'binary body skipped (too large)';
      this._schedulePersist();
      return;
    }
    // 文档、脚本、样式等非 XHR/Fetch 资源仍走 Network.getResponseBody
    const task = this.chrome.debugger
      .sendCommand({ tabId }, 'Network.getResponseBody', { requestId })
      .then((res) => {
        if (!res || typeof res.body !== 'string') {
          entry.response.bodyError = 'empty response body';
          return;
        }
        this._applyResponseBody(entry, res);
      })
      .catch((e) => {
        entry.response.bodyError = String(e?.message || e || 'getResponseBody failed').slice(0, 180);
      });
    this.pendingBodies.add(task);
    task.finally(() => {
      this.pendingBodies.delete(task);
      this._updateRedaction();
      this._schedulePersist();
    });
  }

  _onLoadingFailed(entry, p) {
    if (!entry) return;
    entry.finishedAt = now();
    if (entry._monoStart != null && Number.isFinite(Number(p.timestamp))) entry.timeMs = Math.max(0, Math.round((Number(p.timestamp) - entry._monoStart) * 1000));
    this._computeFinish(entry, entry.finishedAt);
    entry.errorText = String(p.errorText || p.blockedReason || 'request failed').slice(0, 240);
    entry.failed = true;
    if (p.blockedReason) entry.blockedReason = String(p.blockedReason).slice(0, 80);
    if (p.corsErrorStatus) entry.corsError = String(p.corsErrorStatus.corsError || p.corsErrorStatus).slice(0, 120);
    this._recordDebug('network_failed', { requestId: entry.requestId, url: entry.request.url, errorText: entry.errorText, blockedReason: entry.blockedReason, at: entry.finishedAt }, entry.tabId);
    this._schedulePersist();
  }

  _updateRedaction() {
    if (this.recording) this.recording.redaction = { stats: { ...this.redactor.stats }, count: this.redactor.count };
  }

  /* ------------------------------------------------------------------ */
  /* 查询 / 删除 / 导出                                                  */
  /* ------------------------------------------------------------------ */
  async list() {
    await this.ready;
    return { recordings: this.index.map((x) => ({ ...x })), active: this.publicState().active };
  }

  async get(params = {}) {
    await this.ready;
    const id = String(params.id || '');
    let rec = this.recording && this.recording.id === id ? this.recording : await this._readRecording(id);
    if (!rec) throw fail('RECORDING_NOT_FOUND', '录制不存在或已被删除');
    rec = clone(rec);
    const summary = summarizeRecording(rec);
    if (params.full) return { recording: rec, summary, artifacts: rec.artifacts || [] };
    return { recording: { id: rec.id, title: rec.title, status: rec.status, startedAt: rec.startedAt, endedAt: rec.endedAt, incognito: true, actions: rec.actions || [], pages: rec.pages || [], debug: rec.debug || [], network: rec.network || [], redaction: rec.redaction || {}, warnings: rec.warnings || [], summary }, summary };
  }

  async remove(params = {}) {
    await this.ready;
    const id = String(params.id || '');
    if (!id) throw fail('RECORDING_ARGUMENT_INVALID', '缺少录制 ID');
    if (this.recording && this.recording.id === id && this.recording.status === 'recording') throw fail('RECORDING_ACTIVE', '录制进行中，不能删除');
    this.index = this.index.filter((x) => x.id !== id);
    try {
      await this.chrome.storage.local.remove([REC_PREFIX + id, FILES_PREFIX + id]);
      await this.chrome.storage.local.set({ [INDEX_KEY]: this.index });
    } catch {
      /* ignore */
    }
    this._emitNow();
    return { removed: id, recordings: this.index.map((x) => ({ ...x })) };
  }

  async _logAudit(entry) {
    this.audit.push({ at: now(), ...entry });
    if (this.audit.length > 120) this.audit = this.audit.slice(-120);
    try {
      await this.chrome.storage.local.set({ [AUDIT_KEY]: this.audit });
    } catch {
      /* ignore */
    }
  }

  async authorizeExport(params = {}) {
    await this.ready;
    const id = String(params.id || '');
    const rec = this.recording && this.recording.id === id ? this.recording : await this._readRecording(id);
    if (!rec) throw fail('RECORDING_NOT_FOUND', '录制不存在或已被删除');
    if (rec.status === 'recording') throw fail('RECORDING_ACTIVE', '请先停止录制再导出');
    const includeSecrets = !!params.includeSecrets;
    if (!includeSecrets) return { grantToken: null, scopes: [], expiresAt: 0, includeSecrets: false };
    if (!this.vault.available) throw fail('VAULT_UNAVAILABLE', '会话凭证库不可用，无法授权还原原始凭证');
    const scopes = [...new Set((Array.isArray(params.scopes) ? params.scopes : []).filter((s) => SENSITIVE_SCOPES.includes(s)))];
    if (!scopes.length) throw fail('EXPORT_SCOPE_REQUIRED', '请至少选择一类要授权还原的敏感凭证');
    if (String(params.confirmText || '').trim() !== '授权导出') throw fail('EXPORT_CONFIRM_REQUIRED', '请在确认框中输入「授权导出」以确认本次包含原始凭证的导出');
    const token = uid('grant');
    const grant = { token, id, scopes, includeSecrets: true, issuedAt: now(), expiresAt: now() + GRANT_TTL_MS, used: false };
    this.grants.set(token, grant);
    await this._logAudit({ action: 'grant_issued', recordingId: id, scopes, grantId: token, expiresAt: grant.expiresAt });
    return { grantToken: token, scopes, expiresAt: grant.expiresAt, includeSecrets: true };
  }

  async export(params = {}) {
    await this.ready;
    const id = String(params.id || '');
    const rec = this.recording && this.recording.id === id ? this.recording : await this._readRecording(id);
    if (!rec) throw fail('RECORDING_NOT_FOUND', '录制不存在或已被删除');
    if (rec.status === 'recording') throw fail('RECORDING_ACTIVE', '请先停止录制再导出');
    const format = ['zip', 'har', 'json', 'report', 'actions', 'debug'].includes(params.format) ? params.format : 'zip';
    const includeSecrets = !!params.includeSecrets;
    let scopes = [];
    let grantId = null;
    if (includeSecrets) {
      if (!this.vault.available) throw fail('VAULT_UNAVAILABLE', '会话凭证库不可用，无法还原原始凭证');
      const grant = this.grants.get(String(params.grantToken || ''));
      if (!grant) throw fail('EXPORT_GRANT_REQUIRED', '包含原始凭证的导出需要先获得一次性授权');
      if (grant.id !== id) throw fail('EXPORT_GRANT_MISMATCH', '授权与当前录制不匹配');
      if (grant.used) throw fail('EXPORT_GRANT_USED', '该导出授权已使用，请重新授权');
      if (now() > grant.expiresAt) throw fail('EXPORT_GRANT_EXPIRED', '导出授权已过期，请重新授权');
      const requested = [...new Set((Array.isArray(params.scopes) ? params.scopes : []).filter((s) => SENSITIVE_SCOPES.includes(s)))];
      if (requested.length && (requested.length !== grant.scopes.length || requested.some((s) => !grant.scopes.includes(s)))) throw fail('EXPORT_SCOPE_MISMATCH', '导出范围与授权范围不一致');
      grant.used = true;
      grant.usedAt = now();
      scopes = [...grant.scopes];
      grantId = grant.token;
    }
    const assembled = assembleRecording(rec, { vault: includeSecrets ? this.vault : null, scopes, now: now() });
    let filename = bundleFileName(rec, format, includeSecrets);
    let result;
    if (format === 'zip') {
      const bytes = bundleZip(assembled.files);
      result = { filename, mime: 'application/zip', base64: bytesToB64(bytes), bytes: bytes.length };
    } else if (format === 'har') {
      result = { filename, mime: 'application/json', text: assembled.files['network.har'] };
    } else if (format === 'report') {
      result = { filename, mime: 'text/markdown;charset=utf-8', text: assembled.files['report.md'] };
    } else if (format === 'actions') {
      result = { filename: filename.replace(/\.zip$/, '') + '.actions.jsonl', mime: 'application/x-ndjson', text: assembled.files['actions.jsonl'] };
    } else if (format === 'debug') {
      result = { filename: filename.replace(/\.zip$/, '') + '.debug.jsonl', mime: 'application/x-ndjson', text: assembled.files['debug.jsonl'] };
    } else {
      const combined = {
        manifest: assembled.manifest,
        summary: assembled.summary,
        actions: assembled.files['actions.jsonl'].split('\n').filter(Boolean).map((l) => JSON.parse(l)),
        pages: JSON.parse(assembled.files['pages.json']),
        har: assembled.har,
        debug: assembled.files['debug.jsonl'].split('\n').filter(Boolean).map((l) => JSON.parse(l)),
      };
      result = { filename, mime: 'application/json', text: JSON.stringify(combined, null, 2) };
    }
    await this._logAudit({ action: 'export', recordingId: id, format, mode: includeSecrets ? 'authorized-with-secrets' : 'sanitized', scopes, grantId, filename, bytes: result.bytes || (result.text ? new TextEncoder().encode(result.text).length : 0) });
    return { ...result, mode: includeSecrets ? 'authorized-with-secrets' : 'sanitized', scopes, manifest: assembled.manifest };
  }

  async auditLog() {
    await this.ready;
    return { audit: this.audit.slice(-120) };
  }

  async call(method, params = {}) {
    try {
      if (method === 'sys.ping') return { ok: true, result: { pong: true, recorder: true } };
      let result;
      if (method === 'recorder.status') result = this.publicState();
      else if (method === 'recorder.start') result = await this.start(params);
      else if (method === 'recorder.stop') result = await this.stop(params);
      else if (method === 'recorder.list') result = await this.list();
      else if (method === 'recorder.get') result = await this.get(params);
      else if (method === 'recorder.attach') result = await this.get({ ...params, full: true });
      else if (method === 'recorder.remove') result = await this.remove(params);
      else if (method === 'recorder.authorizeExport') result = await this.authorizeExport(params);
      else if (method === 'recorder.export') result = await this.export(params);
      else if (method === 'recorder.audit') result = await this.auditLog();
      else throw fail('METHOD_NOT_FOUND', '未知录制方法：' + method);
      return { ok: true, result };
    } catch (e) {
      return { ok: false, error: { code: e?.code || 'RECORDER_FAILED', message: String(e?.message || e) } };
    }
  }
}

export { revealDeep };
