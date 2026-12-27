/**
 * Chord Harness · 会话凭证库（仅浏览器会话内有效）
 *
 * - 原始凭证用 AES-256-GCM 加密后放在 chrome.storage.session（内存存储，浏览器退出即清空）；
 * - 密钥与密文都只存在扩展的受信上下文，页面脚本 / 内容脚本无法读取；
 * - 录制数据、快照、界面、普通导出里只出现占位符；只有用户明确授权某次导出范围后，
 *   RecorderManager 才在导出瞬间调用 rehydrate 还原被授权的类别，并写入审计日志。
 */

import { rehydrate } from './redaction.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function bytesToB64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < arr.length; i += chunk) s += String.fromCharCode.apply(null, arr.subarray(i, i + chunk));
  return btoa(s);
}

export function b64ToBytes(b64) {
  const s = atob(String(b64 || ''));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export class SecretVault {
  /**
   * @param {{local?:{get:Function,set:Function,remove?:Function}, session?:{get:Function,set:Function,remove?:Function}, keyName?:string, blobKey?:string, cryptoImpl?:Crypto}} opts
   */
  constructor({ local = null, session = null, keyName = 'chord.recorder.vaultKey.v1', blobKey = 'chord.recorder.vault.v1', cryptoImpl } = {}) {
    this.local = local;
    this.session = session;
    this.keyName = keyName;
    this.blobKey = blobKey;
    this.crypto = cryptoImpl || globalThis.crypto;
    this.key = null;
    this.rawKeyB64 = '';
    this.entries = new Map(); // token -> { id, value, scope, label, createdAt }
    this.byDedupe = new Map(); // scope\0value -> token
    this.seq = 0;
    this.loaded = false;
    this.dirty = false;
    this._flushTimer = null;
    this._flushPromise = null;
  }

  get available() {
    return this.loaded && !!this.crypto?.subtle;
  }

  async load() {
    if (this.loaded) return this.available;
    this.loaded = true;
    if (!this.session || !this.crypto?.subtle) return false;
    try {
      const got = await this.session.get([this.keyName, this.blobKey]);
      let keyObj = got?.[this.keyName];
      let blob = got?.[this.blobKey];
      if (blob && !keyObj) {
        // 没有会话密钥（通常是浏览器重启后残留的密文）：无法也不应解密，直接丢弃。
        await this.session.remove?.([this.blobKey]);
        return false;
      }
      if (!keyObj) {
        const raw = this.crypto.getRandomValues(new Uint8Array(32));
        this.rawKeyB64 = bytesToB64(raw);
        keyObj = { raw: this.rawKeyB64, createdAt: Date.now() };
        await this.session.set({ [this.keyName]: keyObj });
      } else {
        this.rawKeyB64 = keyObj.raw;
      }
      this.key = await this.crypto.subtle.importKey('raw', b64ToBytes(this.rawKeyB64), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
      if (blob?.iv && blob?.data) {
        try {
          const plain = await this.crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(blob.iv) }, this.key, b64ToBytes(blob.data));
          const list = JSON.parse(decoder.decode(plain));
          if (Array.isArray(list)) {
            for (const e of list) {
              if (!e || !e.token || typeof e.value !== 'string') continue;
              this.entries.set(e.token, e);
              this.byDedupe.set(e.scope + '\0' + e.value, e.token);
              const num = Number(String(e.id || '').replace(/^s/, ''));
              if (Number.isFinite(num) && num > this.seq) this.seq = num;
            }
          }
        } catch {
          /* 密文损坏：当作空库，不抛给业务 */
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  /** 同步登记一条原始凭证，返回脱敏占位符。 */
  protect(value, scope = 'other', label = '') {
    const raw = String(value ?? '');
    if (!raw) return raw;
    const dedupe = scope + '\0' + raw;
    const existing = this.byDedupe.get(dedupe);
    if (existing) return existing;
    const id = 's' + ++this.seq;
    const token = `⟦CHORD:${id}:${scope}⟧`;
    this.entries.set(token, { token, id, value: raw, scope, label: String(label || '').slice(0, 120), createdAt: Date.now() });
    this.byDedupe.set(dedupe, token);
    this.dirty = true;
    this._scheduleFlush();
    return token;
  }

  _scheduleFlush() {
    if (this._flushTimer || !this.session) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this.flush().catch(() => {});
    }, 120);
  }

  async flush() {
    clearTimeout(this._flushTimer);
    this._flushTimer = null;
    if (!this.session || !this.key || !this.crypto?.subtle || !this.dirty) return;
    if (this._flushPromise) {
      await this._flushPromise.catch(() => {});
    }
    this.dirty = false;
    const run = (async () => {
      const list = [...this.entries.values()];
      const iv = this.crypto.getRandomValues(new Uint8Array(12));
      const cipher = await this.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.key, encoder.encode(JSON.stringify(list)));
      await this.session.set({ [this.blobKey]: { v: 1, alg: 'AES-256-GCM', iv: bytesToB64(iv), data: bytesToB64(cipher), updatedAt: Date.now() } });
    })();
    this._flushPromise = run;
    try {
      await run;
    } catch {
      this.dirty = true;
    } finally {
      if (this._flushPromise === run) this._flushPromise = null;
    }
  }

  resolveToken(token) {
    const scopeMatch = String(token || '').match(/^⟦CHORD:([a-z0-9]+):([a-z]+)⟧$/);
    if (scopeMatch) return this.entries.get(token)?.value;
    // 也允许只传 id
    for (const e of this.entries.values()) if (e.id === token) return e.value;
    return undefined;
  }

  resolve = (id) => this.resolveToken(id);

  /** 还原文本里被授权的占位符；未列出类别保持占位。 */
  rehydrate(text, allowedScopes) {
    return rehydrate(text, this.resolve, allowedScopes);
  }

  stats() {
    const byScope = {};
    for (const e of this.entries.values()) byScope[e.scope] = (byScope[e.scope] || 0) + 1;
    return { total: this.entries.size, byScope };
  }

  clearMemory() {
    this.entries.clear();
    this.byDedupe.clear();
    this.seq = 0;
    this.dirty = true;
  }
}
