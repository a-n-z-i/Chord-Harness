/**
 * 工具作业与跨 Agent 写锁集成回归：真实 AgentEngine → 真实 browser-tools/http_request → 本地慢服务。
 * 运行：node --experimental-default-type=module tools/job-check.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';

globalThis.chrome = {
  storage: { local: { get: async () => ({}), set: async () => {} } },
  tabs: { query: async () => [{ id: 7 }] },
};
const { AgentEngine } = await import('../extension/lib/agent-engine.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let activeWrites = 0;
let maxActiveWrites = 0;
let slowHits = 0;

function sse(res, message) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  const delta = message.tool_calls
    ? { role: 'assistant', content: '', tool_calls: message.tool_calls.map((c, i) => ({ index: i, id: c.id, type: 'function', function: c.function })) }
    : { role: 'assistant', content: message.content };
  res.write('data:' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n');
  res.write('data:' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/slow') {
      slowHits += 1;
      activeWrites += 1;
      maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        activeWrites -= 1;
      };
      const timer = setTimeout(() => {
        finish();
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, slow: true }));
        }
      }, Number(url.searchParams.get('ms')) || 100);
      res.on('close', finish);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const body = JSON.parse(raw || '{}');
      const msgs = (body.messages || []).filter((m) => m.role !== 'system');
      let ui = -1;
      for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') { ui = i; break; }
      const user = ui >= 0 ? String(msgs[ui].content || '') : '';
      const toolMsgs = msgs.slice(ui + 1).filter((m) => m.role === 'tool');
      if (toolMsgs.length) {
        const result = String(toolMsgs.at(-1).content || '');
        if (/已取消/.test(result) && /取消作业/.test(user)) return sse(res, { content: '收到取消回执：工具作业已取消，主线继续。' });
        return sse(res, { content: `写操作已完成：${user}` });
      }
      if (/锁测试/.test(user)) {
        return sse(res, { tool_calls: [{ id: 'call_lock', type: 'function', function: { name: 'http_request', arguments: JSON.stringify({ url: 'http://127.0.0.1:' + server.address().port + '/slow?ms=220', method: 'POST', body: '{}', timeoutMs: 4000 }) } }] });
      }
      if (/取消作业/.test(user)) {
        return sse(res, { tool_calls: [{ id: 'call_cancel', type: 'function', function: { name: 'http_request', arguments: JSON.stringify({ url: 'http://127.0.0.1:' + server.address().port + '/slow?ms=5000', method: 'POST', body: '{}', timeoutMs: 8000 }) } }] });
      }
      return sse(res, { content: '普通回答：' + user });
    }
    res.writeHead(404);
    res.end();
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const engine = new AgentEngine();
await engine.load();
await engine.call('persona.save', { id: 'chord', proactivity: 0 });
const saved = await engine.call('provider.save', { name: '作业回归模型', kind: 'local', baseUrl: base + '/v1', model: 'job-mock' });
const p = saved.result.providers.find((x) => x.name === '作业回归模型');
await engine.call('provider.activate', { id: p.id });

async function until(pred, label, timeoutMs = 6000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const v = pred();
    if (v) return v;
    await sleep(10);
  }
  throw new Error('等待超时：' + label);
}
const task = (id) => engine.state.tasks.find((t) => t.id === id);

try {
  // 两个独立子任务同时写同一外部端点：都真正发起请求，但写阶段严格互斥。
  const a = await engine.call('task.create', { goal: '锁测试 A' });
  const b = await engine.call('task.create', { goal: '锁测试 B' });
  assert.equal(a.ok && b.ok, true);
  await until(() => task(a.result.task.id).state === 'completed' && task(b.result.task.id).state === 'completed', '两个写任务完成');
  assert.match(task(a.result.task.id).detail.answer, /写操作已完成：锁测试 A/);
  assert.match(task(b.result.task.id).detail.answer, /写操作已完成：锁测试 B/);
  assert.equal(slowHits, 2, '两个请求都真实执行');
  assert.equal(maxActiveWrites, 1, '跨任务写同一端点时，同时在写的请求数必须为 1');
  const jobsA = task(a.result.task.id).detail.jobs;
  assert.equal(jobsA.length, 1);
  assert.equal(jobsA[0].status, 'completed');
  assert.equal(jobsA[0].tool, 'http_request');
  assert.equal(jobsA[0].lockKey, 'http:write');
  assert.ok(task(a.result.task.id).events.some((e) => e.kind === 'job_started'));
  assert.ok(task(a.result.task.id).events.some((e) => e.kind === 'job_completed'));
  assert.ok(task(a.result.task.id).detail.probes.some((x) => x.jobId === jobsA[0].id && x.jobStatus === 'completed'), '探针记录作业号与完成状态');

  // 单独取消一个卡住的工具作业：主线不取消、不等 5 秒，收到取消回执后继续回答。
  const before = Date.now();
  const c = await engine.call('task.create', { goal: '取消作业测试' });
  const cid = c.result.task.id;
  await until(() => task(cid).detail.jobs?.[0]?.status === 'running', '慢作业进入 running');
  const listed = await engine.call('job.list', { id: cid });
  assert.equal(listed.ok, true);
  const job = listed.result.jobs[0];
  assert.equal(job.status, 'running');
  assert.equal(job.tool, 'http_request');
  const cancel = await engine.call('job.cancel', { id: cid, jobId: job.id });
  assert.equal(cancel.ok, true, '取消单个作业 RPC 失败');
  await until(() => task(cid).state === 'completed', '主线收到取消回执后完成');
  const elapsed = Date.now() - before;
  assert.ok(elapsed < 2000, '取消应立即生效，不应等底层 5 秒慢请求：' + elapsed);
  assert.match(task(cid).detail.answer, /收到取消回执/);
  assert.equal(task(cid).detail.jobs[0].status, 'cancelled');
  assert.equal(task(cid).state, 'completed', '取消单个工具作业不应取消整个任务');
  assert.ok(task(cid).events.some((e) => e.kind === 'job_cancelled'));
  await until(() => activeWrites === 0, '底层慢请求已中止');
  console.log('JOB-CHECK PASS', JSON.stringify({ concurrentWriteMax: maxActiveWrites, requests: slowHits, jobId: job.id.slice(0, 8), started: true, completed: true, cancelledInMs: elapsed, taskAfterCancel: task(cid).state }));
} catch (error) {
  console.error('JOB-CHECK FAIL', error?.stack || error);
  process.exitCode = 1;
} finally {
  clearTimeout(engine._saveTimer);
  clearTimeout(engine._streamSaveTimer);
  for (const t of engine._streamTimers.values()) clearTimeout(t);
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await sleep(100);
}
