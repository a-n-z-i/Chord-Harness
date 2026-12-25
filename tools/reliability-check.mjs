/**
 * 可靠化双工回归：并发上限、标签页写锁、逐分支重试、重启恢复、取消不复活。
 * 运行：node --experimental-default-type=module tools/reliability-check.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';

const stored = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async () => structuredClone(stored),
      set: async (obj) => Object.assign(stored, structuredClone(obj)),
    },
  },
  tabs: { query: async () => [{ id: 7 }] },
};

const { AgentEngine } = await import('../extension/lib/agent-engine.js');
const { KeyedMutex, raceAbort } = await import('../extension/lib/runtime-guards.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 纯调度护栏 ---------------- */
{
  const mutex = new KeyedMutex();
  const seq = [];
  let active = 0;
  let max = 0;
  const job = (id, key, ms) =>
    mutex.acquire(key).then(async (release) => {
      active += 1;
      max = Math.max(max, active);
      seq.push(id + '>');
      await sleep(ms);
      seq.push(id + '<');
      active -= 1;
      release();
    });
  await Promise.all([job('A', 'tab:1', 35), job('B', 'tab:1', 8), job('C', 'tab:2', 15)]);
  assert.equal(max, 2, '不同标签页应能并行，同时最多两个');
  assert.ok(seq.indexOf('A<') < seq.indexOf('B>'), '同一标签页必须等前一个写完再开始');
  assert.ok(seq.indexOf('C>') < seq.indexOf('A<'), '另一标签页不应被 tab:1 阻塞');
  const release = await mutex.acquire('tab:9');
  const ac = new AbortController();
  const waiting = mutex.acquire('tab:9', ac.signal);
  ac.abort();
  await assert.rejects(waiting, /取消/);
  release();
  const again = await mutex.acquire('tab:9');
  again();
  await assert.rejects(raceAbort(new Promise(() => {}), { timeoutMs: 15 }), (e) => e.code === 'TIMEOUT');
}

/* ---------------- 可控模型服务 ---------------- */
const held = [];
let maxInFlight = 0;

function kindOf(body) {
  const sys = String((body.messages || []).find((m) => m.role === 'system')?.content || '');
  if (sys.includes('派生出的「子 Agent」')) return 'branch';
  if (sys.includes('审查与合并')) return 'merge';
  if (sys.includes('【运行方式（双工 Harness 通用规则）】')) return 'main';
  return 'side';
}
function userOf(body) {
  const msgs = (body.messages || []).filter((m) => m.role !== 'system');
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') return String(msgs[i].content || '');
  return '';
}
function sendJson(res, content) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ id: 'reliability-test', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
}
function sendStream(res, content) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.write('data:' + JSON.stringify({ id: 'reliability-test', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }) + '\n\n');
  res.write('data:' + JSON.stringify({ id: 'reliability-test', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    const kind = kindOf(body);
    const user = userOf(body);
    if (kind === 'side') {
      sendJson(res, 'NONE');
      return;
    }
    if (kind === 'merge') {
      sendStream(res, '合并答复：相关分支已完成');
      return;
    }
    const entry = { res, kind, user, done: false };
    held.push(entry);
    maxInFlight = Math.max(maxInFlight, held.filter((x) => !x.done).length);
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const engine = new AgentEngine();
await engine.load();
await engine.call('persona.save', { id: 'chord', proactivity: 0 });
const saved = await engine.call('provider.save', { name: '可靠化回归模型', kind: 'local', baseUrl: base + '/v1', model: 'reliability-mock' });
const provider = saved.result.providers.find((p) => p.name === '可靠化回归模型');
await engine.call('provider.activate', { id: provider.id });

async function until(predicate, label, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await sleep(10);
  }
  throw new Error('等待超时：' + label);
}
const findTask = (eng, id) => eng.state.tasks.find((t) => t.id === id);
const fresh = (kind, user) => held.filter((x) => !x.done && x.kind === kind && x.user === user).at(-1);
const release = (entry) => {
  assert.ok(entry && !entry.done, '待放行请求不存在或已结束');
  entry.done = true;
  sendStream(entry.res, entry.kind === 'branch' ? `独立子代理答复：${entry.user}` : `主线答复：${entry.user}`);
};

let engine2 = null;
try {
  /* 1. 并发上限：主线占一个在途，最多 4 个子 Agent 同时跑；第 5 条排队，有槽位立即接上。 */
  maxInFlight = 0;
  const capCreate = await engine.call('task.create', { goal: 'C0 并发上限主线' });
  assert.equal(capCreate.ok, true);
  const capId = capCreate.result.task.id;
  const capMain = await until(() => fresh('main', 'C0 并发上限主线'), 'C0 主线到达');
  const cq = ['C1', 'C2', 'C3', 'C4', 'C5'].map((n) => `无关：${n} 并发上限子任务`);
  for (const text of cq) {
    const r = await engine.call('task.followup', { id: capId, text });
    assert.equal(r.ok, true, '并发追问 RPC 失败');
  }
  await until(() => cq.slice(0, 4).every((text) => fresh('branch', text)), '前四条到达模型');
  let capTask = findTask(engine, capId);
  assert.equal(capTask.detail.branches.length, 5);
  assert.deepEqual(capTask.detail.branches.map((b) => b.state), ['running', 'running', 'running', 'running', 'queued'], '最多 4 个子 Agent 同时运行，第 5 条排队');
  assert.equal(maxInFlight, 5, '主线 + 4 子 Agent 最多 5 个在途请求');
  assert.equal(fresh('branch', cq[4]), undefined, '排队的第 5 条不应提前发模型请求');
  release(fresh('branch', cq[0]));
  const c5req = await until(() => fresh('branch', cq[4]), 'C5 获得空槽后到达模型');
  assert.equal(findTask(engine, capId).detail.branches[4].state, 'running', '空出槽位后 C5 应立即启动');
  for (const text of cq.slice(1)) release(fresh('branch', text));
  await until(() => findTask(engine, capId).detail.branches.every((b) => b.state === 'completed'), '五条分支全部完成');
  assert.equal(findTask(engine, capId).state, 'running', '主线未完成时任务仍在执行中');
  release(capMain);
  await until(() => findTask(engine, capId).state === 'completed', '并发上限任务收尾');

  /* 2. 重启恢复：主线与一条分支被中断，另一条已完成。保留全部内容，可分别重试。 */
  maxInFlight = 0;
  const r1Text = 'R1 重启前的主线';
  const r2Text = '无关：R2 重启前被中断的分支';
  const r3Text = '相关：R3 重启前已完成的分支';
  const restartCreate = await engine.call('task.create', { goal: r1Text });
  const oldId = restartCreate.result.task.id;
  const oldMain = await until(() => fresh('main', r1Text), 'R1 到达模型');
  await engine.call('task.followup', { id: oldId, text: r2Text });
  const oldR2 = await until(() => fresh('branch', r2Text), 'R2 到达模型');
  await engine.call('task.followup', { id: oldId, text: r3Text });
  const oldR3 = await until(() => fresh('branch', r3Text), 'R3 到达模型');
  release(oldR3);
  await until(() => findTask(engine, oldId).detail.branches[1].state === 'completed', 'R3 已完成');
  engine.save();
  await sleep(260);
  assert.ok(stored['chord.demo.v1']?.tasks?.some((t) => t.id === oldId), '任务快照已写入存储');
  const ghostMain = oldMain;
  const ghostR2 = oldR2;
  // 模拟 MV3 Service Worker 重启：旧实例的 Promise 全部丢失，只从 chrome.storage.local 恢复。
  ghostMain.ghost = true;
  ghostR2.ghost = true;
  engine2 = new AgentEngine();
  await engine2.load();
  let recovered = findTask(engine2, oldId);
  assert.equal(recovered.state, 'failed');
  assert.equal(recovered.detail.interrupted, true);
  assert.equal(recovered.detail.mainInterrupted, true);
  assert.equal(recovered.detail.branches[0].state, 'failed');
  assert.equal(recovered.detail.branches[0].errorCode, 'INTERRUPTED');
  assert.equal(recovered.detail.branches[0].retryable, true);
  assert.equal(recovered.detail.branches[1].state, 'completed', '重启不能抹掉已完成分支');
  assert.match(recovered.detail.branches[1].answer, /^独立子代理答复：相关：R3/);
  assert.equal(recovered.detail.messages.filter((m) => m.role === 'user').length, 3, '重启后三条问题气泡都还在');

  // 只重试被中断的 R2，不重跑主线，也不动已完成的 R3。
  const r2id = recovered.detail.branches[0].id;
  const r3answer = recovered.detail.branches[1].answer;
  const retry2 = await engine2.call('branch.retry', { id: oldId, branchId: r2id });
  assert.equal(retry2.ok, true, '逐分支重试 RPC 失败');
  const newR2 = await until(() => held.filter((x) => !x.ghost && x.kind === 'branch' && x.user === r2Text && !x.done).at(-1), '重试 R2 到达模型');
  assert.equal(retry2.result.task.detail.branches[0].id, r2id, '重试沿用同一分支与问题气泡');
  release(newR2);
  await until(() => findTask(engine2, oldId).detail.branches[0].state === 'completed', 'R2 重试完成');
  recovered = findTask(engine2, oldId);
  assert.match(recovered.detail.branches[0].answer, /^独立子代理答复：无关：R2/);
  assert.equal(recovered.detail.branches[0].retryCount, 1);
  assert.equal(recovered.detail.branches[1].answer, r3answer, '已完成的 R3 不被重跑');
  assert.equal(recovered.state, 'failed', '主线仍被中断时任务不能提前判完成');
  assert.equal(recovered.detail.mainInterrupted, true);

  // 再恢复主线：同一 task id，不新建整单，不丢任何分支与消息。
  const taskCountBefore = engine2.state.tasks.length;
  const retryMain = await engine2.call('task.retry', { id: oldId });
  assert.equal(retryMain.ok, true, '恢复主线 RPC 失败');
  assert.equal(retryMain.result.resumed, true);
  assert.equal(retryMain.result.task.id, oldId, '恢复主线必须复用原任务');
  assert.equal(engine2.state.tasks.length, taskCountBefore, '不能新建一个丢掉分支的替代任务');
  const newMain = await until(() => held.filter((x) => !x.ghost && x.kind === 'main' && x.user === r1Text && !x.done).at(-1), '恢复后主线到达模型');
  release(newMain);
  await until(() => findTask(engine2, oldId).state === 'completed', '恢复后的主线与任务收尾');
  recovered = findTask(engine2, oldId);
  assert.match(recovered.detail.answer, /^主线答复：R1/);
  assert.equal(recovered.detail.branches.length, 2);
  assert.equal(recovered.detail.branches.every((b) => b.state === 'completed'), true);
  assert.equal(recovered.detail.messages.filter((m) => m.role === 'user').length, 3, '恢复主线不能重复追加问题气泡');

  /* 3. 取消在途任务：主线与分支都取消，分支晚到的收尾不能把任务“复活”为完成。 */
  const x1 = 'X1 待取消的主线';
  const x2 = '无关：X2 待取消的分支';
  const cancelCreate = await engine2.call('task.create', { goal: x1 });
  const cancelId = cancelCreate.result.task.id;
  const cxMain = await until(() => fresh('main', x1), 'X1 到达模型');
  await engine2.call('task.followup', { id: cancelId, text: x2 });
  const cxBranch = await until(() => fresh('branch', x2), 'X2 到达模型');
  const cancelled = await engine2.call('task.control', { id: cancelId, action: 'cancel' });
  assert.equal(cancelled.ok, true);
  await sleep(80);
  assert.equal(findTask(engine2, cancelId).state, 'cancelled');
  assert.equal(findTask(engine2, cancelId).detail.branches[0].state, 'cancelled');
  assert.equal(cxMain.done || cxBranch.done, false, '取消不靠服务端主动返回成功');

  console.log(
    'RELIABILITY-CHECK PASS',
    JSON.stringify({
      cap: { maxTotalInFlight: 5, maxChildRunning: 4, queuedPromoted: 5 },
      restart: { sameTask: true, preservedCompletedBranch: true, retriedBranch: true, messagesAfter: 3 },
      cancel: { task: 'cancelled', branch: 'cancelled', resurrected: false },
    }),
  );
} catch (error) {
  console.error('RELIABILITY-CHECK FAIL', error?.stack || error);
  console.error(
    'STATE',
    JSON.stringify(
      (engine2 || engine).state.tasks.map((t) => ({
        id: t.id,
        goal: t.goal,
        state: t.state,
        interrupted: t.detail?.interrupted,
        mainInterrupted: t.detail?.mainInterrupted,
        answer: t.detail?.answer,
        branches: (t.detail?.branches || []).map((b) => ({ id: b.id, question: b.question, state: b.state, errorCode: b.errorCode, retryable: b.retryable, answer: b.answer })),
      })),
    ),
  );
  process.exitCode = 1;
} finally {
  // 旧运行上下文的请求不可能在真实重启后返回：销毁连接，不伪造应答。
  for (const entry of held) {
    if (!entry.done) {
      entry.done = true;
      try {
        entry.res.destroy();
      } catch {}
    }
  }
  for (const eng of [engine, engine2]) {
    if (!eng) continue;
    clearTimeout(eng._saveTimer);
    clearTimeout(eng._streamSaveTimer);
    for (const timer of eng._streamTimers.values()) clearTimeout(timer);
  }
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await sleep(160);
}
