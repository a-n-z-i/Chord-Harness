/**
 * 双工引擎回归：主 Agent 执行中连续追问，每条追问必须立刻拥有独立子 Agent，
 * 并且能在主线尚未返回时先完成自己的回答。
 *
 * 运行：node --experimental-default-type=module tools/duplex-check.mjs
 * 不需要 Chrome；使用真实 AgentEngine + 本地可精确控制放行时机的模型服务。
 */
import assert from 'node:assert/strict';
import http from 'node:http';

globalThis.chrome = {
  storage: {
    local: {
      get: async () => ({}),
      set: async () => {},
    },
  },
};

const { AgentEngine } = await import('../extension/lib/agent-engine.js');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const held = [];
const requests = [];
let maxInFlight = 0;

function kindOf(body) {
  const sys = String((body.messages || []).find((m) => m.role === 'system')?.content || '');
  if (sys.includes('派生出的「子 Agent」')) return 'branch';
  if (sys.includes('审查与合并')) return 'merge';
  if (sys.includes('【运行方式（双工 Harness 通用规则）】')) return 'main';
  if (sys.includes('主动建议生成器')) return 'proactive';
  if (sys.includes('记忆提取器')) return 'memory';
  return 'other';
}

function userOf(body) {
  const msgs = (body.messages || []).filter((m) => m.role !== 'system');
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') return String(msgs[i].content || '');
  return '';
}

function sendJson(res, content) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      id: 'duplex-test',
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    }),
  );
}

function sendStream(res, content) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  res.write(
    'data:' +
      JSON.stringify({
        id: 'duplex-test',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
      }) +
      '\n\n',
  );
  res.write('data:' + JSON.stringify({ id: 'duplex-test', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    const kind = kindOf(body);
    const user = userOf(body);
    if (kind === 'proactive' || kind === 'memory') {
      sendJson(res, 'NONE');
      return;
    }
    if (kind === 'merge') {
      sendStream(res, '合并答复：' + (requests.find((r) => r.kind === 'branch' && r.relatedPrefix && r.held)?.user || '相关追问'));
      return;
    }
    if (kind === 'main' || kind === 'branch') {
      const entry = { req, res, kind, user, relatedPrefix: kind === 'branch' && user.startsWith('相关：'), done: false };
      requests.push(entry);
      held.push(entry);
      maxInFlight = Math.max(maxInFlight, held.filter((x) => !x.done).length);
      return;
    }
    sendJson(res, '');
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const engine = new AgentEngine();
await engine.load();
await engine.call('persona.save', { id: 'chord', proactivity: 0 });
const saved = await engine.call('provider.save', {
  name: '双工回归模型',
  kind: 'local',
  baseUrl: base + '/v1',
  model: 'duplex-mock',
});
assert.equal(saved.ok, true, '保存模型失败');
const testProvider = saved.result.providers.find((p) => p.name === '双工回归模型');
assert.ok(testProvider, '未找到刚保存的模型');
const activated = await engine.call('provider.activate', { id: testProvider.id });
assert.equal(activated.ok, true, '激活模型失败');

async function until(predicate, label, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await sleep(10);
  }
  throw new Error('等待超时：' + label);
}

const latest = (id) => engine.state.tasks.find((t) => t.id === id);
const release = (entry) => {
  assert.ok(entry && held.includes(entry), '待放行请求不存在');
  entry.done = true;
  sendStream(entry.res, entry.kind === 'branch' ? `独立子代理答复：${entry.user}` : `主线答复：${entry.user}`);
};

try {
  const created = await engine.call('task.create', { goal: 'Q1 主线：慢慢整理一份长报告' });
  assert.equal(created.ok, true, '创建主任务失败');
  const taskId = created.result.task.id;
  const q1 = await until(() => held.find((x) => x.kind === 'main' && x.user.startsWith('Q1')), 'Q1 到达模型');

  // 追问 1：与主线无关。必须立刻派生独立子 Agent，不能进入主对话等待队列。
  const q2Text = '无关：顺便告诉我今天适合听什么歌';
  const follow2 = await engine.call('task.followup', { id: taskId, text: q2Text });
  assert.equal(follow2.ok, true, 'Q2 追问 RPC 失败');
  assert.equal(follow2.result.task.detail.branches.length, 1, '无关追问也必须立刻创建一个子 Agent');
  const b2 = follow2.result.task.detail.branches[0];
  assert.equal(b2.question, q2Text);
  assert.equal(b2.related, false, '这条追问应被判为无关，用于覆盖原先被排队的路径');
  assert.ok(['planning', 'running'].includes(b2.state), '子 Agent 应立刻进入执行态，实际为 ' + b2.state);
  const q2Req = await until(() => held.find((x) => x.kind === 'branch' && x.user === q2Text), 'Q2 独立到达模型');

  // 追问 2：与主线相关。主线与第一个子 Agent 都还挂着，仍必须再开一个独立子 Agent。
  const q3Text = '相关：把刚查到的要点顺手整理成清单';
  const follow3 = await engine.call('task.followup', { id: taskId, text: q3Text });
  assert.equal(follow3.ok, true, 'Q3 追问 RPC 失败');
  assert.equal(follow3.result.task.detail.branches.length, 2, '第二条追问也必须创建自己的子 Agent');
  const b3 = follow3.result.task.detail.branches[1];
  assert.equal(b3.question, q3Text);
  assert.equal(b3.related, true, '这条追问应被判为相关，用于覆盖共享产物路径');
  const q3Req = await until(() => held.find((x) => x.kind === 'branch' && x.user === q3Text), 'Q3 独立到达模型');

  // 核心双工证据：三个真实模型请求同时在途，谁都没有等谁。
  assert.equal(maxInFlight, 3, 'Q1 主线、Q2 子 Agent、Q3 子 Agent 应同时在途');
  assert.equal(held.filter((x) => !x.done).length, 3, '放行前应保持三个在途请求');
  assert.equal(latest(taskId).detail.branches.length, 2, '主线在跑期间不能把追问塞回主线队列');

  // 先放行 Q2：主线仍未返回，Q2 的独立答复必须已经可见且完成。
  release(q2Req);
  await until(() => latest(taskId).detail.branches[0].state === 'completed', 'Q2 独立完成');
  let current = latest(taskId);
  assert.equal(current.state !== 'completed' && current.state !== 'failed', true, '主线未结束时任务不应提前收尾');
  assert.equal(current.detail.answer, '', '主线尚未返回，不应出现主线回答');
  assert.match(current.detail.branches[0].answer, /^独立子代理答复：无关/);
  assert.equal(current.detail.branches[0].merged, false, '无关追问直接由自己的子 Agent 回答，不交给主线代答');
  assert.equal(held.includes(q1), true, '放行 Q2 不应提前结束 Q1');
  assert.equal(held.some((x) => x === q3Req && x.done), false, '放行 Q2 不应影响 Q3');
  assert.equal(held.filter((x) => !x.done).length, 2, 'Q2 完成后主线与 Q3 仍应同时运行');

  // 再放行 Q3：相关分支自行执行并完成审查合并，全程不打断仍挂起的 Q1。
  release(q3Req);
  await until(() => latest(taskId).detail.branches[1].state === 'completed', 'Q3 相关分支完成');
  current = latest(taskId);
  assert.match(current.detail.branches[1].answer, /^独立子代理答复：相关/);
  assert.match(current.detail.branches[1].mergedAnswer, /^合并答复：/);
  assert.equal(held.includes(q1) && !q1.done, true, '两条追问都结束时主线 Q1 仍应保持原请求');
  assert.equal(current.detail.answer, '', '主线未返回时仍不应出现主线回答');
  assert.equal(current.state !== 'completed', true, '尚有主线在途时任务不能提前完成');

  // 最后放行 Q1：主线完成自己的回答，整个任务统一收尾。
  release(q1);
  await until(() => ['completed', 'failed', 'cancelled'].includes(latest(taskId).state), '主线与任务收尾');
  current = latest(taskId);
  assert.equal(current.state, 'completed', '全部在途工作结束后任务应完成');
  assert.match(current.detail.answer, /^主线答复：Q1/);
  assert.equal(current.detail.branches.every((b) => b.state === 'completed'), true);
  assert.equal(current.detail.messages.filter((m) => m.role === 'user').length, 3, '三条问题各出现一次');
  assert.equal(new Set(current.detail.branches.map((b) => b.id)).size, 2, '两个子 Agent 必须有各自独立的 ID');
  assert.equal(current.detail.messages.filter((m) => m.text === q2Text && m.branch === b2.id).length, 1, 'Q2 必须绑定自己的子 Agent');
  assert.equal(current.detail.messages.filter((m) => m.text === q3Text && m.branch === b3.id).length, 1, 'Q3 必须绑定自己的子 Agent');

  const firstWaveMax = maxInFlight;
  const first = current;

  // 第二波：主线先完成，旧子 Agent 仍在途。此时的新追问仍必须获得自己的子 Agent，
  // 不能因为「主线空闲」就把新问题塞进主线去和旧分支争状态，或等旧分支结束。
  maxInFlight = 0;
  const created2 = await engine.call('task.create', { goal: 'Q4 主线先完成：列一份提纲' });
  assert.equal(created2.ok, true, '创建第二个主任务失败');
  const task2Id = created2.result.task.id;
  const q4 = await until(() => held.find((x) => x.kind === 'main' && x.user.startsWith('Q4')), 'Q4 到达模型');
  const q5Text = '无关：Q5 慢分支，独立核对一整组数据';
  const follow5 = await engine.call('task.followup', { id: task2Id, text: q5Text });
  assert.equal(follow5.ok, true, 'Q5 追问 RPC 失败');
  assert.equal(follow5.result.task.detail.branches.length, 1, 'Q5 应立刻拥有一个子 Agent');
  const q5Req = await until(() => held.find((x) => x.kind === 'branch' && x.user === q5Text), 'Q5 独立到达模型');
  release(q4);
  await until(() => latest(task2Id).detail.pendingComplete === true, 'Q4 主线先回答完并等待 Q5');
  current = latest(task2Id);
  assert.equal(current.state, 'running', '主线答完但 Q5 未结束，任务应保持执行中');
  assert.match(current.detail.answer, /^主线答复：Q4/);
  assert.equal(current.detail.branches[0].state, 'running', 'Q5 应仍在独立运行');

  const q6Text = '无关：Q6 旧分支还在跑时的第三条追问';
  const follow6 = await engine.call('task.followup', { id: task2Id, text: q6Text });
  assert.equal(follow6.ok, true, 'Q6 追问 RPC 失败');
  assert.equal(follow6.result.task.detail.branches.length, 2, '旧分支仍在跑时，新追问也必须另开独立子 Agent');
  const q6Req = await until(() => held.find((x) => x.kind === 'branch' && x.user === q6Text), 'Q6 独立到达模型');
  let second = latest(task2Id);
  assert.equal(second.detail.branches[1].question, q6Text);
  assert.equal(second.detail.branches[1].id !== second.detail.branches[0].id, true, '新旧两条追问的子 Agent 必须各不相同');
  assert.equal(held.filter((x) => !x.done).length, 2, 'Q5 与 Q6 两个子 Agent 应同时在途');
  assert.equal(held.includes(q5Req) && !q5Req.done, true, 'Q6 开始不应等待或打断旧分支 Q5');

  release(q6Req);
  await until(() => latest(task2Id).detail.branches[1].state === 'completed', 'Q6 独立完成');
  second = latest(task2Id);
  assert.match(second.detail.branches[1].answer, /^独立子代理答复：无关：Q6/);
  assert.equal(second.state, 'running', '旧分支 Q5 尚未结束时任务仍应执行中');
  assert.equal(held.includes(q5Req) && !q5Req.done, true, 'Q6 完成不应影响旧分支 Q5');

  release(q5Req);
  await until(() => ['completed', 'failed', 'cancelled'].includes(latest(task2Id).state), '第二个任务收尾');
  second = latest(task2Id);
  assert.equal(second.state, 'completed', '新旧分支与主线都结束后应完成');
  assert.match(second.detail.branches[0].answer, /^独立子代理答复：无关：Q5/);
  assert.equal(second.detail.messages.filter((m) => m.role === 'user').length, 3, '第二波三条问题各出现一次');
  const secondWaveMax = maxInFlight;
  assert.equal(secondWaveMax, 2, '主线结束后旧分支与新分支仍应同时在途');

  console.log(
    'DUPLEX-CHECK PASS',
    JSON.stringify({
      firstWaveMax,
      firstWaveBranches: first.detail.branches.map((b) => ({ related: b.related, state: b.state, question: b.question })),
      secondWaveMax,
      secondWave: { state: second.state, branches: second.detail.branches.map((b) => ({ related: b.related, state: b.state, question: b.question })) },
      firstTaskState: first.state,
      firstTaskAnswer: first.detail.answer,
    }),
  );
} catch (error) {
  console.error('DUPLEX-CHECK FAIL', error?.stack || error);
  console.error(
    'STATE',
    JSON.stringify(
      engine.state.tasks.map((t) => ({
        id: t.id,
        state: t.state,
        error: t.detail?.error,
        answer: t.detail?.answer,
        branches: (t.detail?.branches || []).map((b) => ({ question: b.question, state: b.state, related: b.related, error: b.error, answer: b.answer })),
        messages: (t.detail?.messages || []).map((m) => ({ role: m.role, text: m.text, branch: m.branch })),
      })),
    ),
  );
  process.exitCode = 1;
} finally {
  for (const entry of held) if (!entry.done) { entry.done = true; sendStream(entry.res, '清理'); }
  clearTimeout(engine._saveTimer);
  clearTimeout(engine._streamSaveTimer);
  for (const timer of engine._streamTimers.values()) clearTimeout(timer);
  await new Promise((resolve) => server.close(resolve));
}
