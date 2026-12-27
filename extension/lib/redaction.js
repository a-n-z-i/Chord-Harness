/**
 * Chord Harness · 凭证脱敏引擎（纯函数，无浏览器依赖）
 *
 * 设计原则：
 *  1. 录制落盘的每一份数据（动作 / HAR / 调试日志 / 导出包）先经过这里；
 *  2. 密码、Cookie、Authorization、访问令牌、API Key、私密表单字段一律替换为不可逆的占位符；
 *  3. 占位符形如 ⟦CHORD:s12:tokens⟧，只有持有会话凭证库密钥、且获得用户单次授权的导出才能还原；
 *  4. 统计信息只记录类别与次数，不记录原始值。
 */

export const SENSITIVE_SCOPES = ['cookies', 'tokens', 'passwords', 'other'];
export const SCOPE_LABEL = {
  cookies: 'Cookie / 会话',
  tokens: '访问令牌 / API Key',
  passwords: '密码 / 验证码',
  other: '其他敏感字段',
};

const SAFE_TOKEN_KEYS = new Set([
  'tokens', 'prompttokens', 'completiontokens', 'totaltokens', 'cachedtokens', 'reasoningtokens',
  'max_tokens', 'maxtokens', 'tokencount', 'tokenizer', 'tokenbudget',
]);
const SENSITIVE_KEYS = new Set([
  'password', 'passwd', 'passcode', 'pwd', 'pass', 'userpassword', 'loginpassword',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'sessiontoken', 'bearertoken',
  'csrftoken', 'xsrftoken', 'securitytoken', 'authorization', 'proxyauthorization',
  'cookie', 'cookies', 'setcookie', 'apikey', 'xapikey', 'clientsecret', 'secret', 'secretkey',
  'privatekey', 'accesskey', 'secretaccesskey', 'credential', 'credentials', 'otp', 'totp',
  'pin', 'pincode', 'onetimecode', 'onetimepassword', 'mfacode', 'smscode', 'verificationcode',
  'creditcard', 'creditcardnumber', 'cardnumber', 'cvv', 'cvc', 'securitycode', 'ssn',
  'socialsecuritynumber', 'sessionid', 'phpsessid', 'jsessionid', 'connect.sid',
]);
const SENSITIVE_SUFFIXES = [
  'password', 'passwd', 'passcode', 'secret', 'apikey', 'privatekey', 'accesstoken', 'refreshtoken',
  'idtoken', 'authtoken', 'sessiontoken', 'csrftoken', 'xsrftoken', 'sessionid', 'cardnumber', 'cvv', 'otp',
];
const SENSITIVE_SUBSTRINGS = ['password', 'passwd', 'passcode', 'secretkey', 'clientsecret', 'apikey', 'accesskey', 'privatekey', 'creditcard', 'cardnumber', 'securitycode'];
const PASSWORD_KEYS = new Set(['password', 'passwd', 'passcode', 'pwd', 'pass', 'userpassword', 'loginpassword', 'onetimepassword', 'pin', 'pincode', 'otp', 'totp', 'mfacode', 'smscode', 'verificationcode', 'onetimecode']);

const TOKEN_RE = /⟦CHORD:([a-z0-9]+):([a-z]+)⟧/g;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g;
const BEARER_RE = /\b(Bearer|Basic|Token)(\s+)([A-Za-z0-9._~+/=-]{12,})/gi;
const API_KEY_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
];
const PEM_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const KV_SECRET_RE = /(["']?)(password|passwd|pwd|passcode|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|api[_-]?key|apikey|client[_-]?secret|secret|session[_-]?id|session|authorization|cookie|csrf|xsrf)(["']?)(\s*[=:]\s*)(["']?)([^\s"'&,;}{}]+)/gi;

/** 生成不含原始凭证的占位符（没有凭证库时的安全兜底）。 */
export function opaquePlaceholder(scope = 'other') {
  return `[REDACTED:${SENSITIVE_SCOPES.includes(scope) ? scope : 'other'}]`;
}

export function isSensitiveKey(rawKey) {
  const key = String(rawKey ?? '').trim();
  if (!key) return false;
  const lower = key.toLowerCase();
  if (SAFE_TOKEN_KEYS.has(lower)) return false;
  const norm = lower.replace(/[^a-z0-9.]/g, '');
  if (!norm) return false;
  if (SENSITIVE_KEYS.has(norm)) return true;
  if (SAFE_TOKEN_KEYS.has(norm.replace(/\./g, ''))) return false;
  if (PASSWORD_KEYS.has(norm)) return true;
  if (SENSITIVE_SUFFIXES.some((s) => norm.endsWith(s))) return true;
  // 像 user[password]、auth.password 这类点分 / 嵌套命名
  const last = norm.split('.').pop();
  if (SENSITIVE_KEYS.has(last) || PASSWORD_KEYS.has(last)) return true;
  if (SENSITIVE_SUBSTRINGS.some((s) => last.includes(s))) return true;
  return false;
}

export function scopeForKey(rawKey) {
  const norm = String(rawKey ?? '').toLowerCase().replace(/[^a-z0-9.]/g, '');
  const last = norm.split('.').pop();
  if (PASSWORD_KEYS.has(last) || last.includes('password') || last.includes('passwd') || last.includes('passcode')) return 'passwords';
  if (/(cookie|sessionid|phpsessid|jsessionid|^sid$)/.test(last)) return 'cookies';
  if (/(token|apikey|api_key|secret|privatekey|accesskey|authorization|credential)/.test(last)) return 'tokens';
  return 'other';
}

/**
 * 判断表单 / 输入框是否属于凭证字段。
 * @param {{type?:string,name?:string,id?:string,autocomplete?:string,placeholder?:string,ariaLabel?:string,label?:string}} field
 */
export function sensitiveInputScope(field = {}) {
  const type = String(field.type || '').toLowerCase();
  const autocomplete = String(field.autocomplete || '').toLowerCase();
  if (type === 'password') return 'passwords';
  if (/(^|\s)(current-password|new-password|one-time-code)(\s|$)/.test(autocomplete)) return 'passwords';
  if (/(^|\s)cc-(number|csc|exp|name)(\s|$)/.test(autocomplete)) return 'other';
  for (const k of [field.name, field.id, field.placeholder, field.ariaLabel, field.label]) {
    if (!k) continue;
    if (/密码|口令|验证码|动态码|支付密码|password|passcode|passwd|\bpwd\b|\bpin\b|\botp\b|totp|mfa/i.test(String(k))) return 'passwords';
    if (/cvv|cvc|信用卡|卡号|安全码|有效期|身份证|social security|ssn/i.test(String(k))) return 'other';
    if (isSensitiveKey(String(k).trim())) return scopeForKey(String(k).trim());
  }
  return '';
}

function nextStats(stats, scope, n = 1) {
  const key = SENSITIVE_SCOPES.includes(scope) ? scope : 'other';
  stats[key] = (stats[key] || 0) + n;
  return key;
}

export class Redactor {
  /**
   * @param {{protect?:(value:string, scope:string, label?:string)=>string}} opts
   *   protect 返回占位符（通常是凭证库的 protect）。不传时使用不可还原的 [REDACTED:*]。
   */
  constructor({ protect } = {}) {
    this.protectFn = typeof protect === 'function' ? protect : (value, scope) => opaquePlaceholder(scope);
    this.vaultBacked = typeof protect === 'function';
    this.stats = {};
    this.count = 0;
  }

  protect(value, scope = 'other', label = '') {
    const raw = String(value ?? '');
    if (!raw) return raw;
    // 已经是占位符就不重复保护
    if (/^⟦CHORD:[a-z0-9]+:[a-z]+⟧$/.test(raw) || /^\[REDACTED:[a-z]+\]$/.test(raw)) return raw;
    const token = this.protectFn(raw, SENSITIVE_SCOPES.includes(scope) ? scope : 'other', label);
    nextStats(this.stats, scope, 1);
    this.count += 1;
    return token;
  }

  /** 任意字符串里的 JWT / Bearer / 常见 API Key / 私钥进行兜底脱敏。 */
  loose(text, label = 'pattern') {
    let s = String(text ?? '');
    if (!s) return { text: s, changed: false };
    let changed = false;
    const replace = (re, scope, group = 0) => {
      s = s.replace(re, (...args) => {
        const full = args[0];
        if (full.includes('⟦CHORD:') || full.includes('[REDACTED:')) return full;
        changed = true;
        if (group > 0) {
          const m = args[0].match(re);
          const prefix = m ? m.slice(1, group + 1).join('') : '';
          const secret = m ? m[group + 1] : full;
          return prefix + this.protect(secret, scope, label);
        }
        return this.protect(full, scope, label);
      });
    };
    replace(JWT_RE, 'tokens');
    replace(PEM_RE, 'tokens');
    replace(BEARER_RE, 'tokens', 2);
    for (const re of API_KEY_PATTERNS) replace(re, 'tokens');
    // 文本 / 日志里的 key=value、key: value、JSON 片段兜底（已保护的占位符会跳过）
    s = s.replace(KV_SECRET_RE, (full, q1, key, q2, sep, q3, val) => {
      if (val.startsWith('⟦CHORD:') || val.startsWith('[REDACTED:') || val === '<' || val === 'null' || val === 'undefined') return full;
      changed = true;
      return q1 + key + q2 + sep + q3 + this.protect(val, scopeForKey(key), label + ':' + key.toLowerCase());
    });
    return { text: s, changed };
  }

  header(name, value) {
    const lower = String(name || '').toLowerCase().trim();
    const raw = value == null ? '' : String(value);
    if (!raw) return raw;
    if (lower === 'cookie' || lower === 'set-cookie') {
      return lower === 'cookie' ? this.cookieHeader(raw) : this.setCookieHeader(raw);
    }
    if (/authorization|proxy-authorization/.test(lower)) {
      const m = raw.match(/^([A-Za-z][A-Za-z0-9_-]*)\s+(.+)$/s);
      if (m) return `${m[1]} ${this.protect(m[2], 'tokens', lower)}`;
      return this.protect(raw, 'tokens', lower);
    }
    if (isSensitiveHeader(lower)) return this.protect(raw, scopeForHeader(lower), lower);
    if (lower === 'location' || lower === 'referer' || lower === 'referrer' || lower === 'origin') return this.url(raw);
    return this.loose(raw, lower).text;
  }

  headers(headers, { response = false } = {}) {
    /** @type {Record<string,string>} */
    const out = {};
    if (!headers) return out;
    const entries = Array.isArray(headers)
      ? headers.map((h) => (Array.isArray(h) ? [h[0], h[1]] : [h.name, h.value]))
      : Object.entries(headers);
    for (const [k, v] of entries) {
      if (v === undefined || v === null) continue;
      // HTTP/2 伪头（:authority / :path 等）直接保留并对其做 URL / 普通值脱敏
      if (String(k).startsWith(':')) {
        out[k] = /^:(path|authority|scheme)$/.test(k) ? this.url(String(v)) : this.loose(String(v)).text;
        continue;
      }
      const lower = String(k).toLowerCase();
      // CDP 有时用换行把多条 set-cookie 合并到一个值里
      if (lower === 'set-cookie' && response) {
        out[k] = String(v).split(/\r?\n/).filter(Boolean).map((line) => this.setCookieHeader(line)).join('\n');
      } else {
        out[k] = this.header(k, v);
      }
    }
    return out;
  }

  cookieHeader(raw) {
    return String(raw)
      .split(';')
      .map((part) => {
        const idx = part.indexOf('=');
        if (idx < 0) return part;
        const name = part.slice(0, idx);
        const val = part.slice(idx + 1);
        if (!val.trim()) return part;
        return `${name}=${this.protect(val.trim(), 'cookies', 'cookie:' + name.trim())}`;
      })
      .join('; ');
  }

  setCookieHeader(raw) {
    return String(raw)
      .split(/\r?\n/)
      .map((line) => {
        const parts = line.split(';');
        const first = parts.shift() || '';
        const idx = first.indexOf('=');
        if (idx < 0) return line;
        const name = first.slice(0, idx).trim();
        const val = first.slice(idx + 1).trim();
        const safeVal = val ? this.protect(val, 'cookies', 'set-cookie:' + name) : val;
        return [`${name}=${safeVal}`, ...parts].join('; ');
      })
      .join('\n');
  }

  /** 保护 URL 中的 userinfo、敏感 query 值；路径与普通参数保持原样。 */
  url(raw) {
    let s = String(raw ?? '');
    if (!s) return s;
    try {
      const u = new URL(s);
      // URL 中的 user:password@ 部分
      if (u.password) {
        const authEnd = s.indexOf('@', s.indexOf('://') + 3);
        const authStart = s.indexOf('://') + 3;
        if (authEnd > authStart) {
          const userinfo = s.slice(authStart, authEnd);
          const colon = userinfo.indexOf(':');
          if (colon >= 0) {
            const rawPass = userinfo.slice(colon + 1);
            let decoded = rawPass;
            try {
              decoded = decodeURIComponent(rawPass);
            } catch {
              /* keep */
            }
            const token = this.protect(decoded, 'passwords', 'url:password');
            s = s.slice(0, authStart) + userinfo.slice(0, colon + 1) + token + s.slice(authEnd);
          }
        }
      }
    } catch {
      return this.loose(s, 'url').text;
    }
    const out = this._replaceSearchValues(s, (v, k) => this.protect(v, scopeForKey(k), 'query:' + k), (k) => isSensitiveKey(k));
    return this.loose(out, 'url').text;
  }

  _replaceSearchValues(raw, mapFn, shouldDecode = () => false) {
    const hashIdx = raw.indexOf('#');
    const hash = hashIdx >= 0 ? raw.slice(hashIdx) : '';
    const noHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
    const qIdx = noHash.indexOf('?');
    if (qIdx < 0) return raw;
    const head = noHash.slice(0, qIdx);
    const query = noHash.slice(qIdx + 1);
    const parts = query.split('&').map((pair) => {
      if (!pair) return pair;
      const eq = pair.indexOf('=');
      const kRaw = eq >= 0 ? pair.slice(0, eq) : pair;
      const vRaw = eq >= 0 ? pair.slice(eq + 1) : '';
      let k = kRaw;
      try {
        k = decodeURIComponent(kRaw.replace(/\+/g, ' '));
      } catch {
        /* keep raw */
      }
      if (!shouldDecode(k, vRaw)) return pair;
      let v = vRaw;
      try {
        v = decodeURIComponent(vRaw.replace(/\+/g, ' '));
      } catch {
        /* keep raw */
      }
      return `${kRaw}=${v ? mapFn(v, k) : v}`;
    });
    return head + '?' + parts.join('&') + hash;
  }

  queryString(rawUrl) {
    const s = String(rawUrl ?? '');
    const qIdx = s.indexOf('?');
    const out = [];
    if (qIdx < 0) return out;
    let query = s.slice(qIdx + 1);
    const hash = query.indexOf('#');
    if (hash >= 0) query = query.slice(0, hash);
    for (const pair of query.split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      const kRaw = eq >= 0 ? pair.slice(0, eq) : pair;
      let k = kRaw;
      let v = eq >= 0 ? pair.slice(eq + 1) : '';
      try {
        k = decodeURIComponent(kRaw.replace(/\+/g, ' '));
      } catch {
        /* keep */
      }
      try {
        v = decodeURIComponent(v.replace(/\+/g, ' '));
      } catch {
        /* keep */
      }
      const safe = isSensitiveKey(k) && v ? this.protect(v, scopeForKey(k), 'query:' + k) : this.loose(v, 'query:' + k).text;
      out.push({ name: k, value: safe });
    }
    return out;
  }

  /** JSON 递归脱敏（键名命中或值呈 JWT/API Key 形态）。 */
  json(value) {
    if (value === null || value === undefined) return value;
    if (Array.isArray(value)) return value.map((v) => this.json(v));
    if (typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (isSensitiveKey(k) && (typeof v === 'string' || typeof v === 'number')) {
          const s = String(v);
          out[k] = s ? this.protect(s, scopeForKey(k), 'body:' + k) : v;
        } else {
          out[k] = this.json(v);
        }
      }
      return out;
    }
    if (typeof value === 'string') return this.loose(value, 'body').text;
    return value;
  }

  formBody(text) {
    return String(text)
      .split('&')
      .map((pair) => {
        if (!pair) return pair;
        const eq = pair.indexOf('=');
        if (eq < 0) return pair;
        const kRaw = pair.slice(0, eq);
        let k = kRaw;
        try {
          k = decodeURIComponent(kRaw.replace(/\+/g, ' '));
        } catch {
          /* keep */
        }
        const vRaw = pair.slice(eq + 1);
        if (isSensitiveKey(k) && vRaw) {
          let v = vRaw;
          try {
            v = decodeURIComponent(vRaw.replace(/\+/g, ' '));
          } catch {
            /* keep raw */
          }
          return `${kRaw}=${this.protect(v, scopeForKey(k), 'form:' + k)}`;
        }
        return `${kRaw}=${this.loose(vRaw, 'form:' + k).text}`;
      })
      .join('&');
  }

  multipart(text, boundary) {
    const src = String(text);
    if (!boundary) return this.loose(src, 'body').text;
    const delim = '--' + boundary;
    return src
      .split(delim)
      .map((part) => {
        if (!part || part === '--' || part === '--\r\n' || part === '\r\n' || part === '--\n') return part;
        const sep = part.indexOf('\r\n\r\n') >= 0 ? '\r\n\r\n' : '\n\n';
        const idx = part.indexOf(sep);
        if (idx < 0) return part;
        const head = part.slice(0, idx);
        const body = part.slice(idx + sep.length);
        const m = head.match(/name="([^"]*)"/i);
        const isFile = /filename\*?=/i.test(head);
        if (m && !isFile && isSensitiveKey(m[1])) {
          const trimmed = body.replace(/\r?\n$/, '');
          return head + sep + this.protect(trimmed, scopeForKey(m[1]), 'multipart:' + m[1]) + body.slice(trimmed.length);
        }
        return head + sep + this.loose(body, 'multipart').text;
      })
      .join(delim);
  }

  xml(text) {
    let out = String(text).replace(/<([A-Za-z_][\w:.-]*)[^>]*>([^<]+)<\/\1>/g, (full, tag, val) => {
      const local = tag.includes(':') ? tag.split(':').pop() : tag;
      if (!isSensitiveKey(local) || !val.trim()) return full;
      return full.replace(`>${val}<`, `>${this.protect(val, scopeForKey(local), 'xml:' + local)}<`);
    });
    return this.loose(out, 'xml').text;
  }

  /**
   * 保护请求 / 响应正文。
   * @returns {{text:string, format:string, changed:boolean}}
   */
  body(text, mime = '') {
    if (text == null) return { text, format: 'empty', changed: false };
    const before = this.count;
    const type = String(mime || '').toLowerCase();
    const raw = String(text);
    const trimmed = raw.trim();
    if (!raw) return { text: raw, format: 'empty', changed: false };
    if (type.includes('json') || ((trimmed.startsWith('{') || trimmed.startsWith('[')) && type !== 'application/x-www-form-urlencoded')) {
      try {
        const parsed = JSON.parse(raw);
        const red = this.json(parsed);
        return { text: JSON.stringify(red), format: 'json', changed: this.count > before };
      } catch {
        /* 不是合法 JSON，走文本兜底 */
      }
    }
    if (type.includes('x-www-form-urlencoded') || (!type.includes('multipart') && /^[^=\s&]+=[^&]*(?:&[^=\s&]+=[^&]*)*$/.test(trimmed) && !/\s/.test(trimmed))) {
      const red = this.formBody(raw);
      return { text: red, format: 'form', changed: this.count > before };
    }
    const bm = type.match(/multipart\/form-data;\s*boundary="?([^";]+)"?/i) || raw.slice(0, 600).match(/boundary="?([^"\r\n;]+)"?/i);
    if (bm) {
      const red = this.multipart(raw, bm[1]);
      return { text: red, format: 'multipart', changed: this.count > before };
    }
    if (type.includes('xml') || /^<\?xml|^<[a-z][\w:-]*[\s>]/i.test(trimmed)) {
      const red = this.xml(raw);
      return { text: red, format: 'xml', changed: this.count > before };
    }
    return { text: this.loose(raw, 'body').text, format: 'text', changed: this.count > before };
  }
}

export function isSensitiveHeader(name) {
  const lower = String(name || '').toLowerCase().trim();
  if (!lower || lower.startsWith(':')) return false;
  if (['cookie', 'set-cookie', 'authorization', 'proxy-authorization'].includes(lower)) return true;
  return /(^|-)(cookie|authorization|token|api-?key|secret|session|csrf|xsrf|password|credential|subscription-?key|signature)(-|$)/i.test(lower);
}

export function scopeForHeader(name) {
  const lower = String(name || '').toLowerCase();
  if (lower.includes('cookie')) return 'cookies';
  if (lower.includes('password') || lower.includes('credential')) return 'passwords';
  return 'tokens';
}

/** 将文本里的 ⟦CHORD:...⟧ 占位符替换为凭证库中的原值；未授权类别保持占位符。 */
export function rehydrate(text, resolve, allowedScopes = null) {
  if (typeof text !== 'string' || !text.includes('⟦CHORD:')) return text;
  const allow = allowedScopes ? new Set(allowedScopes) : null;
  return text.replace(TOKEN_RE, (full, id, scope) => {
    if (allow && !allow.has(scope)) return full;
    const v = typeof resolve === 'function' ? resolve(id, scope) : undefined;
    return v === undefined || v === null ? full : String(v);
  });
}

/** 扫描一段已脱敏文本中残留的可疑原始凭证（用于验证器审计）。 */
export function findResidualSecrets(text) {
  const s = String(text ?? '');
  const hits = [];
  const patterns = [
    ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/],
    ['bearer', /\bBearer\s+(?!⟦CHORD:)[A-Za-z0-9._~+/=-]{12,}/i],
    ['api-key', /\bsk-[A-Za-z0-9_-]{16,}\b/],
    ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ];
  for (const [kind, re] of patterns) if (re.test(s)) hits.push(kind);
  return hits;
}

export function redactionSummary(stats = {}) {
  const total = Object.values(stats).reduce((a, b) => a + (Number(b) || 0), 0);
  return { total, byScope: { ...stats }, label: total ? `已脱敏 ${total} 处敏感值` : '未发现敏感值' };
}
