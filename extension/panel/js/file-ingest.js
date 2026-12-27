/**
 * 面板侧文件接入：把 File 交给隔离 Worker 解析，读取图片 data URL 供视觉模型使用。
 * 不在面板主线程解析不可信文件内容。
 */
import { FILE_LIMITS } from '../../lib/file-sandbox.js';

let worker = null;
let seq = 0;
const pending = new Map();

export function getFileLimits() {
  return { ...FILE_LIMITS };
}

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./file-sandbox-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (ev) => {
    const msg = ev.data || {};
    const item = pending.get(msg.id);
    if (!item) return;
    pending.delete(msg.id);
    clearTimeout(item.timer);
    if (msg.ok) item.resolve(msg.result);
    else item.reject(new Error(msg.error || '文件沙箱解析失败'));
  };
  worker.onerror = (ev) => {
    const err = new Error('文件沙箱 Worker 异常：' + (ev.message || '加载失败'));
    for (const [, item] of pending) {
      clearTimeout(item.timer);
      item.reject(err);
    }
    pending.clear();
    try {
      worker.terminate();
    } catch {
      /* ignore */
    }
    worker = null;
  };
  return worker;
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : '');
    fr.onerror = () => reject(fr.error || new Error('读取图片失败'));
    fr.readAsDataURL(blob);
  });
}

/**
 * @param {File} file
 * @returns {Promise<object>} analyzeFile 结果 + visionDataUrl
 */
export async function analyzeFileInSandbox(file, { timeoutMs = 90000 } = {}) {
  if (!file) throw new Error('没有选择文件');
  if (file.size > FILE_LIMITS.maxFileBytes) throw new Error(`文件「${file.name}」超过单文件上限 ${Math.round(FILE_LIMITS.maxFileBytes / 1024 / 1024)} MB`);
  const id = 'fs-' + ++seq;
  const buffer = await file.arrayBuffer();
  // 图片：给支持视觉的模型准备 data URL（仅常见位图且不超过 8MB）
  let visionDataUrl;
  if (/^image\/(png|jpeg|webp|gif)$/i.test(file.type || '') && file.size <= 8 * 1024 * 1024) {
    try {
      visionDataUrl = await blobToDataUrl(file);
    } catch {
      visionDataUrl = undefined;
    }
  }
  const w = getWorker();
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('文件沙箱解析超时（文件可能过于复杂）'));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    try {
      w.postMessage({ id, name: file.name, mime: file.type || '', buffer }, [buffer]);
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(e);
    }
  });
  // 扩展名声称是图片但魔数不是时，不给视觉模型发送不可信 data URL
  if (result.category === 'image' && visionDataUrl && /^image\/(png|jpeg|webp|gif)$/i.test(result.mime || '')) result.visionDataUrl = visionDataUrl;
  return result;
}

/** 把后台导出的 base64 或文本下载为文件。 */
export function saveExport(result) {
  if (!result || !result.filename) throw new Error('导出结果为空');
  let blob;
  if (typeof result.base64 === 'string') {
    const bin = atob(result.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    blob = new Blob([bytes], { type: result.mime || 'application/octet-stream' });
  } else {
    blob = new Blob([String(result.text ?? '')], { type: result.mime || 'text/plain;charset=utf-8' });
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = result.filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    try {
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      /* ignore */
    }
  }, 2000);
  return { filename: result.filename, bytes: blob.size };
}
