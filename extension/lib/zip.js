/**
 * Chord Harness · 零依赖 ZIP 读写（STORE 写入 / STORE + DEFLATE 读取）
 * 浏览器与 Node 20+ 通用，用于录制包导出与压缩包沙箱分析。
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < u.length; i++) c = CRC_TABLE[(c ^ u[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return encoder.encode(String(value ?? ''));
}

function dosDateTime(d = new Date()) {
  const year = Math.max(1980, d.getFullYear());
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() / 2) & 31);
  const date = (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, date };
}

/**
 * 生成 ZIP（不压缩，速度快、兼容所有解压工具，适合结构化文本与 HAR）。
 * @param {Record<string,string|Uint8Array>|Array<{name:string,data:string|Uint8Array}>} files
 * @returns {Uint8Array}
 */
export function makeZip(files) {
  const list = Array.isArray(files) ? files : Object.entries(files).map(([name, data]) => ({ name, data }));
  const { time, date } = dosDateTime();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of list) {
    const name = String(f.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!name) continue;
    const nameBytes = encoder.encode(name);
    const data = toBytes(f.data);
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length + data.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 0x031e, true); // made by UNIX, v3.0
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, list.length, true);
  ev.setUint16(10, list.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + 22);
  let p = 0;
  for (const l of locals) {
    out.set(l, p);
    p += l.length;
  }
  for (const c of centrals) {
    out.set(c, p);
    p += c.length;
  }
  out.set(eocd, p);
  return out;
}

/**
 * 解析 ZIP 中央目录（不自动解压，防止炸弹）。需显式调用 extractZipEntry 才会展开数据。
 * @returns {Promise<Array<{name:string,dir:boolean,method:number,flags:number,encrypted:boolean,crc32:number,compressedSize:number,uncompressedSize:number,compressed:Uint8Array}>>}
 */
export async function readZip(input, { maxEntries = 8192 } = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  // 找 EOCD（末尾最多 65557 字节）
  let eocd = -1;
  const start = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= start; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP 文件（未找到中央目录）');
  const ev = new DataView(bytes.buffer, bytes.byteOffset + eocd, 22);
  const total = ev.getUint16(10, true);
  const cdSize = ev.getUint32(12, true);
  const cdOffset = ev.getUint32(16, true);
  if (total === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) throw new Error('暂不支持 ZIP64 格式');
  if (total > maxEntries) throw new Error(`ZIP 条目数 ${total} 超过安全上限 ${maxEntries}`);
  if (cdOffset + cdSize > bytes.length) throw new Error('ZIP 中央目录越界');
  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (p + 46 > bytes.length) throw new Error('ZIP 中央目录损坏');
    const v = new DataView(bytes.buffer, bytes.byteOffset + p, 46);
    if (v.getUint32(0, true) !== 0x02014b50) throw new Error('ZIP 中央目录签名无效');
    const flags = v.getUint16(8, true);
    const method = v.getUint16(10, true);
    const crc = v.getUint32(16, true);
    const compressedSize = v.getUint32(20, true);
    const uncompressedSize = v.getUint32(24, true);
    const nameLen = v.getUint16(28, true);
    const extraLen = v.getUint16(30, true);
    const commentLen = v.getUint16(32, true);
    const localOffset = v.getUint32(42, true);
    const nameBytes = bytes.subarray(p + 46, p + 46 + nameLen);
    const utf8 = (flags & 0x0800) !== 0;
    let name;
    try {
      name = new TextDecoder(utf8 ? 'utf-8' : 'utf-8').decode(nameBytes);
    } catch {
      name = Array.from(nameBytes, (b) => String.fromCharCode(b)).join('');
    }
    // 传统中文 ZIP 常用 GBK：UTF-8 解码出现替换符时尝试 GB18030（Chromium 支持）
    if (!utf8 && name.includes('\uFFFD')) {
      try {
        name = new TextDecoder('gb18030').decode(nameBytes);
      } catch {
        /* keep */
      }
    }
    if (localOffset + 30 > bytes.length) throw new Error('ZIP 本地文件头越界');
    const lv = new DataView(bytes.buffer, bytes.byteOffset + localOffset, 30);
    if (lv.getUint32(0, true) !== 0x04034b50) throw new Error('ZIP 本地文件头签名无效');
    const lNameLen = lv.getUint16(26, true);
    const lExtraLen = lv.getUint16(28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compressedSize > bytes.length) throw new Error('ZIP 条目数据越界');
    entries.push({
      name,
      dir: /\/$/.test(name),
      method,
      flags,
      encrypted: (flags & 1) !== 0,
      crc32: crc,
      compressedSize,
      uncompressedSize,
      compressed: bytes.subarray(dataStart, dataStart + compressedSize),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** 解压单个条目（限制最大字节数并校验 CRC）。 */
export async function extractZipEntry(entry, { maxBytes = 64 * 1024 * 1024 } = {}) {
  if (entry.dir) return new Uint8Array(0);
  if (entry.encrypted) throw new Error('压缩包条目已加密，无法在隔离沙箱中展开');
  if (entry.uncompressedSize > maxBytes) throw new Error(`条目解压后 ${entry.uncompressedSize} 字节，超过上限 ${maxBytes}`);
  let data;
  if (entry.method === 0) {
    data = entry.compressed.slice();
  } else if (entry.method === 8) {
    if (typeof DecompressionStream !== 'function') throw new Error('当前环境不支持 DEFLATE 解压');
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([entry.compressed]).stream().pipeThrough(ds);
    const ab = await new Response(stream).arrayBuffer();
    data = new Uint8Array(ab);
  } else {
    throw new Error(`不支持的 ZIP 压缩方法 ${entry.method}`);
  }
  if (data.length > maxBytes) throw new Error(`条目实际解压大小超过上限 ${maxBytes}`);
  if (data.length !== entry.uncompressedSize) throw new Error('条目解压后长度与目录记录不一致');
  if (crc32(data) !== entry.crc32) throw new Error('条目 CRC 校验失败');
  return data;
}
