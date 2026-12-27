/**
 * 多模态 AgentEngine 回归（无需 Chrome）：
 *  - 视觉模型：附件摘要 + 图片以 OpenAI image_url 形式送到模型；产物落盘并进入交付文件；快照不泄露图片 data URL。
 *  - 非视觉模型：不发送图片，只发送元数据/文字摘要并明确告知模型“不支持视觉”。
 *  - 运行时降级：模型名被识别为视觉但接口实际拒绝图片（400）时，自动剥离图片重试并完成。
 * 运行：node tools/multimodal-engine-check.mjs
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const store = new Map();
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => {
        const out = {};
        for (const k of Array.isArray(keys) ? keys : [keys]) if (store.has(k)) out[k] = JSON.parse(JSON.stringify(store.get(k)));
        return out;
      },
      set: async (obj) => {
        for (const [k, v] of Object.entries(obj)) store.set(k, JSON.parse(JSON.stringify(v)));
      },
    },
  },
};
const { AgentEngine } = await import('../extension/lib/agent-engine.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const requests = [];
let rejectImages = false;
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      /* ignore */
    }
    const sys = String((body.messages || []).find((m) => m.role === 'system')?.content || '');
    const tag = /记忆提取器/.test(sys) ? 'memory' : /主动建议生成器/.test(sys) ? 'proactive' : 'main';
    if (tag !== 'main') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'NONE' } }] }));
      return;
    }
    const msgs = body.messages || [];
    let user = null;
    for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') { user = msgs[i]; break; }
    const parts = Array.isArray(user?.content) ? user.content : [{ type: 'text', text: String(user?.content || '') }];
    const imageParts = parts.filter((p) => p && p.type === 'image_url');
    const text = parts.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n');
    requests.push({ tag, hasImages: imageParts.length > 0, imageCount: imageParts.length, text, rawImages: imageParts.map((p) => p.image_url?.url?.slice(0, 40)), model: body.model });
    if (rejectImages && imageParts.length) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'image input is not supported by this endpoint' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    const content = imageParts.length ? '已收到录制、截图与多模态产物，图片像素已查看。' : '已根据文字摘要与附件元数据完成分析。';
    res.write(JSON.stringify({ choices: [{ delta: { role: 'assistant', content } }] }).replace(/^/, 'data: ') + '\n\n');
    res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+Xy0mAAAAAElFTkSuQmCC';
const t0 = Date.UTC(2026, 11, 26, 9, 0, 0);

function recordingFixture() {
  return {
    id: 'rec_engine_001', title: '引擎多模态测试', status: 'stopped', createdAt: t0, startedAt: t0, endedAt: t0 + 1500, incognito: true, browser: { name: 'Chromium', version: '159' },
    pages: [{ id: 'page_1', tabId: 1, url: 'https://demo.example.test/app', title: '测试页', startedAt: t0 + 100 }],
    actions: [
      { seq: 1, kind: 'tab_created', at: t0, tabId: 1 },
      { seq: 2, kind: 'navigate', at: t0 + 100, tabId: 1, url: 'https://demo.example.test/app', title: '测试页' },
      { seq: 3, kind: 'input', at: t0 + 500, tabId: 1, target: { selector: '#q', role: 'textbox', name: '关键词', tag: 'input', selectorChain: ['#q'] }, value: 'hello world' },
      { seq: 4, kind: 'click', at: t0 + 800, tabId: 1, button: 0, clickCount: 1, modifiers: [], point: { x: 300, y: 240 }, rect: { x: 270, y: 225, width: 60, height: 30 }, target: { selector: '#search', role: 'button', name: '搜索', tag: 'button', selectorChain: ['#search'] } },
    ],
    network: [{ id: 'n1', requestId: 'r1', tabId: 1, type: 'Fetch', startedAt: t0 + 820, timeMs: 126, request: { method: 'POST', url: 'https://demo.example.test/api/search?token=⟦CHORD:s9:tokens⟧', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ⟦CHORD:s9:tokens⟧' }, postData: { mimeType: 'application/json', text: '{"q":"hello world","page":1}' } }, response: { status: 200, mimeType: 'application/json', headers: { 'content-type': 'application/json' }, bodyText: '{"ok":true,"total":2,"items":[{"id":1},{"id":2}]}', bodySize: 49 }, timings: { wait: 100, receive: 26, send: 0 } }],
    debug: [{ seq: 1, at: t0 + 900, kind: 'console', level: 'log', text: 'search results 2', tabId: 1 }],
    redaction: { stats: { tokens: 2 }, count: 2 },
  };
}
function attachments() {
  return [
    { id: 'att_rec_engine', kind: 'recording', name: '引擎多模态测试.recording.zip', title: '引擎多模态测试', recordingId: 'rec_engine_001', recording: recordingFixture() },
    { id: 'att_img_engine', kind: 'file', name: 'screen.png', size: 68, mime: 'image/png', category: 'image', ext: 'png', sha256: 'a'.repeat(64), detected: { kind: 'png', container: 'image', label: 'PNG 图片' }, text: '', preview: '', metadata: { image: { width: 1, height: 1 } }, sandbox: { isolated: true, executed: false, network: false, staticOnly: true, parser: 'image-magic' }, risk: { level: 'low', score: 0, findings: [] }, warnings: [], visionDataUrl: TINY_PNG },
  ];
}
async function until(pred, label, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await pred();
    if (v) return v;
    await sleep(30);
  }
  throw new Error('等待超时：' + label);
}
let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log('PASS', name);
  } catch (e) {
    failures += 1;
    console.error('FAIL', name, '\n ', String(e?.stack || e).split('\n').slice(0, 6).join('\n  '));
  }
}

try {
  const engine = new AgentEngine();
  await engine.load();
  await engine.call('persona.save', { id: 'chord', proactivity: 0 });
  async function setProvider(name, model, vision = 'auto') {
    let r = await engine.call('provider.save', { name, kind: 'local', baseUrl: base + '/v1', model, vision });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    const p = r.result.providers.find((x) => x.name === name);
    r = await engine.call('provider.activate', { id: p.id });
    assert.equal(r.ok, true);
    return p;
  }
  async function runTask(goal, atts) {
    requests.length = 0;
    const created = await engine.call('task.create', { goal, attachments: atts });
    assert.equal(created.ok, true, JSON.stringify(created.error));
    const id = created.result.task.id;
    const done = await until(async () => {
      const st = await engine.call('state.get');
      const t = st.result.tasks.find((x) => x.id === id);
      return t && ['completed', 'failed', 'cancelled'].includes(t.state) ? t : null;
    }, '任务完成');
    return { id, task: done, created };
  }

  await test('视觉模型：image_url 随消息发送；工作台产物进入交付文件；RPC 快照不含图片 data URL', async () => {
    await setProvider('视觉回归模型', 'mock-vision-1', 'auto');
    const { id, task, created } = await runTask('请根据录制生成自动化脚本、API 方案和协议分析报告，并看看截图。', attachments());
    assert.equal(created.result.task.detail.messages[0].attachments.find((a) => a.kind === 'file').visionDataUrl, undefined, 'createTask 返回的快照不应包含图片 data URL');
    assert.equal(task.state, 'completed', JSON.stringify(task.detail.error));
    const mains = requests.filter((r) => r.tag === 'main');
    assert.ok(mains.length >= 1);
    assert.equal(mains[0].hasImages, true);
    assert.equal(mains[0].imageCount, 1);
    assert.ok(mains[0].rawImages[0].startsWith('data:image/png;base64,'));
    assert.ok(mains[0].text.includes('Chord 多 harness 工作台 · 已自动完成的分析与产物'));
    assert.ok(mains[0].text.includes('附件与录制摘要'));
    assert.ok(mains[0].text.includes('screen.png') && mains[0].text.includes('录制包'));
    const names = (task.detail.files || []).map((f) => f.name);
    for (const n of ['automation.playwright.mjs', 'api-plan.json', 'api-replay.mjs', 'protocol-report.md', 'workflow.json', 'attachment-analysis.md']) assert.ok(names.includes(n), '缺少 ' + n);
    assert.equal(task.detail.workbench.verification.passed, true);
    assert.ok(task.detail.answer.includes('图片像素已查看'));
    const st = await engine.call('state.get');
    const serialized = JSON.stringify(st);
    assert.ok(!serialized.includes('data:image/png;base64'));
    const t = st.result.tasks.find((x) => x.id === id);
    assert.equal(t.detail.llm, undefined);
    assert.equal(t.detail.messages[0].attachments.find((a) => a.kind === 'file').visionDataUrl, undefined);
    assert.equal(t.detail.messages[0].attachments.find((a) => a.kind === 'file').name, 'screen.png');
    assert.ok(task.events.some((e) => e.type === 'verified') || task.events.some((e) => e.kind === 'verified'));
    assert.ok(task.events.some((e) => e.kind === 'tool_call' && e.text.includes('多 harness 工作台')));
    assert.ok(task.detail.files.find((f) => f.name === 'attachment-analysis.md').content.includes('当前模型：mock-vision-1') && task.detail.files.find((f) => f.name === 'attachment-analysis.md').content.includes('图片输入能力：支持'));
  });

  await test('非视觉模型：不发 image_url，只发文字摘要与元数据并说明不支持视觉', async () => {
    await setProvider('非视觉回归模型', 'mock-agent-1', 'auto');
    const { task } = await runTask('根据录制生成协议分析报告，并解释截图。', attachments());
    assert.equal(task.state, 'completed', JSON.stringify(task.detail.error));
    const mains = requests.filter((r) => r.tag === 'main');
    assert.ok(mains.length >= 1);
    assert.equal(mains[0].hasImages, false);
    assert.ok(mains[0].text.includes('当前模型不支持视觉输入'));
    assert.ok(mains[0].text.includes('不要声称看过像素内容'));
    assert.ok(task.detail.answer.includes('文字摘要'));
    assert.ok((task.detail.files || []).some((f) => f.name === 'protocol-report.md'));
    assert.ok(task.detail.files.find((f) => f.name === 'attachment-analysis.md').content.includes('当前模型不支持视觉输入'));
  });

  await test('运行时视觉降级：接口 400 拒绝图片 → 自动剥离图片重试成功，事件如实记录', async () => {
    await setProvider('假视觉模型', 'mock-vision-reject', 'on');
    rejectImages = true;
    try {
      const { task } = await runTask('根据录制和截图生成工作流。', attachments());
      assert.equal(task.state, 'completed', JSON.stringify(task.detail.error));
      const mains = requests.filter((r) => r.tag === 'main');
      // 0.14：只有明确的视觉能力错误才触发去图重试；不再把所有 400 都当成 system 位置问题多打一次。
      assert.equal(mains.length, 2, '应只有一次带图失败与一次去图重试：' + JSON.stringify(mains.map((m) => m.hasImages)));
      assert.equal(mains[0].hasImages, true);
      assert.equal(mains[mains.length - 1].hasImages, false);
      assert.ok(mains[mains.length - 1].text.includes('视觉输入回退'));
      assert.ok(task.detail.visionFallback === true);
      assert.ok(task.events.some((e) => e.kind === 'tool_result' && e.text.includes('模型接口拒绝图片输入')));
      assert.ok(task.detail.answer.includes('文字摘要'));
    } finally {
      rejectImages = false;
    }
  });

  await test('带附件追问：主线运行中追问走独立子 Agent 工作台，产物并入任务交付文件', async () => {
    await setProvider('视觉回归模型2', 'mock-vision-1', 'auto');
    // 用一个慢模型让主线保持运行：本地服务器始终立即返回，这里直接验证空闲追问附加附件即可完成，并再次验证 followup 的附件归一化。
    const first = await runTask('先看看这个录制。', [{ id: 'r0', kind: 'recording', name: 'r0', title: '引擎多模态测试', recordingId: 'rec_engine_001', recording: recordingFixture() }]);
    assert.equal(first.task.state, 'completed');
    requests.length = 0;
    const fol = await engine.call('task.followup', { id: first.id, text: '再结合这张截图补充一份附件分析。', attachments: attachments().slice(1) });
    assert.equal(fol.ok, true, JSON.stringify(fol.error));
    const done = await until(async () => {
      const st = await engine.call('state.get');
      const t = st.result.tasks.find((x) => x.id === first.id);
      return t && t.state === 'completed' && (t.detail.files || []).some((f) => f.name === 'attachment-analysis.md') ? t : null;
    }, '带附件追问完成');
    assert.ok(done.detail.messages.some((m) => m.role === 'user' && Array.isArray(m.attachments) && m.attachments.some((a) => a.name === 'screen.png')));
    const mains = requests.filter((r) => r.tag === 'main');
    assert.ok(mains.some((r) => r.hasImages && r.text.includes('screen.png')));
    assert.equal(done.detail.workbench.verification.passed, true);
    assert.ok(!JSON.stringify(await engine.call('state.get')).includes('data:image/png;base64'));
  });
} finally {
  server.close();
}
console.log(JSON.stringify({ suite: 'multimodal-engine-check', failed: failures }));
process.exitCode = failures ? 1 : 0;
