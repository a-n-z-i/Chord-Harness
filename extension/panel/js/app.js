/**
 * Chord Harness · 侧边栏控制台（会话式交互面板）
 * 以对话流为核心：用户消息 → Agent 回合（审批 / 实时轨迹 / 执行计划 / 过程日志 / 结果气泡 / 报告）
 * 界面所有图标、进度环、状态轨迹、运行图谱均由 SVG <path> 绘制与驱动。
 */
import { ICONS, icon, rr, circle, brandMark } from './icons.js';
import { analyzeFileInSandbox, saveExport, getFileLimits } from './file-ingest.js';

/* ================================================================== */
/* 元数据                                                              */
/* ================================================================== */
const MODE_META = {
  auto: { label: '自动', icon: 'zap', desc: '自动调度' },
  inspect: { label: '审视', icon: 'eye', desc: '页面审视' },
  console: { label: '控制台', icon: 'terminal', desc: '控制台诊断' },
  network: { label: '网络', icon: 'network', desc: '网络分析' },
  layout: { label: '布局', icon: 'layout', desc: '布局审计' },
};

const STATE_META = {
  created: { label: '已创建', icon: 'spark', tone: 'muted' },
  queued: { label: '排队中', icon: 'clock', tone: 'cyan', spin: true },
  planning: { label: '规划中', icon: 'route', tone: 'violet', spin: true },
  running: { label: '执行中', icon: 'activity', tone: 'cyan', spin: true },
  paused: { label: '已暂停', icon: 'pause', tone: 'amber', pulse: true },
  blocked: { label: '等待审批', icon: 'shield', tone: 'amber', pulse: true },
  retrying: { label: '重试中', icon: 'retry', tone: 'violet', spin: true },
  failed: { label: '失败', icon: 'alert', tone: 'rose' },
  cancel_requested: { label: '取消中', icon: 'clock', tone: 'amber', spin: true },
  cancelled: { label: '已取消', icon: 'stop', tone: 'muted' },
  completed: { label: '已完成', icon: 'check', tone: 'lime' },
};

const EVENT_META = {
  created: { label: '创建', tone: 'cyan' },
  planning: { label: '规划', tone: 'violet' },
  planned: { label: '计划', tone: 'violet' },
  plan_ready: { label: '计划', tone: 'violet' },
  replan: { label: '重规划', tone: 'violet' },
  running: { label: '执行', tone: 'cyan' },
  step_done: { label: '步骤', tone: 'cyan' },
  pause_requested: { label: '暂停', tone: 'amber' },
  resume_requested: { label: '恢复', tone: 'cyan' },
  cancel_requested: { label: '取消', tone: 'rose' },
  approval_requested: { label: '审批', tone: 'amber' },
  approval_consumed: { label: '批准', tone: 'lime' },
  approval_denied: { label: '拒绝', tone: 'rose' },
  approval_expired: { label: '过期', tone: 'rose' },
  verified: { label: '验收', tone: 'lime' },
  completed: { label: '完成', tone: 'lime' },
  failed: { label: '失败', tone: 'rose' },
  error: { label: '异常', tone: 'rose' },
  followup_received: { label: '追问', tone: 'cyan' },
  followup_handled: { label: '回应', tone: 'lime' },
  retry_requested: { label: '重试', tone: 'violet' },
  thinking: { label: '思考', tone: 'violet' },
  tool_call: { label: '工具', tone: 'cyan' },
  tool_result: { label: '结果', tone: 'lime' },
  tool_error: { label: '失败', tone: 'rose' },
  duplex_event: { label: '双工', tone: 'cyan' },
  subagent_spawned: { label: '子代理', tone: 'violet' },
  subagent_completed: { label: '子代理', tone: 'lime' },
  proactive: { label: '主动', tone: 'violet' },
  probe_start: { label: '探针', tone: 'cyan' },
  probe_end: { label: '探针✓', tone: 'lime' },
  probe_error: { label: '探针✗', tone: 'rose' },
};

const EVENT_ICON = {
  created: 'spark',
  planning: 'route',
  planned: 'route',
  plan_ready: 'route',
  replan: 'revise',
  running: 'activity',
  step_done: 'check',
  pause_requested: 'pause',
  resume_requested: 'play',
  cancel_requested: 'stop',
  approval_requested: 'shield',
  approval_consumed: 'shield',
  approval_denied: 'shield',
  approval_expired: 'alert',
  verified: 'review',
  completed: 'check',
  failed: 'alert',
  error: 'alert',
  followup_received: 'chat',
  followup_handled: 'chat',
  retry_requested: 'retry',
  thinking: 'spark',
  tool_call: 'zap',
  tool_result: 'check',
  tool_error: 'alert',
  duplex_event: 'flow',
  subagent_spawned: 'blocks',
  subagent_completed: 'blocks',
  proactive: 'spark',
  probe_start: 'activity',
  probe_end: 'check',
  probe_error: 'alert',
};

const APPROVAL_WINDOW_MS = 300000;

const ACTIVE_STATES = ['created', 'queued', 'planning', 'running', 'retrying', 'cancel_requested', 'blocked', 'paused'];
const TERMINAL_STATES = ['completed', 'failed', 'cancelled'];

const TABS = { console: '会话', map: '运行图', providers: '模型', system: '系统' };

const SUGGESTIONS = [
  { icon: 'terminal', title: '排查控制台报错', desc: '读取页面报错并给出修复建议', goal: '检查当前页面的控制台报错，定位原因并给出修复建议', mode: 'console' },
  { icon: 'eye', title: '审视当前页面', desc: '结构、可交互元素与无障碍风险', goal: '审视当前页面的结构与可交互元素，列出体验问题与改进点', mode: 'inspect' },
  { icon: 'network', title: '分析网络请求', desc: '失败请求、耗时与第三方依赖', goal: '分析当前页面的网络请求，找出失败请求与可优化项', mode: 'network' },
  { icon: 'layout', title: '审计页面布局', desc: '多视口下的溢出、遮挡与对比度', goal: '审计当前页面的布局，定位溢出、遮挡与对比度问题', mode: 'layout' },
];

const FEATURE_CHIPS = [
  ['globe', '页面读取'],
  ['terminal', '控制台诊断'],
  ['network', '网络分析'],
  ['zap', '自动操作'],
  ['spark', '流式对话'],
  ['flow', '双工并行'],
  ['book', '长期记忆'],
  ['layers', '角色人设'],
  ['record', '隔离无痕录制'],
  ['paperclip', '多模态附件'],
  ['blocks', '多 Harness 工作台'],
];

/* ================================================================== */
/* 状态                                                                */
/* ================================================================== */
const store = {
  tab: 'console',
  snapshot: { tasks: [], activeId: null, providers: [], system: null, memory: [], personas: [], activePersonaId: null },
  activeTab: null,
  personaEdit: null,
  connection: { mode: 'connecting', native: false, error: null, host: 'org.chord.harness' },
  settings: { allowDemoFallback: true, pollMs: 2000, autoConnect: true },
  selectedTaskId: null,
  newChat: false,
  autoSelected: false,
  composerMode: 'auto',
  modeMenuOpen: false,
  urlOpen: false,
  drawerOpen: false,
  busy: new Set(),
  folds: {},
  providerEdit: null,
  providerTests: {},
  mapNode: 'core',
  report: null,
  reportTab: 'html',
  confirm: null,
  prevStates: new Map(),
  firstSnapshot: false,
  sig: {},
  attachments: [],
  attachSeq: 0,
  recorder: { available: true, active: null, recordings: [], vault: { available: false, entries: 0, ephemeral: true } },
  prevRecorderActiveId: null,
  recBusy: false,
  recModal: null, // 'library' | 'export' | 'error'
  exportTargetId: null,
  recError: '',
};

let port = null;
let seq = 0;
const pending = new Map();

/* ================================================================== */
/* 基础工具                                                            */
/* ================================================================== */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function relTime(ms) {
  if (!ms) return '—';
  const d = Date.now() - Number(ms);
  if (d < 5000) return '刚刚';
  if (d < 60000) return `${Math.floor(d / 1000)} 秒前`;
  if (d < 3600000) return `${Math.floor(d / 60000)} 分钟前`;
  if (d < 86400000) return `${Math.floor(d / 3600000)} 小时前`;
  const dt = new Date(Number(ms));
  return `${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}

function clockTime(ms) {
  try {
    return new Date(Number(ms)).toLocaleTimeString('zh-CN', { hour12: false });
  } catch {
    return '--:--:--';
  }
}

function shortUrl(u) {
  try {
    const url = new URL(u);
    const s = url.host + url.pathname;
    return s.length > 28 ? s.slice(0, 26) + '…' : s;
  } catch {
    return String(u).slice(0, 28);
  }
}

function stateMeta(state) {
  return STATE_META[state] || { label: state || '未知', icon: 'dot', tone: 'muted' };
}

function eventMeta(kind) {
  return EVENT_META[kind] || { label: kind || '事件', tone: 'muted' };
}

function modeMeta(mode) {
  return MODE_META[mode] || MODE_META.auto;
}

function taskById(id) {
  return store.snapshot.tasks.find((t) => t.id === id) || null;
}

function selectedTask() {
  return store.selectedTaskId ? taskById(store.selectedTaskId) : null;
}

/* 完全自动授权：若仍有任务停在等待审批（例如原生控制器发起），直接自动批准 */
function autoApprovePending() {
  for (const t of store.snapshot.tasks || []) {
    if (t.state !== 'blocked' || !t.detail?.approval) continue;
    const a = t.detail.approval;
    const key = 'auto:' + t.id + ':' + a.id;
    if (store.busy.has(key)) continue;
    store.busy.add(key);
    rpc('task.approve', { id: t.id, approvalId: a.id, digest: a.digest }).then((res) => {
      store.busy.delete(key);
      if (res.ok) showToast('已自动授权并继续执行', 'ok');
      else showToast('自动授权失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
    });
  }
}

/* ================================================================== */
/* 与后台 Service Worker 的端口通信                                    */
/* ================================================================== */
function connectPort() {
  try {
    port = chrome.runtime.connect({ name: 'chord-panel' });
  } catch (e) {
    port = null;
    setLocalConnection('connecting', '正在连接后台…');
    setTimeout(connectPort, 1500);
    return;
  }
  port.onMessage.addListener(onPortMessage);
  port.onDisconnect.addListener(() => {
    port = null;
    for (const [, item] of pending) {
      clearTimeout(item.timer);
      item.resolve({ ok: false, error: { code: 'BACKGROUND_DISCONNECTED', message: '后台连接已断开' } });
    }
    pending.clear();
    setLocalConnection('connecting', '正在重连后台…');
    setTimeout(connectPort, 1200);
  });
  try {
    port.postMessage({ type: 'hello' });
  } catch {
    /* ignore */
  }
}

function setLocalConnection(mode, label) {
  store.connection = { ...store.connection, mode };
  updateHeader(label);
}

function onPortMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'reply') {
    const item = pending.get(msg.rid);
    if (item) {
      pending.delete(msg.rid);
      clearTimeout(item.timer);
      applyEnvelope(msg);
      item.resolve({ ok: msg.ok, result: msg.result, error: msg.error });
      return;
    }
  }
  applyEnvelope(msg);
}

function sendPort(msg) {
  if (!port) return false;
  try {
    port.postMessage(msg);
    return true;
  } catch {
    return false;
  }
}

function rpc(method, params = {}, timeoutMs = 30000) {
  return new Promise((resolve) => {
    if (!port) {
      resolve({ ok: false, error: { code: 'PANEL_DISCONNECTED', message: '后台连接尚未就绪' } });
      return;
    }
    const rid = 'p' + ++seq;
    const timer = setTimeout(() => {
      if (pending.has(rid)) {
        pending.delete(rid);
        resolve({ ok: false, error: { code: 'TIMEOUT', message: '请求超时，请稍后重试' } });
      }
    }, timeoutMs);
    pending.set(rid, { resolve, timer });
    try {
      port.postMessage({ type: 'rpc', rid, method, params });
    } catch (e) {
      clearTimeout(timer);
      pending.delete(rid);
      resolve({ ok: false, error: { code: 'POST_FAILED', message: '发送失败：' + (e?.message || '端口已关闭') } });
    }
  });
}

/* ================================================================== */
/* 快照应用与变化感知                                                  */
/* ================================================================== */
function tasksSignature() {
  return store.snapshot.tasks
    .map((t) =>
      [
        t.id,
        t.state,
        t.rev,
        t.updatedAt,
        t.plan,
        t.detail?.progress,
        t.events?.length,
        t.detail?.approval?.id,
        t.detail?.chat?.length,
        t.detail?.pendingReplyAt ? 1 : 0,
      ].join(':'),
    )
    .join('|');
}

function applyEnvelope(msg, force = false) {
  if (msg.snapshot && typeof msg.snapshot === 'object') {
    store.snapshot = {
      tasks: Array.isArray(msg.snapshot.tasks) ? msg.snapshot.tasks : [],
      activeId: msg.snapshot.activeId ?? null,
      providers: Array.isArray(msg.snapshot.providers) ? msg.snapshot.providers : [],
      system: msg.snapshot.system ?? null,
      memory: Array.isArray(msg.snapshot.memory) ? msg.snapshot.memory : [],
      personas: Array.isArray(msg.snapshot.personas) ? msg.snapshot.personas : [],
      activePersonaId: msg.snapshot.activePersonaId ?? null,
      storage: msg.snapshot.storage && typeof msg.snapshot.storage === 'object' ? msg.snapshot.storage : null,
    };
  }
  if (msg.connection) store.connection = { ...store.connection, ...msg.connection };
  if (msg.settings) store.settings = { ...store.settings, ...msg.settings };
  if (msg.recorder && typeof msg.recorder === 'object') {
    const prevActiveId = store.prevRecorderActiveId || (store.recorder && store.recorder.active && store.recorder.active.id) || null;
    const wasActive = !!store.recorder?.active;
    store.recorder = {
      available: msg.recorder.available !== false,
      active: msg.recorder.active || null,
      recordings: Array.isArray(msg.recorder.recordings) ? msg.recorder.recordings : [],
      vault: msg.recorder.vault || { available: false, entries: 0, ephemeral: true },
    };
    onRecorderEnvelope(wasActive ? prevActiveId : null);
  }

  updateHeader();
  detectTransitions();
  autoApprovePending();

  const tasks = store.snapshot.tasks;
  const tasksKey = tasksSignature();
  const provKey = JSON.stringify([store.snapshot.providers, store.snapshot.activeId]);
  const sysKey = JSON.stringify([store.snapshot.system, store.settings, store.connection.mode, store.connection.error, store.snapshot.personas, store.snapshot.activePersonaId]);

  if (store.tab === 'console') {
    if (!store.autoSelected) {
      store.autoSelected = true;
      if (!store.selectedTaskId && !store.newChat && tasks.length) store.selectedTaskId = tasks[0].id;
    }
    if (store.selectedTaskId && !tasks.some((t) => t.id === store.selectedTaskId)) store.selectedTaskId = null;
    const key = tasksKey + '#' + store.selectedTaskId + '#' + (store.snapshot.memory || []).length;
    if (force || store.sig.console !== key) {
      store.sig.console = key;
      renderConsole();
    } else {
      updateDock();
      updateSessionBar();
    }
  } else if (store.tab === 'map') {
    updateMap();
  } else if (store.tab === 'providers') {
    if (force || store.sig.providers !== provKey) {
      store.sig.providers = provKey;
      renderProviderList();
    }
  } else if (store.tab === 'system') {
    if (force || store.sig.system !== sysKey) {
      store.sig.system = sysKey;
      renderSystem();
    }
  }

  if (store.drawerOpen) {
    const dk = tasksKey + '#' + store.selectedTaskId;
    if (force || store.sig.drawer !== dk) {
      store.sig.drawer = dk;
      renderDrawer();
    }
  }
}

function detectTransitions() {
  const first = !store.firstSnapshot;
  const storage = store.snapshot.storage;
  if (storage && storage.ok === false && storage.unsaved) {
    if (!store._storageWarned) {
      store._storageWarned = true;
      showToast('状态未能保存到扩展存储：' + (storage.lastError || '未知错误') + '。新的高风险操作已阻止派发，请检查存储空间后重试。', 'err');
    }
  } else if (storage && storage.ok) {
    store._storageWarned = false;
  }
  for (const t of store.snapshot.tasks) {
    const prev = store.prevStates.get(t.id);
    if (!first && prev && prev !== t.state) {
      if (t.state === 'completed') {
        showToast('任务已完成，交付报告已生成', 'ok');
        burstFromRefresh();
      } else if (t.state === 'blocked') {
        showToast('高风险操作已暂停，请在会话中审批', 'info');
      } else if (t.state === 'failed') {
        showToast('任务失败：' + (t.detail?.error?.message || '请查看执行过程'), 'err');
      }
    }
    store.prevStates.set(t.id, t.state);
  }
  store.firstSnapshot = true;
}

/* ================================================================== */
/* 顶栏 / 标签栏                                                       */
/* ================================================================== */
function injectStaticIcons() {
  const bm = $('#brandMark');
  if (bm) bm.innerHTML = brandMark();
  const rb = $('#refreshBtn');
  if (rb) rb.innerHTML = icon('refresh');
  const rl = $('#recLibBtn');
  if (rl) rl.innerHTML = icon('record');
  const tabIcons = { console: 'chat', map: 'orbit', providers: 'cpu', system: 'gear' };
  for (const [k, n] of Object.entries(tabIcons)) {
    const el = $(`#tabBtn-${k} .tab-ico`);
    if (el) el.innerHTML = icon(n);
  }
  $$('[data-ico]').forEach((el) => {
    const n = el.getAttribute('data-ico');
    if (n && ICONS[n]) el.innerHTML = icon(n);
  });
}

function updateHeader(overrideLabel) {
  const mode = store.connection.mode || 'connecting';
  const app = $('#app');
  if (app) app.dataset.conn = mode;
  const label = $('#connLabel');
  const labels = { native: '在线', demo: '在线', offline: '离线', connecting: '连接中…' };
  const storageBad = store.snapshot?.storage && store.snapshot.storage.ok === false && store.snapshot.storage.unsaved;
  if (label) label.textContent = storageBad ? '未保存' : overrideLabel || labels[mode] || '连接中…';
  const pill = $('#connPill');
  if (pill) {
    pill.title = storageBad
      ? '状态未能保存：' + (store.snapshot.storage.lastError || '扩展存储写入失败') + '。新的高风险操作已阻止派发。'
      :
      mode === 'native'
        ? '本地控制器已连接'
        : mode === 'demo'
          ? '智能体运行时已连接'
          : mode === 'offline'
            ? '运行时离线，点击重连'
            : '正在连接运行时…';
  }
}

function switchTab(tab, silent = false) {
  if (!TABS[tab]) tab = 'console';
  store.tab = tab;
  const appEl = $('#app');
  if (appEl) appEl.dataset.pane = tab;
  try {
    localStorage.setItem('chord.tab', tab);
  } catch {
    /* ignore */
  }
  $$('.tab').forEach((b) => {
    const on = b.dataset.tab === tab;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  $$('.tabpane').forEach((p) => p.classList.toggle('is-active', p.dataset.pane === tab));
  requestAnimationFrame(moveIndicator);
  if (tab === 'console') {
    store.sig.console = '';
    renderConsole();
    refreshActiveTab(true);
  } else if (tab === 'map') {
    ensureMapBuilt();
    updateMap();
  } else if (tab === 'providers') {
    ensureProvidersBuilt();
    store.sig.providers = '';
    renderProviderList();
  } else if (tab === 'system') {
    renderSystem();
  }
  if (!silent) {
    const scroller = $(`.tabpane[data-pane="${tab}"]`);
    if (scroller && tab !== 'console') scroller.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

function moveIndicator() {
  const active = $('.tab.is-active');
  const ind = $('#tabInd');
  if (!active || !ind) return;
  ind.style.left = active.offsetLeft + 'px';
  ind.style.width = active.offsetWidth + 'px';
}

/* ================================================================== */
/* 会话：状态栏 / 会话记录抽屉                                         */
/* ================================================================== */
function updateSessionBar() {
  const tasks = store.snapshot.tasks;
  const t = selectedTask();
  const title = $('#sessionTitle');
  if (title) title.textContent = t ? t.goal : '新会话';
  const count = $('#sessionCount');
  if (count) count.textContent = String(tasks.length);
}

function renderDrawer() {
  const root = $('#drawerRoot');
  if (!root) return;
  if (!store.drawerOpen) {
    root.innerHTML = '';
    return;
  }
  const tasks = store.snapshot.tasks;
  const active = tasks.filter((t) => ['created', 'queued', 'planning', 'running', 'retrying', 'cancel_requested'].includes(t.state)).length;
  const pending = tasks.filter((t) => t.state === 'blocked').length;
  const done = tasks.filter((t) => t.state === 'completed').length;
  const bad = tasks.filter((t) => ['failed', 'cancelled'].includes(t.state)).length;
  const stats = [
    ['进行中', active, 'activity', 'cyan'],
    ['待审批', pending, 'shield', 'amber'],
    ['已完成', done, 'check', 'lime'],
    ['异常', bad, 'alert', 'rose'],
  ];
  root.innerHTML = `<div class="drawer-backdrop" data-action="drawer-backdrop">
    <aside class="drawer" role="dialog" aria-modal="true" aria-label="会话记录">
      <div class="drawer-head">
        <div class="drawer-title">${icon('layers')}会话记录</div>
        <button class="session-new" data-action="new-chat">${icon('plus')}新会话</button>
        <button class="icon-btn" data-action="close-drawer" aria-label="关闭会话记录">${icon('stop')}</button>
      </div>
      <div class="drawer-sub">共 ${tasks.length} 个会话 · 可删除已结束任务</div>
      <div class="drawer-stats">${stats
        .map(
          ([label, val, ic, tone]) =>
            `<div class="stat" data-tone="${tone}"><div class="stat-top">${icon(ic)}<span>${label}</span></div><div class="stat-num">${val}</div></div>`,
        )
        .join('')}</div>
      <div class="drawer-list">${
        tasks.length
          ? tasks.map((t, i) => sessItemHTML(t, i)).join('')
          : '<div class="drawer-empty">还没有会话。<br/>返回后在下方输入框描述你的第一个目标。</div>'
      }</div>
      <div class="drawer-foot"><button class="btn-ghost violet" data-action="close-drawer">${icon('chevronLeft')}返回会话</button></div>
    </aside>
  </div>`;
}

function sessItemHTML(t, i) {
  const sm = stateMeta(t.state);
  const mm = modeMeta(t.mode);
  const terminal = TERMINAL_STATES.includes(t.state);
  return `<div class="sess-item ${t.id === store.selectedTaskId ? 'is-current' : ''}" data-action="open-session" data-id="${esc(t.id)}" style="animation-delay:${Math.min(i, 8) * 35}ms" role="button" tabindex="0">
    <div class="task-glyph" data-tone="${sm.tone}" data-spin="${sm.spin ? 'true' : 'false'}" data-pulse="${sm.pulse ? 'true' : 'false'}">${glyphSvg(sm.icon)}</div>
    <div class="sess-body">
      <div class="sess-goal">${esc(t.goal)}</div>
      <div class="sess-meta">
        <span class="state-pill tone-${sm.tone}">${icon(sm.icon)}${esc(sm.label)}</span>
        <span class="chip">${icon(mm.icon)}${esc(mm.label)}</span>
        <span>${relTime(t.updatedAt)}</span>
      </div>
    </div>
    ${terminal ? `<button class="sess-del" data-action="delete-session" data-id="${esc(t.id)}" title="删除会话记录" aria-label="删除会话记录">${icon('trash')}</button>` : ''}
  </div>`;
}

/* ================================================================== */
/* 会话：对话流渲染                                                    */
/* ================================================================== */
function renderConsole(forceBottom = false) {
  const t = selectedTask();
  if (store.selectedTaskId && !t) store.selectedTaskId = null;
  updateSessionBar();
  updateDock();
  renderThread(t, forceBottom);
}

function threadStructSig(t) {
  if (!t) {
    const tab = store.activeTab || {};
    return `hero|${tab.id || ''}|${tab.title || ''}|${(store.snapshot.memory || []).length}|${greetingWord()}`;
  }
  const d = t.detail || {};
  const msgs = Array.isArray(d.messages) ? d.messages : [];
  const hasFold = (Array.isArray(d.steps) && d.steps.length > 0) || (Array.isArray(t.events) && t.events.length > 0);
  const branchesSig = (Array.isArray(d.branches) ? d.branches : [])
    .map((b) => `${b.id}:${b.state}:${b.related ? 1 : 0}:${b.error ? 1 : 0}`)
    .join(',');
  return [
    t.id,
    t.state,
    msgs.length,
    msgs.map((m) => `${m.role}${m.branch ? '>b' : ''}`).join(','),
    hasFold ? 'f' : '',
    Array.isArray(d.chat) ? d.chat.length : 0,
    branchesSig,
  ].join('|');
}

/** 只更新内容真的变化的节点，避免运行中每 90ms 重建 DOM 导致整块对话闪屏。 */
function patchFoldParts(scope, bodyKey, metaKey, thinking, steps, events, live) {
  const bodyEl = scope.querySelector(`[data-live="${bodyKey}"]`);
  if (bodyEl) {
    const html = thinkBodyHTML(thinking, steps, events, live);
    const h = strHash(html);
    if (bodyEl.dataset.h !== h) {
      bodyEl.dataset.h = h;
      // 分块更新：思考链只改文字（不重建节点、不重放动画），运行过程事件哈希门控
      const curReason = bodyEl.querySelector('[data-part="reason-text"]');
      const curEvents = bodyEl.querySelector('[data-part="events"]');
      if (curReason && curEvents) {
        const tmp = document.createElement('div');
        tmp.innerHTML = html;
        const newReason = tmp.querySelector('[data-part="reason-text"]');
        if (newReason && newReason.textContent !== curReason.textContent) curReason.textContent = newReason.textContent;
        const newLabel = tmp.querySelector('[data-part="reason-label"]');
        const curLabel = bodyEl.querySelector('[data-part="reason-label"]');
        if (newLabel && curLabel && newLabel.textContent !== curLabel.textContent) curLabel.textContent = newLabel.textContent;
        const newWrap = tmp.querySelector('[data-part="reason"]');
        const curWrap = bodyEl.querySelector('[data-part="reason"]');
        if (newWrap && curWrap && newWrap.className !== curWrap.className) curWrap.className = newWrap.className;
        const newEvents = tmp.querySelector('[data-part="events"]');
        if (newEvents && newEvents.innerHTML !== curEvents.innerHTML) curEvents.innerHTML = newEvents.innerHTML;
      } else {
        bodyEl.innerHTML = html;
      }
    }
  }
  const metaEl = scope.querySelector(`[data-live="${metaKey}"]`);
  if (metaEl) {
    const txt = thinkMetaText(thinking, steps, events);
    if (metaEl.textContent !== txt) metaEl.textContent = txt;
  }
}

function patchPill(el, stateKey) {
  if (!el) return;
  const sm = stateMeta(stateKey);
  const h = `${sm.tone}|${sm.icon}|${sm.label}`;
  if (el.dataset.pill === h) return;
  el.dataset.pill = h;
  el.className = `state-pill tone-${sm.tone}`;
  el.innerHTML = `${icon(sm.icon)}${esc(sm.label)}`;
}

/** 追问区结构签名：只在消息/分支状态变化时重建；思考/流式文本走局部补丁。 */
function turnsStructSig(t) {
  const d = t.detail || {};
  const msgs = Array.isArray(d.messages) ? d.messages : [];
  const branches = Array.isArray(d.branches) ? d.branches : [];
  return [
    t.state,
    msgs.length,
    msgs.map((m) => `${m.role}${m.branch ? '>' + m.branch : ''}`).join(','),
    branches.map((b) => `${b.id}:${b.state}:${b.related ? 1 : 0}:${b.merged ? 1 : 0}`).join('|'),
    liveFollowupIndex(t),
    Array.isArray(d.chat) ? d.chat.length : 0,
  ].join('~');
}

function patchBranchesLive(scope, t) {
  const d = t.detail || {};
  const branches = Array.isArray(d.branches) ? d.branches : [];
  $$('.reply-branch', scope).forEach((card) => {
    const b = branches.find((x) => x.id === card.dataset.branch);
    if (!b) return;
    const st = b.state || 'queued';
    const live = ['queued', 'planning', 'running'].includes(st);
    card.classList.toggle('is-live', live);
    patchPill(card.querySelector(`[data-live="b-pill:${b.id}"]`), st);
    patchFoldParts(card, 'b-body:' + b.id, 'b-meta:' + b.id, String(b.thinking || ''), b.steps || [], b.events || [], live);
    const resEl = card.querySelector(`[data-live="b-result:${b.id}"]`);
    if (resEl) {
      const html = branchResultHTML(b, t);
      const h = strHash(html);
      if (resEl.dataset.h !== h) {
        resEl.dataset.h = h;
        resEl.innerHTML = html;
      }
    }
  });
}

function patchThreadLive(t, near = false) {
  const root = $('#chatThread');
  if (!root) return;
  const d = t.detail || {};
  const pct = Math.max(0, Math.min(100, Number(d.progress) || 0));
  const ind = ['queued', 'planning', 'created'].includes(t.state);
  const pbar = root.querySelector('[data-live="pbar"]');
  if (pbar) {
    pbar.classList.toggle('is-indeterminate', ind);
    const fill = pbar.querySelector('i');
    if (fill) fill.style.width = pct + '%';
  }
  const lt = root.querySelector('[data-live="live-text"]');
  if (lt) {
    const txt = ind ? '准备开始…' : Math.round(pct) + '%';
    if (lt.textContent !== txt) lt.textContent = txt;
  }
  // 主线的思考折叠：内容哈希不变就不碰 DOM（不重放动画、不重排）
  patchFoldParts(root, 'act-body', 'act-meta', String(d.thinking || ''), Array.isArray(d.steps) ? d.steps : [], Array.isArray(t.events) ? t.events : [], ACTIVE_STATES.includes(t.state));
  // 追问 live 区块的状态胶囊
  const ml = root.querySelector('[data-live="main-live"]');
  if (ml) patchPill(ml.querySelector('.assistant-head .state-pill'), t.state);
  // 主线流式回答
  const ma = root.querySelector('[data-live="stream-wrap"]');
  if (ma) {
    const text = String(d.answer || '');
    ma.hidden = !text;
    const ans = ma.querySelector('[data-live="main-answer"]');
    const h = strHash(text);
    if (ans && ans.dataset.h !== h) {
      ans.dataset.h = h;
      ans.innerHTML = mdHTML(text) + (text ? '<span class="stream-caret"></span>' : '');
    }
  }
  const typing = root.querySelector('[data-live="typing"]');
  if (typing) typing.hidden = !!(d.answer && String(d.answer).trim());
  // 追问区：结构不变就只打补丁（不再 innerHTML 整块替换）
  const turns = root.querySelector('[data-live="turns"]');
  if (turns) {
    const ssig = turnsStructSig(t);
    if (turns.dataset.struct !== ssig) {
      turns.innerHTML = turnsHTML(t);
      turns.dataset.struct = ssig;
    } else {
      patchBranchesLive(turns, t);
    }
  }
  // 共享文件折叠块（低频变化，哈希门控）
  const ws = root.querySelector('[data-live="ws"]');
  if (ws) {
    const html = workspaceFoldHTML(t);
    const h = strHash(html);
    if (ws.dataset.h !== h) {
      ws.innerHTML = html;
      ws.dataset.h = h;
    }
  }
  const sc = $('#chatScroll');
  if (near && sc) {
    const target = sc.scrollHeight;
    if (Math.abs(sc.scrollTop + sc.clientHeight - target) > 2) sc.scrollTop = target;
  }
}

function renderThread(t, forceBottom = false) {
  const sc = $('#chatScroll');
  const thread = $('#chatThread');
  if (!thread) return;
  const near = forceBottom || !sc || sc.scrollHeight - sc.scrollTop - sc.clientHeight < 150;
  const sig = threadStructSig(t);
  const prev = store.threadView || {};
  if (t && prev.taskId === t.id && prev.sig === sig && thread.querySelector('.chat-thread')) {
    // 同一回合的运行中更新：不重建 DOM，只打补丁（避免进度条刷新闪屏 / 折叠状态丢失）
    patchThreadLive(t, near);
    tickCountdowns();
    return;
  }
  store.threadView = { taskId: t ? t.id : null, sig };
  thread.innerHTML = t ? chatThreadHTML(t) : heroHTML();
  if (near && sc) requestAnimationFrame(() => (sc.scrollTop = sc.scrollHeight));
  tickCountdowns();
}

function activePersona() {
  const list = store.snapshot.personas || [];
  return list.find((p) => p.active) || list[0] || null;
}

function personaName() {
  return activePersona()?.name || 'Chord';
}

function proactivityLabel(v) {
  const n = Number.isFinite(Number(v)) ? Math.max(0, Math.min(3, Math.round(Number(v)))) : 2;
  return ['关闭', '克制', '均衡', '主动'][n];
}

function greetingWord() {
  const h = new Date().getHours();
  if (h < 5) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

function hostOf(u) {
  try {
    return new URL(u).host;
  } catch {
    return '';
  }
}

function heroSuggestions() {
  const tab = store.activeTab;
  const out = [];
  if (tab && tab.title) {
    const short = tab.title.slice(0, 14) + (tab.title.length > 14 ? '…' : '');
    out.push({
      icon: 'eye',
      title: `看看「${short}」`,
      desc: '读页面结构、查报错与可交互元素',
      goal: `帮我看看当前页面「${tab.title}」，概括它是做什么的，并指出值得注意的地方`,
      mode: 'inspect',
    });
  }
  for (const s of SUGGESTIONS) {
    if (out.length >= 4) break;
    out.push(s);
  }
  return out;
}

function heroHTML() {
  const tab = store.activeTab;
  const mems = (store.snapshot.memory || []).slice(-2).reverse();
  const suggestions = heroSuggestions();
  const host = tab && tab.url ? hostOf(tab.url) : '';
  const shortTitle = tab && tab.title ? tab.title.slice(0, 26) + (tab.title.length > 26 ? '…' : '') : '';
  const pg = activePersona();
  const gs = pg ? [pg.greeting, ...(Array.isArray(pg.alternateGreetings) ? pg.alternateGreetings : [])].map((s) => String(s || '').trim()).filter(Boolean) : [];
  const greetPick = gs.length ? gs[Math.abs((store.snapshot.tasks || []).length + new Date().getDate()) % gs.length] : '';
  const pgGreet = greetPick ? greetPick + ' ' : '';
  const sub = tab && tab.title
    ? `${pgGreet}你现在在看「${shortTitle}」${host ? `（${host}）` : ''}。直接说想做什么，或点下面的建议。`
    : `${pgGreet}直接说想做什么，我来调用浏览器工具完成；我也会记住你的偏好，下次主动替你想到。`;
  const memHtml = mems.length
    ? `<div class="hero-memory">${icon('book')}<span>我还记得：${mems.map((m) => esc(m.text)).join('；')}</span></div>`
    : '';
  return `<div class="chat-thread"><div class="chat-hero">
    <div class="hero-art"><svg viewBox="0 0 124 124" aria-hidden="true">
      <path class="ea-orbit" d="${circle(62, 62, 50)}"/>
      <path class="ea-orbit rev" d="${circle(62, 62, 39)}"/>
      <path class="ea-core" d="${rr(35, 35, 54, 54, 17)}"/>
      <path class="ea-ico" transform="translate(49 49) scale(1.08)" d="${ICONS.chat}"/>
      <path class="ea-spark" d="${circle(98, 38, 2.2)}${circle(24, 78, 1.8)}${circle(72, 108, 1.5)}"/>
      <path class="ea-comet" d="M-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0Z"><animateMotion dur="3.2s" repeatCount="indefinite" path="${circle(62, 62, 50)}"/></path>
    </svg></div>
    <div class="hero-title">${greetingWord()}，我是 ${esc(personaName())}</div>
    <div class="hero-sub">${esc(sub)}</div>
    ${memHtml}
    <div class="suggest-grid">${suggestions.map(
      (s, i) =>
        `<button class="suggest" data-action="suggest" data-goal="${esc(s.goal)}" data-mode="${s.mode}" style="animation-delay:${70 + i * 55}ms">${icon(s.icon)}<b>${esc(s.title)}</b><span>${esc(s.desc)}</span></button>`,
    ).join('')}</div>
  </div></div>`;
}

/* 主动感知：读取用户当前正在看的标签页，用于主动问候与建议 */
let tabWatchTimer = null;
async function refreshActiveTab(force = false) {
  if (!globalThis.chrome?.tabs?.query) return;
  let tab = null;
  try {
    const tabs = await chrome.tabs.query({ lastFocusedWindow: true });
    const cur = tabs.find((t) => t.active && t.url && !/^chrome-extension:\/\//i.test(t.url));
    const web = [...tabs].reverse().find((t) => t.url && /^https?:/i.test(t.url));
    tab = cur || web || null;
  } catch {
    return;
  }
  const next = tab ? { id: tab.id, title: String(tab.title || ''), url: String(tab.url || '') } : null;
  const prev = store.activeTab;
  const same = prev && next ? prev.id === next.id && prev.title === next.title && prev.url === next.url : !prev && !next;
  if (!force && same) return;
  store.activeTab = next;
  if (store.tab === 'console' && !selectedTask()) renderConsole();
}

function startTabWatch() {
  if (tabWatchTimer) return;
  tabWatchTimer = setInterval(() => {
    if (store.tab === 'console' && !selectedTask()) refreshActiveTab();
  }, 4000);
}

function glyphSvg(iconName) {
  return `<svg viewBox="0 0 40 40" aria-hidden="true">
    <path class="glyph-track" d="${circle(20, 20, 16)}"/>
    <path class="glyph-arc" d="M20 4a16 16 0 0 1 16 16"/>
    <path class="glyph-ico" transform="translate(11 11) scale(0.75)" d="${ICONS[iconName] || ICONS.dot}"/>
  </svg>`;
}

function isFoldOpen(key, defaultOpen) {
  return key in store.folds ? !!store.folds[key] : defaultOpen;
}

function setFold(key, open) {
  store.folds[key] = open;
}

function foldHTML(key, defaultOpen, headHTML, bodyHTML, extra = '') {
  const open = isFoldOpen(key, defaultOpen);
  return `<div class="fold ${open ? '' : 'is-collapsed'} ${extra}">
    <button type="button" class="fold-head" data-action="fold" data-key="${esc(key)}" aria-expanded="${open}">${headHTML}<span class="fold-chev">${icon('chevronDown')}</span></button>
    <div class="fold-body"><div class="fold-inner">${bodyHTML}</div></div>
  </div>`;
}

function activityRow(e, live) {
  const em = eventMeta(e.kind);
  const ic = EVENT_ICON[e.kind] || 'dot';
  return `<div class="act-row ${live ? 'is-live' : ''}" data-tone="${em.tone}">
    <span class="act-ico">${icon(ic)}</span>
    <span class="act-text"><span class="tl-kind">${esc(em.label)}</span>${esc(e.text || '')}</span>
    <span class="act-time">${clockTime(e.created_ms)}</span>
  </div>`;
}

function findingsInner(t) {
  const d = t.detail || {};
  const findings = Array.isArray(d.findings) ? d.findings : [];
  const checks = Array.isArray(d.checks) ? d.checks : [];
  if (!findings.length && !checks.length) return '';
  const f = findings
    .map(
      (x) =>
        `<div class="finding" data-level="${esc(x.level || 'info')}"><i class="finding-dot"></i><div><div class="finding-title">${esc(x.title || '')}</div><div class="finding-detail">${esc(x.detail || '')}</div></div></div>`,
    )
    .join('');
  const c = checks.length
    ? `<div class="checks">${checks
        .map((x) => `<span class="check-chip ${x.pass ? '' : 'bad'}">${icon(x.pass ? 'check' : 'stop')}${esc(x.name || '检查项')}</span>`)
        .join('')}</div>`
    : '';
  return f + c;
}

function approvalHTML(t, a) {
  const until = Number(a.until) || Date.now() + APPROVAL_WINDOW_MS;
  const id = esc(t.id);
  return `<div class="approval-card" data-until="${until}" data-approval="${esc(a.id)}">
    <div class="approval-head">
      <div class="approval-title">${icon('shield')}人工审批 · 高风险操作</div>
      <div class="countdown">
        <svg viewBox="0 0 46 46" aria-hidden="true">
          <path class="cd-track" d="${circle(23, 23, 19)}"/>
          <path class="cd-arc" d="${circle(23, 23, 19)}" pathLength="100" stroke-dasharray="100" stroke-dashoffset="0"/>
        </svg>
        <span class="cd-text" data-cd-text>05:00</span>
      </div>
    </div>
    <div class="approval-summary">${esc(a.summary || '该操作涉及高风险，需你确认后继续执行。')}</div>
    <code class="approval-digest">审批凭据 digest · ${esc(a.digest || '—')}</code>
    <div class="approval-actions">
      <button class="btn-deny" data-action="approval" data-decision="deny" data-id="${id}" data-approval="${esc(a.id)}" data-digest="${esc(a.digest || '')}">${icon('stop')}拒绝</button>
      <button class="btn-approve" data-action="approval" data-decision="approve" data-id="${id}" data-approval="${esc(a.id)}" data-digest="${esc(a.digest || '')}">${icon('check')}批准执行</button>
    </div>
  </div>`;
}

function stepsHTML(t) {
  const steps = Array.isArray(t.detail?.steps) ? t.detail.steps : [];
  if (!steps.length) {
    return `<div class="tl-empty">计划生成中，主 Agent 完成拆解后会在此显示子任务步骤…</div>`;
  }
  return `<ul class="steps">${steps
    .map((s) => {
      const st = s.status || 'pending';
      const iconPath =
        st === 'done'
          ? `<path class="sm-ring" d="${circle(9, 9, 8)}"/><path class="sm-check" d="M5.2 9.4l2.5 2.5 5.1-5.3"/>`
          : st === 'active'
            ? `<path class="sm-ring" d="${circle(9, 9, 8)}"/><path class="sm-spin" d="${circle(9, 9, 6)}"/>`
            : `<path class="sm-ring" d="${circle(9, 9, 8)}"/>`;
      const label = st === 'done' ? '完成' : st === 'active' ? '进行中' : '待执行';
      // 步骤之间的连接线用 SVG path 绘制：已完成/进行中的段按路径描边生长
      const rail = `<svg class="step-rail" viewBox="0 0 2 20" preserveAspectRatio="none" aria-hidden="true">
          <path class="sr-base" d="M1 0V20" vector-effect="non-scaling-stroke"/>
          <path class="sr-draw" d="M1 0V20" pathLength="1" vector-effect="non-scaling-stroke"/>
        </svg>`;
      return `<li class="step ${esc(st)}">${rail}<span class="step-marker"><svg viewBox="0 0 18 18" aria-hidden="true">${iconPath}</svg></span><span class="step-title">${esc(s.title || '子任务')}</span><span class="step-state">${label}</span></li>`;
    })
    .join('')}</ul>`;
}

/* ---------------- 思考过程：折叠面板 + SVG path 动效 ---------------- */
function thinkGlyph(live) {
  // 思考波形：一条 SVG path，运行中虚线沿路径流动，完成后整条路径描边绘制
  return `<svg class="think-glyph ${live ? 'is-live' : ''}" viewBox="0 0 30 16" aria-hidden="true">
    <path class="tg-base" d="M2 9C4.6 3 7.6 13.4 10.4 8.2S14.6 2.6 17.4 9.2 22.6 13 25 8.4 27.4 6.6 28.6 8.2"/>
    <path class="tg-draw" d="M2 9C4.6 3 7.6 13.4 10.4 8.2S14.6 2.6 17.4 9.2 22.6 13 25 8.4 27.4 6.6 28.6 8.2" pathLength="1"/>
  </svg>`;
}

function thinkMetaText(thinking, steps, events) {
  const parts = [];
  if (events.length) parts.push(`${events.length} 条过程`);
  const rc = String(thinking || '').trim();
  if (rc) parts.push(`${rc.length} 字思考链`);
  return parts.join(' · ') || '等待模型推理';
}

function thinkBodyHTML(thinking, steps, events, live) {
  const reason = String(thinking || '').trim();
  // 不再展示「每一步」的步骤清单（理解问题/选择工具/分析结果…）：只保留思考链 + 真实的运行过程事件行（工具/探针/结果）
  const synth = !reason && events.length ? events.slice(-8).map((e, i) => `${i + 1}. ${e.text || ''}`).join('\n') : '';
  const chainText = reason || synth;
  const chainLabel = reason ? '思考链' : '思考链（由运行过程生成）';
  const chainHtml = chainText
    ? `<div class="think-reason" data-part="reason">
        <div class="think-reason-head">${icon('spark')}<span data-part="reason-label">${esc(chainLabel)}</span></div>
        <div class="think-reason-text" data-part="reason-text">${esc(chainText)}</div>
      </div>`
    : `<div class="think-reason is-waiting" data-part="reason">
        <div class="think-reason-head">${icon('spark')}<span data-part="reason-label">思考链</span></div>
        <div class="think-reason-text" data-part="reason-text">${live ? '模型正在推理，思考链会随生成逐步显示…' : '本轮模型没有返回显式思考链。'}</div>
      </div>`;
  const eventsPart = events.length
    ? `<div class="act-list turn-events" data-part="events">${events.map((e, i) => activityRow(e, live && i === events.length - 1)).join('')}</div>`
    : '';
  return `<div class="think-panel">${chainHtml}${eventsPart}</div>`;
}

/** 一轮（主线或子 Agent）可折叠的「思考过程」：点开看思考链 + 每一步。 */
function thinkFoldHTML(key, live, thinking, steps, events, opts = {}) {
  if (!live && !thinking && !steps.length && !events.length) return '';
  const bodyLive = opts.bodyLive ? ` data-live="${esc(opts.bodyLive)}"` : '';
  const metaLive = opts.metaLive ? ` data-live="${esc(opts.metaLive)}"` : '';
  const metaText = opts.metaText != null ? opts.metaText : thinkMetaText(thinking, steps, events);
  const bodyInner = thinkBodyHTML(thinking, steps, events, live);
  const head = `${thinkGlyph(live)}<span class="think-label">${live ? '正在思考' : '思考过程'}</span><span class="fold-meta"${metaLive} data-h="${strHash(metaText)}">${esc(metaText)}</span>${
    live ? '<span class="live-dots"><i></i><i></i><i></i></span>' : ''
  }`;
  const body = `<div class="fold-pad turn-act-body think-pad"${bodyLive} data-h="${strHash(bodyInner)}">${bodyInner}</div>`;
  return foldHTML(key, false, head, body, 'turn-act think-fold');
}

function stageIndex(t) {
  const s = t.state;
  if (s === 'completed') return 4;
  if (s === 'planning') return 1;
  if (s === 'paused') return (Number(t.detail?.progress) || 0) >= 12 ? 2 : 1;
  if (['running', 'retrying', 'blocked', 'cancel_requested', 'failed', 'cancelled'].includes(s)) return 2;
  return 0;
}

function laneSVG(t) {
  const stages = [
    { label: '排队', icon: 'clock' },
    { label: '规划', icon: 'route' },
    { label: '执行', icon: 'activity' },
    { label: '验收', icon: 'shield' },
    { label: '交付', icon: 'check' },
  ];
  const idx = stageIndex(t);
  const failed = ['failed', 'cancelled'].includes(t.state);
  const completed = t.state === 'completed';
  const dynamic = ['created', 'queued', 'planning', 'running', 'retrying', 'cancel_requested'].includes(t.state);
  const xAt = (i) => 34 + i * 78;
  const doneFrac = completed ? 1 : idx / 4;
  const nodes = stages
    .map((s, i) => {
      let cls = '';
      if (completed) cls = i === 4 ? 'active done' : 'done';
      else if (failed) cls = i < idx ? 'done' : i === idx ? 'fail' : '';
      else if (i < idx) cls = 'done';
      else if (i === idx) cls = 'active';
      const x = xAt(i);
      return `<g class="lane-node ${cls}">
        <path class="lane-ring" d="${circle(x, 40, 17)}"/>
        <path class="lane-node-bg" d="${circle(x, 40, 14)}"/>
        <path class="lane-node-ico" transform="translate(${x - 7.4} 32.6) scale(0.62)" d="${ICONS[s.icon]}"/>
        <text class="lane-label" x="${x}" y="74">${s.label}</text>
      </g>`;
    })
    .join('');
  const comet = dynamic
    ? `<path class="lane-comet" d="M-2.6 0a2.6 2.6 0 1 0 5.2 0a2.6 2.6 0 1 0-5.2 0Z"><animateMotion dur="${t.state === 'running' ? '1.9s' : '1.3s'}" repeatCount="indefinite" path="M34 40H346"/></path>`
    : '';
  return `<svg class="lane-svg" viewBox="0 0 380 86" role="img" aria-label="任务状态轨迹">
    <path class="lane-base" d="M34 40H346"/>
    <path class="lane-done" d="M34 40H346" pathLength="100" stroke-dasharray="100" stroke-dashoffset="${(100 - doneFrac * 100).toFixed(2)}"/>
    ${comet}
    ${nodes}
  </svg>`;
}

function controlButtons(t) {
  const out = [];
  const id = esc(t.id);
  const rev = Number.isSafeInteger(t.rev) ? t.rev : 0;
  const busy = store.busy.has('ctl:' + t.id);
  if (['running', 'queued', 'planning'].includes(t.state)) {
    out.push(`<button class="ctrl-btn ctrl-pause" data-action="task-control" data-op="pause" data-id="${id}" data-rev="${rev}" ${busy ? 'disabled' : ''}>${icon('pause')}暂停</button>`);
  }
  if (t.state === 'paused') {
    out.push(`<button class="ctrl-btn ctrl-resume" data-action="task-control" data-op="resume" data-id="${id}" data-rev="${rev}" ${busy ? 'disabled' : ''}>${icon('play')}恢复</button>`);
  }
  if (!TERMINAL_STATES.includes(t.state)) {
    out.push(`<button class="ctrl-btn ctrl-cancel" data-action="task-control" data-op="cancel" data-id="${id}" data-rev="${rev}" ${busy ? 'disabled' : ''}>${icon('stop')}取消</button>`);
  }
  if (['failed', 'cancelled'].includes(t.state)) {
    out.push(`<button class="ctrl-btn ctrl-retry" data-action="task-control" data-op="retry" data-id="${id}" ${busy ? 'disabled' : ''}>${icon('retry')}重试</button>`);
  }
  if (TERMINAL_STATES.includes(t.state)) {
    out.push(`<button class="ctrl-btn ctrl-remove" data-action="task-control" data-op="remove" data-id="${id}" data-rev="${rev}" ${busy ? 'disabled' : ''}>${icon('trash')}删除</button>`);
  }
  return out.join('');
}

function mdInline(raw) {
  const slots = [];
  const hold = (html) => `\u0001${slots.push(html) - 1}\u0001`;
  let s = esc(raw);
  // 行内代码
  s = s.replace(/`([^`\n]+)`/g, (_, c) => hold(`<code class="md-code">${c}</code>`));
  // 图片 / 链接（只允许 http/https）
  s = s.replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, (_, alt, url) => hold(`<img class="md-img" src="${url}" alt="${alt}" loading="lazy">`));
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, txt, url) => hold(`<a href="${url}" target="_blank" rel="noopener noreferrer">${mdInline(txt)}</a>`));
  // 强调
  s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  // 裸链接自动识别
  s = s.replace(/(^|[\s(（])(https?:\/\/[^\s<)）]+)/g, (_, pre, url) => `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
  // 还原占位
  for (let k = 0; k < 3 && s.includes('\u0001'); k++) s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => slots[Number(i)] || '');
  return s;
}

function splitTableRow(line) {
  let l = line.trim();
  if (l.startsWith('|')) l = l.slice(1);
  if (l.endsWith('|')) l = l.slice(0, -1);
  return l.split('|').map((c) => c.trim());
}

function renderMdList(lines) {
  const items = [];
  let baseIndent = null;
  for (const raw of lines) {
    const m = raw.match(/^(\s*)([-*+•]|\d+[.)])\s+(.*)$/);
    if (m) {
      const indent = m[1].replace(/\t/g, '  ').length;
      if (baseIndent === null) baseIndent = indent;
      if (indent > baseIndent && items.length) {
        items[items.length - 1].children.push(raw);
        continue;
      }
      items.push({ ordered: /\d/.test(m[2]), text: m[3], children: [] });
    } else if (items.length && raw.trim()) {
      items[items.length - 1].text += '\n' + raw.trim();
    }
  }
  if (!items.length) return '';
  const ordered = items[0].ordered;
  const tag = ordered ? 'ol' : 'ul';
  const lis = items.map((it) => {
    let content = it.text;
    let box = '';
    const tm = content.match(/^\[( |x|X)\]\s+(.*)$/);
    if (tm) {
      box = `<span class="md-check ${tm[1].trim() ? 'on' : ''}"></span>`;
      content = tm[2];
    }
    const inner = mdInline(content).replace(/\n/g, '<br>');
    const sub = it.children.length ? renderMdList(it.children) : '';
    return `<li>${box}${inner}${sub}</li>`;
  });
  return `<${tag} class="md-list">${lis.join('')}</${tag}>`;
}

const FILE_EXT = {
  js: '.js', javascript: '.js', mjs: '.mjs', cjs: '.cjs', ts: '.ts', typescript: '.ts', jsx: '.jsx', tsx: '.tsx',
  python: '.py', py: '.py', json: '.json', html: '.html', htm: '.html', css: '.css', scss: '.scss',
  sh: '.sh', bash: '.sh', shell: '.sh', zsh: '.sh', ps1: '.ps1', powershell: '.ps1', bat: '.bat', cmd: '.bat',
  c: '.c', cpp: '.cpp', 'c++': '.cpp', cs: '.cs', java: '.java', go: '.go', rust: '.rs', rs: '.rs',
  php: '.php', rb: '.rb', sql: '.sql', yaml: '.yml', yml: '.yml', xml: '.xml', md: '.md', markdown: '.md',
  txt: '.txt', text: '.txt', csv: '.csv', ini: '.ini', toml: '.toml',
};

function safeFileName(name, fallback = 'file') {
  const s = String(name || '')
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 80);
  return s || fallback;
}

/** 根据代码块语言与内容推断下载文件名：UserScript 按 @name，其余按文件名注释 / 语言后缀。 */
function codeFileName(lang, code, idx) {
  const l = String(lang || '').trim().toLowerCase().split(/\s+/)[0];
  const src = String(code || '');
  const fn = src.match(/(?:^|\n)\s*(?:\/\/|#|<!--)\s*(?:file(?:name)?|文件名)\s*[:：]\s*([^\n*]+)/i);
  const us = src.match(/\/\/\s*@name\s+([^\n]+)/);
  const isUserscript = /==UserScript==/.test(src);
  const base = (fn && fn[1].trim()) || (us && us[1].trim()) || '';
  let ext = isUserscript ? '.user.js' : FILE_EXT[l] || '.txt';
  if (base && /\.[a-z0-9]{1,8}$/i.test(base) && !isUserscript) ext = '';
  let name = safeFileName(base || `${l || 'code'}_${idx || 1}`, `file_${idx || 1}`);
  if (ext && !name.toLowerCase().endsWith(ext)) name += ext;
  return name;
}

function extractCodeFiles(text) {
  const src = String(text || '').replace(/\r\n?/g, '\n');
  const out = [];
  const used = new Set();
  const re = /```([^\n`]*)\n([\s\S]*?)(?:```|$)/g;
  let m;
  let idx = 0;
  while ((m = re.exec(src)) && out.length < 8) {
    const lang = String(m[1] || '').trim().toLowerCase().split(/\s+/)[0] || 'code';
    const code = String(m[2] || '').replace(/\n$/, '');
    if (!code.trim()) continue;
    idx += 1;
    const name = codeFileName(lang, code, idx);
    let final = name;
    let n = 2;
    while (used.has(final)) {
      final = name.replace(/(\.[^.]+)$/, `_${n}$1`);
      n += 1;
    }
    used.add(final);
    out.push({ name: final, lang, size: code.length, content: code });
  }
  return out;
}

function taskFiles(t) {
  const d = (t && t.detail) || {};
  if (Array.isArray(d.files) && d.files.length) return d.files.filter((f) => f && f.name && typeof f.content === 'string');
  return extractCodeFiles(d.answer || '');
}

function triggerDownload(name, content, lang) {
  const mime = /\.json$/i.test(name) ? 'application/json;charset=utf-8' : /\.html?$/i.test(name) ? 'text/html;charset=utf-8' : /\.md$/i.test(name) ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8';
  try {
    const blob = new Blob([String(content == null ? '' : content)], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = safeFileName(name, 'download.txt');
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try {
        a.remove();
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
    }, 1500);
    showToast('已开始下载：' + a.download, 'ok');
  } catch (e) {
    showToast('下载失败：' + (e?.message || e), 'err');
  }
}

/** 回答里生成的文件卡片：点一下直接下载（内容来自任务快照 d.files，缺失时从回答代码块现算）。 */
function answerFilesHTML(t) {
  const files = taskFiles(t);
  if (!files.length) return '';
  return `<div class="answer-files"><div class="answer-files-head">${icon('book')}生成的交付文件 · 点击下载</div><div class="answer-files-list">${files
    .map(
      (f, i) =>
        `<button type="button" class="answer-file" data-action="download-file" data-index="${i}"><span class="af-name">${esc(f.name)}</span><span class="af-meta">${esc(String(f.lang || '').toUpperCase() || 'FILE')} · ${Math.max(1, Math.round(Number(f.size || f.content.length) / 1024))} KB</span><span class="af-go">${icon('check')}下载</span></button>`,
    )
    .join('')}</div></div>`;
}

/** 轻量 Markdown → HTML（对齐 GPT 网页版渲染：标题/列表/表格/代码块/引用/链接/强调） */
function mdHTML(src) {
  const raw = String(src == null ? '' : String(src)).replace(/\r\n?/g, '\n');
  if (!raw.trim()) return '';
  const blocks = [];
  let cbSeq = 0;
  const text = raw.replace(/```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g, (_, lang, code) => {
    const l = String(lang || '').trim().slice(0, 24);
    const codeStr = String(code).replace(/\n$/, '');
    const fname = codeFileName(l, codeStr, ++cbSeq);
    const html = `<div class="md-codeblock" data-file="${esc(fname)}"><div class="md-cb-head"><span>${esc(l || 'code')}</span><span class="md-cb-actions"><button type="button" class="md-download" data-action="download-code" title="下载 ${esc(fname)}">下载</button><button type="button" class="md-copy" data-action="copy-code">复制</button></span></div><pre class="md-pre"><code>${esc(codeStr)}</code></pre></div>`;
    return `\n\u0000BLK${blocks.push(html) - 1}\u0000\n`;
  });
  const lines = text.split('\n');
  const out = [];
  const para = [];
  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${para.map(mdInline).join('<br>')}</p>`);
      para.length = 0;
    }
  };
  const isListLine = (l) => /^(\s*)([-*+•]|\d+[.)])\s+/.test(l);
  const isTableSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(l);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const bm = line.match(/^\u0000BLK(\d+)\u0000$/);
    if (bm) {
      flushPara();
      out.push(blocks[Number(bm[1])] || '');
      i++;
      continue;
    }
    if (!line.trim()) {
      flushPara();
      i++;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushPara();
      out.push('<hr class="md-hr">');
      i++;
      continue;
    }
    const hm = line.match(/^(#{1,4})\s+(.*)$/);
    if (hm) {
      flushPara();
      const lv = hm[1].length;
      out.push(`<h${lv} class="md-h">${mdInline(hm[2].replace(/\s+#+\s*$/, ''))}</h${lv}>`);
      i++;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flushPara();
      const header = splitTableRow(line);
      const aligns = splitTableRow(lines[i + 1]).map((c) => (/^:.*:$/.test(c) ? 'center' : /^:/.test(c) ? 'left' : /:$/.test(c) ? 'right' : ''));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      const th = header.map((c, k) => `<th${aligns[k] ? ` style="text-align:${aligns[k]}"` : ''}>${mdInline(c)}</th>`).join('');
      const tb = rows
        .map((r) => `<tr>${header.map((_, k) => `<td${aligns[k] ? ` style="text-align:${aligns[k]}"` : ''}>${mdInline(r[k] || '')}</td>`).join('')}</tr>`)
        .join('');
      out.push(`<div class="md-table-wrap"><table class="md-table"><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`);
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      flushPara();
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      out.push(`<blockquote class="md-quote">${buf.map(mdInline).join('<br>')}</blockquote>`);
      continue;
    }
    if (isListLine(line)) {
      flushPara();
      const items = [];
      while (i < lines.length && (isListLine(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && lines[i].trim()))) {
        items.push(lines[i]);
        i++;
      }
      out.push(renderMdList(items));
      continue;
    }
    para.push(line.trim());
    i++;
  }
  flushPara();
  return out.join('');
}

function chatAnswerBlock(text) {
  return `<div class="assistant-answer md">${mdHTML(text) || '<p>（没有内容）</p>'}</div>`;
}

/** 角色在回答后主动想到的下一步（可点击直接追问） */
function proactiveBlockHTML(t) {
  const p = t && t.detail && t.detail.proactive;
  const items = Array.isArray(p?.items) ? p.items.filter(Boolean) : [];
  if (!items.length) return '';
  return `<div class="proactive-block">
    <div class="proactive-head">${icon('spark')}<span>${esc(personaName())} 还想到</span></div>
    <div class="proactive-chips">${items.map((s) => `<button class="proactive-chip" data-action="proactive" data-text="${esc(s)}">${esc(s)}</button>`).join('')}</div>
  </div>`;
}

function chatPlainAssistant(m) {
  return `<div class="msg assistant">
    <div class="assistant-head"><span class="assistant-avatar sm">${brandMark()}</span><div class="assistant-id"><strong>${esc(personaName())}</strong><small>${clockTime(m.at)}</small></div></div>
    <div class="assistant-content">${chatAnswerBlock(m.text)}</div>
  </div>`;
}

/** 最新一轮的最终回答：带状态、可展开思考过程、主动建议、对话报告与操作按钮。紧跟在它回答的那条用户气泡之后。 */
function finalAnswerMessageHTML(t, m) {
  const d = t.detail || {};
  const mm = modeMeta(t.mode);
  const sm = stateMeta('completed');
  const events = Array.isArray(t.events) ? t.events : [];
  const steps = Array.isArray(d.steps) ? d.steps : [];
  const thinking = String(d.thinking || '');
  const fold = steps.length || events.length || thinking.trim() ? thinkFoldHTML('act:' + t.id, false, thinking, steps, events, { bodyLive: 'act-body', metaLive: 'act-meta' }) : '';
  const text = String(m.text || d.answer || '');
  return `<div class="msg assistant final-turn">
    <div class="assistant-head">
      <span class="assistant-avatar sm">${brandMark()}</span>
      <div class="assistant-id"><strong>${esc(personaName())}</strong><small>${esc(mm.label)}模式 · ${clockTime(m.at)}</small></div>
      <span class="state-pill tone-${sm.tone}">${icon(sm.icon)}${esc(sm.label)}</span>
    </div>
    <div class="assistant-content">
      ${fold}
      <div class="assistant-answer md" data-live="main-answer" data-h="${strHash(text)}">${mdHTML(text)}</div>
      ${answerFilesHTML(t)}
      ${proactiveBlockHTML(t)}
      ${findingsInner(t)}
      <div class="turn-foot">
        <button class="report-btn" data-action="open-report" data-id="${esc(t.id)}">${icon('review')}对话报告 <span style="opacity:.6;font-weight:400">HTML / JSON</span></button>
        ${controlButtons(t)}
      </div>
    </div>
  </div>`;
}

function strHash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return s.length + ':' + h;
}

function branchResultHTML(b, t) {
  const st = b.state || 'queued';
  const live = ['queued', 'planning', 'running'].includes(st);
  if (st === 'failed' || st === 'cancelled') {
    const retry = st === 'failed' && b.retryable !== false && t ? `<button class="ctrl-btn branch-retry" data-action="branch-retry" data-id="${esc(t.id)}" data-branch="${esc(b.id)}">${icon('retry')}重试此分支</button>` : '';
    return `<div class="branch-err"><span>${esc(b.error || (st === 'cancelled' ? '子 Agent 已取消' : '子 Agent 执行失败'))}</span>${retry}</div>`;
  }
  const text = String(b.mergedAnswer || b.answer || '');
  if (!text) return `<div class="typing-row"><span class="typing-shimmer">${live ? '正在并行处理…' : '（没有内容）'}</span></div>`;
  const html = mdHTML(text) + (live ? '<span class="stream-caret"></span>' : '');
  return `<div class="assistant-answer md${live ? ' is-streaming' : ''}" data-live="b-answer:${esc(b.id)}" data-h="${strHash(html)}">${html}</div>`;
}

/** 并行分支的回复：按普通助手消息渲染在主对话流里（不弹独立卡片），问题气泡正下方紧跟它自己的回复。 */
function branchCardHTML(t, b) {
  const st = b.state || 'queued';
  const live = ['queued', 'planning', 'running'].includes(st);
  const sm = stateMeta(st);
  const events = Array.isArray(b.events) ? b.events : [];
  const steps = Array.isArray(b.steps) ? b.steps : [];
  const thinking = String(b.thinking || '');
  const fold = thinkFoldHTML('think:b:' + b.id, live, thinking, steps, events, {
    metaText: thinkMetaText(thinking, steps, events),
    bodyLive: 'b-body:' + b.id,
    metaLive: 'b-meta:' + b.id,
  });
  const result = branchResultHTML(b, t);
  const raw = b.mergedAnswer && b.answer ? `<details class="branch-raw"><summary>查看并行分支原始结论</summary><div class="md">${mdHTML(b.answer)}</div></details>` : '';
  return `<div class="msg assistant reply-branch ${live ? 'is-live' : ''}" data-branch="${esc(b.id)}" data-related="${b.related ? '1' : '0'}">
    <div class="assistant-head">
      <span class="assistant-avatar sm">${brandMark()}</span>
      <div class="assistant-id"><strong>${esc(personaName())}</strong><small>${clockTime(b.updatedAt || b.createdAt)} · 并行回复</small></div>
      <span class="state-pill" data-live="b-pill:${esc(b.id)}">${icon(sm.icon)}${esc(sm.label)}</span>
    </div>
    <div class="assistant-content">
      ${fold}
      <div class="branch-result" data-live="b-result:${esc(b.id)}" data-h="${strHash(result)}">${result}</div>
      ${raw}
    </div>
  </div>`;
}

function workspaceFoldHTML(t) {
  const d = t.detail || {};
  const ws = d.workspace && d.workspace.content ? String(d.workspace.content) : '';
  return ws
    ? foldHTML('ws:' + t.id, false, `${icon('book')}共享文件 shared.md<span class="fold-meta">${ws.length} 字符 · 主线与子 Agent 共用</span>`, `<div class="fold-pad md">${mdHTML(ws)}</div>`, 'turn-act ws-fold')
    : '';
}

/** 对话时间线：按「用户气泡 → 它自己的回复」严格配对渲染；后发生的回答永远不会插到前一条回复上面。 */
function turnsHTML(t) {
  const d = t.detail || {};
  const msgs = Array.isArray(d.messages) ? d.messages : null;
  if (!msgs) {
    return (Array.isArray(d.chat) ? d.chat : [])
      .map((m) => (m.role === 'user' ? chatUserBubble(m.text, '继续追问', m.at, '', m.attachments) : chatPlainAssistant({ text: m.text, at: m.at })))
      .join('');
  }
  const branches = new Map((Array.isArray(d.branches) ? d.branches : []).map((b) => [b.id, b]));
  // 把每条助手回复精确绑定到它回答的那条用户消息（replyTo=mid）；旧数据没有 replyTo 时按顺序兜底配对
  const answerFor = new Map();
  const legacy = msgs.filter((m) => m && m.role === 'assistant' && m.text && !m.replyTo);
  for (const m of msgs) {
    if (!m || m.role !== 'user' || m.branch) continue;
    const direct = m.mid ? msgs.find((a) => a && a.role === 'assistant' && a.text && a.replyTo === m.mid) : null;
    if (direct) answerFor.set(m, direct);
    else if (legacy.length) answerFor.set(m, legacy.shift());
  }
  let lastAssistant = null;
  for (const m of msgs) if (m && m.role === 'assistant' && m.text) lastAssistant = m;
  const parts = [];
  const renderedBranches = new Set();
  const liveIdx = liveFollowupIndex(t);
  const completed = t.state === 'completed';
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (!m) continue;
    if (m.role === 'user') {
      const bid = m.branch && m.branch !== 'pending' ? m.branch : null;
      const b = bid ? branches.get(bid) : null;
      if (bid) {
        const chips = `<span class="chip chip-duplex">${icon('flow')}并行追问</span>`;
        parts.push(chatUserBubble(m.text, null, m.at, chips, m.attachments));
        if (b) {
          parts.push(branchCardHTML(t, b));
          renderedBranches.add(b.id);
        }
      } else {
        const mm = modeMeta(t.mode);
        const firstChips = i === 0 ? `<span class="chip">${icon(mm.icon)}${esc(mm.label)}模式</span>${t.targetUrl ? `<span class="chip">${icon('link')}${esc(shortUrl(t.targetUrl))}</span>` : ''}` : '';
        parts.push(chatUserBubble(m.text, i === 0 ? null : '继续追问', m.at, firstChips, m.attachments));
        const ans = answerFor.get(m);
        if (ans) {
          if (completed && ans === lastAssistant) parts.push(finalAnswerMessageHTML(t, ans));
          else parts.push(chatPlainAssistant(ans));
        } else if (i === liveIdx) {
          parts.push(mainLiveBlockHTML(t, m.at));
        }
      }
    }
  }
  // 兼容旧数据：未关联到用户消息的并行分支补在末尾
  for (const b of branches.values()) {
    if (renderedBranches.has(b.id)) continue;
    parts.push(chatUserBubble(b.question || '（并行问题）', null, b.createdAt, `<span class="chip chip-duplex">${icon('flow')}并行追问</span>`, b.attachments));
    parts.push(branchCardHTML(t, b));
  }
  return parts.join('');
}

/** 当前正在处理的主线问题在 messages 里的下标（含首条）：思考折叠/流式回答就挂在这条问题气泡正下方。 */
function liveFollowupIndex(t) {
  if (!t || !ACTIVE_STATES.includes(t.state)) return -1;
  const d = t.detail || {};
  const msgs = Array.isArray(d.messages) ? d.messages : [];
  const answered = (m) => !!msgs.find((a) => a && a.role === 'assistant' && a.text && a.replyTo && m.mid && a.replyTo === m.mid);
  const cur = String((d.runtime && d.runtime.question) || '').trim();
  if (cur) {
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m && m.role === 'user' && !m.branch && String(m.text || '').trim() === cur) return answered(m) ? -1 : i;
    }
  }
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m && m.role === 'user' && !m.branch && !answered(m)) return i;
  }
  return -1;
}

function liveControlsHTML(t) {
  const d = t.detail || {};
  const progress = Math.max(0, Math.min(100, Number(d.progress) || 0));
  const indeterminate = ['queued', 'planning', 'created'].includes(t.state);
  return `<div class="turn-live">
        <div class="pbar ${indeterminate ? 'is-indeterminate' : ''}" data-live="pbar"><i style="width:${progress}%"></i></div>
        <div class="turn-live-row"><span class="turn-live-text" data-live="live-text">${indeterminate ? '准备开始…' : Math.round(progress) + '%'}</span><span class="turn-live-actions">${controlButtons(t)}</span></div>
      </div>`;
}

function streamWrapHTML(d) {
  const text = String((d && d.answer) || '');
  return `<div class="msg assistant stream-wrap" data-live="stream-wrap" ${text ? '' : 'hidden'}><div class="assistant-content">
        <div class="assistant-answer md is-streaming" data-live="main-answer" data-h="${strHash(text)}">${text ? mdHTML(text) + '<span class="stream-caret"></span>' : ''}</div>
      </div></div>`;
}

/** 追加追问正在执行时，挂在追问气泡正下方的实时思考折叠 + 进度 + 流式回答。 */
function mainLiveBlockHTML(t, at) {
  const d = t.detail || {};
  const sm = stateMeta(t.state);
  const mm = modeMeta(t.mode);
  const events = Array.isArray(t.events) ? t.events : [];
  const steps = Array.isArray(d.steps) ? d.steps : [];
  const fold = thinkFoldHTML('act:' + t.id, true, d.thinking || '', steps, events, { bodyLive: 'act-body', metaLive: 'act-meta' });
  const typing = `<div class="typing-row" data-live="typing" ${d.answer ? 'hidden' : ''}><span class="typing-shimmer">正在思考…</span></div>`;
  return `<div class="msg assistant live-turn main-live" data-live="main-live">
    <div class="assistant-head">
      <span class="assistant-avatar">${brandMark()}</span>
      <div class="assistant-id"><strong>${esc(personaName())}</strong><small>${esc(mm.label)}模式 · ${clockTime(at || Date.now())}</small></div>
      <span class="state-pill tone-${sm.tone}">${icon(sm.icon)}${esc(sm.label)}</span>
    </div>
    <div class="assistant-content">
      ${fold}
      ${liveControlsHTML(t)}
      ${streamWrapHTML(d)}
      ${typing}
    </div>
  </div>`;
}

function msgAttachmentsHTML(attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  if (!list.length) return '';
  const chip = (a) => {
    if (!a) return '';
    if (a.kind === 'recording') return `<span class="msg-att is-rec">${icon('record')}<b>${esc(a.title || a.recording?.title || '录制包')}</b><small>${esc(a.summary?.counts ? `${a.summary.counts.actions} 动作 · ${a.summary.counts.requests} 请求` : '录制包')}</small></span>`;
    const risk = a.risk && ['medium', 'high'].includes(a.risk.level) ? `<small class="att-risk is-${esc(a.risk.level)}">${a.risk.level === 'high' ? '高风险' : '需注意'}</small>` : '';
    return `<span class="msg-att">${icon(a.category === 'image' ? 'eye' : a.category === 'executable' ? 'shield' : a.category === 'archive' ? 'inbox' : a.category === 'code' ? 'terminal' : 'book')}<b>${esc(a.name || '附件')}</b><small>${esc(a.detected?.label || a.category || '文件')}</small>${risk}</span>`;
  };
  return `<div class="msg-attachments">${list.map(chip).join('')}</div>`;
}

function chatUserBubble(text, chipLabel, at, extraChips = '', attachments = []) {
  return `<div class="msg user">
    <div class="bubble user-bubble">${esc(text)}</div>
    ${msgAttachmentsHTML(attachments)}
    <div class="msg-meta">${extraChips}${chipLabel ? `<span class="chip">${icon('chat')}${esc(chipLabel)}</span>` : ''}<span>${clockTime(at)}</span></div>
  </div>`;
}

function actBodyHTML(t) {
  const d = t.detail || {};
  const active = ACTIVE_STATES.includes(t.state);
  const events = Array.isArray(t.events) ? t.events : [];
  const steps = Array.isArray(d.steps) ? d.steps : [];
  return thinkBodyHTML(d.thinking || '', steps, events, active);
}

function actMetaHTML(t) {
  const d = t.detail || {};
  const steps = Array.isArray(d.steps) ? d.steps : [];
  const events = Array.isArray(t.events) ? t.events : [];
  return thinkMetaText(d.thinking || '', steps, events);
}

function chatThreadHTML(t) {
  const d = t.detail || {};
  const msgs = Array.isArray(d.messages) ? d.messages : null;
  const completed = t.state === 'completed';
  const failed = ['failed', 'cancelled'].includes(t.state);
  const errorBlock = failed
    ? `<div class="msg assistant"><div class="assistant-content">
        <div class="assistant-error">
          <div class="final-head err">${icon(t.state === 'cancelled' ? 'stop' : 'alert')}${t.state === 'cancelled' ? '已取消' : '执行失败'}</div>
          <div>${esc(d.error?.message || (t.state === 'cancelled' ? '任务已取消，可点击「重试」重新执行这条消息。' : '执行异常终止，请查看执行过程定位原因。'))}</div>
        </div>
        <div class="turn-foot">${controlButtons(t)}</div>
      </div></div>`
    : '';
  const turns = turnsHTML(t);
  const turnsRegion = `<div class="turns-region" data-live="turns" data-struct="${esc(turnsStructSig(t))}" data-h="${strHash(turns)}">${turns}</div>`;
  const wsHtml = workspaceFoldHTML(t);
  const wsRegion = wsHtml ? `<div class="ws-region" data-live="ws" data-h="${strHash(wsHtml)}">${wsHtml}</div>` : `<div class="ws-region" data-live="ws" data-h=""></div>`;
  // 兜底：已完成但历史消息里找不到助手回答（旧数据）时，直接用 d.answer 渲染最终回答
  const hasAssistantMsg = !!(msgs && msgs.some((m) => m && m.role === 'assistant' && m.text));
  const fallback = completed && !hasAssistantMsg ? finalAnswerMessageHTML(t, { text: d.answer || d.summary || '', at: t.updatedAt || t.createdAt }) : '';
  return `<div class="chat-thread">${turnsRegion}${fallback}${wsRegion}${errorBlock}</div>`;
}

/* 审批倒计时环（JS 驱动 path 的 stroke-dashoffset） */
function tickCountdowns() {
  updateRecorderUI();
  $$('.approval-card').forEach((card) => {
    const until = Number(card.dataset.until) || 0;
    const remain = Math.max(0, until - Date.now());
    const pct = Math.max(0, Math.min(1, remain / APPROVAL_WINDOW_MS));
    const arc = $('.cd-arc', card);
    if (arc) arc.style.strokeDashoffset = String(100 - pct * 100);
    const text = $('.cd-text', card);
    if (text) {
      const total = Math.ceil(remain / 1000);
      text.textContent = `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
    }
    card.classList.toggle('is-urgent', remain > 0 && remain < 60000);
  });
}

/* ================================================================== */
/* 隔离无痕录制 · 录制库 · 受控导出                                     */
/* ================================================================== */
function fmtSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  return (v / 1024 / 1024).toFixed(1) + ' MB';
}

function fmtDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function updateRecorderUI() {
  const active = store.recorder?.active || null;
  const btn = $('#recordBtn');
  const label = $('#recordBtnLabel');
  if (btn) {
    btn.classList.toggle('is-recording', !!active);
    btn.classList.toggle('is-busy', !!store.recBusy);
    btn.disabled = !!store.recBusy;
    btn.title = active ? '停止录制：自动整理为结构化文件并附加到输入框，随后关闭无痕窗口' : '录制：自动创建隔离无痕窗口，记录操作与网络并整理成可复用文件';
  }
  if (label) label.textContent = active ? `停止 ${fmtDuration(Date.now() - (active.startedAt || Date.now()))}` : '录制';
  const lib = $('#recLibBtn');
  if (lib) {
    lib.classList.toggle('has-active', !!active);
    lib.title = active ? `录制中 · ${fmtDuration(Date.now() - active.startedAt)} · 点击打开录制与产物` : `录制与产物（${store.recorder?.recordings?.length || 0}）`;
  }
}

function onRecorderEnvelope(prevActiveId) {
  const active = store.recorder?.active || null;
  const liveChanged = !!active !== !!store.prevRecorderActiveId;
  store.prevRecorderActiveId = active?.id || null;
  updateRecorderUI();
  if (liveChanged) updateDock();
  const sig = active ? `a:${active.id}:${active.counts?.actions || 0}:${active.counts?.requests || 0}` : `i:${store.recorder?.recordings?.length || 0}:${store.recorder?.vault?.entries || 0}`;
  if (store.recSig !== sig) {
    store.recSig = sig;
    if (store.tab === 'system') renderSystem();
  }
  if (store.recModal === 'library') renderRecordingsModal();
  if (prevActiveId && !active) {
    // 录制刚刚结束（用户点击停止 / 关闭录制窗口 / 后台自动收尾）：自动整理并附加到输入框
    attachRecordingById(prevActiveId, { auto: true });
  }
}

function showRecorderError(message) {
  store.recModal = 'error';
  store.recError = String(message || '录制失败');
  openModal(`<div class="modal-backdrop is-center" data-action="modal-backdrop">
    <div class="modal modal-sm" role="dialog" aria-modal="true" aria-label="录制提示">
      <div class="modal-head">
        <div class="modal-title">${icon('alert')}<span>无法开始录制</span></div>
        <button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">${icon('stop')}</button>
      </div>
      <div class="modal-body">
        <div class="confirm-text rec-error-text">${esc(store.recError)}</div>
        <div class="rec-error-steps">
          <div><b>1.</b> 打开 <code>chrome://extensions</code>，找到 <b>Chord Harness</b>，进入「详情」。</div>
          <div><b>2.</b> 打开 <b>允许在无痕模式下运行</b>；如果扩展被浏览器停用，点「启用」恢复。</div>
          <div><b>3.</b> 回到这里再次点击「录制」。</div>
        </div>
        <div class="confirm-actions"><button class="btn-ghost" data-action="close-modal">${icon('check')}知道了</button></div>
      </div>
    </div>
  </div>`);
}

async function toggleRecording() {
  if (store.recBusy) return;
  const active = store.recorder?.active;
  if (active) {
    store.recBusy = true;
    updateRecorderUI();
    showToast('正在停止录制并整理结构化产物…', 'info');
    const res = await rpc('recorder.stop', { id: active.id }, 30000);
    store.recBusy = false;
    updateRecorderUI();
    if (res.ok) {
      showToast('录制已停止：正在整理并附加到输入框', 'ok');
      if (res.result?.recordingId) attachRecordingById(res.result.recordingId, { auto: true });
    } else {
      showToast('停止录制失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
    }
    return;
  }
  let startUrl = ($('#urlInput')?.value || '').trim();
  if (!startUrl && /^https?:\/\//i.test(store.activeTab?.url || '')) startUrl = store.activeTab.url;
  if (!/^https?:\/\/[^\s]+$/i.test(startUrl)) startUrl = '';
  store.recBusy = true;
  updateRecorderUI();
  showToast('正在创建隔离无痕窗口…', 'info');
  const res = await rpc('recorder.start', { startUrl }, 30000);
  store.recBusy = false;
  updateRecorderUI();
  if (res.ok) {
    showToast('录制已开始：请在新打开的无痕窗口里操作，完成后回到这里点「停止」', 'ok');
  } else {
    showRecorderError(res.error?.message || res.error?.code || '未知错误');
  }
}

async function attachRecordingById(id, { auto = false } = {}) {
  if (!id) return;
  if (!store.attaching) store.attaching = new Set();
  if (store.attaching.has(id)) return;
  if (store.attachments.some((a) => a.kind === 'recording' && a.recordingId === id)) {
    if (!auto) showToast('这个录制包已经在输入框里了', 'info');
    return;
  }
  if (store.attachments.filter((a) => a.kind === 'recording').length >= 6) {
    showToast('一次最多附加 6 个录制包', 'err');
    return;
  }
  store.attaching.add(id);
  try {
    const res = await rpc('recorder.attach', { id }, 60000);
    if (!res.ok) {
      showToast('读取录制包失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
      return;
    }
    const r = res.result;
    if (!r?.recording) return;
    if (store.attachments.some((a) => a.kind === 'recording' && a.recordingId === id)) return;
    const title = r.recording.title || r.summary?.title || '录制包';
    const counts = r.summary?.counts || {};
    store.attachments.push({
      key: 'recording-' + id,
      id: 'att_rec_' + id,
      kind: 'recording',
      status: 'ready',
      name: `${title}.recording.zip`,
      title,
      recordingId: id,
      summary: r.summary,
      recording: r.recording,
    });
    renderAttachments();
    if (auto) showToast(`录制已整理并附加：${counts.actions || 0} 个动作 · ${counts.requests || 0} 个请求 · ${counts.pages || 0} 个页面`, 'ok');
  } finally {
    store.attaching.delete(id);
  }
}

function recStatusChip(item, isActive) {
  const status = isActive ? 'recording' : item.status || 'stopped';
  if (status === 'recording') return `<span class="rec-badge is-recording">${icon('record')}录制中</span>`;
  return `<span class="rec-badge is-done">${icon('check')}已整理</span>`;
}

function renderRecordingsModal() {
  store.recModal = 'library';
  const list = store.recorder?.recordings || [];
  const active = store.recorder?.active;
  const vault = store.recorder?.vault || {};
  const rows = list
    .map((r) => {
      const running = !!active && active.id === r.id;
      const counts = r.counts || {};
      const red = r.redactions?.total || 0;
      return `<div class="rec-row ${running ? 'is-live' : ''}" data-rec-id="${esc(r.id)}">
        <div class="rec-row-head"><strong>${esc(r.title || '未命名录制')}</strong>${recStatusChip(r, running)}</div>
        <div class="rec-row-meta">${relTime(r.startedAt)} · ${running ? '进行中 ' + fmtDuration(Date.now() - r.startedAt) : fmtDuration((r.endedAt || r.startedAt) - r.startedAt)} · 无痕隔离${r.artifacts?.length ? ` · ${r.artifacts.length} 个结构化文件` : ''}</div>
        <div class="rec-row-stats"><span>${icon('finger')}${counts.actions || 0} 动作</span><span>${icon('network')}${counts.requests || 0} 请求</span><span>${icon('globe')}${counts.pages || 0} 页面</span><span class="rec-red">${icon('shield')}${red ? '已脱敏 ' + red + ' 处' : '无需脱敏'}</span></div>
        <div class="rec-row-actions">
          <button class="mini-btn mini-cyan" data-action="attach-recording" data-id="${esc(r.id)}" ${running ? 'disabled' : ''}>${icon('paperclip')}附加到输入框</button>
          <button class="mini-btn mini-amber" data-action="export-recording" data-id="${esc(r.id)}" ${running ? 'disabled' : ''}>${icon('download')}导出</button>
          <button class="mini-btn mini-rose" data-action="delete-recording" data-id="${esc(r.id)}" ${running ? 'disabled' : ''}>${icon('trash')}删除</button>
        </div>
      </div>`;
    })
    .join('');
  openModal(`<div class="modal-backdrop" data-action="modal-backdrop">
    <div class="modal rec-modal" role="dialog" aria-modal="true" aria-label="录制与产物" id="recordingsModal">
      <div class="modal-head">
        <div class="modal-title">${icon('record')}<span>录制与产物</span></div>
        <button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">${icon('stop')}</button>
      </div>
      <div class="modal-body">
        <div class="rec-intro">
          <div>${icon('lock')}每次录制都在独立的 <b>无痕窗口</b> 里进行，与普通窗口的 Cookie / 登录态隔离；停止后自动关闭录制窗口。</div>
          <div class="rec-vault-line">${icon('key')}会话凭证库：${vault.available ? `AES-256-GCM 已解锁 · ${vault.entries || 0} 条密文` : '不可用'}${vault.ephemeral ? ' · 仅本次浏览器会话有效，退出即清除' : ''}</div>
        </div>
        <div class="rec-list">${rows || `<div class="rec-empty">${icon('inbox')}<div><b>还没有录制</b><span>关闭本窗口，点击输入框下方的「录制」按钮开始。操作过程、页面路径、网络请求与调试日志会自动整理成 HAR 等结构化文件。</span></div></div>`}</div>
        <div class="rec-foot">${icon('shield')}录制落盘前已脱敏 Cookie、密码、Authorization、访问令牌与 API Key；授权还原原始值需在导出时二次确认，并写入本地审计日志。</div>
      </div>
    </div>
  </div>`);
}

function openRecordingsModal() {
  clearToasts();
  renderRecordingsModal();
}

function openExportModal(id) {
  const rec = (store.recorder?.recordings || []).find((x) => x.id === id);
  if (!rec) return showToast('录制不存在或已被删除', 'err');
  clearToasts();
  store.recModal = 'export';
  store.exportTargetId = id;
  renderExportModal();
}

function renderExportModal() {
  const rec = (store.recorder?.recordings || []).find((x) => x.id === store.exportTargetId);
  if (!rec) {
    closeModal();
    return;
  }
  const byScope = rec.redactions?.byScope || {};
  const vault = store.recorder?.vault || {};
  const scopeRows = SENSITIVE_SCOPES_UI.map(([key, label]) => {
    const n = Number(byScope[key] || 0);
    return `<label class="export-scope ${vault.available && n ? '' : 'is-off'}"><input type="checkbox" name="exportScope" value="${key}" ${vault.available && n ? '' : 'disabled'} /><span><b>${esc(label)}</b><small>${n ? `录制中出现 ${n} 处` : '未出现'}</small></span></label>`;
  }).join('');
  openModal(`<div class="modal-backdrop" data-action="modal-backdrop">
    <div class="modal rec-modal" role="dialog" aria-modal="true" aria-label="导出录制" id="exportModal">
      <div class="modal-head">
        <div class="modal-title">${icon('download')}<span>导出 · ${esc(rec.title || '录制')}</span></div>
        <button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">${icon('stop')}</button>
      </div>
      <div class="modal-body">
        <div class="rec-export-sum">
          <span>${icon('finger')}${rec.counts?.actions || 0} 动作</span><span>${icon('network')}${rec.counts?.requests || 0} 请求</span><span>${icon('globe')}${rec.counts?.pages || 0} 页面</span><span>${icon('activity')}${rec.counts?.debugEvents || 0} 调试事件</span>
        </div>
        <div class="fld export-format-row"><label for="exportFormat">导出格式</label>
          <select id="exportFormat">
            <option value="zip">完整录制包 ZIP（manifest + network.har + actions.jsonl + pages.json + debug.jsonl + summary.json + report.md）</option>
            <option value="har">HAR 1.2（仅 network.har）</option>
            <option value="json">结构化 JSON 合集</option>
            <option value="report">可读报告 Markdown</option>
          </select>
        </div>
        <div class="export-block">
          <div class="export-block-head">${icon('shield')}方式一：脱敏导出（推荐）</div>
          <div class="export-desc">Cookie、密码、Authorization、令牌、API Key 与敏感输入保持为占位符，适合直接交给模型、同事或存档。</div>
          <button type="button" class="btn-ghost export-btn" data-action="export-redacted" id="exportRedactedBtn">${icon('download')}导出脱敏版本</button>
        </div>
        <div class="export-block export-danger">
          <div class="export-block-head">${icon('key')}方式二：受控授权导出（含原始敏感值）</div>
          <div class="export-desc">仅在你明确授权的类别上，于导出瞬间用本次会话的加密凭证库还原原始值。授权 5 分钟内单次有效；本次导出会写入本地审计日志。浏览器重启后密文密钥失效，届时无法再还原。</div>
          <div class="export-scopes">${scopeRows}</div>
          <div class="fld export-confirm-row"><label for="exportConfirm">确认短语（请输入「授权导出」）</label><input id="exportConfirm" type="text" maxlength="20" autocomplete="off" placeholder="授权导出" ${vault.available ? '' : 'disabled'} /></div>
          <button type="button" class="btn-danger export-btn" data-action="export-authorized" id="exportAuthorizedBtn" ${vault.available ? '' : 'disabled'}>${icon('key')}授权并导出原始值</button>
          ${vault.available ? '' : '<div class="export-warn">会话凭证库不可用（可能是浏览器刚重启或加密 API 不可用），只能进行脱敏导出。</div>'}
        </div>
        <div class="rec-foot">${icon('info')}导出文件直接下载到本机；后台存储中的录制始终保持脱敏，不会被授权导出改写。</div>
      </div>
    </div>
  </div>`);
}

const SENSITIVE_SCOPES_UI = [
  ['cookies', 'Cookie 与会话'],
  ['tokens', '访问令牌 / API Key'],
  ['passwords', '密码与验证码'],
  ['other', '其他敏感字段'],
];

async function runExport({ authorized = false } = {}) {
  if (store.recBusy) return;
  const id = store.exportTargetId;
  if (!id) return;
  const format = $('#exportFormat')?.value || 'zip';
  let scopes = [];
  let confirmText = '';
  if (authorized) {
    scopes = $$('#exportModal input[name="exportScope"]:checked').map((el) => el.value);
    confirmText = $('#exportConfirm')?.value || '';
    if (!scopes.length) return showToast('请至少勾选一类要授权还原的敏感凭证', 'err');
    if (confirmText.trim() !== '授权导出') return showToast('请在确认框中输入「授权导出」', 'err');
  }
  store.recBusy = true;
  const btns = $$('#exportModal .export-btn');
  btns.forEach((b) => (b.disabled = true));
  try {
    let grantToken = '';
    if (authorized) {
      const grant = await rpc('recorder.authorizeExport', { id, includeSecrets: true, scopes, confirmText }, 15000);
      if (!grant.ok) {
        showToast('授权失败：' + (grant.error?.message || grant.error?.code || '未知错误'), 'err');
        return;
      }
      grantToken = grant.result?.grantToken;
    }
    const params = authorized ? { id, format, includeSecrets: true, scopes, grantToken } : { id, format, includeSecrets: false };
    const res = await rpc('recorder.export', params, 120000);
    if (!res.ok) {
      showToast('导出失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
      return;
    }
    try {
      const saved = saveExport(res.result);
      showToast((authorized ? '授权导出完成并已写入审计日志：' : '脱敏导出完成：') + saved.filename, 'ok');
    } catch (e) {
      showToast('保存文件失败：' + (e?.message || e), 'err');
      return;
    }
    if (authorized) {
      $$('#exportModal input[name="exportScope"]').forEach((el) => (el.checked = false));
      const ci = $('#exportConfirm');
      if (ci) ci.value = '';
    }
  } finally {
    store.recBusy = false;
    btns.forEach((b) => (b.disabled = false));
    // 重新套用凭证库不可用时的禁用状态
    if (store.recModal === 'export') {
      const vaultOk = !!store.recorder?.vault?.available;
      $$('#exportModal input[name="exportScope"]').forEach((el) => {
        const n = Number((store.recorder?.recordings || []).find((r) => r.id === store.exportTargetId)?.redactions?.byScope?.[el.value] || 0);
        if (!vaultOk || !n) el.disabled = true;
      });
      const ab = $('#exportAuthorizedBtn');
      if (ab) ab.disabled = !vaultOk;
      const rb = $('#exportRedactedBtn');
      if (rb) rb.disabled = false;
    }
  }
}

function deleteRecording(id) {
  const rec = (store.recorder?.recordings || []).find((x) => x.id === id);
  if (!rec) return;
  openConfirm({
    title: '删除录制',
    text: `确认删除录制「${rec.title || id}」？录制数据、指纹索引与已附加的草稿都会移除；已导出的文件不受影响。`,
    confirmLabel: '删除录制',
    danger: true,
    onConfirm: async () => {
      const res = await rpc('recorder.remove', { id }, 20000);
      if (res.ok) {
        store.attachments = store.attachments.filter((a) => !(a.kind === 'recording' && a.recordingId === id));
        renderAttachments();
        showToast('录制已删除', 'ok');
        renderRecordingsModal();
      } else showToast('删除失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
    },
  });
}

/* ================================================================== */
/* 多模态输入坞：图片 / 文档 / 代码 / 压缩包 / EXE                      */
/* ================================================================== */
function renderAttachments() {
  const tray = $('#attachTray');
  if (!tray) return;
  const list = store.attachments || [];
  tray.hidden = !list.length;
  if (!list.length) {
    tray.innerHTML = '';
    return;
  }
  tray.innerHTML = list
    .map((a) => {
      if (a.kind === 'recording') {
        const c = a.summary?.counts || {};
        return `<div class="att-chip is-recording" data-key="${esc(a.key)}">
          <button type="button" class="att-main" data-action="preview-attachment" data-key="${esc(a.key)}" title="点击预览或导出录制">
            <span class="att-ico">${icon('record')}</span>
            <span class="att-text"><b>${esc(a.title || a.name || '录制包')}</b><small>录制包 · ${c.actions || 0} 动作 · ${c.requests || 0} 请求 · HAR 1.2</small></span>
          </button>
          <button type="button" class="att-x" data-action="remove-attachment" data-key="${esc(a.key)}" title="移除附件" aria-label="移除附件">${icon('stop')}</button>
        </div>`;
      }
      const busy = a.status === 'analyzing';
      const err = a.status === 'error';
      const risk = a.risk?.level;
      const badge = err ? `<span class="att-risk is-high">解析失败</span>` : busy ? `<span class="att-risk is-busy">沙箱解析中…</span>` : risk === 'high' ? `<span class="att-risk is-high">高风险</span>` : risk === 'medium' ? `<span class="att-risk is-medium">需注意</span>` : a.status === 'ready' ? `<span class="att-risk is-ok">${esc(a.detected?.label || a.category || '已解析')}</span>` : '';
      const ico = err ? 'alert' : a.category === 'image' ? 'eye' : a.category === 'executable' ? 'shield' : a.category === 'archive' ? 'inbox' : a.category === 'code' ? 'terminal' : 'book';
      return `<div class="att-chip ${busy ? 'is-busy' : ''} ${err ? 'is-error' : ''}" data-key="${esc(a.key)}" title="${esc(err ? a.error || '解析失败' : a.name)}">
        <button type="button" class="att-main" data-action="preview-attachment" data-key="${esc(a.key)}">
          <span class="att-ico">${icon(ico)}</span>
          <span class="att-text"><b>${esc(a.name || '文件')}</b><small>${fmtSize(a.size)}${a.sha256 ? ' · ' + a.sha256.slice(0, 10) : ''}</small></span>
        </button>
        ${badge}
        <button type="button" class="att-x" data-action="remove-attachment" data-key="${esc(a.key)}" title="移除附件" aria-label="移除附件">${icon('stop')}</button>
      </div>`;
    })
    .join('');
}

function readyAttachmentPayload() {
  const out = [];
  for (const a of store.attachments || []) {
    if (!a || a.status !== 'ready') continue;
    if (a.kind === 'recording') {
      out.push({ id: a.id, kind: 'recording', name: a.name, title: a.title, recordingId: a.recordingId, summary: a.summary, recording: a.recording });
    } else {
      out.push({
        id: a.id, kind: 'file', name: a.name, size: a.size, mime: a.mime, category: a.category, ext: a.ext, sha256: a.sha256,
        detected: a.detected, text: a.text, preview: a.preview, truncated: a.truncated, metadata: a.metadata, sandbox: a.sandbox, risk: a.risk, warnings: a.warnings, visionDataUrl: a.visionDataUrl,
      });
    }
  }
  return out;
}

async function addFiles(fileList) {
  const files = [...(fileList || [])].filter(Boolean);
  if (!files.length) return;
  const limits = getFileLimits();
  const existingFiles = store.attachments.filter((a) => a.kind === 'file').length;
  const room = Math.max(0, limits.maxFiles - existingFiles);
  if (room <= 0) {
    showToast(`一次最多附加 ${limits.maxFiles} 个文件`, 'err');
    return;
  }
  if (files.length > room) showToast(`附件数量超过上限，只接收前 ${room} 个文件`, 'err');
  let total = store.attachments.reduce((n, a) => n + (a.kind === 'file' ? Number(a.size) || 0 : 0), 0);
  for (const file of files.slice(0, room)) {
    if (file.size > limits.maxFileBytes) {
      showToast(`「${file.name}」超过单文件上限 ${Math.round(limits.maxFileBytes / 1024 / 1024)} MB，已跳过`, 'err');
      continue;
    }
    if (total + file.size > limits.maxTotalBytes) {
      showToast(`附件总大小超过 ${Math.round(limits.maxTotalBytes / 1024 / 1024)} MB，已停止添加`, 'err');
      break;
    }
    total += file.size;
    const key = 'file-' + ++store.attachSeq;
    const entry = { key, id: 'att_' + key, kind: 'file', status: 'analyzing', name: file.name, size: file.size, mime: file.type || '' };
    store.attachments.push(entry);
    renderAttachments();
    analyzeFileInSandbox(file)
      .then((result) => {
        const idx = store.attachments.findIndex((a) => a.key === key);
        if (idx < 0) return;
        store.attachments[idx] = { ...result, key, id: entry.id, kind: 'file', status: 'ready' };
        renderAttachments();
        if (result.risk?.level === 'high') showToast(`「${result.name}」已被隔离沙箱标记为高风险：${result.risk.findings?.[0]?.title || '请查看分析'}（未执行）`, 'info');
      })
      .catch((err) => {
        const cur = store.attachments.find((a) => a.key === key);
        if (!cur) return;
        cur.status = 'error';
        cur.error = String(err?.message || err);
        renderAttachments();
        showToast(`「${file.name}」解析失败：${cur.error}`, 'err');
      });
  }
  updateDock();
}

function removeAttachment(key) {
  store.attachments = store.attachments.filter((a) => a.key !== key);
  renderAttachments();
  updateDock();
}

function clearAttachments() {
  store.attachments = [];
  renderAttachments();
}

function previewAttachment(key) {
  const a = (store.attachments || []).find((x) => x.key === key);
  if (!a) return;
  if (a.kind === 'recording') {
    openExportModal(a.recordingId);
    return;
  }
  if (a.status === 'analyzing') return showToast('沙箱还在解析这个文件，请稍等…', 'info');
  if (a.status === 'error') return showToast('解析失败：' + (a.error || '未知错误'), 'err');
  clearToasts();
  store.recModal = 'preview';
  store.previewAttachmentKey = key;
  const findings = (a.risk?.findings || []).map((f) => `<li><b>[${esc(f.severity)}] ${esc(f.title)}</b>${f.detail ? '：' + esc(String(f.detail).slice(0, 400)) : ''}</li>`).join('');
  const text = String(a.text || '');
  const preview = text ? text.slice(0, 5000) + (text.length > 5000 ? '\n…（预览截取前 5000 字符，完整提取内容已随附件进入 Agent 输入）' : '') : '（此文件没有可读文本内容；图片仅提供元数据/视觉输入，二进制仅保留哈希与识别结果）';
  const meta = { 检测类型: a.detected?.label, 分类: a.category, MIME: a.mime, 'SHA-256': a.sha256, 沙箱: a.sandbox, 图片元数据: a.metadata?.image, PE摘要: a.metadata?.pe ? { 格式: a.metadata.pe.format, 架构: a.metadata.pe.machineName, 子系统: a.metadata.pe.subsystem, 可疑API: a.metadata.pe.suspiciousApis, 签名: a.metadata.pe.signature, 加壳迹象: a.metadata.pe.packerHints } : undefined };
  openModal(`<div class="modal-backdrop" data-action="modal-backdrop">
    <div class="modal rec-modal" role="dialog" aria-modal="true" aria-label="附件取证预览">
      <div class="modal-head">
        <div class="modal-title">${icon('shield')}<span>${esc(a.name)}</span></div>
        <button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">${icon('stop')}</button>
      </div>
      <div class="modal-body">
        <div class="rec-export-sum"><span>${fmtSize(a.size)}</span><span>${esc(a.detected?.label || a.category || '')}</span><span class="att-risk is-${esc(a.risk?.level || 'low')}">风险：${esc(a.risk?.level || 'low')} ${a.risk?.score || 0}/100</span></div>
        <div class="export-desc" style="margin:8px 0">${icon('lock')}隔离沙箱：不执行、不联网、不写磁盘。EXE 等可执行文件只做静态结构分析，未执行任何指令。</div>
        ${findings ? `<div class="export-block"><div class="export-block-head">${icon('alert')}风险发现</div><ul class="att-findings">${findings}</ul></div>` : ''}
        ${(a.warnings || []).length ? `<div class="export-warn">${a.warnings.map((w) => esc(w)).join('<br>')}</div>` : ''}
        <details class="att-meta"><summary>技术元数据</summary><pre>${esc(JSON.stringify(meta, null, 2))}</pre></details>
        <div class="export-block"><div class="export-block-head">${icon('book')}提取内容预览</div><pre class="att-preview">${esc(preview)}</pre></div>
      </div>
    </div>
  </div>`);
}

/* ================================================================== */
/* 底部输入坞                                                          */
/* ================================================================== */
function updateDock() {
  const t = selectedTask();
  const mm = modeMeta(store.composerMode);
  const modeBtn = $('#modeBtn');
  const urlBtn = $('#urlBtn');
  const urlRow = $('#urlRow');
  const stopBtn = $('#stopBtn');
  const sessionCtx = $('#sessionCtx');
  if (!modeBtn) return;

  modeBtn.hidden = !!t;
  const recActive = !!store.recorder?.active;
  if (urlBtn) urlBtn.hidden = !!t || recActive;

  const modeIco = $('#modeBtnIco');
  if (modeIco) modeIco.innerHTML = icon(mm.icon);
  const modeLabel = $('#modeBtnLabel');
  if (modeLabel) modeLabel.textContent = mm.label;

  const urlVal = ($('#urlInput')?.value || '').trim();
  if (urlBtn) {
    urlBtn.classList.toggle('is-on', !!(store.urlOpen || urlVal));
    const ul = $('#urlBtnLabel');
    if (ul) ul.textContent = urlVal ? '已指定' : '目标地址';
  }
  if (urlRow) urlRow.hidden = !!t || !(store.urlOpen || !!urlVal);

  const activeTask = !!t && ['created', 'queued', 'planning', 'running', 'retrying', 'blocked', 'paused', 'cancel_requested'].includes(t.state);
  if (stopBtn) stopBtn.hidden = !activeTask;

  if (sessionCtx) {
    if (t) sessionCtx.textContent = `追加到「${t.goal.slice(0, 10)}${t.goal.length > 10 ? '…' : ''}」`;
    else sessionCtx.textContent = '';
  }

  const providers = store.snapshot.providers || [];
  const activeProv = providers.find((p) => p.id === store.snapshot.activeId) || providers.find((p) => p.active) || providers[0];
  const mp = $('#modelPillLabel');
  if (mp) mp.textContent = activeProv ? activeProv.name : '未配置模型';

  const ta = $('#goalInput');
  if (ta) {
    ta.placeholder = t
      ? t.state === 'blocked'
        ? '可以补充说明，或直接点上方批准 / 拒绝…'
        : '继续追问，或让它做下一件事（Enter 发送）…'
      : '和 Chord 聊聊，或直接让它去做什么…';
  }

  renderModeMenu();
  updateSessionBar();
  updateRecorderUI();
}

function renderModeMenu() {
  const menu = $('#modeMenu');
  if (!menu) return;
  const open = store.modeMenuOpen && !selectedTask();
  menu.hidden = !open;
  if (!open) {
    menu.innerHTML = '';
    return;
  }
  menu.innerHTML = Object.keys(MODE_META)
    .map(
      (k) =>
        `<button type="button" class="${k === store.composerMode ? 'is-on' : ''}" data-action="pick-mode" data-mode="${k}">${icon(MODE_META[k].icon)}<span>${MODE_META[k].label}模式</span><small>${MODE_META[k].desc}</small></button>`,
    )
    .join('');
}

function setComposerMode(mode) {
  store.composerMode = MODE_META[mode] ? mode : 'auto';
  saveDraft();
  updateDock();
}

function setSubmitting(on) {
  const btn = $('#submitBtn');
  if (!btn) return;
  btn.disabled = on;
  btn.classList.toggle('is-busy', on);
  const ic = $('#sendIco');
  if (ic) ic.innerHTML = icon(on ? 'refresh' : 'arrowUp');
}

/* ================================================================== */
/* 运行图（纯 SVG path 绘制 + 流动数据包特效）                          */
/* ================================================================== */
const MAP_W = 380;
const MAP_H = 580;
const MAP_CORE = { x: 190, y: 290 };
const MAP_DOT_RX = 118;
const MAP_DOT_RY = 152;
const MAP_EVT_RX = 170;
const MAP_EVT_RY = 232;
const MAP_EVT_SLOTS = 10;

const MAP_NODES = [
  { id: 'core', x: 190, y: 290, w: 132, h: 132, label: '运行核心', sub: '待机', icon: 'orbit', title: '运行核心', desc: '当前任务的整体运行状态与完成进度。', tags: ['实时状态', '完成进度'] },
  { id: 'steps', label: '步骤', sub: '待命', icon: 'route', title: '步骤进度', desc: '当前任务已完成的步骤与总步骤。', tags: ['步骤', '进度'] },
  { id: 'model', label: '模型', sub: '待命', icon: 'cpu', title: '模型响应', desc: '当前模型请求与流式输出状态。', tags: ['模型', '流式'] },
  { id: 'tool', label: '工具', sub: '待命', icon: 'zap', title: '工具执行', desc: '当前正在执行的浏览器工具。', tags: ['工具', '执行'] },
  { id: 'branch', label: '并行分支', sub: '无并行分支', icon: 'flow', title: '并行分支', desc: '并行子任务的运行与完成情况。', tags: ['并行', '分支'] },
  { id: 'memory', label: '记忆', sub: '待命', icon: 'db', title: '长期记忆', desc: '已保存的长期记忆数量与提炼状态。', tags: ['记忆', '偏好'] },
  { id: 'events', label: '事件', sub: '待命', icon: 'activity', title: '运行事件', desc: '当前任务产生的事件数量与状态版本。', tags: ['事件', '遥测'] },
];
const MAP_NODE_BY_ID = Object.fromEntries(MAP_NODES.map((n) => [n.id, n]));
const MAP_SATS = MAP_NODES.filter((n) => n.id !== 'core');
const MAP_DOT_ANGLE = { steps: -90, model: -30, tool: 30, branch: 90, memory: 150, events: 210 };

function mapDotPos(id) {
  if (id === 'core') return MAP_CORE;
  const a = ((MAP_DOT_ANGLE[id] ?? 0) * Math.PI) / 180;
  return { x: +(MAP_CORE.x + Math.cos(a) * MAP_DOT_RX).toFixed(1), y: +(MAP_CORE.y + Math.sin(a) * MAP_DOT_RY).toFixed(1) };
}
function mapEvtPos(i) {
  const a = ((-90 + i * (360 / MAP_EVT_SLOTS)) * Math.PI) / 180;
  return { x: +(MAP_CORE.x + Math.cos(a) * MAP_EVT_RX).toFixed(1), y: +(MAP_CORE.y + Math.sin(a) * MAP_EVT_RY).toFixed(1) };
}
function mapLinkPath(from, to, startR, endR) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const x1 = from.x + ux * startR;
  const y1 = from.y + uy * startR;
  const x2 = to.x - ux * endR;
  const y2 = to.y - uy * endR;
  return `M${x1.toFixed(1)} ${y1.toFixed(1)}L${x2.toFixed(1)} ${y2.toFixed(1)}`;
}

const MAP_EDGES = [
  ...MAP_SATS.map((n) => ({ id: 'e-' + n.id, evt: null, d: mapLinkPath(mapDotPos(n.id), MAP_CORE, 21, 82) })),
  ...Array.from({ length: MAP_EVT_SLOTS }, (_, i) => ({ id: 'e-evt-' + i, evt: i, d: mapLinkPath(mapEvtPos(i), MAP_CORE, 5, 88) })),
];
const MAP_PACKETS = MAP_EDGES.map((e, i) => [e.id, 1.5 + (i % 4) * 0.3, -((i * 0.37) % 2)]);

function buildMapSVG() {
  const cx = MAP_CORE.x;
  const cy = MAP_CORE.y;
  // HUD 背景：同心刻度环、星点、网格、角标、扫描线（纯装饰）
  const ringTicks = [];
  for (let a = 0; a < 360; a += 5) {
    const rad = (a * Math.PI) / 180;
    const r1 = 150;
    const r2 = a % 30 === 0 ? 140 : a % 15 === 0 ? 143 : 146;
    ringTicks.push(`M${(cx + Math.cos(rad) * r1).toFixed(1)} ${(cy + Math.sin(rad) * r1).toFixed(1)}L${(cx + Math.cos(rad) * r2).toFixed(1)} ${(cy + Math.sin(rad) * r2).toFixed(1)}`);
  }
  const stars = [];
  for (let i = 0; i < 54; i++) {
    const a = (i * 137.5 * Math.PI) / 180;
    const rr = 52 + ((i * 53) % 150);
    const x = cx + Math.cos(a) * rr * 0.6;
    const y = cy + Math.sin(a) * rr;
    stars.push(`M${x.toFixed(1)} ${y.toFixed(1)}h0.7`);
  }
  const corners = [
    [10, 12, 1, 1],
    [MAP_W - 10, 12, -1, 1],
    [10, MAP_H - 12, 1, -1],
    [MAP_W - 10, MAP_H - 12, -1, -1],
  ]
    .map(([x, y, sx, sy]) => `<path class="hud-corner" d="M${x + sx * 20} ${y}H${x}V${y + sy * 20}"/>`)
    .join('');
  const grid = (() => {
    const g = [];
    for (let y = 56; y < MAP_H; y += 56) g.push(`M14 ${y}H${MAP_W - 14}`);
    for (let x = 42; x < MAP_W; x += 56) g.push(`M${x} 14V${MAP_H - 14}`);
    return g.join('');
  })();
  const edges = MAP_EDGES.map(
    (e) =>
      `<path id="${e.id}" class="hmap-edge${e.evt != null ? ' hmap-evtedge' : ''}" data-edge="${e.id}" d="${e.d}"/><path class="hmap-draw${e.evt != null ? ' is-evt' : ''}" data-edge="${e.id}" d="${e.d}" pathLength="1"/>`,
  ).join('');
  const packets = MAP_PACKETS.map(
    ([edge, dur, begin]) =>
      `<path class="hmap-packet" data-edge="${edge}" d="M0 -2.4L2.4 0L0 2.4L-2.4 0Z"><animateMotion dur="${dur}s" begin="${begin}s" repeatCount="indefinite"><mpath href="#${edge}"/></animateMotion></path>`,
  ).join('');
  const dots = MAP_SATS.map((n) => {
    const p = mapDotPos(n.id);
    return `<g class="hmap-node hmap-dot" data-id="${n.id}" data-action="map-node" transform="translate(${p.x} ${p.y})" tabindex="0" role="button" aria-label="${esc(n.title)}">
      <path class="hmap-dot-halo" d="${circle(0, 0, 32)}"/>
      <path class="hmap-node-bg" d="${circle(0, 0, 20)}"/>
      <path class="hmap-node-glow" d="${circle(0, 0, 20)}"/>
      <path class="hmap-node-ico" transform="translate(-6.6 -6.6) scale(0.55)" d="${ICONS[n.icon]}"/>
      <path class="hmap-led" d="M13 -15l2.2 2.2l-2.2 2.2l-2.2 -2.2z"/>
      <text class="hmap-dot-label" x="0" y="36">${esc(n.label)}</text>
      <text class="hmap-sub" data-sub="${n.id}" x="0" y="47" style="font-size:5.6px">${esc(n.sub || '')}</text>
    </g>`;
  }).join('');
  const evts = Array.from({ length: MAP_EVT_SLOTS }, (_, i) => {
    const p = mapEvtPos(i);
    return `<g class="hmap-evt" data-evt="${i}" transform="translate(${p.x} ${p.y})">
      <title></title>
      <path class="hmap-evt-halo" d="${circle(0, 0, 11)}"/>
      <path class="hmap-evt-dot" d="${circle(0, 0, 3.6)}"/>
      <path class="hmap-evt-ring" d="${circle(0, 0, 6.5)}"/>
    </g>`;
  }).join('');
  const hex = 'M0 -54L46 -27V27L0 54L-46 27V-27Z';
  const core = `<g class="hmap-node hmap-core" data-id="core" data-action="map-node" transform="translate(${cx} ${cy})" tabindex="0" role="button" aria-label="运行核心">
    <path class="hud-core-halo" d="${circle(0, 0, 98)}"/>
    <path class="hud-core-ring r1" d="${circle(0, 0, 84)}"/>
    <path class="hud-core-ring r2" d="${circle(0, 0, 70)}" pathLength="100" stroke-dasharray="100" stroke-dashoffset="100" data-progress="core"/>
    <g><animateTransform attributeName="transform" type="rotate" from="0 0 0" to="360 0 0" dur="22s" repeatCount="indefinite"/><path class="hud-core-arc" d="${circle(0, 0, 76)}" pathLength="360" stroke-dasharray="34 326"/><path class="hud-core-arc a2" d="${circle(0, 0, 90)}" pathLength="360" stroke-dasharray="12 348"/></g>
    <g><animateTransform attributeName="transform" type="rotate" from="360 0 0" to="0 0 0" dur="34s" repeatCount="indefinite"/><path class="hud-core-arc a3" d="${circle(0, 0, 62)}" pathLength="360" stroke-dasharray="22 338"/></g>
    <path class="hmap-node-bg" d="${hex}"/>
    <path class="hmap-node-glow" d="${hex}"/>
    <path class="hmap-led" d="M0 -58l3 3l-3 3l-3 -3z"/>
    <path class="hmap-node-ico" transform="translate(-10 -30) scale(0.82)" d="${ICONS.orbit}"/>
    <text class="hmap-core-label" x="0" y="10">运行核心</text>
    <text class="hmap-sub" data-sub="core" x="0" y="23" style="font-size:5.8px">待机</text>
    <path class="hmap-tick" d="M-18 36H18"/>
  </g>`;
  return `<svg class="hud-map" viewBox="0 0 ${MAP_W} ${MAP_H}" role="img" aria-label="运行遥测图">
    <ellipse cx="${cx}" cy="${cy}" rx="176" ry="226" fill="url(#gOrb)" opacity="0.22" filter="url(#fSoft)"/>
    <path class="hud-stars" d="${stars.join('')}"/>
    <path class="hud-rings" d="${circle(cx, cy, 150)}${circle(cx, cy, 116)}${circle(cx, cy, 96)}"/>
    <path class="hud-ticks" d="${ringTicks.join('')}"/>
    <g class="hud-rot" style="transform-origin:${cx}px ${cy}px"><path class="hud-arc" d="${circle(cx, cy, 140)}" pathLength="360" stroke-dasharray="36 324"/><path class="hud-arc thin" d="${circle(cx, cy, 124)}" pathLength="360" stroke-dasharray="14 346"/></g>
    <g class="hud-rot rev" style="transform-origin:${cx}px ${cy}px"><path class="hud-arc a2" d="${circle(cx, cy, 158)}" pathLength="360" stroke-dasharray="24 336"/></g>
    <path class="hud-grid" d="${grid}"/>
    ${corners}
    <g class="hud-scan"><path d="M16 0H${MAP_W - 16}"/></g>
    <text class="hud-tag" x="18" y="${MAP_H - 16}">RUNTIME TELEMETRY</text>
    <text class="hud-tag" x="${MAP_W - 18}" y="${MAP_H - 16}" text-anchor="end">LIVE</text>
    ${edges}${packets}${evts}${dots}${core}
  </svg>
  <div class="map-legend">
    <span style="--c:var(--cyan)"><i></i>活跃连线</span>
    <span style="--c:var(--lime)"><i></i>已完成</span>
    <span style="--c:var(--amber)"><i></i>等待</span>
    <span style="--c:#66779a"><i></i>待命</span>
    <span>点击圆点查看实时详情</span>
  </div>`;
}

const RUNTIME_PHASE_LABEL = {
  queued: '排队中',
  planning: '规划中',
  model: '等待模型响应',
  thinking: '模型思考中',
  streaming: '模型流式输出',
  tool: '调用工具',
  analyzing: '分析工具结果',
  merge: '审查合并子 Agent',
  local: '本机处理',
  deliver: '整理交付',
  running: '执行中',
  'waiting-branches': '等待并行子 Agent',
  done: '已完成',
  error: '执行失败',
  cancelled: '已取消',
  paused: '已暂停',
  idle: '空闲',
};
const MAP_SUB = Object.fromEntries(MAP_NODES.map((n) => [n.id, n.sub || '']));
const MAP_TOOL_KIND = {
  run_script: 'coder',
  current_tab: 'research',
  list_tabs: 'research',
  read_page: 'research',
  read_console: 'research',
  read_network: 'research',
  shared_file: 'research',
  click_element: 'browser',
  type_text: 'browser',
  navigate: 'browser',
  scroll_page: 'browser',
  reload_page: 'browser',
};
function mapToolKind(name) {
  return MAP_TOOL_KIND[name] || 'browser';
}

/** 依据引擎写入的 task.detail.runtime / branches[].runtime 推导真实运行态（不再用状态表假装点亮）。 */
/** 依据引擎写入的 task.detail.runtime / branches[].runtime 推导遥测面板的真实状态。 */
function computeMapState(task) {
  const nodes = {};
  const put = (id, status, sub) => {
    nodes[id] = { status, sub: sub == null || sub === '' ? MAP_NODE_BY_ID[id].sub : String(sub) };
  };
  const edges = new Set();
  const flow = new Set();
  if (!task) {
    MAP_NODES.forEach((n) => put(n.id, 'idle', n.sub));
    return { nodes, edges, flow, phase: 'idle', model: null, tool: null, memoryBusy: false, runningBranches: [], branches: [], events: [], steps: [], progressPct: 0 };
  }
  const d = task.detail || {};
  const rt = d.runtime && typeof d.runtime === 'object' ? d.runtime : {};
  const activeTask = ACTIVE_STATES.includes(task.state);
  const completed = task.state === 'completed';
  const failed = task.state === 'failed';
  const cancelled = task.state === 'cancelled';
  const paused = task.state === 'paused';
  const sm = stateMeta(task.state);
  const branches = Array.isArray(d.branches) ? d.branches : [];
  const runningBranches = branches.filter((b) => ['queued', 'planning', 'running'].includes(b.state));
  const events = Array.isArray(task.events) ? task.events : [];
  const steps = Array.isArray(d.steps) ? d.steps : [];
  const doneSteps = steps.filter((s) => s.status === 'done').length;
  const activeStep = steps.find((s) => s.status === 'active');
  const phase = rt.phase || (completed ? 'done' : activeTask ? (task.state === 'planning' ? 'planning' : 'running') : failed ? 'error' : cancelled ? 'cancelled' : paused ? 'paused' : 'idle');
  const memoryBusy = !!(rt.memory && rt.memory.busy);
  const mainTool = rt.tool || null;
  const branchTool = runningBranches.map((b) => b.runtime && b.runtime.tool).find(Boolean) || null;
  const tool = activeTask ? mainTool || branchTool : null;
  const mainModel = rt.model && rt.model.streaming ? rt.model : null;
  const branchModel = runningBranches.map((b) => b.runtime && b.runtime.model).find((m) => m && m.streaming) || null;
  const model = activeTask ? mainModel || branchModel : null;
  const lastTool = rt.lastTool || branches.map((b) => b.runtime && b.runtime.lastTool).filter(Boolean).pop() || null;
  const memCount = (store.snapshot.memory || []).length;
  const progressPct = completed ? 100 : steps.length ? Math.round(((doneSteps + (activeStep ? 0.5 : 0)) / steps.length) * 100) : activeTask ? Math.max(0, Math.min(99, Number(d.progress) || 0)) : 0;

  put('core', activeTask ? 'active' : completed ? 'done' : failed ? 'fail' : cancelled || paused ? 'wait' : 'idle', activeTask ? RUNTIME_PHASE_LABEL[phase] || sm.label : sm.label);
  put('steps', activeStep || (activeTask && phase === 'planning') ? 'active' : completed && steps.length ? 'done' : 'idle', steps.length ? `${doneSteps}/${steps.length} 步` : phase === 'planning' ? '拆解中…' : '待命');
  put('model', activeTask && (model || ['model', 'thinking', 'streaming'].includes(phase)) ? 'active' : 'idle', model ? `${String(model.name || '模型').slice(0, 12)}${model.streaming ? ' · 流式' : ''}` : activeTask && phase === 'model' ? '请求中…' : '待命');
  put('tool', tool ? 'active' : 'idle', tool ? String(tool.label || tool.name || '工具').slice(0, 12) : lastTool ? `上次 ${String(lastTool.label || lastTool.name || '').slice(0, 8)}` : '待命');
  put('branch', runningBranches.length ? 'active' : phase === 'waiting-branches' ? 'wait' : completed && branches.length ? 'done' : 'idle', branches.length ? `${runningBranches.length} 运行 · ${branches.length} 总` : '无并行分支');
  put('memory', memoryBusy ? 'active' : rt.memory && rt.memory.finishedAt && !memoryBusy ? 'done' : 'idle', memoryBusy ? '提炼中…' : `${memCount} 条`);
  put('events', activeTask ? 'active' : 'idle', activeTask ? `${events.length} 条 · rev ${task.rev}` : completed ? `${events.length} 条` : '待命');

  const addEdge = (id, lit, isFlow) => {
    if (!lit) return;
    edges.add(id);
    if (isFlow) flow.add(id);
  };
  addEdge('e-steps', nodes.steps.status === 'active' || nodes.steps.status === 'done', nodes.steps.status === 'active');
  addEdge('e-model', nodes.model.status === 'active', nodes.model.status === 'active');
  addEdge('e-tool', nodes.tool.status === 'active', nodes.tool.status === 'active');
  addEdge('e-branch', nodes.branch.status === 'active' || nodes.branch.status === 'done' || nodes.branch.status === 'wait', nodes.branch.status === 'active');
  addEdge('e-memory', memoryBusy || nodes.memory.status === 'done', memoryBusy);
  addEdge('e-events', activeTask, activeTask);
  // 运行事件圆点：运行中把最近的事件逐条连线到核心
  if (activeTask) {
    const n = Math.min(events.length, MAP_EVT_SLOTS);
    for (let i = 0; i < n; i++) {
      edges.add('e-evt-' + i);
      flow.add('e-evt-' + i);
    }
  }
  return { nodes, edges, flow, phase, model, tool, memoryBusy, runningBranches, branches, events, steps, progressPct };
}

function ensureMapBuilt() {
  const root = $('#mapSvg');
  if (!root || root.dataset.built === '1') return;
  root.dataset.built = '1';
  root.innerHTML = buildMapSVG();
  renderMapInfo();
}

function focusTaskForMap() {
  const tasks = store.snapshot.tasks || [];
  const sel = selectedTask();
  if (sel && ACTIVE_STATES.includes(sel.state)) return sel;
  const active = tasks.find((t) => ACTIVE_STATES.includes(t.state));
  return active || sel || tasks[0] || null;
}

function updateMap() {
  ensureMapBuilt();
  const root = $('#mapSvg');
  if (!root) return;
  const task = focusTaskForMap();
  const ms = computeMapState(task);
  $$('.hmap-node', root).forEach((g) => {
    const id = g.dataset.id;
    const st = ms.nodes[id] || { status: 'idle' };
    g.classList.toggle('is-lit', st.status === 'active');
    g.classList.toggle('is-active', st.status === 'active');
    g.classList.toggle('is-done', st.status === 'done');
    g.classList.toggle('is-warn', st.status === 'wait');
    g.classList.toggle('is-fail', st.status === 'fail');
    g.classList.toggle('is-idle', st.status === 'idle');
    g.classList.toggle('is-sel', id === store.mapNode);
    const subEl = g.querySelector('[data-sub]');
    if (subEl && subEl.textContent !== st.sub) subEl.textContent = st.sub;
  });
  const arc = root.querySelector('[data-progress="core"]');
  if (arc) arc.style.strokeDashoffset = String(100 - Math.max(0, Math.min(100, Number(ms.progressPct) || 0)));
  $$('.hmap-edge', root).forEach((p) => {
    p.classList.toggle('is-lit', ms.edges.has(p.id));
    p.classList.toggle('is-live', ms.flow.has(p.id));
  });
  $$('.hmap-draw', root).forEach((p) => {
    p.classList.toggle('is-live', ms.flow.has(p.dataset.edge));
  });
  $$('.hmap-packet', root).forEach((c) => c.classList.toggle('is-live', ms.flow.has(c.dataset.edge)));
  // 外圈事件圆点：每个点对应最近一条真实事件，运行中点亮并连线到核心
  const evts = Array.isArray(ms.events) ? ms.events : [];
  const liveTask = !!task && ACTIVE_STATES.includes(task.state);
  $$('.hmap-evt', root).forEach((g) => {
    const i = Number(g.dataset.evt);
    const ev = evts[evts.length - 1 - i];
    const on = !!ev && liveTask;
    g.classList.toggle('has-evt', !!ev);
    g.classList.toggle('is-live', on);
    const tt = g.querySelector('title');
    const txt = ev ? String(ev.text || '').replace(/\s+/g, ' ').slice(0, 120) : '';
    if (tt && tt.textContent !== txt) tt.textContent = txt;
  });
  renderMapLive(task, ms);
  renderMapInfo(task, ms);
}

function renderMapLive(task, ms) {
  const el = $('#mapLive');
  if (!el) return;
  if (!task) {
    el.innerHTML = `<span class="ml-dot"></span><b>实时</b><span class="ml-item">当前没有任务在运行</span>`;
    return;
  }
  const sm = stateMeta(task.state);
  const live = ACTIVE_STATES.includes(task.state);
  const d = task.detail || {};
  const items = [`<span class="ml-item ml-state tone-${sm.tone}">${icon(sm.icon)}${esc(sm.label)}</span>`];
  if (ms.phase && ms.phase !== 'idle' && ms.phase !== 'done' && RUNTIME_PHASE_LABEL[ms.phase]) items.push(`<span class="ml-item">阶段：${esc(RUNTIME_PHASE_LABEL[ms.phase])}</span>`);
  if (ms.model && ms.model.name) items.push(`<span class="ml-item">模型：${esc(ms.model.name)}${ms.model.streaming ? ' · 流式输出' : ''}</span>`);
  if (ms.tool) items.push(`<span class="ml-item">工具：${esc(ms.tool.label || ms.tool.name)}</span>`);
  items.push(`<span class="ml-item">并行分支：${ms.runningBranches.length} 运行 / ${ms.branches.length} 总</span>`);
  if (ms.memoryBusy) items.push(`<span class="ml-item">记忆提炼中</span>`);
  if (task.state === 'failed' && d.error?.message) items.push(`<span class="ml-item ml-err">原因：${esc(String(d.error.message).slice(0, 26))}</span>`);
  el.innerHTML = `<span class="ml-dot ${live ? 'is-live' : ''}"></span><b>${live ? '实时运行中' : '最近一次任务'}</b>${items.join('')}`;
}

function renderMapInfo(task, ms) {
  const info = $('#mapInfo');
  if (!info) return;
  const n = MAP_NODES.find((x) => x.id === store.mapNode) || MAP_NODES[0];
  const st = (ms || computeMapState(task)).nodes[n.id] || { status: 'idle', sub: n.sub };
  const statusMap = {
    active: ['当前活跃', 'tone-cyan'],
    done: ['本任务已完成', 'tone-lime'],
    wait: ['等待中', 'tone-amber'],
    fail: ['执行失败', 'tone-rose'],
    idle: ['待命', 'tone-muted'],
  };
  const [label, tone] = statusMap[st.status] || statusMap.idle;
  info.innerHTML = `<div class="mi-title">${icon(n.icon)}${esc(n.title)}<span class="state-pill ${tone}" style="margin-left:auto">${label}</span></div>
    <div class="mi-live">${icon('activity')}<span>${esc(st.sub || '')}</span></div>
    <div class="mi-desc">${esc(n.desc)}</div>
    <div class="mi-tags">${n.tags.map((t) => `<span class="chip">${esc(t)}</span>`).join('')}</div>`;
}

/* ================================================================== */
/* 模型路由                                                            */
/* ================================================================== */
function ensureProvidersBuilt() {
  const root = $('#providersView');
  if (!root || root.dataset.built === '1') return;
  root.dataset.built = '1';
  root.innerHTML = `<div class="section-head reveal">
      <div><span class="kicker">${icon('cpu')}统一模型路由</span><h2>按能力 · 成本 · 延迟选择模型</h2></div>
      <span class="live-tag"><i></i>MODELS</span>
    </div>
    <div id="provList"></div>
    <div class="card form-card glow-card reveal" id="provFormCard">
      <div class="kicker" id="provFormTitle">${icon('plus')}添加模型配置</div>
      <form id="provForm" class="form-grid" style="margin-top:10px" autocomplete="off">
        <div class="fld-row2">
          <div class="fld"><label for="pf-name">显示名称</label><input id="pf-name" maxlength="80" placeholder="例如：本地 Qwen" required /></div>
          <div class="fld"><label for="pf-kind">接入类型</label><select id="pf-kind"><option value="local">本地模型（回环）</option><option value="openai-compatible">OpenAI 兼容 API</option></select></div>
        </div>
        <div class="fld"><label for="pf-url">Base URL</label><input id="pf-url" maxlength="1000" placeholder="http://127.0.0.1:8080/v1" spellcheck="false" required /></div>
        <div class="fld-row2">
          <div class="fld"><label for="pf-model">模型 ID</label>
            <div class="pf-model-row">
              <input id="pf-model" maxlength="200" placeholder="qwen2.5-1.5b-instruct" spellcheck="false" required />
              <button type="button" class="mini-btn mini-cyan" id="pf-fetch" title="从 Base URL 的 /models 拉取该服务可用的模型">${icon('refresh')}获取模型</button>
            </div>
            <select id="pf-model-pick" class="pf-model-pick" aria-label="可用模型列表" hidden></select>
          </div>
          <div class="fld"><label for="pf-key">API Key（可选）</label><input id="pf-key" type="password" maxlength="4096" placeholder="sk-…" autocomplete="new-password" /></div>
        </div>
        <div class="fld"><label for="pf-vision">图片输入能力（多模态附件按实际支持情况发送）</label>
          <select id="pf-vision">
            <option value="auto">自动识别 — 按模型 ID 判断是否属于视觉 / 多模态模型（推荐）</option>
            <option value="on">开启 — 该模型接口支持 image_url 图片输入</option>
            <option value="off">关闭 — 只提供图片尺寸、格式与哈希元数据</option>
          </select>
          <small class="hint">自动识别不确定时请手动选择；若接口实际拒绝图片，引擎会自动去掉图片重试并告知原因。</small>
        </div>
        <div class="form-actions">
          <button type="button" class="btn-ghost violet" id="provFormReset">${icon('refresh')}重置</button>
          <button type="submit" class="btn-ghost" id="provFormSave">${icon('check')}保存配置</button>
        </div>
      </form>
    </div>`;
  const form = $('#provForm');
  form.addEventListener('submit', onProviderSubmit);
  $('#provFormReset').addEventListener('click', () => resetProviderForm());
  $('#pf-fetch').addEventListener('click', onFetchModels);
  $('#pf-model-pick').addEventListener('change', (e) => {
    const m = $('#pf-model');
    if (m && e.target.value) m.value = e.target.value;
  });
}

async function onFetchModels() {
  const baseUrl = $('#pf-url')?.value.trim();
  if (!baseUrl) {
    showToast('请先填写 Base URL', 'err');
    $('#pf-url')?.focus();
    return;
  }
  if (store.busy.has('fetch-models')) return;
  store.busy.add('fetch-models');
  const btn = $('#pf-fetch');
  const setBtn = (busy) => {
    if (!btn) return;
    btn.disabled = busy;
    btn.classList.toggle('is-busy', busy);
    btn.innerHTML = `${icon(busy ? 'refresh' : 'refresh')}${busy ? '获取中…' : '获取模型'}`;
  };
  setBtn(true);
  const res = await rpc('provider.models', {
    id: store.providerEdit || '',
    baseUrl,
    kind: $('#pf-kind')?.value || 'openai-compatible',
    apiKey: $('#pf-key')?.value.trim() || '',
  });
  store.busy.delete('fetch-models');
  setBtn(false);
  const pick = $('#pf-model-pick');
  if (!res.ok) {
    if (pick) {
      pick.hidden = true;
      pick.innerHTML = '';
    }
    showToast('获取模型失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
    return;
  }
  const models = Array.isArray(res.result?.models) ? res.result.models : [];
  const cur = ($('#pf-model')?.value || '').trim();
  if (pick) {
    pick.innerHTML = models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
    pick.hidden = false;
    if (cur && models.includes(cur)) {
      pick.value = cur;
    } else {
      pick.value = models[0];
      const mi = $('#pf-model');
      if (mi) mi.value = models[0];
    }
  }
  const filled = !cur || !models.includes(cur);
  showToast(`找到 ${models.length} 个可用模型${filled ? '，已自动填入第一个，可在下拉里切换' : ''}`, 'ok');
}

function renderProviderList() {
  ensureProvidersBuilt();
  const root = $('#provList');
  if (!root) return;
  const providers = store.snapshot.providers || [];
  if (!providers.length) {
    root.innerHTML = `<div class="card" style="text-align:center;padding:22px 14px"><div class="empty-sub" style="margin-top:0">尚未配置模型。添加一个本地模型或 OpenAI 兼容服务后，规划器即可开始工作。</div></div>`;
    return;
  }
  root.innerHTML = providers
    .map((p, i) => {
      const testing = store.busy.has('ptest:' + p.id);
      const test = store.providerTests[p.id];
      return `<div class="prov-card card ${p.active ? 'is-active' : ''}" style="animation-delay:${i * 50}ms">
        <div class="prov-head">
          <span class="prov-radio"><svg viewBox="0 0 18 18" aria-hidden="true"><path class="pr-ring" d="${circle(9, 9, 7.2)}"/><path class="pr-dot" d="${circle(9, 9, 3.4)}"/></svg></span>
          <span class="prov-name">${esc(p.name)}</span>
          <span class="chip ${p.kind === 'local' ? 'plate' : ''}">${p.kind === 'local' ? '本地' : 'OpenAI 兼容'}</span>
          ${p.active ? `<span class="state-pill tone-lime">${icon('check')}当前</span>` : ''}
        </div>
        <div class="prov-model">${esc(p.model)}</div>
        <div class="prov-url">${esc(p.baseUrl)} · ${p.kind === 'local' ? '本地（无需密钥）' : p.hasKey ? '已配置密钥' : '⚠ 未配置密钥（无法调用模型）'}</div>
        <div class="prov-actions">
          ${!p.active ? `<button class="mini-btn mini-cyan" data-action="prov-activate" data-id="${esc(p.id)}">${icon('zap')}启用</button>` : ''}
    <button class="mini-btn mini-violet" data-action="prov-test" data-id="${esc(p.id)}" ${testing ? 'disabled' : ''}>${icon('activity')}${testing ? '检测中…' : '检测连接'}</button>
          <button class="mini-btn mini-amber" data-action="prov-edit" data-id="${esc(p.id)}">${icon('revise')}编辑</button>
          <button class="mini-btn mini-rose" data-action="prov-remove" data-id="${esc(p.id)}">${icon('trash')}删除</button>
        </div>
        ${test ? testResultHTML(test) : ''}
      </div>`;
    })
    .join('');
}

function testResultHTML(t) {
  const latency = Math.max(1, Number(t.latencyMs) || 1);
  const score = Math.max(0.08, Math.min(1, 1 - latency / 1500));
  return `<div class="test-result">
    <div class="latency-gauge"><svg viewBox="0 0 52 30" aria-hidden="true">
      <path class="lg-track" d="M4 26 A22 22 0 0 1 48 26" pathLength="100"/>
      <path class="lg-val ${t.ok ? '' : 'bad'}" d="M4 26 A22 22 0 0 1 48 26" pathLength="100" stroke-dasharray="100" stroke-dashoffset="${(100 - score * 100).toFixed(1)}"/>
    </svg></div>
    <div class="tr-text"><b class="${t.ok ? 'ok' : 'bad'}">${t.ok ? '连通正常' : '连接失败'} · ${latency} ms · HTTP ${Number(t.status) || 0}</b>${esc(t.message || '')}</div>
  </div>`;
}

function resetProviderForm() {
  store.providerEdit = null;
  const form = $('#provForm');
  if (!form) return;
  form.reset();
  $('#pf-kind').value = 'local';
  const pick = $('#pf-model-pick');
  if (pick) {
    pick.hidden = true;
    pick.innerHTML = '';
  }
  const title = $('#provFormTitle');
  if (title) title.innerHTML = `${icon('plus')}添加模型配置`;
}

function fillProviderForm(p) {
  store.providerEdit = p.id;
  const form = $('#provForm');
  if (!form) return;
  $('#pf-name').value = p.name || '';
  $('#pf-kind').value = p.kind || 'local';
  $('#pf-url').value = p.baseUrl || '';
  $('#pf-model').value = p.model || '';
  $('#pf-key').value = '';
  $('#pf-vision').value = p.vision || 'auto';
  $('#pf-key').placeholder = p.hasKey ? '已保存密钥，留空保持不变' : 'sk-…';
  const pick = $('#pf-model-pick');
  if (pick) {
    pick.hidden = true;
    pick.innerHTML = '';
  }
  const title = $('#provFormTitle');
  if (title) title.innerHTML = `${icon('revise')}编辑模型配置 · ${esc(p.name)}`;
  $('#provFormCard')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function onProviderSubmit(e) {
  e.preventDefault();
  const payload = {
    id: store.providerEdit || '',
    name: $('#pf-name').value.trim(),
    kind: $('#pf-kind').value,
    baseUrl: $('#pf-url').value.trim(),
    model: $('#pf-model').value.trim(),
    apiKey: $('#pf-key').value.trim(),
    vision: $('#pf-vision')?.value || 'auto',
  };
  if (!payload.name || !payload.model || !payload.baseUrl) {
    showToast('请填写完整：名称、Base URL 与模型 ID', 'err');
    return;
  }
  const btn = $('#provFormSave');
  if (btn) btn.disabled = true;
  const res = await rpc('provider.save', payload);
  if (btn) btn.disabled = false;
  if (res.ok) {
    showToast(store.providerEdit ? '模型配置已更新' : '模型配置已保存', 'ok');
    resetProviderForm();
    store.sig.providers = '';
    renderProviderList();
    updateDock();
  } else {
    showToast('保存失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
  }
}

/* ================================================================== */
/* 系统与策略                                                          */
/* ================================================================== */
function systemHeroSVG() {
  const pts = [
    { x: 14, label: '调度' },
    { x: 86, label: '总线' },
    { x: 158, label: '规划' },
    { x: 230, label: '工具' },
    { x: 302, label: '交付' },
  ];
  const y = 34;
  const edges = pts
    .slice(0, -1)
    .map((p, i) => `<path class="sh-edge" id="she${i}" d="M${p.x + 44} ${y + 14} H${pts[i + 1].x}"/>`)
    .join('');
  const nodes = pts
    .map(
      (p, i) =>
        `<g><path class="sh-node ${i === 0 || i === 3 ? 'lit' : ''}" d="${rr(p.x, y, 44, 28, 8)}"/><text class="sh-label" x="${p.x + 22}" y="82">${p.label}</text></g>`,
    )
    .join('');
  const packets = pts
    .slice(0, -1)
    .map(
      (_, i) =>
        `<circle r="1.8" fill="#9ff3ff" filter="url(#fGlow)"><animateMotion dur="${2 + i * 0.3}s" begin="${-i * 0.5}s" repeatCount="indefinite"><mpath href="#she${i}"/></animateMotion></circle>`,
    )
    .join('');
  return `<div class="card sys-hero reveal" aria-hidden="true"><svg viewBox="0 0 360 100">
    <ellipse cx="180" cy="48" rx="170" ry="46" fill="url(#gOrb)" opacity="0.22"/>
    <path d="${rr(152, 8, 56, 22, 9)}" fill="rgba(139,123,255,0.12)" stroke="rgba(139,123,255,0.4)" stroke-width="0.8"/>
    <text class="sh-label" x="180" y="22" style="fill:#c9c0ff;font-size:7.4px">RUNTIME CORE</text>
    ${edges}${packets}${nodes}
  </svg></div>`;
}

function connBannerHTML() {
  const c = store.connection || {};
  const mode = c.mode || 'connecting';
  const text =
    mode === 'native'
      ? { icon: 'wifi', title: '运行时在线', sub: '本地控制器已连接，浏览器工具与模型通道就绪。' }
      : mode === 'demo'
        ? { icon: 'zap', title: '运行时在线', sub: '智能体引擎就绪：每条消息由当前模型处理，可直接读取页面、诊断控制台并执行浏览器操作。' }
        : mode === 'offline'
          ? { icon: 'alert', title: '运行时离线', sub: '本地连接暂不可用，点击下方「重新连接」即可恢复。' }
          : { icon: 'orbit', title: '正在连接运行时…', sub: '正在建立本地连接。' };
  return `<div class="conn-banner" data-conn="${mode}">
    <div class="cb-ico">${icon(text.icon)}</div>
    <div style="min-width:0"><div class="cb-title">${text.title}</div><div class="cb-sub">${esc(text.sub)}</div></div>
  </div>`;
}

function renderSystem() {
  const root = $('#systemView');
  if (!root) return;
  const sys = store.snapshot.system || {};
  const c = store.connection || {};
  const mode = c.mode || 'connecting';
  const modeLabel = { native: '本地控制器', demo: '智能体引擎', offline: '离线', connecting: '连接中' }[mode] || mode;
  const rows = [
    ['wifi', '运行模式', modeLabel],
    ['cpu', '版本', sys.productVersion || '—'],
    ['shield', '执行策略', '自动授权 · 本地执行'],
    ['db', '数据存储', '仅保存在本机浏览器'],
  ];
  const caps = FEATURE_CHIPS.map(([ic, label]) => `<div class="cap">${icon(ic)}${esc(label)}</div>`).join('');

  const personas = store.snapshot.personas || [];
  const editP = personas.find((p) => p.id === store.personaEdit) || null;
  const loreText = editP
    ? (Array.isArray(editP.lorebook) ? editP.lorebook : [])
        .map((e) => ((Array.isArray(e.keys) && e.keys.length ? e.keys.join(', ') + ': ' : '') + String(e.content || '')))
        .join('\n')
    : '';
  const pf = {
    name: editP?.name || '',
    title: editP?.title || '',
    scenario: editP?.scenario || '',
    persona: editP?.persona || '',
    style: editP?.style || '',
    greeting: editP?.greeting || '',
    alternateGreetings: (editP?.alternateGreetings || []).join('\n'),
    examples: editP?.examples || '',
    postHistory: editP?.postHistory || '',
    proactivity: Number.isFinite(Number(editP?.proactivity)) ? Math.max(0, Math.min(3, Math.round(Number(editP.proactivity)))) : 2,
    loreText,
    tags: (editP?.tags || []).join(', '),
  };
  const personaRows = personas
    .map(
      (p) => `<div class="persona-row ${p.active ? 'is-active' : ''}">
        <div class="persona-meta"><strong>${esc(p.name)}</strong><span>${esc(p.title || '')} · 主动性：${esc(proactivityLabel(p.proactivity))}</span></div>
        <div class="persona-tags">
          ${p.active ? `<span class="state-pill tone-lime">${icon('check')}当前</span>` : `<button class="mini-btn mini-cyan" data-action="persona-activate" data-id="${esc(p.id)}">${icon('zap')}设为当前</button>`}
          <button class="mini-btn mini-amber" data-action="persona-edit" data-id="${esc(p.id)}">${icon('revise')}编辑</button>
          ${personas.length > 1 ? `<button class="mini-btn mini-rose" data-action="persona-remove" data-id="${esc(p.id)}">${icon('trash')}删除</button>` : ''}
        </div>
      </div>`,
    )
    .join('');
  const personaCard = `<div class="card sys-card reveal persona-card" id="personaCard">
      <div class="sys-card-title">${icon('spark')}角色 · 人设</div>
      <div class="hint" style="margin:0 0 8px">当前角色会接入每次对话：开场问候、示例对话（few-shot）、关键词角色知识、以及放在历史之后的后置指令；切换 / 编辑后立即生效。</div>
      <div class="persona-list">${personaRows || '<div class="hint">还没有角色卡</div>'}</div>
      <form id="personaForm" class="persona-form" autocomplete="off">
        <div class="fld-row2">
          <div class="fld"><label for="pe-name">名字</label><input id="pe-name" maxlength="40" placeholder="例如：Chord" value="${esc(pf.name)}" required /></div>
          <div class="fld"><label for="pe-title">身份 / 一句话设定</label><input id="pe-title" maxlength="120" placeholder="例如：住在浏览器里的搭档" value="${esc(pf.title)}" /></div>
        </div>
        <div class="fld"><label for="pe-scenario">场景（在什么情境下和用户相处）</label><input id="pe-scenario" maxlength="1000" placeholder="例如：在浏览器侧边栏里陪用户看网页、处理问题" value="${esc(pf.scenario)}" /></div>
        <div class="fld"><label for="pe-persona">人设（性格 · 经历 · 自我认知）</label><textarea id="pe-persona" rows="3" maxlength="5000" placeholder="你是什么样的角色？">${esc(pf.persona)}</textarea></div>
        <div class="fld"><label for="pe-style">说话风格</label><textarea id="pe-style" rows="2" maxlength="2500" placeholder="口吻、用词、习惯…">${esc(pf.style)}</textarea></div>
        <div class="fld-row2">
          <div class="fld"><label for="pe-greeting">开场问候语（新会话首句）</label><input id="pe-greeting" maxlength="600" placeholder="嗨，我是…" value="${esc(pf.greeting)}" /></div>
          <div class="fld"><label for="pe-tags">标签（逗号分隔）</label><input id="pe-tags" maxlength="200" placeholder="好奇, 机敏" value="${esc(pf.tags)}" /></div>
        </div>
        <div class="fld"><label for="pe-alt">备选问候语（每行一条，空状态时轮换展示）</label><textarea id="pe-alt" rows="2" maxlength="2400" placeholder="又见面啦…">${esc(pf.alternateGreetings)}</textarea></div>
        <div class="fld"><label for="pe-examples">示例对话（few-shot：每段「用户：… / 你：…」，空一行分隔）</label><textarea id="pe-examples" rows="4" maxlength="6000" placeholder="用户：…&#10;你：…&#10;&#10;用户：…&#10;你：…">${esc(pf.examples)}</textarea></div>
        <div class="fld"><label for="pe-proactivity">主动性档位（回答完之后主动到什么程度）</label>
          <select id="pe-proactivity">
            <option value="0"${pf.proactivity === 0 ? ' selected' : ''}>关闭 — 只答当前问题，不延伸、不主动建议</option>
            <option value="1"${pf.proactivity === 1 ? ' selected' : ''}>克制 — 只在明显能帮上忙时提半句</option>
            <option value="2"${pf.proactivity === 2 ? ' selected' : ''}>均衡 — 答完给 1 条具体可点的下一步</option>
            <option value="3"${pf.proactivity === 3 ? ' selected' : ''}>主动 — 主动查页面、指风险，给 2 条可点建议</option>
          </select>
        </div>
        <div class="fld"><label for="pe-post">后置指令（放在对话历史之后，用来牢牢锁住口吻与底线）</label><textarea id="pe-post" rows="2" maxlength="2000" placeholder="保持角色口吻；不要用“作为一个 AI…”">${esc(pf.postHistory)}</textarea></div>
        <div class="fld"><label for="pe-lore">角色知识（每行一条「关键词, 关键词: 内容」，不带关键词则常驻）</label><textarea id="pe-lore" rows="3" maxlength="8000" placeholder="按钮没反应, 报错: 先看控制台报错和元素事件">${esc(pf.loreText)}</textarea></div>
        <div class="form-actions">
          <button type="button" class="btn-ghost violet" data-action="persona-new">${icon('plus')}新建角色</button>
          <button type="submit" class="btn-ghost">${icon('check')}${editP ? '保存角色修改' : '保存为新角色'}</button>
        </div>
      </form>
    </div>`;
  root.innerHTML = `<div class="section-head reveal">
      <div><span class="kicker">${icon('gear')}系统与策略</span><h2>系统</h2></div>
    </div>
    ${connBannerHTML()}
    <div class="card sys-card reveal" id="recorderSysCard">
      <div class="sys-card-title">${icon('record')}录制与产物</div>
      <div class="hint" style="margin:0 0 8px">无痕窗口隔离录制 → 自动整理为 HAR 1.2 / 动作 / 页面 / 调试日志；凭证默认脱敏，原始值只存于本次会话的加密凭证库，授权导出会写入审计日志。</div>
      <div class="sys-row"><span class="sys-key">${icon('activity')}当前状态</span><span class="sys-val">${store.recorder?.active ? `录制中 · ${fmtDuration(Date.now() - store.recorder.active.startedAt)}` : '空闲'}</span></div>
      <div class="sys-row"><span class="sys-key">${icon('inbox')}已保存录制</span><span class="sys-val">${store.recorder?.recordings?.length || 0} 条</span></div>
      <div class="sys-row"><span class="sys-key">${icon('key')}会话凭证库</span><span class="sys-val">${store.recorder?.vault?.available ? `已解锁 · ${store.recorder.vault.entries || 0} 条密文` : '不可用'}</span></div>
      <div class="actions-row" style="margin-top:8px">
        <button class="btn-ghost violet" data-action="open-recordings">${icon('record')}打开录制与产物</button>
        <button class="btn-ghost" data-action="toggle-recording">${icon(store.recorder?.active ? 'stop' : 'record')}${store.recorder?.active ? '停止录制' : '开始录制'}</button>
      </div>
    </div>
    ${personaCard}
    ${systemHeroSVG()}
    <div class="card sys-card reveal">
      <div class="sys-card-title">${icon('info')}运行信息</div>
      ${rows.map(([ic, k, v]) => `<div class="sys-row"><span class="sys-key">${icon(ic)}${esc(k)}</span><span class="sys-val">${esc(v)}</span></div>`).join('')}
    </div>
    <div class="card sys-card reveal">
      <div class="sys-card-title">${icon('cpu')}已启用能力</div>
      <div class="cap-grid">${caps}</div>
    </div>
    <div class="card sys-card reveal">
      <div class="sys-card-title">${icon('sliders')}运行偏好</div>
      <div class="toggle-row">
        <div class="toggle-text"><b>自动切换运行模式</b><span>本地控制器不可用时，自动启用智能体引擎，保持对话不中断</span></div>
        <button class="switch" role="switch" aria-checked="${store.settings.allowDemoFallback !== false}" aria-label="自动切换运行模式" data-action="toggle-setting" data-key="allowDemoFallback">
          <svg viewBox="0 0 44 24" aria-hidden="true"><path class="sw-track" d="${rr(0, 0, 44, 24, 12)}"/><path class="sw-knob" d="${circle(12, 12, 8)}"/></svg>
        </button>
      </div>
      <div class="toggle-row">
        <div class="toggle-text"><b>自动重连</b><span>定期检测本地连接，断线后自动恢复</span></div>
        <button class="switch" role="switch" aria-checked="${store.settings.autoConnect !== false}" aria-label="自动重连" data-action="toggle-setting" data-key="autoConnect">
          <svg viewBox="0 0 44 24" aria-hidden="true"><path class="sw-track" d="${rr(0, 0, 44, 24, 12)}"/><path class="sw-knob" d="${circle(12, 12, 8)}"/></svg>
        </button>
      </div>
    </div>
    <div class="actions-row">
      <button class="btn-ghost" data-action="reconnect">${icon('refresh')}重新连接</button>
      <button class="btn-ghost violet" data-action="copy-diag">${icon('copy')}复制运行信息</button>
    </div>
    <div class="actions-row">
      <button class="btn-ghost rose" data-action="reset-demo">${icon('trash')}重置本地数据</button>
    </div>
    <div class="hint" style="text-align:center;margin-top:4px">Chord v${esc(sys.productVersion || '0.7.1')}</div>`;
}

/* ================================================================== */
/* 浮层：报告 / 确认                                                   */
/* ================================================================== */
function openModal(html) {
  const root = $('#modalRoot');
  if (!root) return;
  root.innerHTML = html;
}

function closeModal() {
  store.report = null;
  store.confirm = null;
  store.recModal = null;
  store.exportTargetId = null;
  $('#modalRoot').innerHTML = '';
}

function openReportModal(data, task) {
  store.recModal = null;
  store.report = { data, task };
  store.reportTab = 'html';
  renderReportModal();
}

function renderReportModal() {
  const r = store.report;
  if (!r) return;
  const { data, task } = r;
  const tab = store.reportTab;
  openModal(`<div class="modal-backdrop" data-action="modal-backdrop">
    <div class="modal" role="dialog" aria-modal="true" aria-label="交付报告">
      <div class="modal-head">
        <div class="modal-title">${icon('review')}<span>交付报告 · ${esc((task.goal || '').slice(0, 28))}</span></div>
        <button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">${icon('stop')}</button>
      </div>
      <div class="modal-body">
        <div class="modal-tabs">
          <button class="modal-tab ${tab === 'html' ? 'is-active' : ''}" data-action="report-tab" data-tab="html">HTML 预览</button>
          <button class="modal-tab ${tab === 'json' ? 'is-active' : ''}" data-action="report-tab" data-tab="json">JSON 数据</button>
        </div>
        ${tab === 'html' ? `<iframe id="reportFrame" sandbox="allow-same-origin" title="交付报告预览"></iframe>` : `<pre style="max-height:56vh;margin-top:0">${esc(data.json || '{}')}</pre>`}
      </div>
    </div>
  </div>`);
  if (tab === 'html') {
    const frame = $('#reportFrame');
    if (frame) frame.srcdoc = data.html || '<p style="color:#8b98c4;font-family:sans-serif;padding:16px">报告内容为空</p>';
  }
}

function openConfirm({ title, text, confirmLabel = '确认', danger = true, onConfirm }) {
  store.confirm = { title, text, confirmLabel, danger, onConfirm };
  store.recModal = null;
  openModal(`<div class="modal-backdrop is-center" data-action="modal-backdrop">
    <div class="modal modal-sm" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-head">
        <div class="modal-title">${icon(danger ? 'alert' : 'info')}<span>${esc(title)}</span></div>
        <button class="icon-btn" data-action="close-modal" title="关闭" aria-label="关闭">${icon('stop')}</button>
      </div>
      <div class="modal-body">
        <div class="confirm-text">${esc(text)}</div>
        <div class="confirm-actions">
          <button class="btn-ghost" data-action="close-modal">取消</button>
          ${danger ? `<button class="btn-danger" data-action="confirm-ok">${icon('check')}${esc(confirmLabel)}</button>` : `<button class="btn-ghost" data-action="confirm-ok">${icon('check')}${esc(confirmLabel)}</button>`}
        </div>
      </div>
    </div>
  </div>`);
}

/* ================================================================== */
/* 提示 / 动效                                                         */
/* ================================================================== */
function showToast(text, tone = 'info') {
  const root = $('#toasts');
  if (!root) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.dataset.tone = tone;
  const ic = tone === 'ok' ? 'check' : tone === 'err' ? 'alert' : 'info';
  el.innerHTML = `${icon(ic)}<span>${esc(text)}</span>`;
  root.appendChild(el);
  while (root.children.length > 3) root.removeChild(root.firstElementChild);
  setTimeout(() => {
    el.classList.add('is-out');
    setTimeout(() => el.remove(), 260);
  }, 3200);
}

function clearToasts() {
  const root = $('#toasts');
  if (root) root.innerHTML = '';
}

function burstFromRefresh() {
  const btn = $('#refreshBtn');
  const rect = btn ? btn.getBoundingClientRect() : { left: innerWidth / 2, top: 40, width: 0, height: 0 };
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const box = document.createElement('div');
  box.className = 'burst';
  box.style.left = cx + 'px';
  box.style.top = cy + 'px';
  const colors = ['#4ce0ff', '#8b7bff', '#ff7ac8', '#7dffb2', '#ffc46b'];
  for (let i = 0; i < 12; i++) {
    const a = (Math.PI * 2 * i) / 12 + Math.random() * 0.4;
    const d = 26 + Math.random() * 34;
    const dot = document.createElement('i');
    dot.style.setProperty('--dx', Math.cos(a) * d + 'px');
    dot.style.setProperty('--dy', Math.sin(a) * d + 'px');
    dot.style.setProperty('--c', colors[i % colors.length]);
    dot.style.animationDelay = Math.random() * 0.08 + 's';
    box.appendChild(dot);
  }
  document.body.appendChild(box);
  setTimeout(() => box.remove(), 1100);
}

/* ================================================================== */
/* 交互动作                                                            */
/* ================================================================== */
function openSession(id) {
  store.selectedTaskId = id;
  store.newChat = false;
  store.autoSelected = true;
  store.drawerOpen = false;
  store.modeMenuOpen = false;
  renderDrawer();
  renderConsole(true);
  $('#goalInput')?.focus();
}

function startNewChat() {
  store.selectedTaskId = null;
  store.newChat = true;
  store.autoSelected = true;
  store.modeMenuOpen = false;
  store.drawerOpen = false;
  renderDrawer();
  renderConsole(true);
  refreshActiveTab(true);
  const ta = $('#goalInput');
  if (ta) ta.focus();
}

function afterDeleteTask(id, tasks) {
  const list = Array.isArray(tasks) ? tasks : store.snapshot.tasks;
  // 删除的即时推送可能先把 selectedTaskId 清空，这里按“原本选中/非新会话”回退到下一个会话
  if (store.selectedTaskId === id || (!store.selectedTaskId && !store.newChat)) {
    const next = list.find((t) => t.id !== id) || null;
    store.selectedTaskId = next ? next.id : null;
    if (!next) store.newChat = true;
  }
  store.sig.console = '';
  renderConsole(true);
  if (store.drawerOpen) renderDrawer();
}

async function controlBranchRetry(id, branchId) {
  const key = 'br:' + id + ':' + branchId;
  if (store.busy.has(key)) return;
  store.busy.add(key);
  const res = await rpc('branch.retry', { id, branchId });
  store.busy.delete(key);
  if (res.ok) showToast('已重新启动这条追问的子 Agent，其他分支不受影响', 'ok');
  else showToast('分支重试失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
  store.sig.console = '';
  renderConsole(true);
}

async function controlTask(op, id, rev) {
  const task = taskById(id);
  if (!task) return;
  if (op === 'remove') {
    openConfirm({
      title: '删除会话记录',
      text: `确认删除「${task.goal.slice(0, 40)}${task.goal.length > 40 ? '…' : ''}」？删除后事件、审批与交付报告记录将一并移除，且不可恢复。`,
      confirmLabel: '删除',
      danger: true,
      onConfirm: async () => {
        store.busy.add('ctl:' + id);
        const res = await rpc('task.remove', { id });
        store.busy.delete('ctl:' + id);
        if (res.ok) {
          showToast('会话记录已删除', 'ok');
          afterDeleteTask(id, res.result?.tasks);
        } else {
          showToast('删除失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
        }
      },
    });
    return;
  }
  store.busy.add('ctl:' + id);
  renderConsole();
  let res;
  if (op === 'retry') {
    res = await rpc('task.retry', { id });
  } else {
    res = await rpc('task.control', { id, action: op, rev });
  }
  store.busy.delete('ctl:' + id);
  if (res.ok) {
    const msg = { pause: '已发送暂停请求', resume: '已发送恢复请求', cancel: '已发送取消请求', retry: res.result?.resumed ? '已恢复被中断的任务，保留已完成内容' : '已创建重试任务' }[op] || '操作成功';
    showToast(msg, op === 'cancel' ? 'info' : 'ok');
    if (op === 'retry' && res.result?.task?.id && !res.result?.resumed) {
      store.selectedTaskId = res.result.task.id;
      store.newChat = false;
      store.prevStates.set(res.result.task.id, res.result.task.state);
    }
  } else {
    showToast('操作失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
  }
  store.sig.console = '';
  renderConsole(true);
}

async function submitApproval(decision, id, approvalId, digest) {
  const key = 'ap:' + id;
  if (store.busy.has(key)) return;
  store.busy.add(key);
  const res = await rpc(decision === 'approve' ? 'task.approve' : 'task.deny', { id, approvalId, digest });
  store.busy.delete(key);
  if (res.ok) {
    showToast(decision === 'approve' ? '已批准，任务继续执行' : '已拒绝，任务终止并记录原因', decision === 'approve' ? 'ok' : 'info');
  } else {
    showToast('审批失败：' + (res.error?.message || res.error?.code || '审批已失效'), 'err');
  }
  setFold('events:' + id, true);
  store.sig.console = '';
  renderConsole(true);
}

async function openReport(id) {
  showToast('正在读取交付报告…', 'info');
  const res = await rpc('report.get', { id });
  const task = taskById(id);
  if (res.ok && res.result) {
    openReportModal(res.result, task || { goal: '任务报告' });
  } else {
    showToast('读取报告失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
  }
}

async function providerAction(action, id) {
  if (action === 'activate') {
    const res = await rpc('provider.activate', { id });
    if (res.ok) showToast('已切换当前模型', 'ok');
    else showToast('切换失败：' + (res.error?.message || res.error?.code), 'err');
    store.sig.providers = '';
    renderProviderList();
    updateDock();
  } else if (action === 'test') {
    store.busy.add('ptest:' + id);
    renderProviderList();
    const res = await rpc('provider.test', { id }, 60000);
    store.busy.delete('ptest:' + id);
    if (res.ok) {
      store.providerTests[id] = res.result;
      showToast(res.result.ok ? `连接正常 · ${res.result.latencyMs} ms` : '连接失败', res.result.ok ? 'ok' : 'err');
    } else {
      showToast('检测失败：' + (res.error?.message || res.error?.code), 'err');
    }
    renderProviderList();
  } else if (action === 'edit') {
    const p = (store.snapshot.providers || []).find((x) => x.id === id);
    if (p) fillProviderForm(p);
  } else if (action === 'remove') {
    const p = (store.snapshot.providers || []).find((x) => x.id === id);
    if (!p) return;
    openConfirm({
      title: '删除模型配置',
      text: `确认删除模型「${p.name}」？若它是当前启用模型，控制器会自动启用剩余列表中的第一个模型。`,
      confirmLabel: '删除',
      danger: true,
      onConfirm: async () => {
        const res = await rpc('provider.remove', { id });
        if (res.ok) {
          showToast('模型配置已删除', 'ok');
          if (store.providerEdit === id) resetProviderForm();
        } else showToast('删除失败：' + (res.error?.message || res.error?.code), 'err');
        store.sig.providers = '';
        renderProviderList();
        updateDock();
      },
    });
  }
}

function toggleSetting(key) {
  const cur = store.settings[key] !== false;
  store.settings = { ...store.settings, [key]: !cur };
  sendPort({ type: 'settings', patch: { [key]: !cur } });
  renderSystem();
  showToast(`${key === 'allowDemoFallback' ? '自动切换运行模式' : '自动重连'}已${!cur ? '开启' : '关闭'}`, 'info');
}

function copyDiagnostics() {
  const c = store.connection || {};
  const s = store.snapshot.system || {};
  const text = [
    'Chord 运行信息',
    '时间: ' + new Date().toLocaleString('zh-CN'),
    '运行模式: ' + (c.mode === 'native' ? '本地控制器' : c.mode === 'demo' ? '智能体引擎' : '离线'),
    '版本: ' + (s.productVersion || '—'),
    '会话数: ' + store.snapshot.tasks.length,
    '模型数: ' + (store.snapshot.providers || []).length,
  ].join('\n');
  (navigator.clipboard?.writeText ? navigator.clipboard.writeText(text) : Promise.reject(new Error('clipboard unavailable')))
    .then(() => showToast('运行信息已复制到剪贴板', 'ok'))
    .catch(() => showToast('复制失败：当前环境不允许访问剪贴板', 'err'));
}

/* ================================================================== */
/* 输入坞：草稿 / 提交                                                 */
/* ================================================================== */
function loadDraft() {
  try {
    const raw = localStorage.getItem('chord.draft.v1');
    if (raw) {
      const d = JSON.parse(raw);
      const goal = $('#goalInput');
      const url = $('#urlInput');
      if (goal && typeof d.goal === 'string') goal.value = d.goal;
      if (url && typeof d.targetUrl === 'string') url.value = d.targetUrl;
      if (d.mode && MODE_META[d.mode]) store.composerMode = d.mode;
      autoGrow();
    }
  } catch {
    /* ignore */
  }
  try {
    store.newChat = localStorage.getItem('chord.newChat') === '1';
    if (store.newChat) store.autoSelected = true;
  } catch {
    /* ignore */
  }
}

function saveDraft() {
  try {
    localStorage.setItem(
      'chord.draft.v1',
      JSON.stringify({ goal: $('#goalInput')?.value || '', targetUrl: $('#urlInput')?.value || '', mode: store.composerMode }),
    );
    localStorage.setItem('chord.newChat', store.newChat ? '1' : '0');
  } catch {
    /* ignore */
  }
}

function autoGrow() {
  const ta = $('#goalInput');
  if (!ta) return;
  ta.style.height = 'auto';
  ta.style.height = Math.min(140, Math.max(26, ta.scrollHeight)) + 'px';
}

async function onSubmit(e) {
  e.preventDefault();
  const ta = $('#goalInput');
  if (!ta) return;
  const text = ta.value.trim();
  if (store.attachments.some((a) => a.status === 'analyzing')) {
    showToast('还有附件正在隔离沙箱里解析，请稍候再发送', 'info');
    return;
  }
  const attachments = readyAttachmentPayload();
  if (!text && !attachments.length) {
    if (store.attachments.some((a) => a.status === 'error')) showToast('附件解析失败，请移除或重新添加后再发送', 'err');
    else showToast('描述一下你的目标，或添加录制包 / 图片 / 文件后再发送', 'err');
    ta.focus();
    return;
  }
  if (store.busy.has('submit')) return;
  store.busy.add('submit');
  setSubmitting(true);
  const t = selectedTask();

  if (t) {
    // 追加需求：发给当前会话
    const res = await rpc('task.followup', { id: t.id, text, attachments }, 45000);
    store.busy.delete('submit');
    setSubmitting(false);
    if (res.ok) {
      ta.value = '';
      clearAttachments();
      autoGrow();
      saveDraft();
      setFold('events:' + t.id, true);
      renderConsole(true);
      ta.focus();
      return;
    }
    if (res.error?.code === 'METHOD_NOT_FOUND') {
      // 原生控制器不支持追加：自动降级为新会话下发
      const r2 = await rpc('task.create', { goal: text, targetUrl: '', mode: 'auto', attachments }, 45000);
      if (r2.ok && r2.result?.task) {
        ta.value = '';
        clearAttachments();
        autoGrow();
        saveDraft();
        store.selectedTaskId = r2.result.task.id;
        store.newChat = false;
        showToast('控制器不支持追加需求，已作为新会话下发', 'info');
        renderConsole(true);
        ta.focus();
        return;
      }
      showToast('下发失败：' + (r2.error?.message || r2.error?.code || '未知错误'), 'err');
      return;
    }
    showToast('追加失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
    return;
  }

  const urlEl = $('#urlInput');
  const res = await rpc('task.create', { goal: text, targetUrl: (urlEl?.value || '').trim(), mode: store.composerMode, attachments }, 45000);
  store.busy.delete('submit');
  setSubmitting(false);
  if (res.ok && res.result?.task) {
    ta.value = '';
    clearAttachments();
    if (urlEl) urlEl.value = '';
    store.urlOpen = false;
    store.modeMenuOpen = false;
    autoGrow();
    saveDraft();
    store.selectedTaskId = res.result.task.id;
    store.newChat = false;
    store.autoSelected = true;
    store.prevStates.set(res.result.task.id, res.result.task.state);
    renderConsole(true);
    ta.focus();
  } else {
    showToast('下发失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
  }
}

function bindComposer() {
  const form = $('#composer');
  if (!form) return;
  const ta = $('#goalInput');
  const url = $('#urlInput');
  ta.addEventListener('input', () => {
    autoGrow();
    saveDraft();
  });
  ta.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  ta.addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) return;
    const hasText = !!e.clipboardData.getData('text/plain');
    if (!hasText) e.preventDefault();
    addFiles(files);
  });
  if (url) {
    url.addEventListener('input', () => {
      saveDraft();
      updateDock();
    });
    url.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        form.requestSubmit();
      }
    });
  }
  form.addEventListener('submit', onSubmit);
  const fi = $('#fileInput');
  if (fi) {
    fi.addEventListener('change', () => {
      addFiles(fi.files);
      fi.value = '';
    });
  }
  const dock = $('#composerDock');
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  document.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dock?.classList.add('is-dragover');
  });
  document.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    dock?.classList.add('is-dragover');
  });
  document.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) dock?.classList.remove('is-dragover');
  });
  document.addEventListener('drop', (e) => {
    if (!e.dataTransfer || !(e.dataTransfer.files || []).length) return;
    e.preventDefault();
    dock?.classList.remove('is-dragover');
    addFiles(e.dataTransfer.files);
    $('#goalInput')?.focus();
  });
}

/* ================================================================== */
/* 全局事件委托                                                        */
/* ================================================================== */
function bindGlobalEvents() {
  $$('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

  document.addEventListener('click', (e) => {
    // 点击输入坞以外区域，关闭模式菜单
    if (store.modeMenuOpen && !e.target.closest('#modeMenu') && !e.target.closest('#modeBtn') && !e.target.closest('.mode-chip')) {
      store.modeMenuOpen = false;
      renderModeMenu();
    }
    const backdrop = e.target.closest('[data-action="modal-backdrop"], [data-action="drawer-backdrop"]');
    if (backdrop && e.target === backdrop) {
      if (backdrop.dataset.action === 'drawer-backdrop') {
        store.drawerOpen = false;
        renderDrawer();
      } else closeModal();
      return;
    }
    const el = e.target.closest('[data-action]');
    if (!el) return;
    const action = el.dataset.action;

    if (action === 'go-system') {
      switchTab('system');
    } else if (action === 'go-providers') {
      switchTab('providers');
    } else if (action === 'refresh') {
      sendPort({ type: 'reconnect' });
      showToast('已请求刷新连接状态', 'info');
    } else if (action === 'open-sessions') {
      store.drawerOpen = true;
      store.sig.drawer = '';
      renderDrawer();
    } else if (action === 'close-drawer') {
      store.drawerOpen = false;
      renderDrawer();
    } else if (action === 'new-chat') {
      startNewChat();
    } else if (action === 'open-session') {
      openSession(el.dataset.id);
    } else if (action === 'delete-session') {
      e.stopPropagation();
      controlTask('remove', el.dataset.id, 0);
    } else if (action === 'fold') {
      const key = el.dataset.key;
      const fold = el.closest('.fold');
      const open = fold ? fold.classList.contains('is-collapsed') : true;
      setFold(key, open);
      fold?.classList.toggle('is-collapsed', !open);
      el.setAttribute('aria-expanded', open ? 'true' : 'false');
    } else if (action === 'toggle-mode-menu') {
      if (selectedTask()) return;
      store.modeMenuOpen = !store.modeMenuOpen;
      renderModeMenu();
    } else if (action === 'pick-mode') {
      setComposerMode(el.dataset.mode);
      store.modeMenuOpen = false;
      renderModeMenu();
      $('#goalInput')?.focus();
    } else if (action === 'toggle-url') {
      if (selectedTask()) return;
      store.urlOpen = !store.urlOpen;
      updateDock();
      if (store.urlOpen) $('#urlInput')?.focus();
    } else if (action === 'toggle-recording') {
      toggleRecording();
    } else if (action === 'open-recordings') {
      openRecordingsModal();
    } else if (action === 'attach-recording') {
      attachRecordingById(el.dataset.id);
      $('#goalInput')?.focus();
    } else if (action === 'export-recording') {
      openExportModal(el.dataset.id);
    } else if (action === 'delete-recording') {
      deleteRecording(el.dataset.id);
    } else if (action === 'export-redacted') {
      runExport({ authorized: false });
    } else if (action === 'export-authorized') {
      runExport({ authorized: true });
    } else if (action === 'pick-attachments') {
      $('#fileInput')?.click();
    } else if (action === 'remove-attachment') {
      removeAttachment(el.dataset.key);
    } else if (action === 'preview-attachment') {
      previewAttachment(el.dataset.key);
    } else if (action === 'stop-current') {
      const t = selectedTask();
      if (t) controlTask('cancel', t.id, Number.isSafeInteger(t.rev) ? t.rev : 0);
    } else if (action === 'suggest') {
      const ta = $('#goalInput');
      if (ta) {
        ta.value = el.dataset.goal || '';
        autoGrow();
        saveDraft();
      }
      if (el.dataset.mode) {
        store.composerMode = el.dataset.mode;
        updateDock();
      }
      $('#composer')?.requestSubmit();
    } else if (action === 'proactive') {
      const text = el.dataset.text || '';
      if (!text) return;
      const t = selectedTask();
      if (t) {
        rpc('task.followup', { id: t.id, text }).then((res) => {
          if (res.ok) {
            store.sig.console = '';
            renderConsole(true);
          } else showToast('发送失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
        });
      } else {
        const ta = $('#goalInput');
        if (ta) {
          ta.value = text;
          autoGrow();
          saveDraft();
        }
        $('#composer')?.requestSubmit();
      }
    } else if (action === 'task-control') {
      controlTask(el.dataset.op, el.dataset.id, Number(el.dataset.rev));
    } else if (action === 'branch-retry') {
      controlBranchRetry(el.dataset.id, el.dataset.branch);
    } else if (action === 'approval') {
      submitApproval(el.dataset.decision, el.dataset.id, el.dataset.approval, el.dataset.digest);
    } else if (action === 'open-report') {
      openReport(el.dataset.id);
    } else if (action === 'map-node') {
      store.mapNode = el.dataset.id;
      updateMap();
    } else if (action === 'prov-activate') {
      providerAction('activate', el.dataset.id);
    } else if (action === 'prov-test') {
      providerAction('test', el.dataset.id);
    } else if (action === 'prov-edit') {
      providerAction('edit', el.dataset.id);
    } else if (action === 'prov-remove') {
      providerAction('remove', el.dataset.id);
    } else if (action === 'toggle-setting') {
      toggleSetting(el.dataset.key);
    } else if (action === 'persona-new') {
      store.personaEdit = null;
      renderSystem();
      setTimeout(() => $('#pe-name')?.focus(), 50);
    } else if (action === 'persona-edit') {
      store.personaEdit = el.dataset.id;
      renderSystem();
      setTimeout(() => $('#pe-name')?.focus(), 50);
    } else if (action === 'persona-activate') {
      rpc('persona.activate', { id: el.dataset.id }).then((res) => {
        if (res.ok) {
          showToast('已切换当前角色', 'ok');
          store.sig.system = '';
          renderSystem();
          if (store.tab === 'console') {
            store.sig.console = '';
            renderConsole();
          }
        } else showToast('切换失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
      });
    } else if (action === 'persona-remove') {
      const p = (store.snapshot.personas || []).find((x) => x.id === el.dataset.id);
      if (!p) return;
      openConfirm({
        title: '删除角色卡',
        text: `确认删除角色「${p.name}」？删除后无法恢复。`,
        confirmLabel: '删除',
        danger: true,
        onConfirm: async () => {
          const res = await rpc('persona.remove', { id: p.id });
          if (res.ok) {
            showToast('角色已删除', 'ok');
            if (store.personaEdit === p.id) store.personaEdit = null;
            store.sig.system = '';
            renderSystem();
            if (store.tab === 'console') {
              store.sig.console = '';
              renderConsole();
            }
          } else showToast('删除失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
        },
      });
    } else if (action === 'reconnect') {
      sendPort({ type: 'reconnect' });
      showToast('正在重新连接…', 'info');
    } else if (action === 'copy-diag') {
      copyDiagnostics();
    } else if (action === 'reset-demo') {
      openConfirm({
        title: '重置本地数据',
        text: '将清空本机保存的全部会话记录与模型配置，且无法恢复。',
        confirmLabel: '重置',
        danger: true,
        onConfirm: () => {
          store.selectedTaskId = null;
          store.newChat = true;
          store.prevStates.clear();
          store.folds = {};
          sendPort({ type: 'resetDemo' });
          showToast('本地数据已重置', 'ok');
          store.sig.console = '';
          renderConsole();
        },
      });
    } else if (action === 'copy-code') {
      const code = el.closest('.md-codeblock')?.querySelector('pre')?.textContent || '';
      const done = () => {
        el.textContent = '已复制';
        setTimeout(() => {
          if (el.textContent === '已复制') el.textContent = '复制';
        }, 1500);
        showToast('代码已复制', 'ok');
      };
      const fail = () => showToast('复制失败：当前环境不允许访问剪贴板', 'err');
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(code).then(done).catch(fail);
      else fail();
    } else if (action === 'download-code') {
      const block = el.closest('.md-codeblock');
      const code = block?.querySelector('pre')?.textContent || '';
      const name = block?.dataset.file || codeFileName('txt', code, 1);
      if (!code.trim()) return showToast('没有可下载的代码', 'err');
      triggerDownload(name, code, '');
    } else if (action === 'download-file') {
      const t = selectedTask();
      const files = taskFiles(t);
      const f = files[Number(el.dataset.index)];
      if (!f) return showToast('文件不存在或已过期', 'err');
      triggerDownload(f.name, f.content, f.lang);
    } else if (action === 'close-modal') {
      closeModal();
    } else if (action === 'confirm-ok') {
      const cb = store.confirm?.onConfirm;
      closeModal();
      if (typeof cb === 'function') cb();
    } else if (action === 'report-tab') {
      store.reportTab = el.dataset.tab || 'html';
      renderReportModal();
    }
  });

  document.addEventListener('submit', async (e) => {
    if (e.target?.id !== 'personaForm') return;
    e.preventDefault();
    const payload = {
      id: store.personaEdit || '',
      name: $('#pe-name')?.value.trim() || '',
      title: $('#pe-title')?.value.trim() || '',
      scenario: $('#pe-scenario')?.value.trim() || '',
      persona: $('#pe-persona')?.value.trim() || '',
      style: $('#pe-style')?.value.trim() || '',
      greeting: $('#pe-greeting')?.value.trim() || '',
      alternateGreetings: $('#pe-alt')?.value || '',
      examples: $('#pe-examples')?.value.trim() || '',
      postHistory: $('#pe-post')?.value.trim() || '',
      proactivity: Number($('#pe-proactivity')?.value ?? 2),
      lorebookRaw: $('#pe-lore')?.value || '',
      tags: $('#pe-tags')?.value.trim() || '',
    };
    if (!payload.name) {
      showToast('请给角色起个名字', 'err');
      return;
    }
    const res = await rpc('persona.save', payload);
    if (res.ok) {
      showToast(store.personaEdit ? '角色已更新' : '角色已保存', 'ok');
      store.personaEdit = null;
      store.sig.system = '';
      renderSystem();
      if (store.tab === 'console') {
        store.sig.console = '';
        renderConsole();
      }
    } else {
      showToast('保存失败：' + (res.error?.message || res.error?.code || '未知错误'), 'err');
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if ($('#modalRoot')?.innerHTML) {
        closeModal();
        return;
      }
      if (store.drawerOpen) {
        store.drawerOpen = false;
        renderDrawer();
        return;
      }
      if (store.modeMenuOpen) {
        store.modeMenuOpen = false;
        renderModeMenu();
        return;
      }
    }
    if ((e.key === 'Enter' || e.key === ' ') && e.target?.matches?.('.sess-item, .hmap-node')) {
      e.preventDefault();
      e.target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    }
  });

  document.addEventListener('pointermove', (e) => {
    const card = e.target.closest?.('.glow-card');
    if (!card) return;
    const r = card.getBoundingClientRect();
    card.style.setProperty('--mx', `${e.clientX - r.left}px`);
    card.style.setProperty('--my', `${e.clientY - r.top}px`);
  });

  window.addEventListener('resize', moveIndicator);
}

/* ================================================================== */
/* 启动                                                                */
/* ================================================================== */
function init() {
  try {
    const savedTab = localStorage.getItem('chord.tab');
    if (savedTab && TABS[savedTab]) store.tab = savedTab;
  } catch {
    /* ignore */
  }
  injectStaticIcons();
  loadDraft();
  updateDock();
  renderAttachments();
  updateRecorderUI();
  bindComposer();
  bindGlobalEvents();
  switchTab(store.tab, true);
  connectPort();
  refreshActiveTab(true);
  startTabWatch();
  setInterval(tickCountdowns, 500);
  setTimeout(moveIndicator, 60);
  setTimeout(moveIndicator, 320);
  const ta = $('#goalInput');
  if (ta && store.tab === 'console' && !ta.value) ta.focus({ preventScroll: true });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
