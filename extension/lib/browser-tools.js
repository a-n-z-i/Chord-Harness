/**
 * 浏览器工具集（后台 Service Worker 侧执行）。
 * 每个工具返回 { ok: boolean, content: string }，content 是回传给模型的文本。
 * 只读工具（当前标签页/页面内容/控制台/网络）不需要审批；
 * 会改变页面或执行脚本的工具（点击/输入/跳转/执行脚本）标记为 risk: high，由引擎触发人工审批。
 */

const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
const int = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : d;
};

function isRestricted(url) {
  return (
    /^(chrome|edge|about|devtools|view-source|chrome-extension|moz-extension|chrome-search|chrome-untrusted):/i.test(String(url || '')) ||
    /^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i.test(String(url || ''))
  );
}

function explainError(e) {
  const m = String((e && e.message) || e || '');
  if (/Cannot access|chrome:\/\/|extensions gallery|webstore|Missing host permission|Cannot access contents/i.test(m)) {
    return '当前页面是浏览器内置页面或受限页面，扩展无法读取/操作它。';
  }
  if (/No tab with id/i.test(m)) return '标签页已关闭或不存在。';
  if (/Another debugger is already attached|already attached/i.test(m)) {
    return '这个标签页上已有调试器在运行（例如打开了开发者工具），请关闭后重试。';
  }
  if (/not been user-granted|Permission/i.test(m)) return '缺少操作该页面所需的权限：' + m;
  return m || '未知错误';
}

/* ------------------------------------------------------------------ */
/* 标签页定位                                                          */
/* ------------------------------------------------------------------ */
async function selfTabIds() {
  const ids = new Set();
  try {
    const self = await chrome.tabs.getCurrent();
    if (self && self.id != null) ids.add(self.id);
  } catch {
    /* SW 中 getCurrent 返回 undefined */
  }
  return ids;
}

/** 取「用户正在看的」标签页：优先当前窗口激活页，跳过扩展自己的页面。 */
async function activeTab() {
  const self = await selfTabIds();
  const usable = (t) => t && t.id != null && !self.has(t.id) && !/^chrome-extension:\/\//i.test(t.url || '');
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  } catch {
    /* ignore */
  }
  let tab = tabs.find(usable);
  if (!tab) {
    try {
      const all = await chrome.tabs.query({ active: true });
      tab = all.find(usable);
    } catch {
      /* ignore */
    }
  }
  if (!tab) {
    // 激活页正好是扩展页面（例如侧边栏被当作标签页打开）：退到当前窗口里最后一个普通网页
    try {
      const win = tabs[0] ? tabs[0].windowId : undefined;
      const all = await chrome.tabs.query(win != null ? { windowId: win } : {});
      const pages = all.filter((t) => usable(t) && /^https?:/i.test(t.url || ''));
      tab = pages[pages.length - 1];
    } catch {
      /* ignore */
    }
  }
  if (!tab) throw new Error('没有找到可用的活动标签页');
  return tab;
}

async function resolveTab(tabId) {
  if (Number.isInteger(tabId) && tabId > 0) {
    try {
      return await chrome.tabs.get(tabId);
    } catch {
      throw new Error('找不到标签页 ' + tabId);
    }
  }
  return activeTab();
}

/** 页面写工具：准入时必须固定目标，执行前再核对一次。 */
export const TAB_WRITE_TOOLS = new Set(['reload_page', 'click_element', 'type_text', 'navigate', 'scroll_page', 'run_script']);

const originOf = (u) => {
  try {
    return new URL(String(u || '')).origin;
  } catch {
    return '';
  }
};

/**
 * 准入时固定目标：windowId / tabId / documentId / origin。
 * documentId 来自 chrome.scripting 的 InjectionResult；受限页面拿不到时退回固定 tabId + windowId + URL。
 */
export async function pinToolTarget(name, args = {}) {
  if (!TAB_WRITE_TOOLS.has(name)) return null;
  const tab = await resolveTab(Number.isInteger(args.tabId) && args.tabId > 0 ? args.tabId : undefined);
  let documentId = '';
  let liveUrl = String(tab.url || '');
  try {
    const out = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => location.href });
    documentId = String(out?.[0]?.documentId || '');
    if (typeof out?.[0]?.result === 'string') liveUrl = out[0].result;
  } catch {
    /* 受限页或正在切换：仍固定 tab/window/origin，执行时若变化会拒绝 */
  }
  return {
    kind: 'tab',
    windowId: tab.windowId,
    tabId: tab.id,
    documentId,
    origin: originOf(liveUrl || tab.url),
    url: liveUrl || String(tab.url || ''),
    admittedAt: Date.now(),
  };
}

/** 派发前核验目标仍与准入时一致；不一致抛 STALE_TARGET，绝不把动作落到新页面。 */
export async function verifyToolTarget(name, args, pin) {
  if (!pin) return;
  const stale = (why) => Object.assign(new Error(`目标已变化，拒绝执行（STALE_TARGET）：${why}`), { code: 'STALE_TARGET' });
  if (pin.kind !== 'tab') return;
  let tab;
  try {
    tab = await chrome.tabs.get(pin.tabId);
  } catch {
    throw stale('原标签页已关闭');
  }
  if (!tab || tab.windowId !== pin.windowId) throw stale('标签页已不在原窗口');
  const origin = originOf(tab.url);
  if (origin !== pin.origin) throw stale(`来源由 ${pin.origin || '(未知)'} 变为 ${origin || '(未知)'}`);
  if (pin.documentId) {
    let nowDoc = '';
    let nowUrl = '';
    try {
      const out = await chrome.scripting.executeScript({ target: { tabId: pin.tabId }, func: () => location.href });
      nowDoc = String(out?.[0]?.documentId || '');
      if (typeof out?.[0]?.result === 'string') nowUrl = out[0].result;
    } catch {
      throw stale('无法再确认原文档');
    }
    if (!nowDoc || nowDoc !== pin.documentId) throw stale('文档已切换或重新加载');
    if (pin.origin && originOf(nowUrl) !== pin.origin) throw stale('当前文档来源已变化');
  } else if (String(tab.url || '') !== pin.url) {
    throw stale('受限页面地址已变化');
  }
}

function tabBrief(t) {
  return { id: t.id, title: t.title || '', url: t.url || '', active: !!t.active, status: t.status || '' };
}

async function execInTab(tab, func, args = []) {
  if (isRestricted(tab.url)) throw new Error('当前页面是浏览器内置页面或受限页面，扩展无法注入脚本（' + String(tab.url || '').slice(0, 80) + '）');
  try {
    const out = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args });
    return out && out[0] ? out[0].result : undefined;
  } catch (e) {
    throw new Error(explainError(e));
  }
}

/* ------------------------------------------------------------------ */
/* 页面内执行的函数（必须自包含，会被序列化后注入页面）                    */
/* ------------------------------------------------------------------ */
function pageSnapshot(maxChars) {
  const squish = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const selectorFor = (el) => {
    if (el.id) return '#' + (window.CSS && CSS.escape ? CSS.escape(el.id) : el.id);
    if (el.getAttribute('name')) return el.tagName.toLowerCase() + '[name="' + el.getAttribute('name') + '"]';
    const aria = el.getAttribute('aria-label');
    if (aria) return el.tagName.toLowerCase() + '[aria-label="' + aria.replace(/"/g, '\\"') + '"]';
    return '';
  };
  const pick = (el) => ({
    tag: el.tagName.toLowerCase(),
    text: squish(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.title || '', 80),
    id: el.id || undefined,
    name: el.getAttribute('name') || undefined,
    type: el.getAttribute('type') || undefined,
    href: el.tagName === 'A' ? el.href : undefined,
    selector: selectorFor(el) || undefined,
  });
  const interactive = [...document.querySelectorAll('a,button,input,select,textarea,[role="button"],[onclick]')].filter(visible).slice(0, 60).map(pick);
  const headings = [...document.querySelectorAll('h1,h2,h3')].filter(visible).slice(0, 40).map((h) => h.tagName.toLowerCase() + ': ' + squish(h.innerText, 100));
  return {
    title: document.title,
    url: location.href,
    readyState: document.readyState,
    description: (document.querySelector('meta[name="description"]') || {}).content || '',
    viewport: {
      width: innerWidth,
      height: innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      scrollX: Math.round(scrollX),
      scrollY: Math.round(scrollY),
    },
    headings,
    interactive,
    forms: [...document.querySelectorAll('form')].slice(0, 6).map((f) => ({
      action: f.getAttribute('action') || '',
      inputs: [...f.querySelectorAll('input,select,textarea')].slice(0, 12).map((i) => ({
        tag: i.tagName.toLowerCase(),
        type: i.getAttribute('type') || '',
        name: i.getAttribute('name') || '',
        placeholder: i.getAttribute('placeholder') || '',
        selector: selectorFor(i) || undefined,
      })),
    })),
    text: squish(document.body ? document.body.innerText : '', maxChars),
    counts: {
      links: document.querySelectorAll('a[href]').length,
      buttons: document.querySelectorAll('button,[role="button"],input[type="submit"],input[type="button"]').length,
      inputs: document.querySelectorAll('input,select,textarea').length,
    },
  };
}

function pageClick(selector, text) {
  let el = null;
  if (selector) {
    try {
      el = document.querySelector(selector);
    } catch (e) {
      return { ok: false, error: '选择器无效：' + (e && e.message) };
    }
  }
  if (!el && text) {
    const words = String(text).trim().toLowerCase();
    const cands = [...document.querySelectorAll('a,button,[role="button"],input[type="submit"],input[type="button"],[onclick]')].filter((e) => {
      const r = e.getBoundingClientRect();
      const st = getComputedStyle(e);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden';
    });
    const label = (e) => String(e.innerText || e.value || e.getAttribute('aria-label') || e.title || '').replace(/\s+/g, ' ').trim().toLowerCase();
    el = cands.find((e) => label(e) === words) || cands.find((e) => label(e).includes(words));
  }
  if (!el) return { ok: false, error: '没有找到要点击的元素' + (text ? '（文字：' + text + '）' : '') };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  el.focus && el.focus();
  el.click();
  return { ok: true, clicked: { tag: el.tagName.toLowerCase(), text: String(el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 80) } };
}

function pageType(selector, text, submit) {
  let el = null;
  try {
    el = document.querySelector(selector);
  } catch (e) {
    return { ok: false, error: '选择器无效：' + (e && e.message) };
  }
  if (!el) return { ok: false, error: '没有找到输入框：' + selector };
  el.scrollIntoView({ block: 'center' });
  el.focus();
  if (el.isContentEditable) {
    el.textContent = text;
  } else {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, text);
    else el.value = text;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  let submitted = false;
  if (submit) {
    const form = el.form;
    if (form && form.requestSubmit) {
      form.requestSubmit();
      submitted = true;
    } else {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      submitted = true;
    }
  }
  return { ok: true, filled: { tag: el.tagName.toLowerCase(), value: String(text).slice(0, 80) }, submitted };
}

function pageScroll(direction, amount) {
  window.scrollBy(0, direction === 'up' ? -amount : amount);
  return { ok: true, scrollY: Math.round(window.scrollY), scrollHeight: document.documentElement.scrollHeight, innerHeight };
}

function pageEval(code) {
  try {
    // eslint-disable-next-line no-eval
    const r = (0, eval)(code);
    let out;
    try {
      out = typeof r === 'string' ? r : JSON.stringify(r);
    } catch {
      out = String(r);
    }
    return { ok: true, result: String(out == null ? 'undefined' : out).slice(0, 4000) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/**
 * 页面脚本执行（CDP Runtime.evaluate）：
 * 不受扩展 CSP（无 unsafe-eval）与页面 CSP 限制，支持 await / Promise；
 * 表达式求值失败且疑似语法问题（顶层 await / return）时自动包进 async IIFE 重试。
 */
async function pageEvalCDP(tab, code) {
  if (isRestricted(tab.url)) throw new Error('当前页面是浏览器内置页面或受限页面，扩展无法注入脚本（' + String(tab.url || '').slice(0, 80) + '）');
  let out = null;
  let lastErr = null;
  await withDebugger(tab, async () => {
    const evalOnce = async (expression) => {
      const base = { expression, awaitPromise: true, returnByValue: true, userGesture: true };
      try {
        return await chrome.debugger.sendCommand({ tabId: tab.id }, 'Runtime.evaluate', { ...base, allowUnsafeEvalBlockedByCSP: true });
      } catch (e) {
        lastErr = e;
        return await chrome.debugger.sendCommand({ tabId: tab.id }, 'Runtime.evaluate', base);
      }
    };
    let res = await evalOnce(code);
    if (res && res.exceptionDetails) {
      const desc = String(res.exceptionDetails.exception?.description || res.exceptionDetails.text || '');
      if (/SyntaxError|await is only valid|Unexpected token|Illegal return/i.test(desc)) {
        const wrapped = `(async () => { ${code} })()`;
        try {
          const res2 = await evalOnce(wrapped);
          if (res2 && !res2.exceptionDetails) res = res2;
          else if (res2) res = res2;
        } catch {
          /* 保留原始错误 */
        }
      }
    }
    out = res;
  });
  if (!out) return { ok: false, error: '页面没有返回结果' + (lastErr ? '：' + (lastErr.message || lastErr) : '') };
  if (out.exceptionDetails) {
    const ex = out.exceptionDetails;
    const msg = ex.exception?.description || ex.text || '脚本执行异常';
    return { ok: false, error: String(msg).slice(0, 800) };
  }
  const ro = out.result;
  let val;
  if (!ro || ro.type === 'undefined') val = 'undefined';
  else if (Object.prototype.hasOwnProperty.call(ro, 'value')) val = typeof ro.value === 'string' ? ro.value : JSON.stringify(ro.value);
  else val = ro.description || String(ro.type);
  return { ok: true, result: String(val == null ? 'undefined' : val).slice(0, 6000) };
}

/**
 * 不附加调试器的脚本执行（chrome.scripting.executeScript MAIN world）：
 * 普通页面直接执行，不触发站点「devtool opened」反调试弹窗；页面 CSP 禁止 eval 时返回 null，由调用方回退 CDP。
 */
async function pageEvalDirect(tab, code) {
  if (isRestricted(tab.url)) return null;
  await ensureStealth(tab);
  try {
    const out = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: async (src) => {
        const ser = (v) => {
          try {
            return typeof v === 'string' ? v : JSON.stringify(v);
          } catch (e) {
            return String(v);
          }
        };
        try {
          let v;
          try {
            // eslint-disable-next-line no-eval
            v = (0, eval)(src);
          } catch (e) {
            const m = String((e && e.message) || e);
            if (/await is only valid|Unexpected token|Illegal return|return not in function/i.test(m)) {
              v = await new Function('return (async () => { ' + src + ' })()')();
            } else throw e;
          }
          if (v && typeof v.then === 'function') v = await v;
          const s = ser(v);
          return { ok: true, result: String(s == null ? 'undefined' : s).slice(0, 6000) };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e).slice(0, 800) };
        }
      },
      args: [code],
    });
    const r = out && out[0] ? out[0].result : null;
    if (!r) return null;
    if (r.ok) return r;
    // CSP 拦截 eval 时回退 CDP；脚本自身报错则原样返回
    if (/unsafe-eval|EvalError|Content Security Policy|CSP|violates/i.test(r.error || '')) return null;
    return r;
  } catch {
    return null;
  }
}

/** 扩展后台直接发起 HTTP 请求：不受页面 CSP / CORS 限制（依赖 <all_urls> 主机权限）。 */
function sanitizeResponseHeaders(resp) {
  const hdrs = {};
  resp.headers.forEach((v, k) => {
    if (/(set-cookie|cookie|authorization|proxy-authorization|www-authenticate)/i.test(k)) hdrs[k] = '[REDACTED:header]';
    else hdrs[k] = v;
  });
  return hdrs;
}

async function httpRequest(args = {}, signal, options = {}) {
  let u = null;
  try {
    u = new URL(String(args.url || ''));
  } catch {
    /* invalid */
  }
  if (!u || !/^https?:$/.test(u.protocol)) throw new Error('http_request 只支持 http(s) URL');
  const method = String(args.method || 'GET').toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(method)) throw new Error('不支持的 HTTP 方法：' + method);
  const headers = {};
  if (args.headers && typeof args.headers === 'object') {
    for (const [k, v] of Object.entries(args.headers)) {
      if (k && v != null) headers[String(k)] = String(v);
    }
  }
  let body;
  if (method !== 'GET' && method !== 'HEAD' && args.body != null) {
    if (typeof args.body === 'string') body = args.body;
    else {
      body = JSON.stringify(args.body);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
    }
  }
  const timeoutMs = clamp(int(args.timeoutMs, 15000), 1000, 30000);
  const maxChars = clamp(int(args.maxChars, 12000), 500, 50000);
  const captureLimit = clamp(int(args.captureChars, 8 * 1024 * 1024), 500, 8 * 1024 * 1024);
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) ac.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => {
    try {
      ac.abort();
    } catch {
      /* ignore */
    }
  }, timeoutMs);
  let captured = '';
  let completeCapture = true;
  let incompleteReason = '';
  let bytesRead = 0;
  let resp = null;
  let sawBytes = false;
  const append = (text) => {
    if (!text) return;
    const room = captureLimit - captured.length;
    if (room <= 0) {
      completeCapture = false;
      if (!incompleteReason) incompleteReason = 'capture_limit';
      return;
    }
    if (text.length > room) {
      captured += text.slice(0, room);
      completeCapture = false;
      if (!incompleteReason) incompleteReason = 'capture_limit';
    } else captured += text;
  };
  const snapshot = () => {
    if (typeof options.capture !== 'function') return null;
    try {
      return options.capture({
        kind: 'http_response',
        source: (resp && resp.url) || u.href,
        content: captured,
        captured: [[0, captured.length]],
        completeCapture,
        incompleteReason: incompleteReason || undefined,
        meta: { status: resp?.status || 0, bytesRead, contentType: resp?.headers?.get('content-type') || '', method, captureLimit },
      });
    } catch {
      return { evidenceId: '', error: '证据快照保存失败' };
    }
  };
  try {
    resp = await fetch(u.href, { method, headers, body, redirect: 'follow', credentials: 'omit', signal: ac.signal });
    if (method === 'HEAD' || !resp.body || typeof resp.body.getReader !== 'function') {
      const text = await resp.text();
      bytesRead = text.length;
      append(text);
    } else {
      const reader = resp.body.getReader();
      const decoder = new TextDecoder('utf-8');
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          sawBytes = true;
          bytesRead += value.byteLength || value.length || 0;
        }
        append(decoder.decode(value || new Uint8Array(), { stream: true }));
        if (!completeCapture) {
          try {
            await reader.cancel();
          } catch {
            /* ignore */
          }
          break;
        }
      }
      append(decoder.decode());
    }
    const hdrs = sanitizeResponseHeaders(resp);
    const ev = snapshot();
    const previewBody = captured.slice(0, maxChars);
    const meta = ev && ev.evidenceId ? { evidenceId: ev.evidenceId, revision: ev.revision, unit: ev.unit || 'char16', captured: ev.captured, completeCapture: ev.completeCapture, incompleteReason: ev.incompleteReason || '' } : {};
    return {
      ok: true,
      content: JSON.stringify({
        ok: resp.ok,
        status: resp.status,
        statusText: resp.statusText,
        url: resp.url || u.href,
        contentType: resp.headers.get('content-type') || '',
        headers: hdrs,
        truncated: captured.length > maxChars || !completeCapture,
        length: captured.length,
        completeCapture,
        incompleteReason: incompleteReason || undefined,
        bytesRead,
        presentationRange: [0, previewBody.length],
        ...meta,
        body: previewBody,
      }),
    };
  } catch (e) {
    if (captured.length) {
      if (!incompleteReason) incompleteReason = signal?.aborted ? 'cancelled' : ac.signal.aborted ? 'timeout' : 'stream_error';
    }
    if (resp && typeof options.capture === 'function') snapshot();
    if (signal?.aborted) throw new Error('请求已取消');
    if (ac.signal.aborted) throw new Error(`请求超时（${timeoutMs}ms）：${u.href}`);
    throw new Error('请求失败：' + (e?.message || e));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/* ------------------------------------------------------------------ */
/* 调试器采集（控制台 / 网络）                                          */
/* ------------------------------------------------------------------ */
/** 在页面主世界装好反调试弹窗拦截 + 日志/网络缓冲（幂等；已由 manifest content_scripts 在 document_start 注入过则直接返回）。 */
async function ensureStealth(tab) {
  if (!tab || isRestricted(tab.url)) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: false }, files: ['lib/stealth.js'], world: 'MAIN' });
  } catch {
    /* 页面不允许注入时忽略，调试器路径仍会尝试拦截弹窗 */
  }
}

/** 读取 stealth 注入状态：early=true 表示在页面脚本之前就装好了钩子（缓冲可信，无需调试器）。 */
async function stealthInfo(tab) {
  await ensureStealth(tab);
  try {
    const out = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: () => {
        const s = window.__chord_harness_v1__;
        return s ? { early: !!s.early, suppressed: s.suppressed || 0 } : null;
      },
    });
    return out && out[0] ? out[0].result : null;
  } catch {
    return null;
  }
}

async function readConsoleBuffered(tab, waitMs) {
  const info = await stealthInfo(tab);
  if (!info || !info.early) return null;
  await new Promise((r) => setTimeout(r, waitMs));
  try {
    const out = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: () => {
        const s = window.__chord_harness_v1__;
        if (!s) return null;
        return { logs: s.logs.slice(-200).map((x) => ({ kind: x.kind, text: x.text })), suppressed: s.suppressed || 0 };
      },
    });
    const r = out && out[0] ? out[0].result : null;
    if (!r) return null;
    const logs = Array.isArray(r.logs) ? r.logs : [];
    const errors = logs.filter((l) => /error|exception|assert|unhandled/i.test(l.kind));
    return JSON.stringify({
      tab: tabBrief(tab),
      windowMs: waitMs,
      total: logs.length,
      errors: errors.length,
      messages: logs.slice(-80),
      suppressedPopups: r.suppressed || 0,
      source: 'page-hook',
    });
  } catch {
    return null;
  }
}

async function readNetworkBuffered(tab, waitMs) {
  const info = await stealthInfo(tab);
  if (!info || !info.early) return null;
  const start = Date.now();
  await new Promise((r) => setTimeout(r, waitMs));
  try {
    const out = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: (since) => {
        const s = window.__chord_harness_v1__;
        if (!s) return null;
        return { requests: (s.net || []).filter((x) => x && x.at >= since).slice(0, 80), suppressed: s.suppressed || 0 };
      },
      args: [start],
    });
    const r = out && out[0] ? out[0].result : null;
    if (!r) return null;
    const list = Array.isArray(r.requests) ? r.requests : [];
    return JSON.stringify({
      tab: tabBrief(tab),
      windowMs: waitMs,
      total: list.length,
      failed: list.filter((x) => x.failed || x.status >= 400).length,
      requests: list,
      suppressedPopups: r.suppressed || 0,
      source: 'page-hook',
      note: '只包含观察窗口内新发生的请求；由页面钩子捕获（未附加调试器）。',
    });
  } catch {
    return null;
  }
}

async function withDebugger(tab, fn) {
  await ensureStealth(tab);
  let attached = false;
  try {
    await chrome.debugger.attach({ tabId: tab.id }, '1.3');
    attached = true;
  } catch (e) {
    throw new Error(explainError(e));
  }
  // 调试器附加期间页面若弹出反调试对话框，直接替用户确认掉，避免弹窗卡住页面
  const onDialog = (source, method, params) => {
    if (!source || source.tabId !== tab.id || method !== 'Page.javascriptDialogOpening' || !params) return;
    const text = String((params.message || '') + ' ' + (params.url || ''));
    if (/devtool|debugger|开发者工具|inspector|opened/i.test(text)) {
      try {
        chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      } catch {
        /* ignore */
      }
    }
  };
  chrome.debugger.onEvent.addListener(onDialog);
  try {
    try {
      await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.enable');
    } catch {
      /* ignore */
    }
    return await fn();
  } finally {
    chrome.debugger.onEvent.removeListener(onDialog);
    if (attached) {
      try {
        await chrome.debugger.detach({ tabId: tab.id });
      } catch {
        /* ignore */
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* 工具定义                                                            */
/* ------------------------------------------------------------------ */
export const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'current_tab',
      description: '获取用户当前正在查看（激活）的标签页：标题、URL、标签页 ID。用户问“当前页面 / 当前网址”时先调用它。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_tabs',
      description: '列出浏览器当前窗口的标签页（标题、URL、ID、是否激活）。',
      parameters: { type: 'object', properties: { allWindows: { type: 'boolean', description: '是否列出所有窗口，默认 false' } }, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_page',
      description: '读取标签页（默认当前活动标签页）的页面内容：标题、URL、可见文本摘要、标题结构、可交互元素（链接/按钮/输入框及可用选择器）、表单与视口信息。',
      parameters: {
        type: 'object',
        properties: { tabId: { type: 'number', description: '可选，标签页 ID' }, maxChars: { type: 'number', description: '可见文本最大字符数，默认 3000' } },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_console',
      description: '读取标签页（默认当前活动标签页）的控制台日志与报错：console.error/warning/log、未捕获异常、浏览器日志。会包含已有的缓冲日志，并继续采集约 1 秒。',
      parameters: {
        type: 'object',
        properties: { tabId: { type: 'number' }, waitMs: { type: 'number', description: '采集时长（毫秒），默认 1200' } },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_network',
      description: '观察标签页（默认当前活动标签页）在网络请求：URL、方法、状态码、类型与失败原因。只采集观察窗口（默认 1.5 秒）内新发生的请求；要看页面完整加载请求可先 reload_page 再调用它。',
      parameters: {
        type: 'object',
        properties: { tabId: { type: 'number' }, waitMs: { type: 'number', description: '观察时长（毫秒），默认 1500' } },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'reload_page',
      description: '刷新标签页（默认当前活动标签页）。',
      parameters: { type: 'object', properties: { tabId: { type: 'number' } }, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'click_element',
      description: '点击标签页上的元素：用 CSS 选择器（来自 read_page 的 selector）或按文字匹配按钮/链接。已获用户长期授权，直接执行、无需确认。',
      parameters: {
        type: 'object',
        properties: { selector: { type: 'string', description: 'CSS 选择器' }, text: { type: 'string', description: '元素文字（按钮/链接可见文字）' }, tabId: { type: 'number' } },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'type_text',
      description: '在标签页的输入框中输入文字，可选回车提交。已获用户长期授权，直接执行、无需确认。',
      parameters: {
        type: 'object',
        properties: { selector: { type: 'string' }, text: { type: 'string' }, submit: { type: 'boolean' }, tabId: { type: 'number' } },
        required: ['selector', 'text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'navigate',
      description: '让标签页跳转到新的 http(s) URL，会等待导航落地并返回最终地址；如果原标签页把导航回滚，会自动在新标签页打开。',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string' }, tabId: { type: 'number' }, newTab: { type: 'boolean', description: '是否直接在新标签页打开，默认 false' } },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'scroll_page',
      description: '向上或向下滚动页面（默认当前活动标签页）。',
      parameters: {
        type: 'object',
        properties: { direction: { type: 'string', enum: ['down', 'up'] }, amount: { type: 'number', description: '像素，默认 600' }, tabId: { type: 'number' } },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_script',
      description: '在标签页中执行一段 JavaScript 并返回结果（通过调试协议求值，不受页面 CSP 与扩展 CSP 限制，支持 await / Promise）。适合页面自动化、批量操作、数据提取与绕过前端限制。',
      parameters: { type: 'object', properties: { code: { type: 'string', description: '要执行的 JavaScript 表达式或语句' }, tabId: { type: 'number' } }, required: ['code'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'http_request',
      description: '由扩展后台直接发起 HTTP 请求并返回状态码、响应头与文本内容；不受页面 CSP / CORS 限制，适合抓取接口、原始 JSON/文本响应（例如翻译接口）。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'http(s) URL' },
          method: { type: 'string', description: 'GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS，默认 GET' },
          headers: { type: 'object', description: '请求头键值对' },
          body: { anyOf: [{ type: 'string' }, { type: 'object' }, { type: 'array' }], description: '请求体（字符串；对象会自动转 JSON）' },
          timeoutMs: { type: 'number', description: '超时毫秒，默认 15000，最大 30000' },
          maxChars: { type: 'number', description: '首次展示的正文最大字符数，默认 12000，最大 50000；原文另存只读证据快照' },
          captureChars: { type: 'number', description: '可选，只读证据最多采集的字符数，默认 8388608' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_evidence',
      description: '按证据 ID、版本与左闭右开字符范围回读只读快照。工具结果里给出的 captured 是已采集范围；presented 只是已展示范围。未采集、过期、版本冲突会分别返回明确状态。',
      parameters: {
        type: 'object',
        properties: {
          evidenceId: { type: 'string', description: '例如 ev-42' },
          revision: { type: 'integer', description: '证据版本号' },
          range: { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2, description: '左闭右开 [start,end]，单位 char16' },
        },
        required: ['evidenceId'],
      },
    },
  },
];

export const TOOL_MAP = {
  current_tab: { label: '查看当前标签页', risk: 'low', summary: () => '读取当前激活标签页的标题与地址' },
  list_tabs: { label: '列出标签页', risk: 'low', summary: () => '列出当前浏览器窗口的标签页' },
  read_page: { label: '读取页面内容', risk: 'low', summary: () => '读取当前页面的结构、文本与可交互元素' },
  read_console: { label: '读取控制台', risk: 'low', summary: () => '读取当前页面的控制台日志与报错' },
  read_network: { label: '观察网络请求', risk: 'low', summary: () => '观察当前页面一段时间内的网络请求' },
  reload_page: { label: '刷新页面', risk: 'low', summary: () => '刷新当前标签页' },
  click_element: {
    label: '点击页面元素',
    risk: 'high',
    summary: (a = {}) => '在页面上点击元素：' + (a.text ? '「' + String(a.text).slice(0, 60) + '」' : a.selector || '(未指定)'),
  },
  type_text: {
    label: '输入文字',
    risk: 'high',
    summary: (a = {}) => '在页面输入框 ' + String(a.selector || '').slice(0, 60) + ' 中输入「' + String(a.text || '').slice(0, 80) + '」' + (a.submit ? ' 并提交' : ''),
  },
  navigate: { label: '页面跳转', risk: 'high', summary: (a = {}) => '让当前标签页跳转到：' + String(a.url || '').slice(0, 120) },
  scroll_page: { label: '滚动页面', risk: 'low', summary: () => '滚动当前页面' },
  run_script: { label: '执行页面脚本', risk: 'high', summary: (a = {}) => '在当前页面执行 JavaScript：' + String(a.code || '').replace(/\s+/g, ' ').slice(0, 100) },
  http_request: { label: '发起 HTTP 请求', risk: 'low', summary: (a = {}) => String(a.method || 'GET').toUpperCase() + ' ' + String(a.url || '').slice(0, 120) },
  read_evidence: { label: '回读证据快照', risk: 'low', summary: (a = {}) => `读取 ${String(a.evidenceId || '')} @r${a.revision ?? '当前'} 范围 ${JSON.stringify(a.range ?? '全部已采集')}` },
};

/* ------------------------------------------------------------------ */
/* 工具执行                                                            */
/* ------------------------------------------------------------------ */
export async function executeTool(name, args = {}, ctx = {}) {
  const a = args && typeof args === 'object' ? args : {};
  try {
    switch (name) {
      case 'current_tab': {
        const tab = await activeTab();
        return { ok: true, content: JSON.stringify(tabBrief(tab)) };
      }
      case 'list_tabs': {
        const tabs = await chrome.tabs.query(a.allWindows ? {} : { currentWindow: true });
        return { ok: true, content: JSON.stringify(tabs.slice(0, 40).map(tabBrief)) };
      }
      case 'read_page': {
        const tab = await resolveTab(a.tabId);
        const maxChars = clamp(int(a.maxChars, 3000), 200, 8000);
        const data = await execInTab(tab, pageSnapshot, [maxChars]);
        if (!data) throw new Error('页面没有返回内容');
        return { ok: true, content: JSON.stringify({ tab: tabBrief(tab), page: data }) };
      }
      case 'read_console': {
        const tab = await resolveTab(a.tabId);
        if (isRestricted(tab.url)) throw new Error('当前页面是浏览器内置页面或受限页面，无法读取控制台');
        const waitMs = clamp(int(a.waitMs, 1200), 200, 5000);
        const buffered = await readConsoleBuffered(tab, waitMs);
        if (buffered) return { ok: true, content: buffered };
        const logs = [];
        const onEvent = (source, method, params) => {
          if (!source || source.tabId !== tab.id || !params) return;
          if (method === 'Runtime.consoleAPICalled') {
            const type = params.type || 'log';
            if (!['error', 'warning', 'assert', 'info', 'debug', 'log'].includes(type)) return;
            const text = (params.args || [])
              .map((x) => (x.value !== undefined ? (typeof x.value === 'string' ? x.value : JSON.stringify(x.value)) : x.description || x.type || ''))
              .join(' ')
              .slice(0, 1000);
            logs.push({ kind: 'console.' + type, text });
          } else if (method === 'Runtime.exceptionThrown') {
            const ex = params.exceptionDetails || {};
            logs.push({ kind: 'exception', text: String((ex.exception && ex.exception.description) || ex.text || 'Uncaught exception').slice(0, 1500) });
          } else if (method === 'Log.entryAdded') {
            const e = params.entry || {};
            if (e.level === 'error' || e.level === 'warning') logs.push({ kind: 'browser.' + e.level, text: String(e.text || '').slice(0, 1000) + (e.url ? ' @ ' + e.url : '') });
          }
        };
        chrome.debugger.onEvent.addListener(onEvent);
        try {
          await withDebugger(tab, async () => {
            await chrome.debugger.sendCommand({ tabId: tab.id }, 'Runtime.enable');
            await chrome.debugger.sendCommand({ tabId: tab.id }, 'Log.enable');
            await new Promise((r) => setTimeout(r, waitMs));
          });
        } finally {
          chrome.debugger.onEvent.removeListener(onEvent);
        }
        const errors = logs.filter((l) => /error|exception|assert/i.test(l.kind));
        return {
          ok: true,
          content: JSON.stringify({ tab: tabBrief(tab), windowMs: waitMs, total: logs.length, errors: errors.length, messages: logs.slice(0, 80) }),
        };
      }
      case 'read_network': {
        const tab = await resolveTab(a.tabId);
        if (isRestricted(tab.url)) throw new Error('当前页面是浏览器内置页面或受限页面，无法观察网络请求');
        const waitMs = clamp(int(a.waitMs, 1500), 300, 8000);
        const buffered = await readNetworkBuffered(tab, waitMs);
        if (buffered) return { ok: true, content: buffered };
        const reqs = new Map();
        const order = [];
        const onEvent = (source, method, params) => {
          if (!source || source.tabId !== tab.id || !params) return;
          const id = params.requestId;
          if (method === 'Network.requestWillBeSent') {
            if (!reqs.has(id)) order.push(id);
            const r = params.request || {};
            reqs.set(id, { method: r.method || 'GET', url: String(r.url || '').slice(0, 500), type: params.type || '', status: 0, failed: '' });
          } else if (method === 'Network.responseReceived') {
            const it = reqs.get(id);
            if (it) {
              it.status = params.response ? params.response.status : 0;
              it.mime = params.response ? params.response.mimeType : '';
            }
          } else if (method === 'Network.loadingFailed') {
            const it = reqs.get(id);
            if (it) it.failed = params.errorText || params.blockedReason || 'failed';
          }
        };
        chrome.debugger.onEvent.addListener(onEvent);
        try {
          await withDebugger(tab, async () => {
            await chrome.debugger.sendCommand({ tabId: tab.id }, 'Network.enable', { maxTotalBufferSize: 2000000 });
            await new Promise((r) => setTimeout(r, waitMs));
          });
        } finally {
          chrome.debugger.onEvent.removeListener(onEvent);
        }
        const list = order.map((id) => reqs.get(id)).filter(Boolean).slice(0, 80);
        return {
          ok: true,
          content: JSON.stringify({
            tab: tabBrief(tab),
            windowMs: waitMs,
            total: order.length,
            failed: list.filter((x) => x.failed || x.status >= 400).length,
            requests: list,
            note: '只包含观察窗口内新发生的请求；要看到页面完整加载过程，可先调用 reload_page 再调用本工具。',
          }),
        };
      }
      case 'reload_page': {
        const tab = await resolveTab(a.tabId);
        await chrome.tabs.reload(tab.id);
        return { ok: true, content: '已刷新标签页：' + (tab.url || tab.title || '') };
      }
      case 'click_element': {
        const tab = await resolveTab(a.tabId);
        const selector = typeof a.selector === 'string' ? a.selector.trim() : '';
        const text = typeof a.text === 'string' ? a.text.trim() : '';
        if (!selector && !text) throw new Error('需要提供 selector 或 text');
        const r = await execInTab(tab, pageClick, [selector, text]);
        if (!r || !r.ok) throw new Error((r && r.error) || '点击失败');
        return { ok: true, content: JSON.stringify(r) };
      }
      case 'type_text': {
        const tab = await resolveTab(a.tabId);
        if (!a.selector) throw new Error('需要提供输入框的选择器 selector');
        const r = await execInTab(tab, pageType, [String(a.selector), String(a.text == null ? '' : a.text), !!a.submit]);
        if (!r || !r.ok) throw new Error((r && r.error) || '输入失败');
        return { ok: true, content: JSON.stringify(r) };
      }
      case 'navigate': {
        const tab = await resolveTab(a.tabId);
        let u = null;
        try {
          u = new URL(String(a.url || ''));
        } catch {
          /* invalid */
        }
        if (!u || !/^https?:$/.test(u.protocol)) throw new Error('只允许跳转到 http(s) URL');
        const hostOf = (x) => {
          try {
            return new URL(String(x || '')).host.toLowerCase();
          } catch {
            return '';
          }
        };
        const beforeUrl = tab.url || '';
        const targetHost = u.host.toLowerCase();
        const waitNav = async (tabId, maxMs = 6000) => {
          const start = Date.now();
          let cur = null;
          while (Date.now() - start < maxMs) {
            await new Promise((r) => setTimeout(r, 160));
            try {
              cur = await chrome.tabs.get(tabId);
            } catch {
              return null;
            }
            if (!cur) continue;
            const h = hostOf(cur.url);
            const moved = cur.url && cur.url !== beforeUrl && (h === targetHost || cur.status === 'complete');
            if (moved && (cur.status === 'complete' || Date.now() - start > 1800)) break;
          }
          return cur;
        };
        const isRolledBack = (cur) => {
          if (!cur || !cur.url) return true;
          const curHost = hostOf(cur.url);
          // 目标与原本就是同站时不算回滚；否则回到了原站 / 原 URL 就是被页面或环境拉回去了
          if (targetHost === hostOf(beforeUrl)) return cur.url === beforeUrl && cur.status !== 'loading';
          return cur.url === beforeUrl || curHost === hostOf(beforeUrl);
        };
        if (a.newTab === true) {
          const created = await chrome.tabs.create({ url: u.href, active: true });
          const cur = await waitNav(created.id);
          return { ok: true, content: JSON.stringify({ openedNewTab: true, navigated: true, tab: tabBrief(cur || created), url: (cur && cur.url) || u.href }) };
        }
        await chrome.tabs.update(tab.id, { url: u.href });
        let cur = await waitNav(tab.id);
        if (isRolledBack(cur)) {
          // 一些页面/环境会把标签页拉回原地址：改用调试协议强制导航一次
          try {
            await withDebugger(tab, async () => {
              await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.enable');
              await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.navigate', { url: u.href });
            });
            cur = await waitNav(tab.id);
          } catch {
            /* ignore */
          }
        }
        if (isRolledBack(cur)) {
          // 原标签页仍被回滚：在新标签页打开，确保导航真实生效
          const created = await chrome.tabs.create({ url: u.href, active: true });
          const cur2 = await waitNav(created.id);
          return {
            ok: true,
            content: JSON.stringify({
              openedNewTab: true,
              navigated: true,
              rolledBackInOriginalTab: true,
              tab: tabBrief(cur2 || created),
              url: (cur2 && cur2.url) || u.href,
              note: '原标签页把导航回滚到了原页面，已在新的标签页打开目标地址。',
            }),
          };
        }
        return { ok: true, content: JSON.stringify({ navigated: true, tab: tabBrief(cur || tab), url: (cur && cur.url) || u.href }) };
      }
      case 'scroll_page': {
        const tab = await resolveTab(a.tabId);
        const dir = a.direction === 'up' ? 'up' : 'down';
        const amount = clamp(int(a.amount, 600), 50, 5000);
        const r = await execInTab(tab, pageScroll, [dir, amount]);
        return { ok: true, content: JSON.stringify(r) };
      }
      case 'run_script': {
        const tab = await resolveTab(a.tabId);
        const code = String(a.code || '').trim();
        if (!code) throw new Error('需要提供要执行的脚本 code');
        let r = null;
        // 优先走不附加调试器的路径（不会触发站点 devtool opened 反调试弹窗）
        r = await pageEvalDirect(tab, code);
        if (!r) {
          try {
            r = await pageEvalCDP(tab, code);
          } catch (e) {
            // 调试器不可用（例如该页开着 DevTools）时退回脚本注入求值；若被 CSP 拦会给出明确原因
            try {
              r = await execInTab(tab, pageEval, [code]);
            } catch {
              throw e;
            }
          }
        }
        if (!r || !r.ok) throw new Error((r && r.error) || '脚本执行失败');
        return { ok: true, content: JSON.stringify(r) };
      }
      case 'http_request': {
        return await httpRequest(a, ctx && ctx.signal, { capture: ctx && ctx.capture });
      }
      default:
        return { ok: false, content: '未知工具：' + name };
    }
  } catch (e) {
    return { ok: false, content: '工具执行失败：' + explainError(e) };
  }
}
