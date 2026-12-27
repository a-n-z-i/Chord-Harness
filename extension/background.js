/**
 * Chord Harness · 后台服务（MV3 Service Worker）
 * 职责：
 *  1. 通过原生消息宿主 org.chord.harness 连接本地控制器（v2 RPC 协议）；
 *  2. 宿主不可用时按设置降级到内置演示引擎，协议保持一致；
 *  3. 汇聚状态快照并推送给侧边栏界面（panel/panel.html）。
 */
import { AgentEngine } from './lib/agent-engine.js';
import { RecorderManager } from './lib/recorder-manager.js';

const HOST_NAME = 'org.chord.harness';
const SETTINGS_KEY = 'chord.settings.v1';
const DEFAULT_SETTINGS = { allowDemoFallback: true, pollMs: 2000, autoConnect: true };
// 只有幂等读取才允许在原生宿主断连/不可用时自动切到内置引擎。
// task.create / followup / control / retry / approve / provider.save 等可能改变外部状态或计费，结果未知时绝不自动重放。
const SAFE_NATIVE_RPC = new Set(['sys.ping', 'state.get', 'report.get', 'provider.list', 'provider.models', 'persona.list', 'memory.list', 'job.list']);

let settings = { ...DEFAULT_SETTINGS };
let snapshot = { tasks: [], activeId: null, providers: [], system: null };
let connection = { mode: 'connecting', native: false, error: null, host: HOST_NAME, lastNativeAt: 0, checkedAt: 0 };
const panelPorts = new Set();
let pollTimer = null;
let tickTimer = null;
let refreshing = false;
let probeAt = 0;
let demoPushRunning = false;
let demoPushDirty = false;

/* ------------------------------------------------------------------ */
/* 原生消息链路                                                        */
/* ------------------------------------------------------------------ */
class NativeLink {
  constructor() {
    this.port = null;
    this.pending = new Map();
    this.seq = 0;
    this.healthy = false;
    this.healthyAt = 0;
    this.downUntil = 0;
    this.lastError = null;
  }

  reset() {
    this.healthy = false;
    this.healthyAt = 0;
    this.downUntil = 0;
    this.lastError = null;
    this.#drop('手动重连');
  }

  #drop(reason) {
    const p = this.port;
    this.port = null;
    this.#failAll(reason || '连接已断开');
    if (p) {
      try {
        p.disconnect();
      } catch {
        /* ignore */
      }
    }
  }

  #failAll(reason) {
    for (const [, item] of this.pending) {
      clearTimeout(item.timer);
      const safe = SAFE_NATIVE_RPC.has(item.method);
      item.resolve({
        ok: false,
        error: { code: safe ? 'NATIVE_DISCONNECTED' : 'NATIVE_DISCONNECTED_OUTCOME_UNKNOWN', message: (reason || '原生宿主已断开') + (safe ? '' : `；操作 ${item.method} 已发出但结果未知，不会自动重放`) },
        transportDown: true,
        outcomeUnknown: !safe,
      });
    }
    this.pending.clear();
  }

  #onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const item = this.pending.get(msg.id);
    if (!item) return;
    this.pending.delete(msg.id);
    clearTimeout(item.timer);
    item.resolve(msg);
  }

  #connect() {
    if (this.port) return true;
    if (Date.now() < this.downUntil) return false;
    try {
      const port = chrome.runtime.connectNative(HOST_NAME);
      this.port = port;
      port.onMessage.addListener((msg) => this.#onMessage(msg));
      port.onDisconnect.addListener(() => {
        const err = chrome.runtime.lastError?.message || '原生宿主已断开';
        if (this.port === port) {
          this.port = null;
          this.healthy = false;
          this.lastError = err;
          this.downUntil = Date.now() + 15000;
          this.#failAll(err);
        }
      });
      return true;
    } catch (e) {
      this.lastError = e?.message || '无法启动原生宿主';
      this.downUntil = Date.now() + 15000;
      return false;
    }
  }

  async ping(force = false) {
    if (!force && this.healthy && Date.now() - this.healthyAt < 5000) return true;
    if (Date.now() < this.downUntil) return false;
    const r = await this.call('sys.ping', {}, 900);
    if (r.ok) {
      this.healthy = true;
      this.healthyAt = Date.now();
      this.lastError = null;
      return true;
    }
    this.healthy = false;
    if (!this.port) this.downUntil = Date.now() + 15000;
    this.lastError = r.error?.message || '原生宿主无响应';
    return false;
  }

  call(method, params, timeoutMs = 20000) {
    if (!this.#connect()) {
      return Promise.resolve({
        ok: false,
        error: { code: 'NATIVE_UNAVAILABLE', message: this.lastError || '原生宿主不可用' },
        transportDown: true,
      });
    }
    const id = 'r' + ++this.seq;
    const msg = { v: 2, id, method, params: params && typeof params === 'object' ? params : {} };
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const safe = SAFE_NATIVE_RPC.has(method);
        resolve({ ok: false, error: { code: safe ? 'TIMEOUT' : 'TIMEOUT_OUTCOME_UNKNOWN', message: safe ? '控制器响应超时' : `控制器响应超时：操作 ${method} 结果未知，不会自动重放` }, outcomeUnknown: !safe });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer, method });
      try {
        this.port.postMessage(msg);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.healthy = false;
        resolve({ ok: false, error: { code: 'POST_FAILED', message: e?.message || '发送失败' }, transportDown: true, outcomeUnknown: !SAFE_NATIVE_RPC.has(method) });
      }
    });
  }
}

const native = new NativeLink();

const engine = new AgentEngine({
  onChange: () => {
    if (connection.mode === 'demo' || connection.mode === 'offline' || connection.mode === 'connecting') {
      // 内置引擎状态变化：立刻同步快照并推送
      demoSnapshot().catch(() => {});
    }
  },
});

// 隔离无痕录制器：顶层注册 debugger / tabs / runtime 监听，Service Worker 被唤醒也能继续采集。
const recorder = new RecorderManager({
  onChange: () => {
    broadcast();
  },
});
recorder.bind();

function nativeErrorText(err) {
  const s = String(err || '');
  if (/forbidden/i.test(s)) return '原生宿主拒绝访问：当前扩展 ID 未列入原生宿主白名单（allowed_origins）';
  if (/not found|Specified native messaging host/i.test(s)) return '未找到原生宿主 org.chord.harness，请确认已注册原生消息宿主';
  if (/exited|crash|disconnected|断开/i.test(s)) return '原生宿主连接已断开';
  return s || '原生宿主不可用';
}

async function demoSnapshot() {
  // 流式高频刷新时合并推送，避免并发 state.get / 重复 clone
  if (demoPushRunning) {
    demoPushDirty = true;
    return;
  }
  demoPushRunning = true;
  try {
    const r = await engine.call('state.get', {});
    if (r.ok) {
      snapshot = r.result;
      broadcast();
    }
  } finally {
    demoPushRunning = false;
    if (demoPushDirty) {
      demoPushDirty = false;
      demoSnapshot().catch(() => {});
    }
  }
}

/* ------------------------------------------------------------------ */
/* 连接与降级策略                                                      */
/* ------------------------------------------------------------------ */
function setConnection(patch) {
  connection = { ...connection, ...patch, checkedAt: Date.now() };
  broadcast();
}

function markNativeLost(error) {
  native.healthy = false;
  const text = nativeErrorText(error?.message || error);
  if (settings.allowDemoFallback) {
    setConnection({ mode: 'demo', native: false, error: text || '原生宿主不可用，已切换到内置智能体引擎' });
  } else {
    setConnection({ mode: 'offline', native: false, error: text || '原生宿主不可用' });
  }
}

async function ensureTransport() {
  if (settings.autoConnect) {
    const alive = await native.ping();
    if (alive) {
      if (connection.mode !== 'native') setConnection({ mode: 'native', native: true, error: null, lastNativeAt: Date.now() });
      return 'native';
    }
  }
  await engine.load();
  const why = nativeErrorText(native.lastError);
  if (settings.allowDemoFallback) {
    if (connection.mode !== 'demo') setConnection({ mode: 'demo', native: false, error: why || '未检测到原生宿主，使用内置智能体引擎' });
    return 'demo';
  }
  setConnection({ mode: 'offline', native: false, error: why || '未连接原生宿主，且已关闭演示降级' });
  return 'offline';
}

/* ------------------------------------------------------------------ */
/* 快照合并                                                            */
/* ------------------------------------------------------------------ */
function mergeResult(result) {
  if (!result || typeof result !== 'object') return;
  if (Array.isArray(result.tasks)) snapshot.tasks = result.tasks;
  if (Array.isArray(result.providers)) {
    snapshot.providers = result.providers;
    snapshot.activeId = result.activeId ?? null;
  }
  if (result.system) snapshot.system = result.system;
  if (Array.isArray(result.personas)) snapshot.personas = result.personas;
  if (result.activePersonaId !== undefined) snapshot.activePersonaId = result.activePersonaId;
  if (Array.isArray(result.memory)) snapshot.memory = result.memory;
  if (result.task && typeof result.task === 'object') {
    const i = snapshot.tasks.findIndex((t) => t.id === result.task.id);
    if (i >= 0) snapshot.tasks[i] = result.task;
    else snapshot.tasks.unshift(result.task);
  }
}

/* ------------------------------------------------------------------ */
/* RPC 分发                                                            */
/* ------------------------------------------------------------------ */
async function rpc(method, params = {}) {
  if (String(method || '').startsWith('recorder.')) {
    const rr = await recorder.call(method, params);
    if (rr.ok) broadcast();
    return rr;
  }
  // 带附件 / 录制包的任务需要内置多 harness 工作台，直接交给内置引擎（原生旧宿主不支持多模态与工作台）。
  if ((method === 'task.create' || method === 'task.followup') && Array.isArray(params?.attachments) && params.attachments.length) {
    return engineRpc(method, params);
  }
  // 热路径：已确认原生控制器在线时才走原生；其余情况直接走内置引擎，不再每次 RPC 都阻塞探测原生宿主
  if (connection.mode === 'native' && native.port && native.healthy) {
    const r = await native.call(method, params, 25000);
    if (r.ok) {
      connection.mode = 'native';
      connection.native = true;
      connection.error = null;
      connection.lastNativeAt = Date.now();
      mergeResult(r.result);
      broadcast();
      return r;
    }
    if (r.transportDown) {
      markNativeLost(r.error);
      if (settings.allowDemoFallback && SAFE_NATIVE_RPC.has(method)) return engineRpc(method, params);
      if (r.outcomeUnknown) {
        return { ok: false, error: { code: 'OUTCOME_UNKNOWN', message: `原生宿主在操作 ${method} 执行期间断开；结果未知，未自动切换到内置引擎重放。请先核对实际状态。原始信息：${r.error?.message || ''}` }, outcomeUnknown: true, transportDown: true };
      }
      return r;
    }
    return r;
  }
  if (!settings.allowDemoFallback && connection.mode === 'offline') {
    return { ok: false, error: { code: 'NATIVE_UNAVAILABLE', message: connection.error || '原生宿主不可用' } };
  }
  return engineRpc(method, params);
}

async function engineRpc(method, params = {}) {
  await engine.load();
  const r = await engine.call(method, params);
  if (r.ok) {
    mergeResult(r.result);
    broadcast();
  }
  return r;
}

async function refreshSnapshot() {
  if (refreshing) return;
  refreshing = true;
  try {
    const r = await rpc('state.get', {});
    if (!r.ok && r.error?.code === 'NATIVE_DISCONNECTED') {
      const r2 = await engine.call('state.get', {});
      if (r2.ok) {
        snapshot = r2.result;
        broadcast();
      }
    }
  } finally {
    refreshing = false;
  }
}

/* ------------------------------------------------------------------ */
/* 推送                                                                */
/* ------------------------------------------------------------------ */
function envelope() {
  return {
    type: 'snapshot',
    snapshot,
    connection,
    settings,
    recorder: recorder.publicState(),
    serverTime: Date.now(),
  };
}

function broadcast() {
  const env = envelope();
  for (const port of panelPorts) {
    try {
      port.postMessage(env);
    } catch {
      panelPorts.delete(port);
    }
  }
}

function startLoop() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    if (!panelPorts.size) return;
    // 后台低频探测原生宿主：只有探测成功才切回 native，不影响面板 RPC 热路径
    if (connection.mode !== 'native' && settings.autoConnect && Date.now() - probeAt > 12000) {
      probeAt = Date.now();
      if (await native.ping(true)) {
        setConnection({ mode: 'native', native: true, error: null, lastNativeAt: Date.now() });
        await refreshSnapshot();
        return;
      }
    }
    const mode = await ensureTransport();
    if (mode === 'native') await refreshSnapshot();
    else if (mode === 'demo') {
      const r = await engine.call('state.get', {});
      if (r.ok) {
        snapshot = r.result;
        broadcast();
      }
    }
  }, Math.max(800, Number(settings.pollMs) || 2000));
}

function stopLoop() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startDemoTicker() {
  if (tickTimer) return;
  tickTimer = setInterval(() => {
    if (panelPorts.size) engine.tick();
  }, 350);
}

/* ------------------------------------------------------------------ */
/* 端口连接（侧边栏）                                                  */
/* ------------------------------------------------------------------ */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'chord-panel') return;
  panelPorts.add(port);
  startLoop();
  startDemoTicker();
  (async () => {
    const mode = await ensureTransport();
    if (mode === 'native') await refreshSnapshot();
    else if (mode === 'demo') {
      const r = await engine.call('state.get', {});
      if (r.ok) snapshot = r.result;
    }
    try {
      port.postMessage(envelope());
    } catch {
      /* ignore */
    }
  })();

  port.onMessage.addListener(async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello') {
      try {
        port.postMessage(envelope());
      } catch {
        /* ignore */
      }
      return;
    }
    if (msg.type === 'rpc') {
      const res = await rpc(String(msg.method || ''), msg.params || {});
      try {
        port.postMessage({ ...envelope(), type: 'reply', rid: msg.rid, ok: !!res.ok, result: res.result, error: res.error });
      } catch {
        /* ignore */
      }
      return;
    }
    if (msg.type === 'settings') {
      settings = { ...settings, ...(msg.patch || {}) };
      await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
      stopLoop();
      startLoop();
      startDemoTicker();
      if (msg.patch && 'allowDemoFallback' in msg.patch) {
        native.reset();
        await ensureTransport();
        await refreshSnapshot();
      }
      broadcast();
      return;
    }
    if (msg.type === 'reconnect') {
      native.reset();
      const mode = await ensureTransport();
      if (mode === 'native') await refreshSnapshot();
      else {
        const r = await engine.call('state.get', {});
        if (r.ok) snapshot = r.result;
      }
      broadcast();
      return;
    }
    if (msg.type === 'resetDemo') {
      await engine.load();
      engine.reset();
      const r = await engine.call('state.get', {});
      if (r.ok) snapshot = r.result;
      broadcast();
      return;
    }
  });

  port.onDisconnect.addListener(() => {
    panelPorts.delete(port);
    if (!panelPorts.size) stopLoop();
  });
});

/* ------------------------------------------------------------------ */
/* 生命周期                                                            */
/* ------------------------------------------------------------------ */
chrome.runtime.onInstalled.addListener(() => {
  try {
    chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true });
  } catch {
    /* ignore */
  }
});

chrome.runtime.onStartup.addListener(() => {
  try {
    chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true });
  } catch {
    /* ignore */
  }
});

chrome.alarms?.create('chord-keepalive', { periodInMinutes: 0.5 });
chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm.name === 'chord-keepalive' && panelPorts.size) refreshSnapshot();
});

chrome.action?.onClicked?.addListener(async (tab) => {
  try {
    await chrome.sidePanel?.open?.({ tabId: tab.id, windowId: tab.windowId });
  } catch {
    /* sidePanel.setPanelBehavior 已接管点击 */
  }
});

(async () => {
  try {
    const stored = await chrome.storage.local.get(SETTINGS_KEY);
    if (stored?.[SETTINGS_KEY]) settings = { ...DEFAULT_SETTINGS, ...stored[SETTINGS_KEY] };
  } catch {
    /* ignore */
  }
  try {
    await chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true });
  } catch {
    /* ignore */
  }
  await engine.load();
})();
