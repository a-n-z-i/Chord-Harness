/**
 * 无头 Chrome 端到端自检（自由交互式会话面板）：
 * 启动本地 Mock 模型服务（OpenAI 兼容 /v1/chat/completions，支持 function calling）
 * → 加载扩展并打开侧边栏 → 配置并启用 Mock 模型 → 在本地测试页上验证：
 *   1. 问“当前打开的是什么url” → 模型调用 current_tab 工具 → 基于真实标签页回答
 *   2. 追问“页面标题和按钮” → read_page → 结合上下文回答
 *   3. “点击更多信息按钮” → 高风险 → 审批卡 → 批准 → 页面真实被点击 → 模型总结
 *   4. 再次点击 → 拒绝 → 不执行 → 模型说明
 *   5. 对话报告、新会话、会话抽屉、运行图、模型连通测试、系统页
 * 用法：D:\DevEnv\runtime\node-v24.24.0-win-x64\node.exe tools/cdp-check.mjs
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const EXT = join(ROOT, 'extension');
const SHOTS = join(__dirname, 'shots');
const CHROME = process.env.CHORD_CHROME || 'D:\\Users\\Administrator\\AppData\\Local\\Fury\\chrome.exe';
const EXT_ID = 'ddlmgekhgnbadcmlogkokdnmibkofaol';
const PORT = 9333 + Math.floor(Math.random() * 200);
const PROFILE = mkdtempSync(join(tmpdir(), 'chord-ext-check-'));
mkdirSync(SHOTS, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Mock 模型服务（OpenAI 兼容，确定性决策，便于断言）                      */
/* ------------------------------------------------------------------ */
let MOCK_URL = '';
let mockSeq = 0;
let failedBranchOnce = false;
const mockSeen = [];

function lastTurn(body) {
  const msgs = (body.messages || []).filter((m) => m.role !== 'system');
  let ui = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'user') {
      ui = i;
      break;
    }
  }
  const userText = ui >= 0 ? String(msgs[ui].content || '') : '';
  const toolMsgs = msgs.slice(ui + 1).filter((m) => m.role === 'tool');
  return { userText, toolMsgs, hasTools: Array.isArray(body.tools) && body.tools.length > 0 };
}

function decide(body) {
  const msgs = body.messages || [];
  const sysText = String((msgs.find((m) => m.role === 'system') || {}).content || '');
  // 记忆提取请求（与对话请求区分开）
  if (/记忆提取器/.test(sysText)) {
    const conv = String((msgs.find((m) => m.role === 'user') || {}).content || '');
    if (/页面标题/.test(conv)) return { content: '用户正在分析 Chord 测试页的页面结构' };
    return { content: 'NONE' };
  }
  // 主动建议生成器（每轮回答收尾后的轻量调用）
  if (/主动建议生成器/.test(sysText)) {
    return { content: '要我顺手扫一眼控制台有没有报错吗？\n需要的话我可以把页面重点整理成清单' };
  }
  // 子 Agent 分支
  if (/派生出的「子 Agent」/.test(sysText)) {
    // 末尾可能跟着「发送前最后确认」后置指令（system），判断对话位置时跳过 system 消息
    const last = [...msgs].reverse().find((m) => m.role !== 'system') || {};
    const q = String(([...msgs].reverse().find((m) => m.role === 'user') || {}).content || '');
    if (/^无关：.*失败重试/.test(q)) {
      if (!failedBranchOnce) {
        failedBranchOnce = true;
        return { failStatus: 500, content: '模拟分支模型暂时失败' };
      }
      return { content: '独立子 Agent 重试后回复：' + q.replace(/^无关：/, '') + ' → 只重跑这一条，已经完成。' };
    }
    // 与主线无关的追问：独立子 Agent 直接完成自己的回答，不写共享文件，也不交给主线代答。
    if (/^无关：/.test(q)) return { content: '独立子 Agent 回复：' + q.replace(/^无关：/, '') + ' → 只处理这条追问，已经直接完成。' };
    if (last.role === 'tool') return { content: '子 Agent 结论：页面标题是「Chord 测试页」，页面结构正常，相关要点已写入共享文件。' };
    return {
      tool_calls: [
        {
          id: 'call_' + ++mockSeq,
          type: 'function',
          function: { name: 'shared_file', arguments: JSON.stringify({ action: 'append', section: '子 Agent 笔记', content: '已核对：' + q.slice(0, 30) + '；页面标题为 Chord 测试页' }) },
        },
      ],
    };
  }
  // 主 Agent 审查合并
  if (/审查与合并/.test(sysText)) {
    const hasNote = /子 Agent 笔记/.test(sysText);
    return { content: '已审查并合并：' + (hasNote ? '共享文件已核对（子 Agent 笔记在案），' : '') + '页面标题是「Chord 测试页」，结构正常。' };
  }
  const { userText, toolMsgs, hasTools } = lastTurn(body);
  const lastToolFull = toolMsgs.length ? String(toolMsgs[toolMsgs.length - 1].content || '') : '';
  // 工具结果末尾会附带【工具探针】回执；解析工具 JSON 时剥掉它，探针断言用 lastToolFull
  const lastTool = lastToolFull.replace(/\n\n【工具探针】\{[\s\S]*$/, '');
  if (/加载技能测试/.test(userText)) {
    if (toolMsgs.length) {
      if (/【网页技能 web-js-reverse】/.test(lastToolFull) && /【工具探针】/.test(lastToolFull)) return { content: '已加载技能 web-js-reverse，并收到工具探针回执。' };
      return { content: '技能加载失败：' + lastTool.slice(0, 120) };
    }
    return {
      tool_calls: [{ id: 'call_' + ++mockSeq, type: 'function', function: { name: 'skill_load', arguments: JSON.stringify({ id: 'web-js-reverse' }) } }],
    };
  }
  if (toolMsgs.length) {
    if (/执行脚本读取标题/.test(userText)) {
      if (/Chord 测试页/.test(lastTool)) return { content: '脚本返回页面标题：Chord 测试页' };
      return { content: '脚本执行失败：' + lastTool.slice(0, 120) };
    }
    if (/请求测试接口/.test(userText)) {
      if (/mock-api/.test(lastTool)) return { content: '接口返回成功（mock-api · pong）：' + lastTool.slice(0, 120) };
      return { content: '接口请求失败：' + lastTool.slice(0, 120) };
    }
    if (/导航测试/.test(userText)) {
      if (/navigated/.test(lastTool)) return { content: '已导航成功，最终地址含 test?nav=1' };
      return { content: '导航失败：' + lastTool.slice(0, 120) };
    }
    if (/重复调用/.test(userText)) {
      // 有工具时继续死循环请求同一工具；被引擎关闭工具（强制收尾）时返回最终答复
      if (!hasTools) return { content: '已根据已有结果整理最终回答（重复调用已拦截）。' };
      return { tool_calls: [{ id: 'call_' + ++mockSeq, type: 'function', function: { name: 'current_tab', arguments: '{}' } }] };
    }
    let parsed = null;
    try {
      parsed = JSON.parse(lastTool);
    } catch {
      /* not JSON */
    }
    if (/输入|搜索框/.test(userText)) {
      if (parsed && parsed.ok && parsed.filled) return { content: `已在搜索框输入「${parsed.filled.value}」。` };
      return { content: '输入没有成功：' + lastTool.slice(0, 120) };
    }
    if (/点击|更多信息/.test(userText)) {
      if (parsed && parsed.ok && parsed.clicked) return { content: `已点击「${parsed.clicked.text || '元素'}」按钮，操作成功。` };
      return { content: '点击没有成功：' + lastTool.slice(0, 120) };
    }
    if (/url|网址/i.test(userText)) {
      if (parsed && parsed.url) return { content: `当前打开的是 **${parsed.title || '（无标题）'}**：\n\n${parsed.url}` };
      return { content: '工具没有返回标签页信息：' + lastTool.slice(0, 120) };
    }
    if (/标题|按钮|页面/.test(userText)) {
      const page = parsed && parsed.page;
      if (page) {
        const items = (page.interactive || []).map((x) => x.text).filter(Boolean).slice(0, 5).join('、');
        return { content: `当前页面标题是「${page.title}」，有元素：${items || '（无）'}` };
      }
      return { content: '读取页面失败：' + lastTool.slice(0, 120) };
    }
    return { content: '工具返回：' + lastTool.slice(0, 200) };
  }
  if (!hasTools) return { content: '（未启用工具的纯文本回答）' + userText.slice(0, 60) };
  if (/重复调用/.test(userText)) {
    // 故意每轮都请求同一个工具同一参数：验证引擎拦截重复调用并强制收尾，而不是报“工具调用轮次过多”失败
    return { tool_calls: [{ id: 'call_' + ++mockSeq, type: 'function', function: { name: 'current_tab', arguments: '{}' } }] };
  }
  if (/执行脚本读取标题/.test(userText)) {
    return { tool_calls: [{ id: 'call_' + ++mockSeq, type: 'function', function: { name: 'run_script', arguments: JSON.stringify({ code: 'document.title' }) } }] };
  }
  if (/请求测试接口/.test(userText)) {
    return { tool_calls: [{ id: 'call_' + ++mockSeq, type: 'function', function: { name: 'http_request', arguments: JSON.stringify({ url: MOCK_URL + '/api/ping', method: 'GET' }) } }] };
  }
  if (/导航测试/.test(userText)) {
    return { tool_calls: [{ id: 'call_' + ++mockSeq, type: 'function', function: { name: 'navigate', arguments: JSON.stringify({ url: MOCK_URL + '/test?nav=1' }) } }] };
  }
  if (/markdown|渲染测试/i.test(userText)) {
    return {
      content: [
        '### 渲染测试',
        '',
        '这是一段 **加粗文本** 和 `行内代码`，还有 ~~删除线~~ 以及 [链接](https://example.com)。',
        '',
        '- 列表项一',
        '- 列表项二',
        '  - 嵌套项',
        '',
        '| 名称 | 状态 |',
        '| --- | --- |',
        '| Markdown | 正常 |',
        '| 表格 | 正常 |',
        '',
        '```js',
        "const hello = 'world';",
        '```',
        '',
        '> 引用：左对齐纯文本渲染',
      ].join('\n'),
    };
  }
  if (/生成脚本文件测试/.test(userText)) {
    return {
      content: [
        '已经写好，点下面的文件即可下载：',
        '',
        '```javascript',
        '// ==UserScript==',
        '// @name 阿飞猫 · 去APP限制',
        '// @namespace chord.ncat',
        '// ==/UserScript==',
        '(function () { console.log("ok"); })();',
        '```',
      ].join('\n'),
    };
  }
  if (/url|网址/i.test(userText)) {
    return { tool_calls: [{ id: 'call_' + ++mockSeq, type: 'function', function: { name: 'current_tab', arguments: '{}' } }] };
  }
  if (/输入|搜索框/.test(userText)) {
    return { tool_calls: [{ id: 'call_' + ++mockSeq, type: 'function', function: { name: 'type_text', arguments: JSON.stringify({ selector: '#q', text: 'Hola' }) } }] };
  }
  if (/点击|更多信息/.test(userText)) {
    return { tool_calls: [{ id: 'call_' + ++mockSeq, type: 'function', function: { name: 'click_element', arguments: JSON.stringify({ text: '更多信息' }) } }] };
  }
  if (/标题|按钮|页面/.test(userText)) {
    return { tool_calls: [{ id: 'call_' + ++mockSeq, type: 'function', function: { name: 'read_page', arguments: '{}' } }] };
  }
  return { content: '你好，我是测试模型（Mock）。你说的是：' + userText.slice(0, 80) };
}

function startMockServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && u.pathname === '/test') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Chord 测试页</title></head>
<body style="font-family:sans-serif;padding:24px">
<h1>Chord 测试页</h1>
<p>这是一个用于端到端自检的本地页面。</p>
<button id="more" onclick="window.__clicked=(window.__clicked||0)+1;document.getElementById('out').textContent='已点击 '+window.__clicked">更多信息</button>
<input id="q" placeholder="搜索测试">
<div id="out"></div>
</body></html>`);
        return;
      }
      if (req.method === 'GET' && u.pathname === '/api/ping') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ ok: true, pong: true, from: 'mock-api' }));
        return;
      }
      if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          let json = {};
          try {
            json = JSON.parse(body);
          } catch {
            /* ignore */
          }
          const decision = decide(json);
          if (decision.failStatus) {
            res.writeHead(decision.failStatus, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: decision.content || 'mock failure' } }));
            return;
          }
          const lt = lastTurn(json);
          const mArr = Array.isArray(json.messages) ? json.messages : [];
          const systems = mArr.filter((m) => m.role === 'system').map((m) => String(m.content || ''));
          const assistants = mArr.filter((m) => m.role === 'assistant');
          mockSeen.push({
            user: lt.userText.slice(0, 80),
            tools: lt.toolMsgs.length,
            hasTools: lt.hasTools,
            hasCard: /【角色卡】/.test(systems[0] || ''),
            hasPost: systems.some((s) => /发送前最后确认/.test(s)),
            hasGreeting: assistants.some((a) => /嗨，我是 Chord|叮，Chord 在线|又见面啦/.test(String(a.content || ''))),
            fewShot: assistants.filter((a) => /我扫了一遍|嗨～我一直在|先别急，我去看下/.test(String(a.content || ''))).length,
            hasCatalog: /【内嵌网页技能/.test(systems[0] || ''),
            hasSkillTool: Array.isArray(json.tools) && json.tools.some((t) => t && t.function && t.function.name === 'skill_load'),
            hasProbe: mArr.some((m) => m && m.role === 'tool' && /【工具探针】/.test(String(m.content || ''))),
          });
          const message = decision.tool_calls
            ? { role: 'assistant', content: '', tool_calls: decision.tool_calls }
            : { role: 'assistant', content: decision.content };
          // “慢一点”请求：仅对主 Agent 对话调用生效，为运行中局部更新 / 双工并行测试留出观察窗口
          const sysText = String((json.messages || []).find((m) => m.role === 'system')?.content || '');
          const isMain = /角色扮演要求/.test(sysText);
          const slow = isMain && /慢一点/.test(lt.userText);
          // 「特别慢一点」只用于双工场景：给两条追问的子 Agent 留足在主线返回前各自跑完的时间窗。
          const ultraSlow = slow && /特别慢/.test(lt.userText);
          const delay = slow ? (lt.toolMsgs.length ? (ultraSlow ? 5200 : 2400) : 900) : 0;
          const id = 'chatcmpl-mock-' + ++mockSeq;
          const created = Math.floor(Date.now() / 1000);
          // 流式（SSE）：与 OpenAI 兼容接口一致，支持 reasoning_content + 分片 content + tool_calls
          if (json.stream === true) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache',
              Connection: 'keep-alive',
            });
            const send = (delta, finish = null) =>
              res.write(
                'data:' +
                  JSON.stringify({
                    id,
                    object: 'chat.completion.chunk',
                    created,
                    model: json.model || 'mock',
                    choices: [{ index: 0, delta, finish_reason: finish }],
                  }) +
                  '\n\n',
              );
            setTimeout(() => {
              send({ role: 'assistant', reasoning_content: '（思考）先判断用户想要什么，再决定直接回答还是调用浏览器工具。' });
              if (decision.tool_calls) {
                send({
                  tool_calls: decision.tool_calls.map((c, i) => ({
                    index: i,
                    id: c.id,
                    type: 'function',
                    function: { name: c.function.name, arguments: c.function.arguments },
                  })),
                });
                send({}, 'tool_calls');
                res.write('data: [DONE]\n\n');
                res.end();
                return;
              }
              const chunks = String(decision.content || '').match(/[\s\S]{1,14}/g) || [''];
              let ci = 0;
              const tick = () => {
                if (ci >= chunks.length) {
                  send({}, 'stop');
                  res.write('data: [DONE]\n\n');
                  res.end();
                  return;
                }
                send({ content: chunks[ci++] });
                setTimeout(tick, slow ? 80 : 8);
              };
              tick();
            }, delay);
            return;
          }
          const payload = JSON.stringify({
            id,
            object: 'chat.completion',
            created,
            model: json.model || 'mock',
            choices: [{ index: 0, message, finish_reason: decision.tool_calls ? 'tool_calls' : 'stop' }],
          });
          setTimeout(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(payload);
          }, delay);
        });
        return;
      }
      if (req.method === 'GET' && u.pathname === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-agent-1', object: 'model' }, { id: 'mock-agent-2', object: 'model' }] }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    srv.listen(0, '127.0.0.1', () => {
      MOCK_URL = `http://127.0.0.1:${srv.address().port}`;
      resolve(srv);
    });
  });
}

const mockSrv = await startMockServer();
console.log('MOCK', MOCK_URL);

const child = spawn(
  CHROME,
  [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`,
    `--disable-extensions-except=${EXT}`,
    `--load-extension=${EXT}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--window-size=420,900',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let ws = null;
let seq = 0;
const pending = new Map();
const events = [];

async function waitForWsUrl() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      const j = await r.json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch {}
    await sleep(250);
  }
  throw new Error('Chrome DevTools endpoint not ready');
}

function connect(url) {
  return new Promise((resolve, reject) => {
    ws = new WebSocket(url);
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error('ws error')));
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        p.resolve(msg.error ? { error: msg.error } : msg.result);
      } else if (msg.method) {
        events.push(msg);
      }
    });
  });
}

function cdp(method, params = {}, sessionId) {
  return new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, { resolve });
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    ws.send(JSON.stringify(payload));
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        resolve({ error: { message: 'timeout ' + method } });
      }
    }, 20000);
  });
}

let S = null;
let S_PAGE = null;
async function ev(expression, session = S) {
  const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session);
  if (r.exceptionDetails) return { __error: r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || '') };
  return r.result?.value;
}

async function shot(name) {
  const r = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, S);
  if (r.data) {
    writeFileSync(join(SHOTS, name), Buffer.from(r.data, 'base64'));
    console.log('shot:', name);
  } else console.log('shot FAILED:', name, JSON.stringify(r));
}

async function submitGoal(goal) {
  await ev(`(() => {
    const ta = document.getElementById('goalInput');
    ta.value = ${JSON.stringify(goal)};
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('composer').requestSubmit();
  })()`);
}

async function waitFor(expr, tries = 80, gap = 400) {
  for (let i = 0; i < tries; i++) {
    if ((await ev(expr)) === true) return true;
    await sleep(gap);
  }
  return false;
}

const finalTextExpr = `([...document.querySelectorAll('.assistant-answer')].pop()?.textContent || '')`;
const lastAnswerPresent = `!![...document.querySelectorAll('.assistant-answer')].pop()`;

async function main() {
  const wsUrl = await waitForWsUrl();
  await connect(wsUrl);
  const { targetId: panelTarget } = await cdp('Target.createTarget', { url: 'about:blank' });
  const attached = await cdp('Target.attachToTarget', { targetId: panelTarget, flatten: true });
  S = attached.sessionId;
  await cdp('Page.enable', {}, S);
  await cdp('Runtime.enable', {}, S);
  await cdp('Log.enable', {}, S);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 400, height: 840, deviceScaleFactor: 2, mobile: false }, S);
  await cdp('Page.navigate', { url: `chrome-extension://${EXT_ID}/panel/panel.html` }, S);
  await sleep(2200);

  console.log('INIT', JSON.stringify(await ev(`(() => ({
    title: document.title,
    conn: document.getElementById('app')?.dataset.conn,
    connLabel: document.getElementById('connLabel')?.textContent,
    hero: !!document.querySelector('.chat-hero'),
    suggestions: document.querySelectorAll('.suggest').length,
    composer: !!document.getElementById('composer'),
    svgs: document.querySelectorAll('svg').length,
    paths: document.querySelectorAll('path').length
  }))()`)));
  await shot('01-empty.png');

  // 打开本地测试页（新标签页），再把侧边栏标签页切回激活态
  const created = await cdp('Target.createTarget', { url: `${MOCK_URL}/test` });
  const testTarget = created.targetId;
  await sleep(900);
  const att = await cdp('Target.attachToTarget', { targetId: testTarget, flatten: true });
  S_PAGE = att.sessionId;
  await cdp('Page.enable', {}, S_PAGE);
  await cdp('Runtime.enable', {}, S_PAGE);
  await cdp('Target.activateTarget', { targetId: panelTarget });
  await sleep(500);
  console.log('TEST PAGE', JSON.stringify(await ev(`({ title: document.title, url: location.href, clicked: window.__clicked || 0 })`, S_PAGE)));

  // 配置并启用 Mock 模型（走界面「模型」页）
  await ev(`document.querySelector('.tab[data-tab="providers"]')?.click()`);
  await sleep(700);
  await ev(`(() => {
    document.getElementById('pf-name').value = 'Mock 测试模型';
    document.getElementById('pf-kind').value = 'local';
    document.getElementById('pf-url').value = ${JSON.stringify(MOCK_URL + '/v1')};
    document.getElementById('pf-model').value = 'mock-agent-1';
    document.getElementById('provForm').requestSubmit();
  })()`);
  await sleep(900);
  const activated = await ev(`(() => {
    const cards = [...document.querySelectorAll('.prov-card')];
    const card = cards.find((c) => c.querySelector('.prov-name')?.textContent === 'Mock 测试模型');
    if (!card) return 'no-card';
    const btn = card.querySelector('[data-action="prov-activate"]');
    if (btn) { btn.click(); return 'clicked'; }
    return card.classList.contains('is-active') ? 'already' : 'no-btn';
  })()`);
  await sleep(700);
  console.log('PROVIDER', JSON.stringify({ activated, pill: await ev(`document.getElementById('modelPillLabel')?.textContent`), cards: await ev(`document.querySelectorAll('.prov-card').length`) }));

  // 回到会话页
  await ev(`document.querySelector('.tab[data-tab="console"]')?.click()`);
  await sleep(600);

  // 场景一：问当前 URL → 模型调用 current_tab → 真实回答
  await submitGoal('当前打开的是什么url');
  const urlOk = await waitFor(`(() => { const f = [...document.querySelectorAll('.assistant-answer')].pop(); return !!f && /127\\.0\\.0\\.1/.test(f.textContent) && /Chord/.test(f.textContent); })()`);
  console.log('SCENARIO-1 URL ANSWER', urlOk, JSON.stringify(await ev(`({
    state: document.querySelector('.assistant-head .state-pill')?.textContent,
    answer: ${finalTextExpr}.slice(0, 200),
    steps: [...document.querySelectorAll('.step .step-title')].map((x) => x.textContent),
    kinds: [...document.querySelectorAll('.act-row .tl-kind')].map((x) => x.textContent),
    userMsgs: document.querySelectorAll('.msg.user').length
  })`)));
  await sleep(800);
  const proactiveInfo = await ev(`({ chips: [...document.querySelectorAll('.proactive-chip')].map((x) => x.textContent), head: document.querySelector('.proactive-head')?.textContent || '' })`);
  console.log('PROACTIVE IDEAS', JSON.stringify(proactiveInfo));
  await shot('02-url-answer.png');

  // 场景二：同一会话里继续追问（自由上下文）
  await submitGoal('再看看页面标题和主要按钮');
  const pageOk = await waitFor(`(() => { const f = [...document.querySelectorAll('.assistant-answer')].pop(); return document.querySelectorAll('.msg.user').length === 2 && /更多信息/.test(f?.textContent || '') && /Chord 测试页/.test(f?.textContent || ''); })()`);
  console.log('SCENARIO-2 FOLLOWUP', pageOk, JSON.stringify(await ev(`({
    state: document.querySelector('.assistant-head .state-pill')?.textContent,
    userMsgs: document.querySelectorAll('.msg.user').length,
    historyBubbles: [...document.querySelectorAll('.msg.assistant .assistant-answer')].map((b) => b.textContent.slice(0, 80)),
    answer: ${finalTextExpr}.slice(0, 200),
    kinds: [...document.querySelectorAll('.act-row .tl-kind')].map((x) => x.textContent),
    lastActs: [...document.querySelectorAll('.act-row .act-text')].slice(-6).map((x) => x.textContent.replace(/\\s+/g, ' ').slice(0, 220))
  })`)));
  await shot('03-followup.png');

  // 场景二之二：渐进式披露技能 + 工具探针 Hook（skill_load 按需加载内嵌网页技能；每次工具结果带【工具探针】）
  await submitGoal('加载技能测试');
  const skillOk = await waitFor(`(() => { const f = [...document.querySelectorAll('.assistant-answer')].pop(); return !!f && /已加载技能 web-js-reverse/.test(f.textContent) && /工具探针回执/.test(f.textContent); })()`);
  const skillUi = await ev(`({ answer: ([...document.querySelectorAll('.assistant-answer')].pop()?.textContent || '').slice(0, 120), probeKinds: [...document.querySelectorAll('.act-row .tl-kind')].map((x) => x.textContent).filter((t) => /探针/.test(t)).slice(-6), probeCount: [...document.querySelectorAll('.act-row .tl-kind')].filter((x) => /探针/.test(x.textContent)).length })`);
  console.log('SCENARIO-2B SKILL+PROBE', JSON.stringify({ skillOk, skillUi }));
  await shot('03b-skill-probe.png');

  // 场景三：点击（已长期授权，自动执行，无审批弹窗）→ 页面真实被点击
  await submitGoal('帮我点击页面上的 更多信息 按钮');
  const clickedOk = await waitFor(`(() => { const f = [...document.querySelectorAll('.assistant-answer')].pop(); return !!f && /已点击/.test(f.textContent); })()`);
  await sleep(400);
  console.log('SCENARIO-3 AUTO CLICK', clickedOk, JSON.stringify(await ev(`({ answer: ${finalTextExpr}.slice(0, 160), state: document.querySelector('.assistant-head .state-pill')?.textContent, approvalCards: document.querySelectorAll('.approval-card').length })`)), 'page:', JSON.stringify(await ev(`({ clicked: window.__clicked || 0, out: document.getElementById('out')?.textContent })`, S_PAGE)));
  await shot('04-clicked.png');

  // 场景四：输入文字（同样自动执行，无审批）
  await submitGoal('在搜索框里输入 Hola');
  const typedOk = await waitFor(`(() => { const f = [...document.querySelectorAll('.assistant-answer')].pop(); return !!f && /已.*输入/.test(f.textContent); })()`);
  await sleep(300);
  console.log('SCENARIO-4 AUTO TYPE', typedOk, JSON.stringify(await ev(`({ answer: ${finalTextExpr}.slice(0, 160), approvalCards: document.querySelectorAll('.approval-card').length })`)), 'page:', JSON.stringify(await ev(`({ q: document.getElementById('q')?.value || '' })`, S_PAGE)));
  await shot('05-typed.png');

  // 场景四之二：工具权限修复 —— run_script 通过 CDP 求值不被 CSP 拦；http_request 后台跨域；navigate 等待落地并返回真实地址
  await submitGoal('执行脚本读取标题');
  const scriptOk = await waitFor(`(() => { const f = [...document.querySelectorAll('.assistant-answer')].pop(); return !!f && /脚本返回页面标题：Chord 测试页/.test(f.textContent) && document.querySelector('.assistant-head .state-pill')?.textContent === '已完成'; })()`);
  const scriptInfo = await ev(`({ answer: ([...document.querySelectorAll('.assistant-answer')].pop()?.textContent || '').slice(0, 80), err: (() => { const e = [...document.querySelectorAll('.assistant-error')].pop(); return e ? e.textContent.slice(0, 120) : ''; })() })`);
  await shot('06a-run-script-cdp.png');
  await submitGoal('请求测试接口');
  const httpOk = await waitFor(`(() => { const f = [...document.querySelectorAll('.assistant-answer')].pop(); return !!f && /mock-api/.test(f.textContent); })()`);
  const httpInfo = await ev(`({ answer: ([...document.querySelectorAll('.assistant-answer')].pop()?.textContent || '').slice(0, 140) })`);
  await submitGoal('导航测试');
  const navOk = await waitFor(`(() => { const f = [...document.querySelectorAll('.assistant-answer')].pop(); return !!f && /已导航成功/.test(f.textContent); })()`);
  await sleep(500);
  const navPage = await ev(`({ href: location.href, title: document.title })`, S_PAGE);
  // 反反调试核心自检：吞弹窗 + 中和 DisableDevtool 全局 + 抹平计时跳变 + 清洗 console 探测 + 外层窗口尺寸伪造
  const stealthCheck = await ev(`(() => {
    const s = window.__chord_harness_v1__;
    if (!s) return { installed: false };
    const before = s.suppressed || 0;
    try { window.alert('devtool opened! type=6'); } catch (e) {}
    const alertOk = (s.suppressed || 0) > before;
    let ddBlocked = false;
    try {
      const bg = s.blockedGlobals || 0;
      window.DisableDevtool = function () { window.__ddRan = true; };
      window.DisableDevtool({ ondevtools() { window.__ddRan = true; } });
      ddBlocked = !window.__ddRan && (s.blockedGlobals || 0) > bg;
    } catch (e) {}
    let clockMs = 999;
    try {
      const t0 = performance.now();
      const start = Date.now();
      while (Date.now() - start < 300) {}
      clockMs = performance.now() - t0;
    } catch (e) {}
    let getterHit = false;
    let reHit = false;
    try {
      const o = {};
      Object.defineProperty(o, 'id', { get() { getterHit = true; return 'x'; }, enumerable: true });
      console.log(o);
      const re = /./;
      re.toString = function () { reHit = true; return ''; };
      console.log('%c', re);
    } catch (e) {}
    const sizeOk = window.outerWidth === window.innerWidth && window.outerHeight === window.innerHeight;
    return { installed: true, early: !!s.early, suppressed: alertOk, total: s.suppressed || 0, ddBlocked, blockedGlobals: s.blockedGlobals || 0, clockMs: Math.round(clockMs), clockOk: clockMs < 100, getterOk: !getterHit, reOk: !reHit, sizeOk, sanitized: s.consoleSanitized || 0 };
  })()`, S_PAGE);
  console.log('SCENARIO-4B TOOL-PERMS', JSON.stringify({ scriptOk, scriptInfo, httpOk, httpInfo, navOk, navPage, stealthCheck }));
  await shot('06b-tools-nav.png');

  // 报告
  await ev(`document.querySelector('.report-btn')?.click()`);
  const reportOk = await waitFor(`!!document.getElementById('reportFrame')`);
  await sleep(900);
  console.log('REPORT', reportOk, JSON.stringify(await ev(`(() => { const f = document.getElementById('reportFrame'); if (!f) return null; const r = f.getBoundingClientRect(); return { rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)], bodyH: f.contentDocument?.body?.scrollHeight, text: (f.contentDocument?.body?.innerText || '').slice(0, 120) }; })()`)));
  await shot('07-report.png');
  await ev(`document.querySelector('.modal-tab[data-tab="json"]')?.click()`);
  await sleep(350);
  await shot('07b-report-json.png');
  await ev(`document.querySelector('[data-action="close-modal"]')?.click()`);
  await sleep(300);

  // 新会话 + 会话抽屉
  await ev(`document.querySelector('.session-new')?.click()`);
  await sleep(1600);
  console.log('NEW CHAT', JSON.stringify(await ev(`({ hero: !!document.querySelector('.chat-hero'), title: document.getElementById('sessionTitle')?.textContent, greeting: document.querySelector('.hero-title')?.textContent, sub: document.querySelector('.hero-sub')?.textContent?.slice(0, 90), memory: document.querySelector('.hero-memory')?.textContent?.slice(0, 80), suggestions: [...document.querySelectorAll('.suggest b')].map((x) => x.textContent) })`)));
  await shot('08-new-chat.png');
  await ev(`document.querySelector('[data-action="open-sessions"]')?.click()`);
  await sleep(650);
  console.log('DRAWER', JSON.stringify(await ev(`({ open: !!document.querySelector('.drawer'), items: document.querySelectorAll('.sess-item').length, stats: document.querySelectorAll('.drawer-stats .stat').length })`)));
  await shot('09-sessions-drawer.png');
  // 点回刚才的会话
  await ev(`document.querySelector('.sess-item')?.click()`);
  await sleep(700);
  console.log('REOPEN', JSON.stringify(await ev(`({ title: document.getElementById('sessionTitle')?.textContent?.slice(0, 30), answer: ${finalTextExpr}.slice(0, 60), msgs: document.querySelectorAll('.msg').length })`)));

  // 运行图
  await ev(`document.querySelector('.tab[data-tab="map"]')?.click()`);
  await sleep(900);
  console.log('MAP', JSON.stringify(await ev(`({ nodes: document.querySelectorAll('.hmap-node').length, edges: document.querySelectorAll('.hmap-edge').length, packets: document.querySelectorAll('.hmap-packet').length, lit: [...document.querySelectorAll('.hmap-node.is-lit')].map((n) => n.dataset.id), info: document.querySelector('.mi-title')?.textContent })`)));
  await shot('10-map.png');

  // 模型：连通测试（真实打到 Mock 的 /v1/chat/completions）
  await ev(`document.querySelector('.tab[data-tab="providers"]')?.click()`);
  await sleep(800);
  const tested = await ev(`(() => {
    const cards = [...document.querySelectorAll('.prov-card')];
    const card = cards.find((c) => c.querySelector('.prov-name')?.textContent === 'Mock 测试模型');
    const btn = card?.querySelector('[data-action="prov-test"]');
    if (btn) { btn.click(); return true; }
    return false;
  })()`);
  await sleep(1600);
  console.log('PROVIDER TEST', JSON.stringify({ tested, result: await ev(`(() => { const cards = [...document.querySelectorAll('.prov-card')]; const card = cards.find((c) => c.querySelector('.prov-name')?.textContent === 'Mock 测试模型'); return card?.querySelector('.test-result')?.textContent?.replace(/\\s+/g, ' ').trim().slice(0, 120); })()`) }));
  await shot('11-providers.png');

  // 系统
  await ev(`document.querySelector('.tab[data-tab="system"]')?.click()`);
  await sleep(800);
  console.log('SYSTEM', JSON.stringify(await ev(`({ banner: document.querySelector('.cb-title')?.textContent, rows: document.querySelectorAll('.sys-row').length, caps: document.querySelectorAll('.cap').length, toggles: document.querySelectorAll('.switch').length })`)));
  await shot('12-system.png');

  // 场景五：没有可用模型（OpenAI 兼容但未配置 API Key）时，问 URL 也能如实回答
  await ev(`document.querySelector('.tab[data-tab="providers"]')?.click()`);
  await sleep(700);
  const switched = await ev(`(() => {
    const card = [...document.querySelectorAll('.prov-card')].find((c) => /远程/.test(c.querySelector('.prov-name')?.textContent || ''));
    const btn = card?.querySelector('[data-action="prov-activate"]');
    if (btn) { btn.click(); return true; }
    return false;
  })()`);
  await sleep(600);
  await ev(`document.querySelector('.tab[data-tab="console"]')?.click()`);
  await sleep(600);
  await ev(`document.querySelector('.session-new')?.click()`);
  await sleep(600);
  await submitGoal('当前打开的是什么url');
  const localOk = await waitFor(`(() => { const f = [...document.querySelectorAll('.assistant-answer')].pop(); return !!f && /127\\.0\\.0\\.1/.test(f.textContent) && /API Key/.test(f.textContent); })()`);
  console.log('SCENARIO-5 LOCAL FALLBACK', JSON.stringify({ switched, localOk, answer: (await ev(finalTextExpr)).replace(/\s+/g, ' ').slice(0, 220) }));
  await shot('13-no-model-fallback.png');

  // 场景六：自动获取模型（GET {Base URL}/models → 下拉选择 → 自动填入模型 ID → 保存）
  await ev(`document.querySelector('.tab[data-tab="providers"]')?.click()`);
  await sleep(700);
  await ev(`(() => {
    document.getElementById('pf-name').value = '自动获取测试';
    document.getElementById('pf-kind').value = 'local';
    document.getElementById('pf-url').value = ${JSON.stringify(MOCK_URL + '/v1')};
    document.getElementById('pf-model').value = '不存在的模型名';
    document.getElementById('pf-fetch').click();
  })()`);
  const fetched = await waitFor(`(() => { const p = document.getElementById('pf-model-pick'); return !!p && !p.hidden && p.options.length >= 2; })()`);
  console.log('SCENARIO-6 FETCH MODELS', JSON.stringify({
    fetched,
    options: await ev(`[...document.getElementById('pf-model-pick').options].map((o) => o.value)`),
    modelInput: await ev(`document.getElementById('pf-model').value`),
  }));
  await ev(`(() => {
    const p = document.getElementById('pf-model-pick');
    p.value = 'mock-agent-2';
    p.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const picked = await ev(`document.getElementById('pf-model').value`);
  await ev(`document.getElementById('provForm').requestSubmit()`);
  await sleep(900);
  console.log('SCENARIO-6 SAVED', JSON.stringify({ picked, saved: await ev(`[...document.querySelectorAll('.prov-card .prov-name')].map((x) => x.textContent)`) }));
  await ev(`document.getElementById('provFormCard')?.scrollIntoView({ block: 'start' })`);
  await sleep(400);
  await shot('14-fetch-models.png');
  // 清理：删除这个测试 provider
  await ev(`(() => {
    const card = [...document.querySelectorAll('.prov-card')].find((c) => c.querySelector('.prov-name')?.textContent === '自动获取测试');
    card?.querySelector('[data-action="prov-remove"]')?.click();
  })()`);
  await sleep(500);
  await ev(`document.querySelector('[data-action="confirm-ok"]')?.click()`);
  await sleep(700);
  console.log('SCENARIO-6 CLEANUP', JSON.stringify(await ev(`[...document.querySelectorAll('.prov-card .prov-name')].map((x) => x.textContent)`)));

  // 场景七：运行中局部更新不重建 DOM（不闪屏）、全自动无审批
  await ev(`(() => {
    const card = [...document.querySelectorAll('.prov-card')].find((c) => c.querySelector('.prov-name')?.textContent === 'Mock 测试模型');
    card?.querySelector('[data-action="prov-activate"]')?.click();
  })()`);
  await sleep(600);
  await ev(`document.querySelector('.tab[data-tab="console"]')?.click()`);
  await sleep(500);
  await ev(`document.querySelector('.session-new')?.click()`);
  await sleep(500);
  await submitGoal('慢一点，看看我现在打开页面的标题');
  const liveOn = await waitFor(`!!document.querySelector('.turn-live') && document.querySelector('.state-pill')?.textContent === '执行中'`, 80, 100);
  await ev(`window.__tagged = document.querySelector('.chat-thread')`);
  await ev(`window.__fold = document.querySelector('.think-fold'); window.__turns = document.querySelector('[data-live="turns"]');`);
  // 等到工具调用事件出现（期间已发生多次进度/步骤更新）后立刻检查：DOM 未被整体重建
  const patched = await waitFor(`(() => { const k = [...document.querySelectorAll('.act-row .tl-kind')].map((x) => x.textContent); return k.includes('工具') && document.querySelector('.state-pill')?.textContent === '执行中'; })()`, 120, 80);
  const stable = await ev(`({ same: window.__tagged === document.querySelector('.chat-thread'), foldSame: window.__fold === document.querySelector('.think-fold'), turnsSame: window.__turns === document.querySelector('[data-live="turns"]'), stillActive: !!document.querySelector('.turn-live'), pill: document.querySelector('.state-pill')?.textContent, approvals: document.querySelectorAll('.approval-card').length })`);
  await ev(`window.__tagged = null; window.__fold = null; window.__turns = null;`);
  // 流式输出：回答还在生成（状态=执行中）时，界面已经边生成边显示文字
  const streamedLive = await waitFor(`(() => { const a = document.querySelector('[data-live="stream-wrap"]:not([hidden]) [data-live="main-answer"]'); return !!a && a.textContent.trim().length > 4 && document.querySelector('.assistant-head .state-pill')?.textContent === '执行中'; })()`, 80, 35);
  const slowDone = await waitFor(`(() => { const f = [...document.querySelectorAll('.assistant-answer')].pop(); return !!f && /Chord 测试页/.test(f.textContent); })()`);
  console.log('SCENARIO-7 NO-FLICKER', JSON.stringify({ liveOn, patched, stable, streamedLive, slowDone }));
  await shot('15-active-stable.png');

  // 场景七之二：空闲后继续追问时，「思考过程」折叠必须出现在该追问气泡正下方
  await waitFor(`document.querySelector('.assistant-head .state-pill')?.textContent === '已完成'`, 140, 120);
  await submitGoal('慢一点，再看看页面标题和主要按钮');
  const followLive = await waitFor(`!!document.querySelector('.main-live .think-fold .fold-head')`, 80, 60);
  const followClicked = await ev(`(() => { const f = document.querySelector('.main-live .think-fold'); f?.querySelector('.fold-head')?.click(); return !!f; })()`);
  await ev(`window.__ml = document.querySelector('.main-live'); window.__mlFold = document.querySelector('.main-live .think-fold');`);
  await sleep(320);
  const followFold = await ev(`(() => { const f = document.querySelector('.main-live .think-fold'); return { open: !!f && !f.classList.contains('is-collapsed'), chain: (f?.querySelector('.think-reason-text')?.textContent || '').replace(/\\s+/g, ' ').slice(0, 40), events: f?.querySelectorAll('.act-row').length || 0, noSteps: !!f && !f.querySelector('.think-steps-wrap') && !/每一步/.test(f.textContent || ''), glyph: !!f?.querySelector('.think-glyph .tg-draw'), nodeStable: window.__ml === document.querySelector('.main-live') && window.__mlFold === document.querySelector('.main-live .think-fold'), orderOk: (() => { const region = document.querySelector('[data-live="turns"]'); const kids = [...(region?.children || [])]; const u = kids.map((k) => k.classList.contains('msg') && k.classList.contains('user')).lastIndexOf(true); return u >= 0 && kids[u + 1]?.classList.contains('main-live'); })() }; })()`);
  await ev(`window.__ml = null; window.__mlFold = null;`);
  await shot('24-followup-fold.png');
  await waitFor(`(() => { const f = [...document.querySelectorAll('.assistant-answer')].pop(); return !!f && /Chord 测试页/.test(f.textContent) && document.querySelector('.assistant-head .state-pill')?.textContent === '已完成'; })()`, 120, 120);
  console.log('SCENARIO-7B FOLLOWUP-FOLD', JSON.stringify({ followLive, followClicked, followFold }));

  // 场景八：Markdown 富文本渲染（标题/列表/表格/代码块/引用/链接）
  await ev(`document.querySelector('.session-new')?.click()`);
  await sleep(500);
  await submitGoal('markdown 渲染测试');
  const mdOk = await waitFor(`(() => { const a = [...document.querySelectorAll('.assistant-answer')].pop(); return !!a && !!a.querySelector('.md-table') && !!a.querySelector('.md-codeblock'); })()`);
  const mdInfo = await ev(`(() => { const a = [...document.querySelectorAll('.assistant-answer')].pop(); return { h3: !!a?.querySelector('h3'), list: a?.querySelectorAll('.md-list li').length || 0, table: !!a?.querySelector('.md-table'), code: !!a?.querySelector('.md-pre code'), copyBtn: !!a?.querySelector('.md-copy'), strong: !!a?.querySelector('strong'), em: !!a?.querySelector('del'), link: !!a?.querySelector('a[target="_blank"]'), quote: !!a?.querySelector('.md-quote') }; })()`);
  console.log('SCENARIO-8 MARKDOWN', JSON.stringify({ mdOk, ...mdInfo }));
  await shot('16-markdown.png');

  // 场景八之二：回答里的代码块自动落成可下载文件（UserScript 按 @name 命名，文件卡片/代码块下载按钮点击即下载）
  await ev(`document.querySelector('.session-new')?.click()`);
  await sleep(500);
  await submitGoal('生成脚本文件测试');
  const dlOk = await waitFor(`(() => { const a = [...document.querySelectorAll('.assistant-answer')].pop(); return !!a && !!a.querySelector('.md-download') && document.querySelectorAll('.answer-file').length >= 1; })()`);
  const dlInfo = await ev(`(() => { const cards = [...document.querySelectorAll('.answer-file')]; const card = cards[cards.length - 1]; let captured = ''; const orig = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { captured = this.download || ''; }; card?.click(); HTMLAnchorElement.prototype.click = orig; return { cardName: card?.querySelector('.af-name')?.textContent || '', captured, codeFile: [...document.querySelectorAll('.md-codeblock')].pop()?.dataset.file || '', cards: cards.length }; })()`);
  const fileOk = !!(dlOk && /阿飞猫.*去APP限制\.user\.js$/.test(dlInfo.cardName || '') && dlInfo.captured === dlInfo.cardName);
  console.log('SCENARIO-8B DOWNLOAD-FILE', JSON.stringify({ dlOk, fileOk, dlInfo }));
  await shot('16b-file-download.png');

  // 场景九：真双工 —— 主线执行中连续追问（相关 + 无关）各自立刻派生独立子 Agent，并在主线返回前分别完成自己的回答
  await ev(`document.querySelector('.session-new')?.click()`);
  await sleep(500);
  await submitGoal('特别慢一点，看看我现在打开页面的标题');
  const mainRunning = await waitFor(`!!document.querySelector('.turn-live') && document.querySelector('.state-pill')?.textContent === '执行中'`, 80, 100);
  await submitGoal('相关：顺便帮我确认页面结构是否正常');
  const relatedBranchOk = await waitFor(`(() => { const c = document.querySelector('.reply-branch[data-related="1"]'); return !!c && /已完成/.test(c.querySelector('.state-pill')?.textContent || '') && /已审查并合并/.test(c.querySelector('.assistant-answer')?.textContent || ''); })()`, 140, 150);
  // 主线仍在跑时再追问一条完全无关的问题：它必须拥有自己的子 Agent，而不是排队等主线。
  await submitGoal('无关：随便给我讲个笑话');
  const unrelatedBranchOk = await waitFor(`(() => { const c = document.querySelector('.reply-branch[data-related="0"]'); const a = c?.querySelector('.assistant-answer')?.textContent || ''; return !!c && /已完成/.test(c.querySelector('.state-pill')?.textContent || '') && /独立子 Agent 回复：随便给我讲个笑话/.test(a); })()`, 100, 120);
  const concurrentState = await ev(`({ mainPill: document.querySelector('.main-live .state-pill')?.textContent, mainStillLive: !!document.querySelector('.main-live'), mainAnswerWhileBranchesRun: document.querySelector('.final-turn .assistant-answer')?.textContent || '', relatedState: document.querySelector('.reply-branch[data-related="1"] .state-pill')?.textContent, unrelatedState: document.querySelector('.reply-branch[data-related="0"] .state-pill')?.textContent, replyCount: document.querySelectorAll('.reply-branch').length, branchCardCount: document.querySelectorAll('.branch-card').length, queueNotes: document.querySelectorAll('.queue-note').length, mergeText: document.querySelector('.reply-branch[data-related="1"] .assistant-answer')?.textContent?.replace(/\s+/g, ' ').slice(0, 120) })`);
  await shot('17-duplex-related.png');
  await shot('18-duplex-unrelated.png');
  // 无关追问已经完成，此时主线仍应是「执行中」；然后等主线返回自己的标题回答，整个任务才统一收尾。
  await waitFor(`(() => { const p = document.querySelector('.assistant-head .state-pill')?.textContent || ''; return p === '已完成' && /Chord 测试页/.test(document.querySelector('.final-turn .assistant-answer')?.textContent || ''); })()`, 160, 200);
  const mainDone = await ev(`(() => { const p = document.querySelector('.assistant-head .state-pill')?.textContent || ''; return p === '已完成' && /Chord 测试页/.test(document.querySelector('.final-turn .assistant-answer')?.textContent || '') && !document.querySelector('.turn-live'); })()`);
  const unrelatedOwn = await ev(`(() => { const users = [...document.querySelectorAll('.turns-region .msg.user')]; const u = users.find((x) => /无关：随便/.test(x.querySelector('.user-bubble')?.textContent || '')); if (!u) return false; const next = u.nextElementSibling; return !!next && next.classList.contains('reply-branch') && next.dataset.related === '0' && /独立子 Agent 回复：随便给我讲个笑话/.test(next.querySelector('.assistant-answer')?.textContent || ''); })()`);
  const timeline = await ev(`(() => { const kids = [...(document.querySelector('.turns-region')?.children || [])]; return kids.map((k) => { if (k.classList.contains('msg') && k.classList.contains('user')) return 'U:' + (k.querySelector('.user-bubble')?.textContent || '').slice(0, 8); if (k.classList.contains('reply-branch')) return 'A-branch'; if (k.classList.contains('msg') && k.classList.contains('assistant')) return 'A-main'; return ''; }).filter(Boolean); })()`);
  const branchInfo = await ev(`({ replies: [...document.querySelectorAll('.reply-branch')].map((c) => ({ related: c.dataset.related, ans: (c.querySelector('.assistant-answer')?.textContent || '').replace(/\\s+/g, ' ').slice(0, 80) })), branchCards: document.querySelectorAll('.branch-card').length, ws: document.querySelector('.ws-fold .fold-head')?.textContent?.replace(/\\s+/g, ' ').slice(0, 80) })`);
  console.log('SCENARIO-9 DUPLEX', JSON.stringify({ mainRunning, relatedBranchOk, unrelatedBranchOk, concurrentState, unrelatedOwn, timeline, branchInfo, mainDone }));

  // 场景九之二：对话流顺序（问题气泡正下方紧跟自己的回复，严格 U→A→U→A）+ 思考过程折叠（思考链 + 每一步 + SVG path）
  const duplexOrder = await ev(`(() => {
    const region = document.querySelector('[data-live="turns"]');
    const kids = [...(region?.children || [])];
    const qIdx = kids.findIndex((k) => k.classList.contains('msg') && k.classList.contains('user') && /相关：/.test(k.textContent || ''));
    const bIdx = kids.findIndex((k) => k.classList.contains('reply-branch'));
    return { qIdx, bIdx, adjacent: qIdx >= 0 && bIdx === qIdx + 1, bubbleText: kids[qIdx]?.querySelector('.user-bubble')?.textContent?.slice(0, 24) };
  })()`);
  const thinkOpened = await ev(`(() => {
    const f = document.querySelector('.reply-branch .think-fold');
    f?.querySelector('.fold-head')?.click();
    return !!f;
  })()`);
  await sleep(420);
  const thinkInfo = await ev(`(() => {
    const f = document.querySelector('.reply-branch .think-fold');
    if (!f) return null;
    return {
      open: !f.classList.contains('is-collapsed'),
      chain: (f.querySelector('.think-reason-text')?.textContent || '').replace(/\\s+/g, ' ').slice(0, 70),
      events: f.querySelectorAll('.act-row').length,
      noSteps: !f.querySelector('.think-steps-wrap') && !/每一步/.test(f.textContent || ''),
      glyph: !!f.querySelector('.think-glyph .tg-draw'),
    };
  })()`);
  await shot('21-thinking-open.png');
  console.log('SCENARIO-9B THINK-FOLD', JSON.stringify({ duplexOrder, thinkOpened, thinkInfo }));

  // 场景九之三：运行图必须是实时运行态（真实阶段/工具/模型/子 Agent），不是静态状态表点亮
  await ev(`document.querySelector('.tab[data-tab="console"]')?.click()`);
  await sleep(450);
  await ev(`document.querySelector('.session-new')?.click()`);
  await sleep(450);
  await submitGoal('慢一点，看看我现在打开页面的标题');
  const mapTaskActive = await waitFor(`!!document.querySelector('.turn-live')`, 80, 80);
  await ev(`document.querySelector('.tab[data-tab="map"]')?.click()`);
  await sleep(450);
  const mapLive = await ev(`(() => {
    const q = (s) => [...document.querySelectorAll(s)];
    return {
      liveText: document.getElementById('mapLive')?.textContent?.replace(/\\s+/g, ' ').slice(0, 120) || '',
      active: q('.hmap-node.is-lit').map((n) => n.dataset.id),
      done: q('.hmap-node.is-done').map((n) => n.dataset.id),
      flowing: q('.hmap-edge.is-live').map((n) => n.id),
      livePackets: q('.hmap-packet.is-live').length,
      totalPackets: q('.hmap-packet').length,
      coreDone: !!document.querySelector('.hmap-node[data-id="core"]')?.classList.contains('is-done'),
      subs: Object.fromEntries(q('.hmap-node').map((n) => [n.dataset.id, n.querySelector('[data-sub]')?.textContent || ''])),
    };
  })()`);
  await shot('22-map-live.png');
  // 等任务完成，运行图自动切换为完成态
  await waitFor(`!!document.querySelector('.hmap-node[data-id="core"]')?.classList.contains('is-done')`, 120, 120);
  const mapAfter = await ev(`({
    liveText: document.getElementById('mapLive')?.textContent?.replace(/\\s+/g, ' ').slice(0, 120) || '',
    active: [...document.querySelectorAll('.hmap-node.is-lit')].map((n) => n.dataset.id),
    done: [...document.querySelectorAll('.hmap-node.is-done')].map((n) => n.dataset.id),
    livePackets: document.querySelectorAll('.hmap-packet.is-live').length,
  })`);
  await shot('23-map-done.png');
  await ev(`document.querySelector('.tab[data-tab="console"]')?.click()`);
  await sleep(400);
  console.log('SCENARIO-9C MAP-LIVE', JSON.stringify({ mapTaskActive, mapLive, mapAfter }));

  // 场景九之四：模型反复调用同一工具同一参数 → 引擎拦截重复调用并强制收尾，不再报「工具调用轮次过多」
  await ev(`document.querySelector('.session-new')?.click()`);
  await sleep(450);
  await submitGoal('重复调用工具测试');
  const dupDone = await waitFor(`(() => { const p = document.querySelector('.assistant-head .state-pill')?.textContent || ''; return p === '已完成' && [...document.querySelectorAll('.assistant-answer')].some((a) => /重复调用/.test(a.textContent)); })()`, 140, 120);
  const dupInfo = await ev(`({
    state: document.querySelector('.assistant-head .state-pill')?.textContent || '',
    errorBlock: !!document.querySelector('.assistant-error'),
    intercepts: [...document.querySelectorAll('.act-row .act-text')].filter((x) => /重复调用已拦截/.test(x.textContent)).length,
    answer: ([...document.querySelectorAll('.assistant-answer')].pop()?.textContent || '').slice(0, 90),
  })`);
  await shot('25-duplicate-tool-guard.png');
  console.log('SCENARIO-9D DUPLICATE-TOOL-GUARD', JSON.stringify({ dupDone, dupInfo }));

  // 场景十：角色卡（酒馆式人设）—— 系统页切换角色 → 空状态问候与名字随之变化
  await ev(`document.querySelector('.tab[data-tab="system"]')?.click()`);
  await sleep(800);
  const personaList = await ev(`({ rows: document.querySelectorAll('.persona-row').length, active: document.querySelector('.persona-row.is-active strong')?.textContent, form: !!document.getElementById('personaForm') })`);
  await shot('19-persona.png');
  await ev(`(() => { const rows = [...document.querySelectorAll('.persona-row')]; const r = rows.find((x) => /Muse/.test(x.textContent)); r?.querySelector('[data-action="persona-activate"]')?.click(); })()`);
  await sleep(800);
  await ev(`document.querySelector('.tab[data-tab="console"]')?.click()`);
  await sleep(400);
  await ev(`document.querySelector('.session-new')?.click()`);
  await sleep(800);
  const museHero = await ev(`({ title: document.querySelector('.hero-title')?.textContent, sub: document.querySelector('.hero-sub')?.textContent?.slice(0, 70) })`);
  console.log('SCENARIO-10 PERSONA', JSON.stringify({ personaList, museHero }));
  await shot('20-persona-muse.png');
  // 切回 Chord
  await ev(`document.querySelector('.tab[data-tab="system"]')?.click()`);
  await sleep(500);
  await ev(`(() => { const rows = [...document.querySelectorAll('.persona-row')]; const r = rows.find((x) => /Chord/.test(x.querySelector('strong')?.textContent || '')); r?.querySelector('[data-action="persona-activate"]')?.click(); })()`);
  await sleep(500);

  // 场景十一：分支失败后界面出现「重试此分支」；点击只重跑该分支，复用原气泡与分支 ID，主线不被取消。
  await ev(`document.querySelector('.tab[data-tab="console"]')?.click()`);
  await sleep(400);
  await ev(`document.querySelector('.session-new')?.click()`);
  await sleep(500);
  await submitGoal('慢一点，看看我现在打开页面的标题');
  await waitFor(`!!document.querySelector('.turn-live')`, 80, 100);
  await submitGoal('无关：失败重试专用追问');
  const branchFailed = await waitFor(`(() => { const c = document.querySelector('.reply-branch[data-related="0"]'); return !!c && /失败/.test(c.querySelector('.state-pill')?.textContent || '') && !!c.querySelector('.branch-retry'); })()`, 120, 120);
  const failedBranch = await ev(`(() => { const c = document.querySelector('.reply-branch[data-related="0"]'); return { id: c?.dataset.branch || '', pill: c?.querySelector('.state-pill')?.textContent || '', retryLabel: c?.querySelector('.branch-retry')?.textContent || '', err: c?.querySelector('.branch-err')?.textContent?.slice(0, 60) || '', count: document.querySelectorAll('.reply-branch').length, mainPill: document.querySelector('.main-live .state-pill')?.textContent || '' }; })()`);
  await shot('26-branch-failed-retry.png');
  await ev(`document.querySelector('.reply-branch[data-related="0"] .branch-retry')?.click()`);
  const branchRetryRecovered = await waitFor(`(() => { const c = document.querySelector('.reply-branch[data-related="0"]'); return !!c && c.dataset.branch === ${JSON.stringify(failedBranch?.id || '')} && /已完成/.test(c.querySelector('.state-pill')?.textContent || '') && /独立子 Agent 重试后回复/.test(c.querySelector('.assistant-answer')?.textContent || ''); })()`, 120, 120);
  const recoveredBranch = await ev(`(() => { const c = document.querySelector('.reply-branch[data-related="0"]'); return { id: c?.dataset.branch || '', pill: c?.querySelector('.state-pill')?.textContent || '', answer: c?.querySelector('.assistant-answer')?.textContent?.slice(0, 70) || '', count: document.querySelectorAll('.reply-branch').length, userCount: document.querySelectorAll('.turns-region .msg.user').length }; })()`);
  await waitFor(`!document.querySelector('.turn-live') && document.querySelector('.assistant-head .state-pill')?.textContent === '已完成'`, 140, 150);
  const branchRetryOk = !!(branchFailed && failedBranch?.retryLabel.includes('重试此分支') && failedBranch?.mainPill === '执行中' && branchRetryRecovered && recoveredBranch?.id === failedBranch?.id && recoveredBranch?.count === 1 && recoveredBranch?.userCount === 2 && recoveredBranch?.pill === '已完成' && /独立子 Agent 重试后回复/.test(recoveredBranch?.answer || ''));
  await shot('27-branch-retry-done.png');
  console.log('SCENARIO-11 BRANCH-RETRY', JSON.stringify({ branchFailed, failedBranch, branchRetryRecovered, recoveredBranch, branchRetryOk }));

  console.log('MOCK CALLS', JSON.stringify(mockSeen.slice(0, 14)));

  const errs = events
    .filter((e) => e.method === 'Runtime.exceptionThrown' || (e.method === 'Log.entryAdded' && e.params?.entry?.level === 'error') || (e.method === 'Runtime.consoleAPICalled' && e.params?.type === 'error'))
    .map((e) => JSON.stringify(e.params).slice(0, 400));
  console.log('ERRORS', errs.length, errs.slice(0, 8).join('\n'));
  if (errs.length) process.exitCode = 2;
  const timelineOk =
    Array.isArray(timeline) &&
    timeline.length === 6 &&
    /^U:/.test(timeline[0]) &&
    timeline[1] === 'A-main' &&
    /^U:相关/.test(timeline[2]) &&
    timeline[3] === 'A-branch' &&
    /^U:无关/.test(timeline[4]) &&
    timeline[5] === 'A-branch';
  const duplexOk =
    mainRunning &&
    relatedBranchOk &&
    unrelatedBranchOk &&
    mainDone &&
    unrelatedOwn &&
    concurrentState &&
    concurrentState.mainStillLive &&
    concurrentState.mainPill === '执行中' &&
    concurrentState.mainAnswerWhileBranchesRun === '' &&
    concurrentState.relatedState === '已完成' &&
    concurrentState.unrelatedState === '已完成' &&
    concurrentState.replyCount === 2 &&
    concurrentState.branchCardCount === 0 &&
    concurrentState.queueNotes === 0 &&
    /已审查并合并/.test(concurrentState.mergeText || '') &&
    branchInfo?.branchCards === 0 &&
    branchInfo?.replies?.length === 2 &&
    branchInfo.replies.some((r) => r.related === '0' && /独立子 Agent 回复/.test(r.ans)) &&
    branchInfo.replies.some((r) => r.related === '1' && /已审查并合并/.test(r.ans)) &&
    !!branchInfo?.ws &&
    timelineOk;
  const thinkOk = duplexOrder.adjacent && thinkOpened && thinkInfo && thinkInfo.open && thinkInfo.chain.length > 0 && thinkInfo.events >= 2 && thinkInfo.noSteps && thinkInfo.glyph;
  const followFoldOk = followLive && followClicked && followFold && followFold.open && followFold.orderOk && followFold.nodeStable && followFold.glyph && followFold.chain.length > 0 && followFold.events >= 2 && followFold.noSteps;
  const dupOk = dupDone && dupInfo && dupInfo.state === '已完成' && !dupInfo.errorBlock && dupInfo.intercepts >= 1 && /重复调用|工具结果/.test(dupInfo.answer);
  const mapOk =
    mapTaskActive &&
    /实时运行中/.test(mapLive.liveText) &&
    mapLive.active.includes('core') &&
    mapLive.active.includes('model') &&
    mapLive.active.includes('steps') &&
    mapLive.active.includes('events') &&
    !mapLive.coreDone &&
    mapLive.livePackets > 0 &&
    mapLive.livePackets < mapLive.totalPackets &&
    mapLive.flowing.includes('e-model') &&
    /并行/.test(mapLive.subs.branch || '') &&
    mapAfter.done.includes('core') &&
    mapAfter.livePackets === 0 &&
    /最近一次任务/.test(mapAfter.liveText);
  const personaOk = personaList && personaList.rows >= 2 && personaList.form && /我是 Muse/.test(museHero?.title || '');
  const firstMain = mockSeen.find((x) => x.hasTools && /当前打开的是什么url/.test(x.user));
  const toolRound = mockSeen.find((x) => x.hasTools && x.tools > 0 && /当前打开的是什么url/.test(x.user));
  const postAfterToolOk = !!(toolRound && toolRound.hasPost);
  const catalogOk = !!(firstMain && firstMain.hasCatalog && firstMain.hasSkillTool);
  const personaWiredOk = !!(firstMain && firstMain.hasCard && firstMain.hasPost && firstMain.hasGreeting && firstMain.fewShot >= 2 && postAfterToolOk);
  const skillProbeOk = !!(skillOk && skillUi && skillUi.probeCount >= 2 && mockSeen.some((x) => /加载技能测试/.test(x.user) && x.tools > 0 && x.hasProbe));
  const proactiveOk = Array.isArray(proactiveInfo?.chips) && proactiveInfo.chips.length >= 1;
  const toolPermsOk = scriptOk && httpOk && navOk && /nav=1/.test(navPage?.href || '');
  const stealthOk = !!(stealthCheck && stealthCheck.installed && stealthCheck.early && stealthCheck.suppressed && stealthCheck.ddBlocked && stealthCheck.clockOk && stealthCheck.getterOk && stealthCheck.reOk && stealthCheck.sizeOk);
  console.log('DUPLEX-CHECK', JSON.stringify({ duplexOk, streamedLive, thinkOk, followFoldOk, mapOk, dupOk, personaOk, personaWiredOk, postAfterToolOk, catalogOk, skillProbeOk, fileOk, proactiveOk, toolPermsOk, stealthOk, branchRetryOk }));
  if (!(urlOk && pageOk && clickedOk && typedOk && toolPermsOk && stealthOk && localOk && fetched && picked === 'mock-agent-2' && liveOn && patched && stable.same && stable.foldSame && stable.turnsSame && streamedLive && slowDone && followFoldOk && mdOk && fileOk && duplexOk && thinkOk && mapOk && dupOk && personaOk && personaWiredOk && catalogOk && skillProbeOk && proactiveOk && branchRetryOk)) process.exitCode = 3;
}

main()
  .catch((e) => {
    console.error('CHECK FAILED', e);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      ws?.close();
    } catch {}
    try {
      child.kill();
    } catch {}
    try {
      mockSrv.close();
    } catch {}
    await sleep(500);
    try {
      rmSync(PROFILE, { recursive: true, force: true });
    } catch {}
  });
