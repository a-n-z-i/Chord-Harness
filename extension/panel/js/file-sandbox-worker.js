/**
 * 文件隔离沙箱 Worker（module worker）。
 * 没有 DOM、没有 chrome.* 扩展 API、没有页面上下文；只做字节解析并通过消息返回结果。
 */
import { analyzeFile } from '../../lib/file-sandbox.js';

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  if (!msg.id) return;
  try {
    const bytes = msg.buffer instanceof ArrayBuffer ? new Uint8Array(msg.buffer) : new Uint8Array(msg.bytes || []);
    const result = await analyzeFile({ name: msg.name || 'file', mime: msg.mime || '', bytes });
    self.postMessage({ id: msg.id, ok: true, result });
  } catch (e) {
    self.postMessage({ id: msg.id, ok: false, error: String(e?.message || e) });
  }
};
