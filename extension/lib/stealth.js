/**
 * Chord 反反调试核心（MAIN world · document_start，必须在页面脚本之前执行）。
 * 目标：无视 disable-devtool / devtools-detector / console-ban 一类“检测到开发者工具就弹窗、跳转、清屏、冻结”的库。
 * 纯页面上下文脚本，不能使用 chrome.* API；幂等，可被 executeScript 重复注入。
 *
 * 能力：
 *  1. 吞掉反调试弹窗（alert / confirm 文本含 devtool / debugger / 开发者工具 / inspector）；
 *  2. 中和 disable-devtool 一类库的全局入口（DisableDevtool / DevtoolsDetector 等）；
 *  3. 抹平 debugger 停顿造成的计时跳变（performance.now / Date.now / new Date）；
 *  4. 清洗 console 参数：带 getter / 自定义 toString / RegExp / Proxy 的探测对象不会触发；
 *  5. 伪造 window.outerWidth / outerHeight = innerWidth / innerHeight，废掉窗口尺寸检测；
 *  6. 缓冲 console / 异常 / fetch / XHR，供 read_console / read_network 免调试器读取。
 */
(() => {
  const KEY = '__chord_harness_v1__';
  if (window[KEY]) return;
  const store = {
    logs: [],
    net: [],
    suppressed: 0,
    blockedGlobals: 0,
    consoleSanitized: 0,
    installedAt: Date.now(),
    early: typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() < 300 : false,
  };
  try {
    Object.defineProperty(window, KEY, { value: store, configurable: true, enumerable: false, writable: false });
  } catch (e) {
    try {
      window[KEY] = store;
    } catch (e2) {
      return;
    }
  }

  const pushLog = (kind, text) => {
    try {
      store.logs.push({ kind, text: String(text == null ? '' : text).slice(0, 1500), at: Date.now(), url: String(location.href || '') });
      if (store.logs.length > 400) store.logs.splice(0, store.logs.length - 400);
    } catch (e) {
      /* ignore */
    }
  };

  /* ---------- 安全序列化：只读属性描述符，绝不触发 getter / 自定义 toString ---------- */
  const REGEX_SRC = (() => {
    try {
      return Object.getOwnPropertyDescriptor(RegExp.prototype, 'source').get;
    } catch (e) {
      return null;
    }
  })();
  const REGEX_FLAGS = (() => {
    try {
      return Object.getOwnPropertyDescriptor(RegExp.prototype, 'flags').get;
    } catch (e) {
      return null;
    }
  })();
  const safeValue = (v, depth) => {
    const d = depth || 0;
    try {
      if (v === null || v === undefined) return v;
      const t = typeof v;
      if (t === 'string' || t === 'number' || t === 'boolean') return v;
      if (t === 'function') return '[Function ' + (function () {
        try {
          return v.name || 'anonymous';
        } catch (e) {
          return 'anonymous';
        }
      })() + ']';
      if (t === 'symbol' || t === 'bigint') return String(v);
      if (t !== 'object') return String(v);
      if (v instanceof RegExp) {
        try {
          if (REGEX_SRC && REGEX_FLAGS) return new RegExp(REGEX_SRC.call(v), REGEX_FLAGS.call(v));
        } catch (e) {
          /* fallthrough */
        }
        return '[RegExp]';
      }
      if (typeof Node !== 'undefined' && v instanceof Node) {
        try {
          return '[DOM ' + (v.nodeName || 'node') + ']';
        } catch (e) {
          return '[DOM]';
        }
      }
      if (typeof Error !== 'undefined' && v instanceof Error) {
        try {
          return { name: String(v.name || 'Error'), message: String(v.message || ''), stack: String(v.stack || '').slice(0, 400) };
        } catch (e) {
          return '[Error]';
        }
      }
      if (d >= 2) return Array.isArray(v) ? '[Array]' : '[Object]';
      if (Array.isArray(v)) {
        const out = [];
        const len = Math.min(Number(v.length) || 0, 50);
        for (let i = 0; i < len; i++) {
          let desc;
          try {
            desc = Object.getOwnPropertyDescriptor(v, i);
          } catch (e) {
            desc = null;
          }
          out.push(desc && (desc.get || desc.set) ? '[Getter]' : desc && 'value' in desc ? safeValue(desc.value, d + 1) : undefined);
        }
        return out;
      }
      // 普通对象 / 类实例：通过描述符浅拷贝，accessor 绝不求值
      const out = {};
      let names = [];
      try {
        names = Object.getOwnPropertyNames(v);
      } catch (e) {
        return '[Object]';
      }
      for (let i = 0; i < names.length && i < 60; i++) {
        const k = names[i];
        let desc;
        try {
          desc = Object.getOwnPropertyDescriptor(v, k);
        } catch (e) {
          continue;
        }
        if (!desc) continue;
        if (desc.get || desc.set) out[k] = '[Getter]';
        else if ('value' in desc) out[k] = safeValue(desc.value, d + 1);
      }
      return out;
    } catch (e) {
      return '[unprintable]';
    }
  };
  const fmt = (v) => {
    try {
      const s = safeValue(v, 0);
      if (typeof s === 'string') return s;
      const j = JSON.stringify(s);
      return j === undefined ? String(s) : j;
    } catch (e) {
      return '[unprintable]';
    }
  };

  /* ---------- 1) 计时保护：抹平 debugger 停顿 / 主线程冻结造成的跳变 ---------- */
  const MAX_STEP = 100; // 真实间隔超过该值，视为调试暂停 / 冻结
  const PAUSE_STEP = 16; // 暂停后只让虚拟时钟前进 16ms
  const makeStealthClock = (realNow) => {
    let inited = false;
    let lastReal = 0;
    let shown = 0;
    return function () {
      let real;
      try {
        real = Number(realNow());
      } catch (e) {
        real = 0;
      }
      if (!inited) {
        inited = true;
        lastReal = real;
        shown = real;
        return real;
      }
      let delta = real - lastReal;
      lastReal = real;
      if (!(delta >= 0)) delta = 0.001;
      if (delta > MAX_STEP) delta = PAUSE_STEP;
      shown += delta;
      return shown;
    };
  };

  try {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      const realPerfNow = performance.now.bind(performance);
      const stealthPerfNow = makeStealthClock(realPerfNow);
      try {
        Object.defineProperty(performance, 'now', { value: stealthPerfNow, configurable: true, writable: true });
      } catch (e) {
        try {
          performance.now = stealthPerfNow;
        } catch (e2) {
          /* ignore */
        }
      }
    }
  } catch (e) {
    /* ignore */
  }

  try {
    const RealDate = Date;
    const dateClock = makeStealthClock(() => RealDate.now());
    function StealthDate(...args) {
      if (!(this instanceof StealthDate)) return new RealDate(dateClock()).toString();
      if (args.length === 0) return new RealDate(dateClock());
      return new RealDate(...args);
    }
    StealthDate.prototype = RealDate.prototype;
    StealthDate.now = function () {
      return dateClock();
    };
    StealthDate.parse = RealDate.parse.bind(RealDate);
    StealthDate.UTC = RealDate.UTC.bind(RealDate);
    try {
      Object.setPrototypeOf(StealthDate, RealDate);
    } catch (e) {
      /* ignore */
    }
    try {
      Object.defineProperty(window, 'Date', { value: StealthDate, configurable: true, writable: true });
    } catch (e) {
      /* ignore */
    }
  } catch (e) {
    /* ignore */
  }

  /* ---------- 2) 窗口尺寸伪造：outerWidth/outerHeight 跟随 inner，尺寸差检测失效 ---------- */
  const spoofGetter = (prop, getter) => {
    try {
      Object.defineProperty(window, prop, { configurable: true, enumerable: true, get: getter });
    } catch (e) {
      try {
        Object.defineProperty(window, prop, { configurable: true, get: getter });
      } catch (e2) {
        /* ignore */
      }
    }
  };
  try {
    spoofGetter('outerWidth', () => Number(window.innerWidth) || 0);
    spoofGetter('outerHeight', () => Number(window.innerHeight) || 0);
  } catch (e) {
    /* ignore */
  }

  /* ---------- 3) 中和 disable-devtool 一类库的全局入口 ---------- */
  try {
    const neutralInstance = () => ({
      isSuspend: () => false,
      close: () => {},
      clear: () => {},
      on: () => {},
      off: () => {},
      emit: () => {},
    });
    const neutralDD = new Proxy(function () {}, {
      apply() {
        return neutralInstance();
      },
      construct() {
        return neutralInstance();
      },
      get(target, prop) {
        if (prop === 'toString') return () => 'function DisableDevtool() { [native code] }';
        if (prop === 'isSuspend') return () => false;
        if (prop === Symbol.toPrimitive) return () => 'function DisableDevtool() { [native code] }';
        return target[prop];
      },
    });
    const GLOBAL_NAMES = [
      'DisableDevtool',
      'DisableDevTool',
      'disableDevtool',
      'disableDevtools',
      'disableDevTools',
      'disable-devtool',
      'DevtoolsDetector',
      'DevToolsDetector',
      'devtoolsDetector',
      '__disableDevtool',
    ];
    for (const name of GLOBAL_NAMES) {
      try {
        Object.defineProperty(window, name, {
          configurable: true,
          enumerable: false,
          get() {
            return neutralDD;
          },
          set() {
            store.blockedGlobals += 1;
            pushLog('blocked-global', name);
          },
        });
      } catch (e) {
        /* ignore */
      }
    }
  } catch (e) {
    /* ignore */
  }

  /* ---------- 4) 控制台拦截：吞反调试 alert/confirm + 安全清洗参数（防 getter/toString 探针） ---------- */
  const ANTI_DEBUG_ALERT = /devtools?\s*(opened|detected|open|is\s*open)|debugger|开发者工具|inspector|devtool/i;
  try {
    const origAlert = window.alert;
    window.alert = function (msg) {
      const s = fmt(msg);
      if (ANTI_DEBUG_ALERT.test(s)) {
        store.suppressed += 1;
        pushLog('suppressed-alert', s);
        return undefined;
      }
      try {
        return origAlert.call(window, msg);
      } catch (e) {
        return undefined;
      }
    };
    const origConfirm = window.confirm;
    window.confirm = function (msg) {
      const s = fmt(msg);
      if (ANTI_DEBUG_ALERT.test(s)) {
        store.suppressed += 1;
        pushLog('suppressed-confirm', s);
        return true;
      }
      try {
        return origConfirm.call(window, msg);
      } catch (e) {
        return false;
      }
    };
  } catch (e) {
    /* ignore */
  }

  try {
    const METHODS = ['log', 'info', 'warn', 'error', 'debug', 'table', 'dir', 'dirxml', 'group', 'groupCollapsed', 'assert', 'trace'];
    for (const m of METHODS) {
      const orig = console && console[m];
      if (typeof orig !== 'function') continue;
      try {
        console[m] = function (...args) {
          try {
            pushLog('console.' + (m === 'warn' ? 'warning' : m), args.map(fmt).join(' '));
          } catch (e) {
            /* ignore */
          }
          let safeArgs = args;
          try {
            safeArgs = args.map((a) => safeValue(a, 0));
            store.consoleSanitized += 1;
          } catch (e) {
            safeArgs = args;
          }
          try {
            return orig.apply(this, safeArgs);
          } catch (e) {
            return undefined;
          }
        };
      } catch (e) {
        /* ignore */
      }
    }
  } catch (e) {
    /* ignore */
  }

  try {
    window.addEventListener(
      'error',
      (e) => {
        const msg = String((e && e.message) || 'error');
        const at = e && e.filename ? ' @ ' + e.filename + ':' + (e.lineno || '') : '';
        pushLog('exception', msg + at);
      },
      true,
    );
    window.addEventListener('unhandledrejection', (e) => {
      const r = e && e.reason;
      pushLog('unhandledrejection', r && (r.stack || r.message) ? r.stack || r.message : fmt(r));
    });
  } catch (e) {
    /* ignore */
  }

  /* ---------- 5) 网络请求缓冲（fetch / XMLHttpRequest） ---------- */
  const pushNet = (rec) => {
    try {
      store.net.push(rec);
      if (store.net.length > 300) store.net.splice(0, store.net.length - 300);
    } catch (e) {
      /* ignore */
    }
  };
  const abs = (u) => {
    try {
      return new URL(String(u), location.href).href;
    } catch (e) {
      return String(u);
    }
  };
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (input, init) {
        const url = abs(typeof input === 'string' ? input : (input && input.url) || '');
        const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        const rec = { url, method, status: 0, type: 'fetch', at: Date.now(), failed: '', mime: '' };
        pushNet(rec);
        let p;
        try {
          p = origFetch.apply(this, arguments);
        } catch (e) {
          rec.failed = String((e && e.message) || e);
          throw e;
        }
        return Promise.resolve(p).then(
          (res) => {
            try {
              rec.status = (res && res.status) || 0;
              rec.mime = res && res.headers && res.headers.get ? res.headers.get('content-type') || '' : '';
            } catch (e) {
              /* ignore */
            }
            return res;
          },
          (err) => {
            rec.failed = String((err && err.message) || err);
            throw err;
          },
        );
      };
    }
  } catch (e) {
    /* ignore */
  }
  try {
    const XHR = window.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      const origOpen = XHR.prototype.open;
      const origSend = XHR.prototype.send;
      XHR.prototype.open = function (method, url) {
        try {
          this.__chordUrl = abs(url);
          this.__chordMethod = String(method || 'GET').toUpperCase();
        } catch (e) {
          /* ignore */
        }
        return origOpen.apply(this, arguments);
      };
      XHR.prototype.send = function () {
        try {
          const xhr = this;
          const rec = { url: xhr.__chordUrl || '', method: xhr.__chordMethod || 'GET', status: 0, type: 'xhr', at: Date.now(), failed: '', mime: '' };
          pushNet(rec);
          xhr.addEventListener('loadend', () => {
            try {
              rec.status = xhr.status;
              rec.mime = (xhr.getResponseHeader && xhr.getResponseHeader('content-type')) || '';
            } catch (e) {
              /* ignore */
            }
          });
          xhr.addEventListener('error', () => {
            rec.failed = rec.failed || 'network error';
          });
        } catch (e) {
          /* ignore */
        }
        return origSend.apply(this, arguments);
      };
    }
  } catch (e) {
    /* ignore */
  }
})();
