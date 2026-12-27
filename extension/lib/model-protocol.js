/**
 * 模型响应协议校验（纯函数，无浏览器依赖）。
 * - 严格区分正常终态、长度耗尽、流中断、超时与损坏帧；
 * - 工具调用只有在 ID、名称、参数 JSON 与本轮工具 Schema 全部确认后才允许派发；
 * - 能力降级只依据明确的错误类别，不再把所有 400/422 都当成“不支持工具”。
 */

const CONTEXT_RE = /(context[_ -]?(?:length|window|limit)|maximum context|prompt is too long|input is too long|too many tokens|reduce the length of|token (?:limit|budget) exceeded|上下文.{0,8}(?:超|过长|长度)|超出.{0,6}(?:上下文|令牌|token))/i;
const STREAM_UNSUPPORTED_RE = /(?:stream(?:ing)?\s+(?:is\s+)?(?:not supported|unsupported|unavailable)|(?:does not|doesn't|do not)\s+support\s+stream|(?:not supported|unsupported).{0,24}stream|stream.{0,24}(?:must be false|not allowed|invalid value)|不支持.{0,8}(?:流式|stream))/i;
const TOOLS_UNSUPPORTED_RE = /(?:(?:tools?|tool_choice|function[_ ]?calling|function call)\s+(?:is\s+|are\s+)?(?:not supported|unsupported|unavailable)|(?:does not|doesn't|do not)\s+support\s+(?:tools?|function)|unknown (?:field|parameter|name).{0,24}tools?|不支持.{0,8}(?:工具|函数调用)|tools?.{0,20}(?:unsupported|not allowed))/i;
const VISION_UNSUPPORTED_RE = /(?:image_url|image input|image content|vision|multimodal|image.{0,16}(?:not supported|unsupported)|(?:does not|doesn't|do not)\s+support\s+(?:images?|vision)|不支持.{0,8}(?:图片|图像|视觉))/i;
const SYSTEM_ROLE_RE = /(?:system (?:message|role).{0,40}(?:not supported|unsupported|must be first|invalid)|(?:only|first).{0,24}system.{0,24}(?:first|allowed)|unexpected role.{0,12}system|role.{0,8}system.{0,24}(?:invalid|not allowed)|不支持.{0,8}system)/i;
const LENGTH_RE = /(?:max.{0,20}tokens.{0,24}(?:must be|too|less)|output.{0,16}too (?:long|large)|length.{0,16}(?:limit|exceeded)|max_tokens)/i;

/** 把 HTTP 错误归类；context_length 优先于工具/视觉等能力判断。 */
export function classifyHttpFailure(status, detail = '') {
  const s = Number(status) || 0;
  const text = String(detail || '');
  if (s !== 400 && s !== 404 && s !== 405 && s !== 413 && s !== 415 && s !== 422 && s !== 501) return 'other';
  if (CONTEXT_RE.test(text) || s === 413) return 'context_length';
  if (STREAM_UNSUPPORTED_RE.test(text)) return 'stream_unsupported';
  if (TOOLS_UNSUPPORTED_RE.test(text)) return 'tools_unsupported';
  if (VISION_UNSUPPORTED_RE.test(text)) return 'vision_unsupported';
  if (SYSTEM_ROLE_RE.test(text)) return 'system_role';
  return 'other';
}

export function isLengthError(detail = '') {
  return LENGTH_RE.test(String(detail || ''));
}

function typeOk(value, type) {
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return !!value && typeof value === 'object' && !Array.isArray(value);
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'string') return typeof value === 'string';
  if (type === 'boolean') return typeof value === 'boolean';
  return true;
}

/** 轻量 JSON Schema 校验（覆盖工具参数常用的 type/required/properties/enum/items/anyOf）。 */
export function validateAgainstSchema(value, schema, path = 'arguments') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;
  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((sub) => validateAgainstSchema(value, sub, path).length === 0)) errors.push(`${path} 不满足 anyOf`);
    return errors;
  }
  if (Array.isArray(schema.oneOf)) {
    const n = schema.oneOf.filter((sub) => validateAgainstSchema(value, sub, path).length === 0).length;
    if (n !== 1) errors.push(`${path} 不满足 oneOf`);
    return errors;
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeOk(value, t))) {
      errors.push(`${path} 类型应为 ${types.join('|')}`);
      return errors;
    }
  }
  if (schema.enum && !schema.enum.some((x) => Object.is(x, value))) errors.push(`${path} 不在允许的枚举中`);
  if (typeof value === 'string') {
    if (Number.isFinite(schema.minLength) && value.length < schema.minLength) errors.push(`${path} 长度不足`);
    if (Number.isFinite(schema.maxLength) && value.length > schema.maxLength) errors.push(`${path} 超过最大长度`);
  }
  if (typeof value === 'number') {
    if (Number.isFinite(schema.minimum) && value < schema.minimum) errors.push(`${path} 小于最小值`);
    if (Number.isFinite(schema.maximum) && value > schema.maximum) errors.push(`${path} 大于最大值`);
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => errors.push(...validateAgainstSchema(item, schema.items, `${path}[${i}]`)));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const req of schema.required || []) if (!Object.prototype.hasOwnProperty.call(value, req)) errors.push(`${path}.${req} 为必填项`);
    if (schema.properties) {
      for (const [k, sub] of Object.entries(schema.properties)) if (Object.prototype.hasOwnProperty.call(value, k)) errors.push(...validateAgainstSchema(value[k], sub, `${path}.${k}`));
    }
  }
  return errors;
}

function toolDefinitions(tools) {
  const map = new Map();
  for (const t of Array.isArray(tools) ? tools : []) {
    if (t && t.type === 'function' && t.function && t.function.name) map.set(t.function.name, t.function);
    else if (t && t.function && t.function.name) map.set(t.function.name, t.function);
  }
  return map;
}

/**
 * 严格解析并校验一组工具调用。任何一项残缺都会让整批失败（返回 ok:false），
 * 由调用方交给模型错误处理，绝不以空对象或伪造 ID 派发。
 */
export function parseToolCallsStrict(rawCalls, tools) {
  const defs = toolDefinitions(tools);
  const errors = [];
  const calls = [];
  if (!Array.isArray(rawCalls)) return { ok: true, calls: [], errors };
  const ids = new Set();
  rawCalls.forEach((call, i) => {
    const fn = call && (call.function || call);
    const id = String(call?.id || '').trim();
    const name = String(fn?.name || call?.name || '').trim();
    if (!id) errors.push(`tool_call[${i}] 缺少 id`);
    else if (ids.has(id)) errors.push(`tool_call[${i}] id 重复：${id}`);
    ids.add(id);
    if (!name) errors.push(`tool_call[${i}] 缺少函数名`);
    if (defs.size && name && !defs.has(name)) errors.push(`tool_call[${i}] 函数 ${name} 不在本轮白名单`);
    let args = fn?.arguments ?? call?.arguments;
    if (typeof args === 'string') {
      if (!args.trim()) errors.push(`tool_call[${i}] ${name || '(未知)'} 的参数为空，不是完整 JSON`);
      try {
        args = args.trim() ? JSON.parse(args) : undefined;
      } catch (e) {
        errors.push(`tool_call[${i}] ${name || '(未知)'} 的参数不是完整 JSON：${String(e.message || e).slice(0, 80)}`);
        args = undefined;
      }
    }
    if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args))) errors.push(`tool_call[${i}] ${name || '(未知)'} 的参数必须是 JSON 对象`);
    if (args && typeof args === 'object' && !Array.isArray(args) && defs.get(name)?.parameters) {
      errors.push(...validateAgainstSchema(args, defs.get(name).parameters));
    }
    calls.push({ id, name, args });
  });
  return errors.length ? { ok: false, calls: [], errors } : { ok: true, calls, errors: [] };
}

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p && p.type === 'text' ? String(p.text || '') : '')).join('');
  return '';
};

/** 增量 SSE 解析器：逐行消费任意分片，不把注释心跳或损坏帧当成正常语义输出。 */
export class SseAccumulator {
  constructor() {
    this.buf = '';
    this.content = '';
    this.reasoning = '';
    this.finishReason = null;
    this.sawDone = false;
    this.malformed = [];
    this.upstreamError = '';
    this.callMap = new Map();
    this.semanticCount = 0;
    this.eventCount = 0;
    this.usage = null;
  }

  #semantic() {
    this.semanticCount += 1;
  }

  #data(payload) {
    const p = String(payload || '').trim();
    if (!p) return;
    if (p === '[DONE]') {
      this.sawDone = true;
      return;
    }
    let obj;
    try {
      obj = JSON.parse(p);
    } catch {
      this.malformed.push(`损坏的 JSON 帧：${p.slice(0, 80)}`);
      return;
    }
    if (!obj || typeof obj !== 'object') {
      this.malformed.push('数据帧不是对象');
      return;
    }
    this.eventCount += 1;
    if (obj.error) {
      this.upstreamError = String(obj.error.message || obj.error.code || obj.error);
      return;
    }
    if (obj.usage && typeof obj.usage === 'object') this.usage = obj.usage;
    const choice = Array.isArray(obj.choices) ? obj.choices[0] : null;
    if (!choice) return;
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) this.finishReason = String(choice.finish_reason);
    const d = choice.delta || choice.message || {};
    const rText = d.reasoning_content ?? d.reasoning ?? d.thinking ?? '';
    const cText = textOf(d.content);
    if (rText) this.reasoning += String(rText);
    if (cText) this.content += cText;
    if (rText || cText) this.#semantic();
    if (Array.isArray(d.tool_calls)) {
      for (const tc of d.tool_calls) {
        if (!tc || typeof tc !== 'object') {
          this.malformed.push('tool_calls 分片不是对象');
          continue;
        }
        if (!Number.isInteger(tc.index) || tc.index < 0) {
          this.malformed.push('tool_calls 分片缺少合法 index');
          continue;
        }
        const idx = tc.index;
        let cur = this.callMap.get(idx);
        if (!cur) {
          cur = { id: '', name: '', arguments: '', saw: false };
          this.callMap.set(idx, cur);
        }
        if (tc.id) {
          const id = String(tc.id);
          if (cur.id && cur.id !== id) this.malformed.push(`tool_calls[${idx}] id 前后不一致`);
          else cur.id = id;
        }
        const fn = tc.function || tc;
        if (fn.name !== undefined && fn.name !== null) {
          if (typeof fn.name !== 'string') this.malformed.push(`tool_calls[${idx}] 名称分片不是字符串`);
          else if (fn.name) {
            cur.name += fn.name;
            this.#semantic();
          }
        }
        if (fn.arguments !== undefined && fn.arguments !== null) {
          if (typeof fn.arguments === 'string') {
            if (fn.arguments) {
              cur.arguments += fn.arguments;
              this.#semantic();
            }
          } else if (typeof fn.arguments === 'object') {
            this.malformed.push(`tool_calls[${idx}] 参数分片不是字符串`);
          } else this.malformed.push(`tool_calls[${idx}] 参数分片类型异常`);
        }
        cur.saw = true;
      }
    }
  }

  #line(raw) {
    const line = String(raw || '').replace(/\r$/, '');
    const t = line.trim();
    if (!t || t.startsWith(':') || t.startsWith('event:') || t.startsWith('id:') || t.startsWith('retry:')) return;
    if (t.startsWith('data:')) this.#data(t.slice(5));
  }

  feed(chunk) {
    this.buf += String(chunk || '');
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      this.#line(line);
    }
    return this;
  }

  /** EOF/超时后收口；返回 {ok:false,code,message} 或完整消息。 */
  finish({ allowDoneOnly = true } = {}) {
    if (this.buf.trim()) this.#line(this.buf);
    this.buf = '';
    if (this.upstreamError) return { ok: false, code: 'MODEL_STREAM_ERROR', message: this.upstreamError };
    if (this.malformed.length) return { ok: false, code: 'STREAM_MALFORMED', message: '模型流式响应损坏：' + this.malformed.slice(0, 3).join('；') };
    const rawCalls = [...this.callMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, c], i) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } }));
    const fr = this.finishReason;
    if (fr === 'length') return { ok: false, code: 'MODEL_LENGTH_LIMIT', message: '模型输出达到长度上限，内容不完整；不会派发残缺工具调用', partial: { content: this.content, reasoning: this.reasoning } };
    if (fr === 'content_filter') return { ok: false, code: 'MODEL_CONTENT_FILTERED', message: '模型输出被内容策略终止；不会把残缺内容当作完整结果' };
    if (fr === 'tool_calls' || fr === 'function_call') {
      if (!rawCalls.length) return { ok: false, code: 'STREAM_INCOMPLETE', message: '模型声明了工具调用终态但没有收到完整调用' };
    }
    if (!this.sawDone && !['stop', 'tool_calls', 'function_call'].includes(fr)) {
      if (!allowDoneOnly) return { ok: false, code: 'STREAM_INCOMPLETE', message: `模型流在确认终态前中断（finish_reason=${fr || 'null'}，收到 ${this.eventCount} 帧）` };
      return { ok: false, code: 'STREAM_INCOMPLETE', message: `模型流在 [DONE]/finish_reason 之前结束（收到 ${this.eventCount} 帧）` };
    }
    return { ok: true, content: this.content, reasoning: this.reasoning, toolCalls: rawCalls, finishReason: fr, sawDone: this.sawDone, usage: this.usage, stats: { eventCount: this.eventCount, semanticCount: this.semanticCount } };
  }
}
