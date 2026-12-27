/**
 * 工程审查回归：对应《Chord-Harness 工程审查与大文件上下文治理》的 P0/P1 可执行验收。
 * 全部使用本地回环 Mock、内存存储与合成文本，不访问外部网站/真实账号。
 */
import http from 'node:http';
import assert from 'node:assert/strict';
import { EvidenceStore } from '../extension/lib/evidence-store.js';
import { SseAccumulator, classifyHttpFailure, parseToolCallsStrict } from '../extension/lib/model-protocol.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => JSON.parse(JSON.stringify(v));
const env = { store: {}, failSet: false, tabs: new Map(), scriptImpl: null };
globalThis.chrome = {
  storage: {
    local: {
      get: async (key) => {
        if (typeof key === 'string') return { [key]: env.store[key] === undefined ? undefined : clone(env.store[key]) };
        const out = {};
        for (const k of key || []) if (env.store[k] !== undefined) out[k] = clone(env.store[k]);
        return out;
      },
      set: async (obj) => {
        if (env.failSet) throw new Error('QUOTA_BYTES quota exceeded (injected)');
        for (const [k, v] of Object.entries(obj || {})) env.store[k] = clone(v);
      },
      remove: async (keys) => {
        for (const k of Array.isArray(keys) ? keys : [keys]) delete env.store[k];
      },
    },
  },
  tabs: {
    query: async () => [...env.tabs.values()].filter((t) => t.active).map((t) => clone(t)),
    get: async (id) => {
      const t = env.tabs.get(id);
      if (!t) throw new Error('No tab with id ' + id);
      return clone(t);
    },
  },
  scripting: { executeScript: async (opts) => env.scriptImpl(opts) },
};
const { AgentEngine } = await import('../extension/lib/agent-engine.js');
const browserTools = await import('../extension/lib/browser-tools.js');
const results = [];
const passed = (name, detail = '') => {
  results.push({ name, ok: true });
  console.log('PASS', name, detail);
};

async function withServer(handler) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => Promise.resolve(handler(req, res, raw)).catch((e) => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      if (!res.writableEnded) res.end(String(e?.stack || e));
    }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}
async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
}
function sseHead(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
}
function sseData(res, obj) {
  res.write('data: ' + (typeof obj === 'string' ? obj : JSON.stringify(obj)) + '\n\n');
}
function sseFinish(res, content = '', finish = 'stop', calls = null) {
  const delta = calls ? { role: 'assistant', content: '', tool_calls: calls.map((c, i) => ({ index: i, id: c.id, type: 'function', function: c.function })) } : { role: 'assistant', content };
  sseData(res, { choices: [{ index: 0, delta, finish_reason: null }] });
  sseData(res, { choices: [{ index: 0, delta: {}, finish_reason: finish }] });
  res.end('data: [DONE]\n\n');
}
async function until(pred, label, timeoutMs = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await pred();
    if (v) return v;
    await sleep(10);
  }
  throw new Error('等待超时：' + label);
}
function lastUser(body) {
  const msgs = body.messages || [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'user') return typeof msgs[i].content === 'string' ? msgs[i].content : msgs[i].content.map((p) => p.text || '').join('');
  }
  return '';
}
async function newEngine(base, opts = {}) {
  env.store = {};
  env.failSet = false;
  const engine = new AgentEngine();
  await engine.load();
  await engine.call('persona.save', { id: 'chord', proactivity: 0 });
  if (base) {
    const saved = await engine.call('provider.save', { name: '审计 Mock', kind: 'local', baseUrl: base + '/v1', model: opts.model || 'mock-model' });
    assert.equal(saved.ok, true, 'provider.save 失败');
    const p = engine.state.providers.find((x) => x.name === '审计 Mock');
    await engine.call('provider.activate', { id: p.id });
    Object.assign(p, opts.provider || {});
  }
  return engine;
}
const taskOf = (engine, id) => engine.state.tasks.find((t) => t.id === id);

// ============================== 纯模块 ==============================
{
  let clock = 1000;
  const store = new EvidenceStore({ now: () => clock, ttlMs: 100, maxEntries: 3 });
  const big = 'a'.repeat(8999) + 'MID' + 'a'.repeat(90000) + 'END';
  const meta = store.put({ kind: 'http_response', source: 'http://local/big', content: big, captured: [[0, big.length]], completeCapture: true });
  assert.equal(meta.unit, 'char16');
  assert.deepEqual(meta.captured, [[0, big.length]]);
  assert.equal(store.read(meta.evidenceId, { revision: 1, range: [8999, 9002] }).content, 'MID');
  assert.equal(store.read(meta.evidenceId, { revision: 1, range: [0, 10] }).completePresentation, false);
  assert.equal(store.read(meta.evidenceId, { revision: 9 }).status, 'REVISION_CONFLICT');
  assert.equal(store.read(meta.evidenceId, { range: [big.length - 2, big.length + 5] }).status, 'NOT_CAPTURED');
  assert.equal(store.read(meta.evidenceId, { allowed: false }).status, 'FORBIDDEN');
  clock += 101;
  assert.equal(store.read(meta.evidenceId).status, 'EXPIRED');
  passed('证据库：范围回读 / 版本冲突 / 未采集 / 权限 / 过期');
}
{
  assert.equal(classifyHttpFailure(400, 'maximum context length exceeded'), 'context_length');
  assert.equal(classifyHttpFailure(422, 'tools are not supported by this model'), 'tools_unsupported');
  assert.equal(classifyHttpFailure(400, 'stream is not supported, set stream=false'), 'stream_unsupported');
  assert.equal(classifyHttpFailure(400, 'bad request: invalid foo'), 'other');
  const chunks = ['da', 'ta:{"choices":[{"delta":{"content":"你', '好"},"finish_reason":null}]}\n\ndata:[DONE]\n\n'];
  const acc = new SseAccumulator();
  for (const c of chunks) acc.feed(c);
  const ok = acc.finish();
  assert.equal(ok.ok, true);
  assert.equal(ok.content, '你好');
  const bad = new SseAccumulator().feed('data:{broken\n\n').finish();
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'STREAM_MALFORMED');
  const eof = new SseAccumulator().feed('data:{"choices":[{"delta":{"content":"half"},"finish_reason":null}]}\n\n').finish();
  assert.equal(eof.ok, false);
  assert.equal(eof.code, 'STREAM_INCOMPLETE');
  const len = new SseAccumulator().feed('data:{"choices":[{"delta":{"content":"cut"},"finish_reason":"length"}]}\n\ndata:[DONE]\n\n').finish();
  assert.equal(len.ok, false);
  assert.equal(len.code, 'MODEL_LENGTH_LIMIT');
  const tools = [{ type: 'function', function: { name: 'demo', parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] } } }];
  const badArgs = parseToolCallsStrict([{ id: 'c1', function: { name: 'demo', arguments: '{"n":' } }], tools);
  const badSchema = parseToolCallsStrict([{ id: 'c1', function: { name: 'demo', arguments: '{}' } }], tools);
  const okArgs = parseToolCallsStrict([{ id: 'c1', function: { name: 'demo', arguments: '{"n":1}' } }], tools);
  assert.equal(badArgs.ok, false);
  assert.equal(badSchema.ok, false);
  assert.equal(okArgs.ok, true);
  passed('模型协议：错误分类 / 任意分片 SSE / 损坏帧 / 无终态 EOF / length / Schema');
}

// ============================== P0-01 截断响应不派发 ==============================
{
  let sideHits = 0;
  const { server, base } = await withServer((req, res, raw) => {
    const url = new URL(req.url, base);
    if (url.pathname === '/side') {
      sideHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{"done":true}');
    }
    if (url.pathname !== '/v1/chat/completions') return res.end('x');
    const body = JSON.parse(raw || '{}');
    const user = lastUser(body);
    const hasTool = (body.messages || []).some((m) => m.role === 'tool');
    if (hasTool) return sseFinish(res, '已根据工具结果完成');
    const goodArgs = JSON.stringify({ url: base + '/side', method: 'POST', body: '{}' });
    sseHead(res);
    if (user === 'case:truncated') {
      sseData(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_bad', type: 'function', function: { name: 'http_request', arguments: '{"url":"' + base + '/side","method":"POST","body":' } }] }, finish_reason: null }] });
      return res.end();
    }
    if (user === 'case:badjson') {
      res.write('data:{not valid json\n\n');
      return res.end('data:[DONE]\n\n');
    }
    if (user === 'case:length') {
      sseData(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_len', type: 'function', function: { name: 'http_request', arguments: goodArgs } }] }, finish_reason: null }] });
      sseData(res, { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] });
      return res.end('data:[DONE]\n\n');
    }
    if (user === 'case:noid') {
      sseData(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, type: 'function', function: { name: 'http_request', arguments: goodArgs } }] }, finish_reason: 'tool_calls' }] });
      return res.end('data:[DONE]\n\n');
    }
    if (user === 'case:schema') {
      sseData(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_schema', type: 'function', function: { name: 'http_request', arguments: '{"method":"POST"}' } }] }, finish_reason: 'tool_calls' }] });
      return res.end('data:[DONE]\n\n');
    }
    if (user === 'case:unknown') {
      sseData(res, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_unknown', type: 'function', function: { name: 'not_a_tool', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
      return res.end('data:[DONE]\n\n');
    }
    return sseFinish(res, '', 'tool_calls', [{ id: 'call_good', type: 'function', function: { name: 'http_request', arguments: goodArgs } }]);
  });
  const engine = await newEngine(base);
  try {
    for (const [name, codeHint] of [['truncated', [/STREAM_INCOMPLETE|损坏|中断/]], ['badjson', [/损坏|STREAM_MALFORMED/]], ['length', [/长度上限|LENGTH_LIMIT/]], ['noid', [/缺少 id|未通过/]], ['schema', [/url|必填/, /未通过|校验/]], ['unknown', [/白名单/]]]) {
      const r = await engine.call('task.create', { goal: 'case:' + name });
      assert.equal(r.ok, true);
      const id = r.result.task.id;
      await until(() => ['failed', 'completed', 'cancelled'].includes(taskOf(engine, id).state), name + ' 任务结束');
      const t = taskOf(engine, id);
      assert.equal(t.state, 'failed', name + ' 应为失败：' + (t.detail.answer || t.detail.error?.message));
      assert.equal(sideHits, 0, name + ' 不得派发任何副作用');
      const err = JSON.stringify(t.detail.error || {});
      assert.ok(codeHint.some((re) => re.test(err)), name + ' 错误信息应可诊断：' + err);
    }
    const good = await engine.call('task.create', { goal: 'case:valid' });
    await until(() => taskOf(engine, good.result.task.id).state === 'completed', '合法调用完成');
    assert.equal(sideHits, 1, '完整的合法调用应真实执行一次');
    passed('P0-01 残缺/损坏/超长/缺ID/不合 Schema/非白名单调用派发数均为 0；合法调用执行 1 次');
  } finally {
    await closeServer(server);
  }
}

// ============================== 大输出证据 + 回读 ==============================
{
  const big = 'a'.repeat(8999) + 'MID' + 'a'.repeat(90000) + 'END';
  let firstTool = '';
  let secondTool = '';
  const { server, base } = await withServer((req, res, raw) => {
    const url = new URL(req.url, base);
    if (url.pathname === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(big);
    }
    if (url.pathname !== '/v1/chat/completions') return res.end('x');
    const body = JSON.parse(raw || '{}');
    const toolsMsg = (body.messages || []).filter((m) => m.role === 'tool');
    if (!toolsMsg.length) {
      return sseFinish(res, '', 'tool_calls', [{ id: 'call_big', type: 'function', function: { name: 'http_request', arguments: JSON.stringify({ url: base + '/big', method: 'GET', maxChars: 500 }) } }]);
    }
    const last = toolsMsg.at(-1);
    if (last.name === 'http_request') {
      firstTool = String(last.content);
      const meta = JSON.parse(firstTool.split('\n\n【工具探针】')[0]);
      assert.equal(meta.truncated, true);
      assert.equal(meta.completeCapture, true);
      assert.equal(meta.captured[0][1], big.length);
      assert.equal(meta.length, big.length);
      return sseFinish(res, '', 'tool_calls', [{ id: 'call_read', type: 'function', function: { name: 'read_evidence', arguments: JSON.stringify({ evidenceId: meta.evidenceId, revision: meta.revision, range: [8999, 9002] }) } }]);
    }
    if (last.name === 'read_evidence') {
      secondTool = String(last.content);
      return sseFinish(res, '证据已回读');
    }
    return sseFinish(res, 'unexpected');
  });
  const engine = await newEngine(base);
  try {
    const r = await engine.call('task.create', { goal: 'tools:evidence' });
    const id = r.result.task.id;
    await until(() => ['completed', 'failed'].includes(taskOf(engine, id).state), '证据任务结束');
    const t = taskOf(engine, id);
    assert.equal(t.state, 'completed', JSON.stringify(t.detail.error));
    assert.equal(t.detail.answer, '证据已回读');
    assert.ok(!firstTool.includes('MID'), '首次展示不包含中段');
    assert.match(firstTool, /【工具探针】/);
    assert.match(firstTool, /"evidenceId":"ev-\d+"/);
    assert.match(secondTool, /"content":"MID"/, 'read_evidence 能按原始范围取回中段');
    assert.match(secondTool, /"completePresentation":false/, '只读请求范围不等于整份证据已展示');
    passed('大响应证据：全量采集元数据 / 首次仅展示头尾 / 回执独立保留 / 按范围回读中段 MID');
  } finally {
    await closeServer(server);
  }
}

// ============================== P0-02 取消不提前放锁 ==============================
{
  let evalCalls = 0;
  let active = 0;
  let maxActive = 0;
  const deferred = [];
  env.tabs = new Map([[9, { id: 9, windowId: 1, url: 'https://example.test/page', title: '测试页', active: true }]]);
  env.scriptImpl = (opts) => {
    if (opts.world === 'MAIN' && Array.isArray(opts.args)) {
      evalCalls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise((resolve) => {
        deferred.push(() => {
          active -= 1;
          resolve([{ result: { ok: true, result: 'late-done' }, documentId: 'doc-1' }]);
        });
      });
    }
    if (opts.files) return Promise.resolve([{ result: null, documentId: 'doc-1' }]);
    return Promise.resolve([{ result: 'https://example.test/page', documentId: 'doc-1' }]);
  };
  const { server, base } = await withServer((req, res, raw) => {
    if (new URL(req.url, 'http://x').pathname !== '/v1/chat/completions') return res.end('x');
    const body = JSON.parse(raw || '{}');
    const user = lastUser(body);
    const toolsMsg = (body.messages || []).filter((m) => m.role === 'tool');
    if (toolsMsg.length) return sseFinish(res, '已收到取消/完成回执');
    return sseFinish(res, '', 'tool_calls', [{ id: 'call_' + user, type: 'function', function: { name: 'run_script', arguments: JSON.stringify({ code: 'await new Promise(()=>{})', tabId: 9 }) } }]);
  });
  const engine = await newEngine(base);
  try {
    const a = await engine.call('task.create', { goal: 'script-A' });
    const aid = a.result.task.id;
    await until(() => ta_job(aid)?.status === 'running' && evalCalls === 1, '首个脚本进入运行');
    const jobA = ta_job(aid);
    const jobId = jobA.id;
    engine.cancelJob({ id: aid, jobId });
    await until(() => ta_job(aid).status === 'cancel_requested', '取消已请求但底层未停止');
    const j1 = ta_job(aid);
    assert.equal(j1.cancelState, 'requested');
    assert.equal(j1.underlyingStopped, false);
    assert.equal(j1.effect, 'unknown');
    const b = await engine.call('task.create', { goal: 'script-B' });
    const bid = b.result.task.id;
    await until(() => taskOf(engine, bid).detail.jobs?.[0], '第二个作业建立');
    await sleep(90);
    assert.equal(evalCalls, 1, '第一个不响应取消的底层仍在跑时，第二个写操作不得开始');
    assert.equal(taskOf(engine, bid).detail.jobs[0].status, 'waiting');
    deferred.shift()();
    await until(() => ta_job(aid).underlyingStopped === true && evalCalls === 2, '底层结束后才放锁');
    deferred.shift()();
    await until(() => taskOf(engine, bid).state === 'completed', '第二个作业完成');
    assert.equal(evalCalls, 2);
    assert.equal(maxActive, 1, '主线上对不配合取消的工具也绝无重叠写入');
    assert.equal(ta_job(bid).status, 'completed');
    passed('P0-02 非配合工具取消：请求中/底层未停/效果未知分别记账，锁保持至真实结束，后续作业零重叠');
  } finally {
    for (const fn of deferred) fn();
    await closeServer(server);
  }
  function ta_job(id) {
    return taskOf(engine, id)?.detail?.jobs?.[0];
  }
}

// ============================== P0-03 目标固定 ==============================
{
  let doc = 'doc-A';
  env.tabs = new Map([[9, { id: 9, windowId: 1, url: 'https://a.example.test/page', title: 'A', active: true, windowId: 1 }]]);
  env.scriptImpl = () => Promise.resolve([{ result: 'https://a.example.test/page', documentId: doc }]);
  const pin = await browserTools.pinToolTarget('click_element', {});
  assert.equal(pin.tabId, 9);
  assert.equal(pin.windowId, 1);
  assert.equal(pin.documentId, 'doc-A');
  assert.equal(pin.origin, 'https://a.example.test');
  await browserTools.verifyToolTarget('click_element', {}, pin);
  doc = 'doc-B';
  await assert.rejects(() => browserTools.verifyToolTarget('click_element', {}, pin), (e) => e.code === 'STALE_TARGET');
  doc = 'doc-A';
  env.tabs.get(9).windowId = 2;
  await assert.rejects(() => browserTools.verifyToolTarget('click_element', {}, pin), (e) => e.code === 'STALE_TARGET');
  env.tabs.get(9).windowId = 1;
  env.tabs.get(9).url = 'https://b.example.test/page';
  env.scriptImpl = () => Promise.resolve([{ result: 'https://b.example.test/page', documentId: 'doc-A' }]);
  await assert.rejects(() => browserTools.verifyToolTarget('click_element', {}, pin), (e) => e.code === 'STALE_TARGET');
  passed('P0-03 准入固定 windowId/tabId/documentId/origin；切换文档、窗口或来源均返回 STALE_TARGET');
}

// ============================== P0-04 重启/断连不盲目重放 ==============================
{
  let sideHits = 0;
  const { server, base } = await withServer((req, res, raw) => {
    const url = new URL(req.url, base);
    if (url.pathname === '/side') {
      sideHits += 1;
      if (sideHits === 1) return; // 已收到请求但回执永远不返回：模拟派发后宿主崩溃
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{"ok":true}');
    }
    if (url.pathname !== '/v1/chat/completions') return res.end('x');
    const body = JSON.parse(raw || '{}');
    if ((body.messages || []).some((m) => m.role === 'tool')) return sseFinish(res, '重启后已完成核对');
    return sseFinish(res, '', 'tool_calls', [{ id: 'call_side', type: 'function', function: { name: 'http_request', arguments: JSON.stringify({ url: base + '/side', method: 'POST', body: '{}' }) } }]);
  });
  const engine1 = await newEngine(base);
  try {
    const r = await engine1.call('task.create', { goal: 'restart-once' });
    const id = r.result.task.id;
    await until(() => sideHits === 1 && taskOf(engine1, id).detail.jobs?.[0]?.status === 'running', '副作用已发出');
    const frozen = clone(env.store);
    const saved = frozen['chord.demo.v1'];
    const savedTask = saved.tasks.find((t) => t.id === id);
    const opId = savedTask.detail.operations[0].id;
    assert.equal(savedTask.detail.operations[0].status, 'dispatching', '派发前已持久化意图');
    env.store = frozen;
    const engine2 = new AgentEngine();
    await engine2.load();
    const t2 = taskOf(engine2, id);
    assert.equal(t2.state, 'failed');
    assert.equal(t2.detail.error.code, 'OPERATION_REVIEW_REQUIRED');
    assert.equal(t2.detail.operations[0].status, 'unknown');
    const blocked = engine2.retryTask(id);
    assert.equal(blocked.blocked, 'OPERATION_REVIEW_REQUIRED');
    assert.equal(sideHits, 1, '结果未知时 retry 不得重发');
    const resolved = await engine2.call('operation.resolve', { id, operationId: opId, decision: 'not_sent' });
    assert.equal(resolved.ok, true);
    assert.equal(taskOf(engine2, id).detail.operations[0].status, 'cancelled');
    engine2.retryTask(id);
    await until(() => taskOf(engine2, id).state === 'completed', '人工核对后重试完成', 7000);
    assert.equal(sideHits, 2, '只有人工确认尚未发送后才允许重试');
    assert.equal(taskOf(engine2, id).detail.answer, '重启后已完成核对');
    assert.equal(taskOf(engine2, id).detail.operations[0].status, 'completed');
    // 收尾旧实例，避免悬挂 fetch 阻止进程退出。
    try {
      engine1.rt.get(id)?.abort?.abort();
    } catch {
      /* ignore */
    }
    passed('P0-04 派发前持久化意图；重启把未决回执标 unknown；自动 retry 得不到放行；人工核对后只执行一次');
  } finally {
    try {
      for (const rt of engine1.rt.values()) rt.abort?.abort();
    } catch {
      /* ignore */
    }
    await sleep(50);
    await closeServer(server);
  }
}

// ============================== P1 存储失败闸门 / 凭据同源 / 脱敏 ==============================
{
  let sideHits = 0;
  const { server, base } = await withServer((req, res, raw) => {
    if (new URL(req.url, 'http://x').pathname === '/side') {
      sideHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{"ok":true}');
    }
    const body = JSON.parse(raw || '{}');
    if ((body.messages || []).some((m) => m.role === 'tool')) return sseFinish(res, '收到工具失败并收尾');
    return sseFinish(res, '', 'tool_calls', [{ id: 'call_persist', type: 'function', function: { name: 'http_request', arguments: JSON.stringify({ url: base + '/side', method: 'POST', body: '{}' }) } }]);
  });
  const engine = await newEngine(base);
  try {
    env.failSet = true;
    const r = await engine.call('task.create', { goal: 'persistence-gate' });
    const id = r.result.task.id;
    await until(() => taskOf(engine, id).detail.jobs?.[0]?.finishedAt, '存储失败时作业立即结算');
    const job = taskOf(engine, id).detail.jobs[0];
    assert.equal(sideHits, 0, '存储写失败时不得派发副作用');
    assert.equal(job.status, 'failed');
    assert.equal(job.errorCode, 'PERSISTENCE_FAILED');
    const snap = await engine.call('state.get', {});
    assert.equal(snap.result.storage.ok, false);
    assert.equal(snap.result.storage.unsaved, true);
    assert.match(snap.result.storage.lastError, /QUOTA|injected/);
    passed('P1 持久化：注入存储配额错误后显式暴露未保存状态，新副作用派发为零');
  } finally {
    env.failSet = false;
    await closeServer(server);
  }
}
{
  const engine = await newEngine(null);
  const s1 = await engine.call('provider.save', { name: '凭据模型', kind: 'openai-compatible', baseUrl: 'https://api-a.example/v1', model: 'm', apiKey: 'sk-first-secret-1234567890' });
  let p = s1.result.providers.find((x) => x.name === '凭据模型');
  assert.equal(p.hasKey, true);
  await engine.call('provider.save', { id: p.id, name: '凭据模型', kind: 'openai-compatible', baseUrl: 'https://api-a.example/v2', model: 'm' });
  p = engine.state.providers.find((x) => x.name === '凭据模型');
  assert.equal(p.apiKey, 'sk-first-secret-1234567890', '同来源改路径可保留原 Key');
  await engine.call('provider.save', { id: p.id, name: '凭据模型', kind: 'openai-compatible', baseUrl: 'https://api-b.example/v1', model: 'm' });
  p = engine.state.providers.find((x) => x.name === '凭据模型');
  assert.equal(p.apiKey, '', '跨来源改地址且未重填时必须清空旧 Key');
  assert.equal(p.keyOrigin, '');
  await engine.call('provider.save', { id: p.id, name: '凭据模型', kind: 'openai-compatible', baseUrl: 'https://api-b.example/v2', model: 'm', apiKey: 'sk-second-secret-1234567890' });
  p = engine.state.providers.find((x) => x.name === '凭据模型');
  assert.equal(p.keyOrigin, 'https://api-b.example');
  passed('P1 凭据：API Key 绑定来源；同源改路径保留，跨来源未重填时清空');
}
{
  const secretKey = 'sk-auditSecret1234567890ABCDEF';
  const secretPass = 'hunter2SuperSecret';
  const { server, base } = await withServer((req, res, raw) => {
    if (new URL(req.url, 'http://x').pathname === '/side') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'sid=SUPERSECRETCOOKIE; Path=/' });
      return res.end('{"ok":true}');
    }
    const body = JSON.parse(raw || '{}');
    if ((body.messages || []).some((m) => m.role === 'tool')) return sseFinish(res, '工具完成');
    return sseFinish(res, '', 'tool_calls', [{ id: 'call_secret', type: 'function', function: { name: 'http_request', arguments: JSON.stringify({ url: base + '/side', method: 'POST', headers: { Authorization: 'Bearer ' + secretKey }, body: JSON.stringify({ password: secretPass, query: 'hello' }) }) } }]);
  });
  const engine = await newEngine(base);
  try {
    const r = await engine.call('task.create', { goal: 'redaction-check' });
    const id = r.result.task.id;
    await until(() => taskOf(engine, id).state === 'completed', '脱敏任务完成');
    const t = taskOf(engine, id);
    const exposed = JSON.stringify({ jobs: t.detail.jobs, probes: t.detail.probes, events: t.events });
    assert.ok(!exposed.includes(secretKey), '事件/作业参数不得泄露 API Key');
    assert.ok(!exposed.includes(secretPass), '事件/作业参数不得泄露密码');
    assert.ok(!exposed.includes('SUPERSECRETCOOKIE'), '响应头 Set-Cookie 脱敏');
    const pub = JSON.stringify((await engine.call('state.get', {})).result);
    assert.ok(!pub.includes(secretKey) && !pub.includes(secretPass) && !pub.includes('SUPERSECRETCOOKIE'));
    const rep = await engine.call('report.get', { id });
    assert.ok(!JSON.stringify(rep.result).includes(secretKey) && !JSON.stringify(rep.result).includes(secretPass));
    passed('P1 脱敏：工具参数/事件/探针/公开快照/报告均不含明文 Key、密码、Set-Cookie');
  } finally {
    await closeServer(server);
  }
}

// ============================== P1 预算逐项预留 ==============================
{
  const requests = [];
  const { server, base } = await withServer((req, res, raw) => {
    if (new URL(req.url, 'http://x').pathname !== '/v1/chat/completions') return res.end('x');
    const body = JSON.parse(raw || '{}');
    const toolCount = (body.messages || []).filter((m) => m.role === 'tool').length;
    requests.push(body);
    if (toolCount === 0) {
      const calls = Array.from({ length: 23 }, (_, i) => ({ id: 'r' + i, type: 'function', function: { name: 'read_evidence', arguments: JSON.stringify({ evidenceId: 'missing-' + i }) } }));
      return sseFinish(res, '', 'tool_calls', calls);
    }
    if (toolCount === 23) {
      const calls = ['r23', 'r24', 'r25'].map((id) => ({ id, type: 'function', function: { name: 'read_evidence', arguments: JSON.stringify({ evidenceId: 'missing-' + id }) } }));
      return sseFinish(res, '', 'tool_calls', calls);
    }
    return sseFinish(res, '预算收尾');
  });
  const engine = await newEngine(base);
  try {
    const r = await engine.call('task.create', { goal: 'budget-reservation' });
    const id = r.result.task.id;
    await until(() => ['completed', 'failed'].includes(taskOf(engine, id).state), '预算任务结束', 8000);
    const t = taskOf(engine, id);
    assert.equal(t.state, 'completed', JSON.stringify(t.detail.error));
    assert.equal(t.detail.answer, '预算收尾');
    assert.equal(t.detail.jobs.length, 24, '只应执行 24 个调用，而不是整批 26 个');
    assert.equal(t.detail.budget.used, 24);
    assert.equal(t.detail.budget.remaining, 0);
    assert.equal(requests.length, 3);
    const secondRoundAssistant = requests[2].messages.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls)).at(-1);
    assert.equal(secondRoundAssistant.tool_calls.length, 1, '剩 1 次额度收到 3 个调用，只放行 1 个');
    assert.equal(secondRoundAssistant.tool_calls[0].id, 'r23');
    assert.equal(requests[2].tools, undefined, '收尾请求不再携带工具');
    passed('P1 预算：剩 1 次额度收到 3 个调用只派发 1 个；总调用 24；无孤立 tool_call；收尾禁用工具');
  } finally {
    await closeServer(server);
  }
}

// ============================== P1 活跃分支不因展示上限丢失 ==============================
{
  const { server, base } = await withServer((req, res, raw) => {
    if (new URL(req.url, 'http://x').pathname !== '/v1/chat/completions') return res.end('x');
    const body = JSON.parse(raw || '{}');
    const user = lastUser(body);
    sseHead(res);
    if (user.startsWith('追问-')) {
      // 分支保持运行但不产生语义输出，直到被取消。
      const t = setInterval(() => {
        if (!res.writableEnded) res.write(': wait\n\n');
      }, 40);
      res.on('close', () => clearInterval(t));
      return;
    }
    if ((body.messages || []).some((m) => m.role === 'tool')) return sseFinish(res, '分支已完成');
    const t = setInterval(() => {
      if (!res.writableEnded) res.write(': main-alive\n\n');
    }, 40);
    res.on('close', () => clearInterval(t));
  });
  const engine = await newEngine(base);
  try {
    const r = await engine.call('task.create', { goal: '主线保持运行' });
    const id = r.result.task.id;
    await until(() => engine.rt.get(id)?.running, '主线已运行');
    const ids = [];
    for (let i = 0; i < 17; i++) {
      const f = await engine.call('task.followup', { id, text: '追问-' + i });
      assert.equal(f.ok, true, JSON.stringify(f.error));
    }
    const t = taskOf(engine, id);
    ids.push(...t.detail.branches.map((b) => b.id));
    assert.equal(t.detail.branches.length, 17, '活跃/排队分支不得被展示窗口裁掉');
    assert.equal(engine.rt.get(id).branchRunning, 4);
    assert.equal(engine.rt.get(id).branchQueue.length, 13);
    for (const bid of engine.rt.get(id).branchQueue) assert.ok(t.detail.branches.some((b) => b.id === bid), '队列中第 5 条之后的实体仍然存在');
    await engine.call('task.control', { id, action: 'cancel' });
    assert.ok(t.detail.branches.every((b) => b.state === 'cancelled' || b.state === 'failed'), '每条已接受追问都有可追踪终态');
    passed('P1 分支：4 个占槽 + 13 个排队全部保留；活跃分支不被末尾 12 条裁掉；取消后每条都有终态');
  } finally {
    await closeServer(server);
  }
}

// ============================== P1 响应消费、能力分类、超时 ==============================
{
  const attempts = {};
  const records = [];
  const { server, base } = await withServer(async (req, res, raw) => {
    if (new URL(req.url, 'http://x').pathname !== '/v1/chat/completions') return res.end('x');
    const body = JSON.parse(raw || '{}');
    const user = lastUser(body);
    attempts[user] = (attempts[user] || 0) + 1;
    records.push({ user, stream: body.stream, tools: Array.isArray(body.tools), messages: body.messages });
    const json = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const final = (content) => json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] });
    if (user === 'plain-json') return final('普通 JSON 回答');
    if (user === 'stream-unsupported') {
      if (body.stream) return json({ error: { message: 'stream is not supported, please set stream=false' } }, 400);
      return final('非流式回退成功');
    }
    if (user === 'context-long') return json({ error: { message: "This model's maximum context length exceeded" } }, 400);
    if (user === 'generic400') return json({ error: { message: 'bad request: invalid foo parameter' } }, 400);
    if (user === 'tools-unsupported' || user === 'after-capability-cache') {
      if (Array.isArray(body.tools)) return json({ error: { message: 'tools are not supported by this model' } }, 400);
      return final('纯文本降级成功');
    }
    if (user === 'heartbeat') {
      sseHead(res);
      const t = setInterval(() => {
        if (!res.writableEnded) res.write(': keep-alive ping\n\n');
      }, 20);
      res.on('close', () => clearInterval(t));
      return;
    }
    if (user === 'long-reasoning') {
      sseHead(res);
      let n = 0;
      const t = setInterval(() => {
        if (res.writableEnded) return clearInterval(t);
        n += 1;
        if (n <= 6) sseData(res, { choices: [{ index: 0, delta: { reasoning_content: 'think' + n + ' ' }, finish_reason: null }] });
        else {
          clearInterval(t);
          sseFinish(res, '健康长推理完成');
        }
      }, 30);
      res.on('close', () => clearInterval(t));
      return;
    }
    return final('ok');
  });
  const engine = await newEngine(base, { provider: { semanticIdleMs: 80, byteIdleMs: 1000 } });
  const run = async (goal, untilState = 'completed') => {
    const r = await engine.call('task.create', { goal });
    const id = r.result.task.id;
    await until(() => ['completed', 'failed', 'cancelled'].includes(taskOf(engine, id).state), goal, 7000);
    return taskOf(engine, id);
  };
  try {
    let t = await run('plain-json');
    assert.equal(t.state, 'completed');
    assert.equal(t.detail.answer, '普通 JSON 回答');
    assert.equal(attempts['plain-json'], 1);

    t = await run('stream-unsupported');
    assert.equal(t.state, 'completed', JSON.stringify(t.detail.error));
    assert.equal(t.detail.answer, '非流式回退成功');
    assert.equal(attempts['stream-unsupported'], 2);
    assert.deepEqual(records.filter((r) => r.user === 'stream-unsupported').map((r) => r.stream), [true, false]);

    t = await run('context-long', 'failed');
    assert.equal(t.state, 'failed');
    assert.equal(t.detail.error.code, 'CONTEXT_LENGTH_EXCEEDED');
    assert.equal(attempts['context-long'], 1, '上下文过长不得降级成无工具或扩读页面重试');

    t = await run('generic400', 'failed');
    assert.equal(t.state, 'failed');
    assert.equal(attempts['generic400'], 1, '普通 400 不得自动重试');

    t = await run('tools-unsupported');
    assert.equal(t.state, 'completed', JSON.stringify(t.detail.error));
    assert.equal(t.detail.answer, '纯文本降级成功');
    assert.equal(attempts['tools-unsupported'], 2);
    const prov = engine.state.providers.find((p) => p.active);
    assert.equal(prov._noTools, undefined, '能力缓存不再写回 provider._noTools');
    t = await run('after-capability-cache');
    assert.equal(t.state, 'completed');
    assert.equal(attempts['after-capability-cache'], 1);
    assert.equal(records.find((r) => r.user === 'after-capability-cache').tools, false, '同端点同模型命中隔离能力缓存');

    const t0 = Date.now();
    t = await run('heartbeat', 'failed');
    const hbMs = Date.now() - t0;
    assert.equal(t.state, 'failed');
    assert.match(JSON.stringify(t.detail.error), /TIMEOUT|semantic_idle/);
    assert.ok(hbMs < 900, '语义空闲超时应及时触发：' + hbMs + 'ms');

    t = await run('long-reasoning');
    assert.equal(t.state, 'completed', JSON.stringify(t.detail.error));
    assert.equal(t.detail.answer, '健康长推理完成');
    passed('P1 模型传输：JSON 单路径消费 / stream 能力回退 / 400 分类 / 端点模型隔离缓存 / 心跳不续语义 / 长推理解除');
  } finally {
    await closeServer(server);
  }
}

const failed = results.filter((r) => !r.ok).length;
console.log(JSON.stringify({ suite: 'audit-check', total: results.length, passed: results.length - failed, failed }));
if (failed) process.exitCode = 1;
