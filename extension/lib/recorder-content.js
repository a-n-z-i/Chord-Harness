/**
 * Chord Harness · 录制采集脚本（ISOLATED world，所有帧）
 *
 * 只在后台确认「当前标签页属于录制窗口」后工作；采集：
 *  - 点击（实际坐标、按钮、修饰键、可交互元素/原始目标）
 *  - 输入（文本、下拉、复选、文件选择；密码类字段的原值只送给扩展后台的加密凭证库，落盘前即脱敏）
 *  - Enter / Tab / Escape 按键、表单提交、页面滚动
 *  - 页面信息（标题、视口、表单、按钮、标题结构等）
 * 页面内不写任何 DOM 标记，不改变页面行为；页面脚本无法读取这里的数据。
 */
(() => {
  if (globalThis.__chordRecorderLoaded) return;
  globalThis.__chordRecorderLoaded = true;

  const MAX_TEXT = 20000;
  const pendingInputs = new Map();
  let active = false;
  let sessionId = null;
  let lastHref = location.href;
  let scrollTimer = null;
  let titleTimer = null;

  const str = (v, n = 100) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
  const nowEpoch = () => {
    try {
      return Math.round(performance.timeOrigin + performance.now());
    } catch {
      return Date.now();
    }
  };

  function send(payload) {
    if (!active || !sessionId) return;
    try {
      chrome.runtime.sendMessage({ source: 'chord-recorder', sessionId, ...payload }).catch(() => {});
    } catch {
      /* 扩展被重载或上下文失效时静默停止 */
    }
  }

  function sendEvent(event) {
    send({ type: 'event', event });
  }

  function cssEscape(v) {
    if (globalThis.CSS && typeof CSS.escape === 'function') return CSS.escape(String(v));
    return String(v).replace(/([^\w-])/g, '\\$1');
  }

  function attrValue(v) {
    return String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function isUnique(root, selector, el) {
    try {
      const all = root.querySelectorAll(selector);
      return all.length === 1 && all[0] === el;
    } catch {
      return false;
    }
  }

  function rootOf(node) {
    const r = node && node.getRootNode ? node.getRootNode() : document;
    return r && (r.querySelectorAll || r.querySelector) ? r : document;
  }

  /** 在所在的 Document / ShadowRoot 中为元素生成尽量稳定且唯一的 CSS 选择器。 */
  function selectorWithin(el, root = rootOf(el)) {
    if (!el || el.nodeType !== 1) return '';
    const tag = el.tagName.toLowerCase();
    if (tag === 'html') return 'html';
    if (tag === 'body') return 'body';
    const id = el.getAttribute && el.getAttribute('id');
    if (id && id.length <= 80 && !/^\d/.test(id)) {
      const s = '#' + cssEscape(id);
      if (isUnique(root, s, el)) return s;
    }
    const testAttrs = ['data-testid', 'data-test-id', 'data-test', 'data-cy', 'data-qa', 'data-automation-id'];
    for (const a of testAttrs) {
      const v = el.getAttribute && el.getAttribute(a);
      if (v && v.length <= 100) {
        const s = `${tag}[${a}="${attrValue(v)}"]`;
        if (isUnique(root, s, el)) return s;
      }
    }
    const name = el.getAttribute && el.getAttribute('name');
    if (name && name.length <= 80) {
      for (const extra of ['', `[type="${attrValue(el.getAttribute('type') || '')}"]`]) {
        if (!extra && (el.getAttribute('type') || '').toLowerCase() === 'radio') continue;
        const s = `${tag}[name="${attrValue(name)}"]${extra}`;
        if (isUnique(root, s, el)) return s;
      }
    }
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria && aria.length <= 80) {
      const s = `${tag}[aria-label="${attrValue(aria)}"]`;
      if (isUnique(root, s, el)) return s;
    }
    const ph = el.getAttribute && el.getAttribute('placeholder');
    if (ph && ph.length <= 80) {
      const s = `${tag}[placeholder="${attrValue(ph)}"]`;
      if (isUnique(root, s, el)) return s;
    }
    // 逐级向上拼 path，带 nth-of-type 保证唯一
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1) {
      let part = node.tagName.toLowerCase();
      const nid = node.getAttribute('id');
      if (nid && nid.length <= 80 && !/^\d/.test(nid)) {
        const idSel = '#' + cssEscape(nid);
        if (isUnique(root, idSel, node)) {
          parts.unshift(idSel);
          break;
        }
      }
      const parent = node.parentElement;
      if (parent) {
        let idx = 1;
        for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
          if (sib.tagName === node.tagName) idx += 1;
        }
        const sameTag = [...parent.children].filter((c) => c.tagName === node.tagName).length;
        if (sameTag > 1 || !parent.matches || true) part += `:nth-of-type(${idx})`;
      }
      parts.unshift(part);
      if (root !== document && node.parentElement === null) break;
      const candidate = parts.join(' > ');
      if (isUnique(root, candidate, el)) return candidate;
      node = parent;
      if (!node || node === root.documentElement) {
        if (node) {
          parts.unshift(node.tagName.toLowerCase());
          const full = parts.join(' > ');
          if (isUnique(root, full, el)) return full;
        }
        break;
      }
    }
    const last = parts.join(' > ');
    if (last && isUnique(root, last, el)) return last;
    return last || tag;
  }

  /** 返回从最外层宿主到目标的选择器链（支持 open Shadow DOM）。 */
  function selectorChain(el) {
    const chain = [];
    let node = el;
    let guard = 0;
    while (node && node.nodeType === 1 && guard++ < 16) {
      const root = node.getRootNode();
      chain.unshift(selectorWithin(node, root));
      if (root && root.host) node = root.host;
      else break;
    }
    return chain;
  }

  function deepSelector(chain) {
    return chain.join(' >>> ');
  }

  function xpathFor(el) {
    if (!el || el.getRootNode() instanceof ShadowRoot) return '';
    let xp = '';
    let node = el;
    while (node && node.nodeType === 1) {
      let idx = 1;
      for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
        if (sib.tagName === node.tagName) idx += 1;
      }
      xp = `/${node.tagName.toLowerCase()}[${idx}]` + xp;
      node = node.parentElement;
    }
    return xp;
  }

  function implicitRole(el) {
    const explicit = el.getAttribute && el.getAttribute('role');
    if (explicit) return explicit.split(/\s+/)[0];
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return el.multiple ? 'listbox' : 'combobox';
    if (tag === 'input') {
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      if (type === 'file') return 'button';
      if (!['hidden'].includes(type)) return 'textbox';
    }
    if (tag === 'option') return 'option';
    if (tag === 'img') return 'img';
    if (el.isContentEditable) return 'textbox';
    return '';
  }

  function accessibleName(el) {
    if (!el || el.nodeType !== 1) return '';
    const aria = el.getAttribute('aria-label');
    if (aria) return str(aria, 80);
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const text = labelledby
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent || '')
        .join(' ');
      if (text.trim()) return str(text, 80);
    }
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      const id = el.getAttribute('id');
      if (id) {
        try {
          const lab = document.querySelector(`label[for="${attrValue(id)}"]`);
          if (lab && lab.textContent.trim()) return str(lab.textContent, 80);
        } catch {
          /* ignore */
        }
      }
      const wrapLabel = el.closest && el.closest('label');
      if (wrapLabel && wrapLabel.textContent.trim()) return str(wrapLabel.textContent, 80);
      return str(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || el.getAttribute('value') || '', 80);
    }
    const text = str(el.innerText || el.textContent || '', 80);
    if (text) return text;
    return str(el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('name') || el.getAttribute('value') || '', 80);
  }

  function isVisible(el) {
    try {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none';
    } catch {
      return false;
    }
  }

  function actionableOf(el) {
    if (!el || el.nodeType !== 1) return null;
    const sel = 'button,a[href],input:not([type="hidden"]),select,textarea,label,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="tab"],[role="menuitem"],[role="option"],[role="switch"],[role="textbox"],[contenteditable="true"],[contenteditable=""],summary,area,[onclick],[tabindex]';
    let cur = el;
    let guard = 0;
    while (cur && cur.nodeType === 1 && guard++ < 12) {
      try {
        if (cur.matches(sel) && isVisible(cur)) return cur;
      } catch {
        /* ignore */
      }
      cur = cur.parentElement || (cur.getRootNode() instanceof ShadowRoot ? cur.getRootNode().host : null);
    }
    return el;
  }

  function describeTarget(el) {
    if (!el || el.nodeType !== 1) {
      return { tag: '', role: '', name: '', text: '', selector: '', xpath: '', selectorChain: [], shadow: false };
    }
    const chain = selectorChain(el);
    const attrs = {};
    for (const a of ['type', 'name', 'autocomplete', 'inputmode', 'placeholder', 'title', 'href', 'for', 'disabled', 'readonly']) {
      if (!el.hasAttribute || !el.hasAttribute(a)) continue;
      let v = el.getAttribute(a);
      if (a === 'href') {
        try {
          v = new URL(v, location.href).href.split('#')[0];
        } catch {
          /* keep */
        }
        if (v.length > 300) v = v.slice(0, 300);
      }
      if (v.length <= 200) attrs[a] = v;
    }
    const labelFor = (() => {
      try {
        const id = el.getAttribute('id');
        if (id) return str(document.querySelector(`label[for="${attrValue(id)}"]`)?.textContent || '', 80);
      } catch {
        /* ignore */
      }
      return '';
    })();
    const isInput = /^(input|textarea|select)$/i.test(el.tagName);
    return {
      tag: el.tagName.toLowerCase(),
      role: implicitRole(el),
      name: accessibleName(el),
      text: isInput ? '' : str(el.innerText || el.textContent || '', 80),
      id: el.getAttribute('id') || '',
      classes: typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean).slice(0, 6) : [],
      type: (el.getAttribute('type') || '').toLowerCase(),
      valueAttr: isInput && ['checkbox', 'radio'].includes((el.getAttribute('type') || '').toLowerCase()) ? el.getAttribute('value') || 'on' : '',
      label: labelFor,
      placeholder: el.getAttribute('placeholder') || '',
      ariaLabel: el.getAttribute('aria-label') || '',
      autocomplete: el.getAttribute('autocomplete') || '',
      attrs,
      selector: deepSelector(chain),
      xpath: xpathFor(el),
      selectorChain: chain,
      shadow: chain.length > 1,
    };
  }

  function rectOf(el) {
    try {
      const r = el.getBoundingClientRect();
      const round = (n) => Math.round(n * 100) / 100;
      return {
        x: round(r.left), y: round(r.top), width: round(r.width), height: round(r.height),
        top: round(r.top), left: round(r.left), right: round(r.right), bottom: round(r.bottom),
        centerX: round(r.left + r.width / 2), centerY: round(r.top + r.height / 2),
      };
    } catch {
      return null;
    }
  }

  function modifiersOf(e) {
    const m = [];
    if (e.shiftKey) m.push('Shift');
    if (e.ctrlKey) m.push('Control');
    if (e.altKey) m.push('Alt');
    if (e.metaKey) m.push('Meta');
    return m;
  }

  function sensitiveScope(el) {
    const type = (el.getAttribute && el.getAttribute('type') || '').toLowerCase();
    const autocomplete = (el.getAttribute && el.getAttribute('autocomplete') || '').toLowerCase();
    if (type === 'password') return 'passwords';
    if (/(^|\s)(current-password|new-password|one-time-code)(\s|$)/.test(autocomplete)) return 'passwords';
    if (/(^|\s)cc-(number|csc|exp|name)(\s|$)/.test(autocomplete)) return 'other';
    const hints = [el.getAttribute && el.getAttribute('name'), el.getAttribute && el.getAttribute('id'), el.getAttribute && el.getAttribute('placeholder'), el.getAttribute && el.getAttribute('aria-label'), el.getAttribute && el.getAttribute('autocomplete')].filter(Boolean).join(' ');
    if (/密码|口令|验证码|动态码|支付密码|password|passcode|passwd|\bpwd\b|\bpin\b|\botp\b|totp|mfa/i.test(hints)) return 'passwords';
    if (/token|api[_-]?key|secret|access[_-]?key|private[_-]?key/i.test(hints)) return 'tokens';
    if (/cvv|cvc|信用卡|卡号|安全码|身份证|social security|ssn/i.test(hints)) return 'other';
    return '';
  }

  function readValue(el) {
    try {
      if (el.isContentEditable && !/^(input|textarea|select)$/i.test(el.tagName)) return el.innerText || '';
      if (el.tagName === 'SELECT') return el.multiple ? [...el.selectedOptions].map((o) => o.value) : el.value;
      return el.value == null ? '' : String(el.value);
    } catch {
      return '';
    }
  }

  function snapshotViewport() {
    return { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) };
  }

  function flushInput(el, immediate = false) {
    const p = pendingInputs.get(el);
    if (!p) return;
    if (!immediate) {
      clearTimeout(p.timer);
      p.timer = setTimeout(() => flushInput(el, true), 420);
      return;
    }
    clearTimeout(p.timer);
    pendingInputs.delete(el);
    const targetEl = p.actionable || el;
    const raw = String(p.value ?? '');
    const scope = sensitiveScope(targetEl) || sensitiveScope(el);
    const event = {
      kind: 'input',
      at: p.lastAt || nowEpoch(),
      target: describeTarget(targetEl),
      actualTarget: targetEl === el ? undefined : describeTarget(el),
      inputType: (targetEl.getAttribute && targetEl.getAttribute('type') || '').toLowerCase() || (el.isContentEditable ? 'contenteditable' : 'text'),
      value: raw.length > MAX_TEXT ? raw.slice(0, MAX_TEXT) : raw,
      valueLength: raw.length,
      truncated: raw.length > MAX_TEXT,
      sensitiveScope: scope || undefined,
      rect: rectOf(targetEl),
    };
    sendEvent(event);
  }

  function flushAllPending() {
    for (const el of [...pendingInputs.keys()]) flushInput(el, true);
  }

  function onInput(e) {
    if (!active) return;
    const el = e.target;
    if (!el || el.nodeType !== 1) return;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'select' || type === 'checkbox' || type === 'radio' || type === 'file') return; // 由 change 统一记录
    if (type === 'range' || type === 'color' || type === 'date' || type === 'time' || type === 'month' || type === 'week') return;
    const value = readValue(el);
    const at = nowEpoch();
    const prev = pendingInputs.get(el);
    if (prev) clearTimeout(prev.timer);
    const actionable = actionableOf(el);
    const p = { value, lastAt: at, actionable, timer: null };
    p.timer = setTimeout(() => flushInput(el, true), 420);
    pendingInputs.set(el, p);
  }

  function onChange(e) {
    if (!active) return;
    const el = e.target;
    if (!el || el.nodeType !== 1) return;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (!['select', 'checkbox', 'radio', 'file', 'range', 'color', 'date', 'time', 'month', 'week'].includes(tag === 'select' ? 'select' : type)) return;
    if (tag !== 'select' && !['checkbox', 'radio', 'file', 'range', 'color', 'date', 'time', 'month', 'week'].includes(type)) return;
    // 文本类 input 的 change 只是失焦后的重复，不重复记录
    if (tag === 'select') {
      const ev = { kind: 'change', at: nowEpoch(), target: describeTarget(el), value: readValue(el), inputType: el.multiple ? 'select-multiple' : 'select-one', rect: rectOf(el) };
      if (el.multiple) ev.selectedText = [...el.selectedOptions].map((o) => str(o.textContent, 80));
      sendEvent(ev);
      return;
    }
    if (type === 'checkbox' || type === 'radio') {
      sendEvent({ kind: 'change', at: nowEpoch(), target: describeTarget(el), checked: !!el.checked, value: el.value, inputType: type, rect: rectOf(el) });
      return;
    }
    if (type === 'file') {
      const files = [...(el.files || [])].slice(0, 20).map((f) => ({ name: f.name, size: f.size, type: f.type || '' }));
      sendEvent({ kind: 'change', at: nowEpoch(), target: describeTarget(el), files, inputType: 'file', rect: rectOf(el) });
      return;
    }
    sendEvent({ kind: 'change', at: nowEpoch(), target: describeTarget(el), value: readValue(el), inputType: type, rect: rectOf(el) });
  }

  function onClick(e) {
    if (!active) return;
    // 点击前先把尚在防抖中的输入落下来，保证「输入 → 点击」的顺序
    if (e.target && e.target.nodeType === 1) {
      for (const [el] of pendingInputs) if (el === e.target || el.contains?.(e.target)) flushInput(el, true);
    }
    flushAllPending();
    const rawEl = e.target && e.target.nodeType === 1 ? e.target : e.target?.parentElement;
    if (!rawEl) return;
    const act = actionableOf(rawEl) || rawEl;
    const vp = snapshotViewport();
    const r = rectOf(act);
    const x = Math.round(e.clientX * 100) / 100;
    const y = Math.round(e.clientY * 100) / 100;
    let label = '';
    try {
      label = str(act.innerText || act.getAttribute('aria-label') || act.getAttribute('title') || '', 60);
    } catch {
      /* ignore */
    }
    sendEvent({
      kind: 'click',
      at: nowEpoch(),
      target: describeTarget(act),
      clicked: rawEl === act ? undefined : describeTarget(rawEl),
      text: label,
      point: { x, y, pageX: Math.round(e.pageX * 100) / 100, pageY: Math.round(e.pageY * 100) / 100, nx: vp.width ? Math.round((x / vp.width) * 10000) / 10000 : 0, ny: vp.height ? Math.round((y / vp.height) * 10000) / 10000 : 0 },
      rect: r,
      button: e.button === undefined ? 0 : e.button,
      buttons: e.buttons || 0,
      clickCount: e.detail || 1,
      modifiers: modifiersOf(e),
      viewport: vp,
      pointerType: e.pointerType || 'mouse',
      isTrusted: e.isTrusted !== false,
    });
  }

  const REPLAY_KEYS = new Set(['Enter', 'Tab', 'Escape']);

  function onKeyDown(e) {
    if (!active || e.isComposing) return;
    if (!REPLAY_KEYS.has(e.key)) return;
    if (e.target && e.target.nodeType === 1) flushInput(e.target, true);
    flushAllPending();
    const rawEl = e.target && e.target.nodeType === 1 ? e.target : null;
    const act = rawEl ? actionableOf(rawEl) || rawEl : null;
    sendEvent({
      kind: 'keydown',
      at: nowEpoch(),
      key: e.key,
      code: e.code || '',
      modifiers: modifiersOf(e),
      repeat: !!e.repeat,
      target: act ? describeTarget(act) : undefined,
      rect: act ? rectOf(act) : undefined,
    });
  }

  function onSubmit(e) {
    if (!active) return;
    flushAllPending();
    const form = e.target;
    if (!form || form.nodeType !== 1) return;
    const target = describeTarget(form);
    if (form.getAttribute('action')) {
      try {
        target.formAction = new URL(form.getAttribute('action'), location.href).href.slice(0, 500);
      } catch {
        /* ignore */
      }
    }
    target.formMethod = (form.getAttribute('method') || 'get').toLowerCase();
    target.formSelector = target.selector;
    sendEvent({ kind: 'submit', at: nowEpoch(), target, passive: true, isTrusted: e.isTrusted !== false });
  }

  function onScroll() {
    if (!active || window !== window.top) return;
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      sendEvent({ kind: 'scroll', at: nowEpoch(), scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) }, viewport: snapshotViewport() });
    }, 260);
  }

  function pageInfo(reason = 'load') {
    if (!active) return;
    const pickEls = (sel, max = 24) => {
      const out = [];
      for (const el of document.querySelectorAll(sel)) {
        if (out.length >= max) break;
        if (!isVisible(el)) continue;
        const d = describeTarget(el);
        out.push({ tag: d.tag, role: d.role, name: d.name, text: str(d.text, 60), selector: d.selector, xpath: d.xpath, type: d.type, placeholder: d.placeholder, href: d.attrs?.href });
      }
      return out;
    };
    const forms = [...document.forms].slice(0, 12).map((f) => {
      const fd = describeTarget(f);
      return {
        selector: fd.selector,
        xpath: fd.xpath,
        action: f.getAttribute('action') || '',
        method: (f.getAttribute('method') || 'get').toLowerCase(),
        fields: [...f.elements].slice(0, 40).map((el) => {
          const d = describeTarget(el);
          return { tag: d.tag, type: d.type || (d.tag === 'textarea' ? 'textarea' : ''), name: d.name, selector: d.selector, placeholder: d.placeholder, autocomplete: d.autocomplete, required: el.required || undefined };
        }),
      };
    });
    const meta = {
      description: str(document.querySelector('meta[name="description"]')?.getAttribute('content') || '', 300),
      generator: str(document.querySelector('meta[name="generator"]')?.getAttribute('content') || '', 120),
      applicationName: str(document.querySelector('meta[name="application-name"]')?.getAttribute('content') || '', 120),
      ogTitle: str(document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '', 160),
    };
    const bodyText = str(document.body?.innerText || '', 600);
    send({
      type: 'page',
      page: {
        at: nowEpoch(),
        reason,
        url: location.href,
        title: document.title || '',
        referrer: document.referrer || '',
        lang: document.documentElement?.lang || '',
        charset: document.characterSet || '',
        readyState: document.readyState,
        viewport: snapshotViewport(),
        isTop: window === window.top,
        meta,
        dom: {
          headings: pickEls('h1,h2,h3', 24).map((x) => ({ tag: x.tag, text: x.text || x.name })),
          buttons: pickEls('button,[role="button"],input[type="button"],input[type="submit"],a[role="button"]', 32),
          links: pickEls('a[href]', 32),
          inputs: pickEls('input:not([type="hidden"]),textarea,select,[contenteditable="true"]', 32),
          forms,
          counts: { links: document.links.length, forms: document.forms.length, inputs: document.querySelectorAll('input,textarea,select').length, scripts: document.scripts.length, images: document.images.length, iframes: document.querySelectorAll('iframe').length },
        },
        bodyTextExcerpt: bodyText,
      },
    });
  }

  function onReady() {
    if (!active) return;
    pageInfo('load');
    if (window === window.top) onScroll();
  }

  // 捕获阶段监听，尽量早于页面自己的 stopPropagation
  document.addEventListener('input', onInput, true);
  document.addEventListener('change', onChange, true);
  document.addEventListener('click', onClick, true);
  document.addEventListener('auxclick', onClick, true);
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('submit', onSubmit, true);
  document.addEventListener('focusout', (e) => { if (e.target && pendingInputs.has(e.target)) flushInput(e.target, true); }, true);
  window.addEventListener('scroll', onScroll, { passive: true, capture: true });
  window.addEventListener('pagehide', () => flushAllPending(), true);
  window.addEventListener('popstate', () => { if (location.href !== lastHref) { lastHref = location.href; setTimeout(() => pageInfo('history'), 300); } });
  window.addEventListener('hashchange', () => { if (location.href !== lastHref) { lastHref = location.href; setTimeout(() => pageInfo('hash'), 120); } });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', onReady, { once: true });
  else onReady();
  window.addEventListener('load', () => { if (active) pageInfo('load'); }, { once: true });

  try {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.source !== 'chord-recorder-cmd') return;
      if (msg.type === 'arm' && msg.sessionId) {
        sessionId = msg.sessionId;
        active = true;
        lastHref = location.href;
        sendResponse({ ok: true, href: location.href });
        setTimeout(() => pageInfo('armed'), 0);
      } else if (msg.type === 'disarm') {
        flushAllPending();
        active = false;
        sessionId = null;
        sendResponse({ ok: true });
      } else if (msg.type === 'ping') {
        sendResponse({ ok: true, active, sessionId, href: location.href });
      }
    });
  } catch {
    /* ignore */
  }

  // 页面加载时主动向后台登记；只有录制窗口的标签页会收到 active=true
  try {
    chrome.runtime.sendMessage({ source: 'chord-recorder', type: 'hello', href: location.href, isTop: window === window.top }).then((resp) => {
      if (resp && resp.active && resp.sessionId) {
        sessionId = resp.sessionId;
        active = true;
        lastHref = location.href;
        setTimeout(() => { pageInfo('hello'); if (window === window.top) onScroll(); }, 60);
      }
    }).catch(() => {});
  } catch {
    /* ignore */
  }
})();
