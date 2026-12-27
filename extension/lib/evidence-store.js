/**
 * 只读证据快照库（纯内存、可独立测试）。
 * 原文只在这里保存；给模型的是带范围/缺口/版本号的展示视图，可随时按原始范围回读。
 * unit = 'char16'：范围为左闭右开的 JavaScript 字符串下标；不把它冒充字节数或 token 数。
 */
export class EvidenceStore {
  constructor({ maxEntries = 128, maxBytes = 32 * 1024 * 1024, ttlMs = 30 * 60 * 1000, now = Date.now } = {}) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
    this.now = now;
    this.seq = 0;
    this.records = new Map();
    this.expired = new Map();
    this.totalChars = 0;
  }

  #prune() {
    const t = this.now();
    for (const [id, r] of this.records) {
      if (r.expiresAt <= t) {
        this.totalChars -= r.content.length;
        this.records.delete(id);
        this.expired.set(id, 'EXPIRED');
      }
    }
    while ((this.records.size > this.maxEntries || this.totalChars > this.maxBytes) && this.records.size) {
      const oldest = this.records.values().next().value;
      this.totalChars -= oldest.content.length;
      this.records.delete(oldest.id);
      this.expired.set(oldest.id, 'EVICTED');
      while (this.expired.size > 512) this.expired.delete(this.expired.keys().next().value);
    }
  }

  /**
   * 保存一份采集到的原文。captured 只能是已实际取得的范围；未采集部分不得伪造。
   * @param {{kind:string,source?:string,content:string,captured?:[number,number],completeCapture?:boolean,incompleteReason?:string,meta?:object,allowed?:boolean,ttlMs?:number}} input
   */
  put(input = {}) {
    this.#prune();
    const content = String(input.content ?? '');
    const id = 'ev-' + ++this.seq;
    const end = content.length;
    const captured = Array.isArray(input.captured) && Array.isArray(input.captured[0])
      ? input.captured.map(([a, b]) => [Math.max(0, Math.min(end, Number(a) || 0)), Math.max(0, Math.min(end, Number(b) || 0))])
      : [[0, end]];
    const rec = {
      id,
      revision: 1,
      kind: String(input.kind || 'text').slice(0, 60),
      source: String(input.source || '').slice(0, 2048),
      content,
      unit: 'char16',
      captured,
      completeCapture: input.completeCapture !== undefined ? !!input.completeCapture : end === captured.at(-1)?.[1],
      incompleteReason: String(input.incompleteReason || ''),
      createdAt: this.now(),
      expiresAt: this.now() + (Number(input.ttlMs) > 0 ? Number(input.ttlMs) : this.ttlMs),
      meta: input.meta && typeof input.meta === 'object' ? input.meta : {},
      allowed: input.allowed !== false,
    };
    this.records.set(id, rec);
    this.totalChars += content.length;
    this.#prune();
    return { evidenceId: id, revision: rec.revision, unit: rec.unit, captured, completeCapture: rec.completeCapture, incompleteReason: rec.incompleteReason };
  }

  meta(id) {
    this.#prune();
    const r = this.records.get(String(id || ''));
    if (!r) return null;
    return {
      evidenceId: r.id,
      revision: r.revision,
      kind: r.kind,
      source: r.source,
      unit: r.unit,
      captured: r.captured,
      completeCapture: r.completeCapture,
      incompleteReason: r.incompleteReason,
      totalChars: r.content.length,
      createdAt: r.createdAt,
      expiresAt: r.expiresAt,
      meta: r.meta,
    };
  }

  /**
   * readEvidence(id, revision, range)，range 为左闭右开字符范围。
   * 未找到、过期、版本冲突、权限不足、范围未采集分别返回明确状态。
   */
  read(id, { revision = null, range = null, allowed = true } = {}) {
    this.#prune();
    const r = this.records.get(String(id || ''));
    if (!r) {
      const gone = this.expired.get(String(id || ''));
      if (gone === 'EXPIRED') return { ok: false, status: 'EXPIRED', message: '证据已超过保留时间，请重新采集；不会返回过期原文' };
      if (gone === 'EVICTED') return { ok: false, status: 'EVICTED', message: '证据因快照容量上限已被清理' };
      return { ok: false, status: 'NOT_FOUND', message: '证据不存在、已被清理或引擎已重启' };
    }
    if (!r.allowed || !allowed) return { ok: false, status: 'FORBIDDEN', message: '当前任务无权回读该证据' };
    if (revision != null && Number(revision) !== r.revision) return { ok: false, status: 'REVISION_CONFLICT', currentRevision: r.revision, message: '证据版本已变化，请按当前版本重新读取' };
    const len = r.content.length;
    let start = 0;
    let end = len;
    if (range != null) {
      if (!Array.isArray(range) || range.length !== 2 || !Number.isFinite(Number(range[0])) || !Number.isFinite(Number(range[1]))) return { ok: false, status: 'RANGE_INVALID', message: 'range 必须是 [start, end]' };
      start = Math.trunc(Number(range[0]));
      end = Math.trunc(Number(range[1]));
      if (start < 0 || end < start) return { ok: false, status: 'RANGE_INVALID', message: 'range 必须满足 0 <= start <= end' };
      const covered = r.captured.some(([a, b]) => start >= a && end <= b);
      if (end > len || !covered) return { ok: false, status: 'NOT_CAPTURED', captured: r.captured, unit: r.unit, message: '请求范围包含从未采集或未捕获的内容' };
    }
    return {
      ok: true,
      evidenceId: r.id,
      revision: r.revision,
      unit: r.unit,
      kind: r.kind,
      captured: r.captured,
      completeCapture: r.completeCapture,
      incompleteReason: r.incompleteReason,
      presented: [[start, end]],
      completePresentation: start === 0 && end === len,
      content: r.content.slice(start, end),
      totalChars: len,
    };
  }

  clear() {
    this.records.clear();
    this.expired.clear();
    this.totalChars = 0;
  }
}
