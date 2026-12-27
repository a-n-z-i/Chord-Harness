/**
 * Chord Harness · 多模态文件隔离沙箱（纯解析，不执行、不联网）
 *
 * 在独立 Web Worker 中运行（Node 回归测试直接导入）：
 *  - 通过魔数而不是扩展名识别真实格式；
 *  - 图片：尺寸/格式元数据，像素交由支持视觉的模型；
 *  - 文本/代码：UTF-8 / UTF-16 / GB18030 解码、结构信息；
 *  - 文档：PDF 文本流、DOCX / XLSX / PPTX（OOXML）；
 *  - 压缩包：ZIP / GZIP / TAR，检查路径穿越、加密、压缩炸弹、可执行载荷，提取文本条目；
 *  - EXE：PE 头、节区熵、导入表、可疑 API、字符串/IOC、签名目录、覆盖层与加壳迹象；
 *  - 所有文件只读字节，不写入磁盘、不创建进程、不发起网络请求。
 */

import { readZip, extractZipEntry, crc32 } from './zip.js';

const encoder = new TextEncoder();
const MAX_TEXT_CHARS = 600000;
const MAX_ARCHIVE_TOTAL = 256 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 2048;
const MAX_EXTRACT_ENTRIES = 48;
const MAX_EXTRACT_BYTES = 64 * 1024 * 1024;

export const FILE_LIMITS = { maxFileBytes: 100 * 1024 * 1024, maxFiles: 24, maxTotalBytes: 256 * 1024 * 1024 };

const CODE_EXT = new Set(['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'php', 'java', 'kt', 'kts', 'go', 'rs', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs', 'swift', 'scala', 'lua', 'pl', 'r', 'dart', 'vue', 'svelte', 'sql', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'bat', 'cmd', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'graphql', 'gql', 'proto', 'dockerfile', 'makefile', 'gradle', 'groovy', 'ex', 'exs', 'erl', 'hrl', 'clj', 'hs', 'ml', 'fs', 'vb', 'vbs', 'asm', 's']);
const TEXT_DOC_EXT = new Set(['txt', 'md', 'markdown', 'rst', 'log', 'json', 'jsonl', 'ndjson', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'xml', 'csv', 'tsv', 'srt', 'vtt', 'properties', 'gitignore', 'editorconfig', 'npmrc', 'lock']);
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'tif', 'tiff', 'heic', 'svg']);
const ARCHIVE_EXT = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'cab', 'iso', 'jar', 'war', 'apk', 'whl', 'nupkg', 'crx', 'xpi', 'zst', 'lz4', 'arj', 'ace']);
const EXEC_EXT = new Set(['exe', 'dll', 'sys', 'scr', 'com', 'cpl', 'ocx', 'drv', 'efi', 'msi', 'msp', 'elf', 'so', 'dylib', 'bin', 'app', 'apk', 'bat', 'cmd', 'ps1', 'vbs', 'js', 'jar', 'msix', 'appx']);

const MACHINES = { 0x14c: 'x86', 0x8664: 'x64', 0x1c0: 'ARM', 0x1c4: 'ARMv7', 0xaa64: 'ARM64', 0x200: 'IA64', 0xebc: 'EBC' };
const SUBSYSTEMS = { 1: 'Native', 2: 'Windows GUI', 3: 'Windows Console', 5: 'OS/2 Console', 7: 'POSIX Console', 9: 'Windows CE', 10: 'EFI Application', 11: 'EFI Boot Service', 12: 'EFI Runtime', 13: 'EFI ROM', 14: 'Xbox', 16: 'Windows Boot' };
const SUSPICIOUS_APIS = [
  [/^(VirtualAlloc|VirtualAllocEx|VirtualProtect|VirtualProtectEx|WriteProcessMemory|ReadProcessMemory|CreateRemoteThread|CreateRemoteThreadEx|NtCreateThreadEx|RtlCreateUserThread|QueueUserAPC|SetThreadContext|ResumeThread|NtUnmapViewOfSection|NtWriteVirtualMemory|NtAllocateVirtualMemory|NtProtectVirtualMemory|OpenProcess|DuplicateHandle)$/i, '进程注入 / 内存操作'],
  [/^(LoadLibraryA?|LoadLibraryEx[AW]?|GetProcAddress|LdrLoadDll|LdrGetProcedureAddress|FreeLibrary)$/i, '动态库加载'],
  [/^(WinExec|CreateProcess[AW]?|CreateProcessAsUser[AW]?|ShellExecute[AW]?|ShellExecuteEx[AW]?|system|popen|_popen|_wsystem)$/i, '命令 / 进程执行'],
  [/^(URLDownloadToFile[AW]?|URLDownloadToCacheFile[AW]?|InternetOpen[AW]?|InternetOpenUrl[AW]?|InternetReadFile|InternetConnect[AW]?|HttpSendRequest[AW]?|WinHttpOpen|WinHttpConnect|WinHttpSendRequest|WinHttpReadData|WSAStartup|socket|connect|send|recv|getaddrinfo)$/i, '网络通信 / 下载'],
  [/^(RegSetValueEx[AW]?|RegCreateKeyEx[AW]?|RegOpenKeyEx[AW]?|RegDeleteKey[AW]?|RegDeleteValue[AW]?|RegSetValue[AW]?)$/i, '注册表修改 / 持久化'],
  [/^(SetWindowsHookEx[AW]?|SetWindowsHook[AW]?|GetAsyncKeyState|GetKeyState|GetKeyboardState|SetClipboardData|GetClipboardData|keybd_event|mouse_event)$/i, '钩子 / 键鼠监控'],
  [/^(IsDebuggerPresent|CheckRemoteDebuggerPresent|NtQueryInformationProcess|ZwQueryInformationProcess|OutputDebugString[AW]?|DebugActiveProcess|NtSetInformationThread|FindWindow[AW]?|EnumWindows|GetTickCount64?|QueryPerformanceCounter|NtQuerySystemInformation)$/i, '反调试 / 环境探测'],
  [/^(CreateService[AW]?|OpenSCManager[AW]?|ChangeServiceConfig[AW]?|StartService[AW]?|SchTasks|TaskCreate)$/i, '服务 / 计划任务'],
  [/^(CryptAcquireContext[AW]?|CryptGenRandom|CryptEncrypt|CryptDecrypt|CryptCreateHash|BCryptEncrypt|BCryptDecrypt|BCryptGenRandom|CryptUnprotectData)$/i, '加密 / 解密'],
  [/^(CreateMutex[AW]?|OpenMutex[AW]?|CreateEvent[AW]?|CreateFileMapping[AW]?|MapViewOfFile|CreateToolhelp32Snapshot|Process32FirstW?|Process32NextW?|Module32FirstW?|Module32NextW?|GetModuleFileName[AW]?|GetModuleHandle[AW]?)$/i, '进程 / 模块枚举或单实例检测'],
];
const PACKER_SECTIONS = new Set(['upx0', 'upx1', 'upx2', 'upx3', '.upx0', '.upx1', 'upx!', '.packed', 'aspack', '.aspack', '.adata', '.themida', '.vmp0', '.vmp1', '.vmp2', '.enigma1', '.enigma2', '.enigma', 'pec2', 'pec1', 'petite', 'mpress1', 'mpress2', 'nsp0', 'nsp1', 'nsp2', 'wwpack3', '.mpress1', '.mpress2', '.y0da', '.y0da0', 'pdata', '.petite']);

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */
function extOf(name) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  if (/^(dockerfile|makefile|jenkinsfile|vagrantfile)$/i.test(base)) return base.toLowerCase();
  const m = base.match(/\.([A-Za-z0-9_+-]{1,16})$/);
  return m ? m[1].toLowerCase() : '';
}
function baseName(name) {
  return String(name || '').split(/[\\/]/).pop() || '';
}
function stripExt(name) {
  return String(name || '').replace(/\.[^.]+$/, '');
}
function hex(n, width = 0) {
  const s = Number(n).toString(16).toUpperCase();
  return '0x' + s.padStart(width, '0');
}
function ascii(bytes, off, len) {
  let s = '';
  for (let i = 0; i < len && off + i < bytes.length; i++) s += String.fromCharCode(bytes[off + i]);
  return s;
}
function decodeXml(s) {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (_, d) => {
      try {
        return String.fromCodePoint(Number(d));
      } catch {
        return '';
      }
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\u0000/g, '');
}
function stripXmlTags(xml) {
  return decodeXml(String(xml || '').replace(/<w:tab\/>/g, '\t').replace(/<w:br[^>]*\/>/g, '\n').replace(/<\/w:p>/g, '\n').replace(/<\/w:tr>/g, '\n').replace(/<\/w:tc>/g, '\t').replace(/<[^>]+>/g, ''));
}
function collapseBlank(s) {
  return String(s || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
export async function sha256Hex(bytes) {
  const buf = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export function entropyOf(bytes) {
  if (!bytes || !bytes.length) return 0;
  const counts = new Uint32Array(256);
  const step = bytes.length > 8 * 1024 * 1024 ? Math.ceil(bytes.length / (8 * 1024 * 1024)) : 1;
  let total = 0;
  for (let i = 0; i < bytes.length; i += step) {
    counts[bytes[i]] += 1;
    total += 1;
  }
  let e = 0;
  for (let i = 0; i < 256; i++) {
    if (!counts[i]) continue;
    const p = counts[i] / total;
    e -= p * Math.log2(p);
  }
  return Math.round(e * 1000) / 1000;
}
function clipText(s, max = MAX_TEXT_CHARS) {
  const str = String(s || '');
  if (str.length <= max) return { text: str, truncated: false };
  const cut = str.slice(0, max);
  return { text: cut + `\n…（内容过长，已截断；完整长度 ${str.length} 字符）`, truncated: true };
}

/** 文本解码：BOM / UTF-8 / GB18030 回退。返回 null 表示更像二进制。 */
export function decodeBytes(bytes) {
  if (!bytes || !bytes.length) return { text: '', encoding: 'utf-8' };
  let enc = 'utf-8';
  let start = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    start = 3;
  } else if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    enc = 'utf-16le';
    start = 2;
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    enc = 'utf-16be';
    start = 2;
  }
  if (enc === 'utf-8') {
    const sample = bytes.subarray(0, Math.min(bytes.length, 8192));
    let nul = 0;
    let ctrl = 0;
    for (const b of sample) {
      if (b === 0) nul += 1;
      else if (b < 9 || (b > 13 && b < 32 && b !== 27)) ctrl += 1;
    }
    if (nul > sample.length * 0.02 || ctrl > sample.length * 0.12) return null;
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start)), encoding: 'utf-8' };
    } catch {
      try {
        const t = new TextDecoder('gb18030', { fatal: false }).decode(bytes.subarray(start));
        return { text: t, encoding: 'gb18030' };
      } catch {
        return { text: new TextDecoder('utf-8').decode(bytes.subarray(start)), encoding: 'utf-8-lossy' };
      }
    }
  }
  return { text: new TextDecoder(enc).decode(bytes.subarray(start)), encoding: enc };
}

/* ------------------------------------------------------------------ */
/* 格式识别（魔数优先）                                                 */
/* ------------------------------------------------------------------ */
export function detectType(name, bytes) {
  const ext = extOf(name);
  const mimeHint = '';
  const starts = (...sig) => sig.every((b, i) => bytes[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return { kind: 'png', label: 'PNG 图片', container: 'image', mime: 'image/png' };
  if (starts(0xff, 0xd8, 0xff)) return { kind: 'jpeg', label: 'JPEG 图片', container: 'image', mime: 'image/jpeg' };
  if (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a') return { kind: 'gif', label: 'GIF 图片', container: 'image', mime: 'image/gif' };
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return { kind: 'webp', label: 'WebP 图片', container: 'image', mime: 'image/webp' };
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WAVE') return { kind: 'wav', label: 'WAV 音频', container: 'media', mime: 'audio/wav' };
  if (starts(0x42, 0x4d)) return { kind: 'bmp', label: 'BMP 图片', container: 'image', mime: 'image/bmp' };
  if (starts(0x00, 0x00, 0x01, 0x00)) return { kind: 'ico', label: 'ICO 图标', container: 'image', mime: 'image/x-icon' };
  if (ascii(bytes, 0, 5) === '%PDF-') return { kind: 'pdf', label: 'PDF 文档', container: 'pdf', mime: 'application/pdf' };
  if (starts(0x50, 0x4b, 0x03, 0x04) || starts(0x50, 0x4b, 0x05, 0x06) || starts(0x50, 0x4b, 0x07, 0x08)) {
    if (ext === 'docx' || ext === 'docm') return { kind: 'docx', label: 'Word 文档 (DOCX)', container: 'archive', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
    if (ext === 'xlsx' || ext === 'xlsm') return { kind: 'xlsx', label: 'Excel 工作簿 (XLSX)', container: 'archive', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
    if (ext === 'pptx' || ext === 'pptm') return { kind: 'pptx', label: 'PowerPoint 演示文稿 (PPTX)', container: 'archive', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
    return { kind: 'zip', label: 'ZIP 压缩包', container: 'archive', mime: 'application/zip' };
  }
  if (starts(0x1f, 0x8b)) return { kind: 'gzip', label: 'GZIP 压缩数据', container: 'archive', mime: 'application/gzip' };
  if (ascii(bytes, 0, 4) === 'Rar!') return { kind: 'rar', label: 'RAR 压缩包', container: 'archive', mime: 'application/vnd.rar' };
  if (starts(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)) return { kind: '7z', label: '7-Zip 压缩包', container: 'archive', mime: 'application/x-7z-compressed' };
  if (ascii(bytes, 257, 5) === 'ustar') return { kind: 'tar', label: 'TAR 归档', container: 'archive', mime: 'application/x-tar' };
  if (starts(0x4d, 0x5a)) return { kind: 'pe', label: 'Windows PE 可执行文件', container: 'executable', mime: 'application/vnd.microsoft.portable-executable' };
  if (starts(0x7f, 0x45, 0x4c, 0x46)) return { kind: 'elf', label: 'ELF 可执行文件', container: 'executable', mime: 'application/x-executable' };
  if (starts(0xfe, 0xed, 0xfa, 0xce) || starts(0xfe, 0xed, 0xfa, 0xcf) || starts(0xce, 0xfa, 0xed, 0xfe) || starts(0xcf, 0xfa, 0xed, 0xfe)) return { kind: 'macho', label: 'Mach-O 可执行文件', container: 'executable', mime: 'application/x-mach-binary' };
  if (starts(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) return { kind: 'ole', label: 'OLE 复合文档（旧版 Office / MSI）', container: 'document', mime: 'application/x-ole-storage' };
  if (ascii(bytes, 0, 4) === 'wOFF') return { kind: 'woff', label: 'WOFF 字体', container: 'binary', mime: 'font/woff' };
  if (ascii(bytes, 0, 4) === 'wOF2') return { kind: 'woff2', label: 'WOFF2 字体', container: 'binary', mime: 'font/woff2' };
  if (ascii(bytes, 4, 4) === 'ftyp') return { kind: 'mp4', label: 'MP4 / ISO BMFF 媒体', container: 'media', mime: 'video/mp4' };
  if (ascii(bytes, 0, 4) === 'fLaC') return { kind: 'flac', label: 'FLAC 音频', container: 'media', mime: 'audio/flac' };
  if (ext === 'svg' || /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(ascii(bytes, 0, Math.min(bytes.length, 500)))) return { kind: 'svg', label: 'SVG 矢量图', container: 'text', mime: 'image/svg+xml' };
  // 可执行脚本即便内容是文本也标记为可执行载荷（静态检查、不运行）
  if (EXEC_EXT.has(ext) && ['bat', 'cmd', 'ps1', 'vbs', 'msi', 'msp', 'msix', 'appx'].includes(ext)) return { kind: 'script-or-package', label: `可执行脚本 / 安装包 (${ext})`, container: 'executable', mime: 'application/octet-stream', extOnly: true };
  const txt = decodeBytes(bytes.subarray(0, Math.min(bytes.length, 1024 * 1024)));
  if (txt) {
    if (CODE_EXT.has(ext) || ext === 'svg') return { kind: 'code', label: '源代码', container: 'text', mime: mimeForExt(ext) };
    if (ext === 'csv' || ext === 'tsv') return { kind: 'csv', label: '表格文本', container: 'text', mime: 'text/csv' };
    if (ext === 'json' || ext === 'jsonl' || ext === 'ndjson') return { kind: 'json', label: 'JSON 数据', container: 'text', mime: 'application/json' };
    if (ext === 'xml' || ext === 'yaml' || ext === 'yml' || ext === 'toml' || ext === 'ini') return { kind: 'config', label: '结构化配置', container: 'text', mime: 'text/plain' };
    if (IMAGE_EXT.has(ext)) return { kind: ext, label: `${ext.toUpperCase()} 图片/资源`, container: ext === 'svg' ? 'text' : 'image', mime: mimeForExt(ext) };
    if (ARCHIVE_EXT.has(ext)) return { kind: ext, label: `${ext.toUpperCase()} 压缩归档`, container: 'archive', mime: 'application/octet-stream' };
    return { kind: 'text', label: '纯文本 / Markdown', container: 'text', mime: 'text/plain' };
  }
  if (IMAGE_EXT.has(ext)) return { kind: ext, label: `${ext.toUpperCase()} 图片`, container: 'image', mime: mimeForExt(ext) };
  if (ARCHIVE_EXT.has(ext)) return { kind: ext, label: `${ext.toUpperCase()} 压缩归档`, container: 'archive', mime: 'application/octet-stream' };
  return { kind: 'binary', label: '未知二进制文件', container: 'binary', mime: 'application/octet-stream' };
}
function mimeForExt(ext) {
  return { js: 'text/javascript', mjs: 'text/javascript', ts: 'text/typescript', tsx: 'text/typescript', jsx: 'text/javascript', py: 'text/x-python', go: 'text/x-go', rs: 'text/x-rust', java: 'text/x-java', c: 'text/x-c', cpp: 'text/x-c++', h: 'text/x-c', cs: 'text/x-csharp', php: 'text/x-php', rb: 'text/x-ruby', sh: 'text/x-shellscript', bash: 'text/x-shellscript', ps1: 'text/x-powershell', html: 'text/html', htm: 'text/html', css: 'text/css', scss: 'text/x-scss', sql: 'text/x-sql', xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml', svg: 'image/svg+xml', md: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values', txt: 'text/plain', log: 'text/plain', json: 'application/json' }[ext] || 'text/plain';
}

/* ------------------------------------------------------------------ */
/* 图片元数据                                                          */
/* ------------------------------------------------------------------ */
function imageMeta(kind, bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const meta = { format: kind };
  try {
    if (kind === 'png' && bytes.length >= 24) {
      meta.width = dv.getUint32(16);
      meta.height = dv.getUint32(20);
      meta.bitDepth = bytes[24];
      meta.colorType = bytes[25];
      meta.animated = ascii(bytes, 37, 4) === 'acTL';
    } else if (kind === 'gif' && bytes.length >= 10) {
      meta.width = dv.getUint16(6, true);
      meta.height = dv.getUint16(8, true);
      meta.animated = /NETSCAPE2\.0/.test(ascii(bytes, 0, Math.min(bytes.length, 4096)));
    } else if (kind === 'jpeg') {
      let i = 2;
      while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) {
          i += 1;
          continue;
        }
        const marker = bytes[i + 1];
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
          i += 2;
          continue;
        }
        const len = dv.getUint16(i + 2);
        if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
          meta.height = dv.getUint16(i + 5);
          meta.width = dv.getUint16(i + 7);
          meta.bitDepth = bytes[i + 4];
          meta.components = bytes[i + 9];
          break;
        }
        if (bytes[i + 1] === 0xda) break;
        i += 2 + len;
      }
    } else if (kind === 'webp' && bytes.length >= 30) {
      const fourcc = ascii(bytes, 12, 4);
      if (fourcc === 'VP8X') {
        meta.width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
        meta.height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      } else if (fourcc === 'VP8 ' && bytes.length >= 30) {
        meta.width = dv.getUint16(26, true) & 0x3fff;
        meta.height = dv.getUint16(28, true) & 0x3fff;
      } else if (fourcc === 'VP8L' && bytes.length >= 25) {
        const bits = dv.getUint32(21, true);
        meta.width = (bits & 0x3fff) + 1;
        meta.height = ((bits >> 14) & 0x3fff) + 1;
      }
    } else if (kind === 'bmp' && bytes.length >= 26) {
      meta.width = Math.abs(dv.getInt32(18, true));
      meta.height = Math.abs(dv.getInt32(22, true));
      meta.bitDepth = dv.getUint16(28, true);
    } else if (kind === 'ico' && bytes.length >= 22) {
      meta.images = dv.getUint16(4, true);
      meta.width = bytes[6] || 256;
      meta.height = bytes[7] || 256;
    }
  } catch {
    /* 元数据不完整 */
  }
  return meta;
}

/* ------------------------------------------------------------------ */
/* Office / PDF 文本提取                                               */
/* ------------------------------------------------------------------ */
async function extractDocx(bytes) {
  const entries = await readZip(bytes);
  const targets = entries.filter((e) => !e.dir && /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/i.test(e.name));
  targets.sort((a, b) => (a.name === 'word/document.xml' ? -1 : 0) - (b.name === 'word/document.xml' ? -1 : 0));
  const parts = [];
  for (const e of targets) {
    if (e.uncompressedSize > MAX_EXTRACT_BYTES) continue;
    const data = await extractZipEntry(e, { maxBytes: MAX_EXTRACT_BYTES });
    const xml = new TextDecoder('utf-8').decode(data);
    let text = stripXmlTags(xml);
    if (e.name !== 'word/document.xml') text = `\n[${e.name.split('/').pop()}]\n` + text;
    parts.push(text);
  }
  const text = collapseBlank(parts.join('\n'));
  const docXml = targets.length ? new TextDecoder('utf-8').decode(await extractZipEntry(targets.find((e) => e.name === 'word/document.xml') || targets[0], { maxBytes: MAX_EXTRACT_BYTES })) : '';
  return { text, metadata: { paragraphs: (docXml.match(/<w:p[ >]/g) || []).length, tables: (docXml.match(/<w:tbl>/g) || []).length, hasImages: entries.some((e) => /^word\/media\//.test(e.name)), entries: entries.length } };
}

function parseSharedStrings(xml) {
  const out = [];
  const re = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = re.exec(xml))) {
    const parts = [];
    const tre = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let tm;
    while ((tm = tre.exec(m[1]))) parts.push(decodeXml(tm[1]));
    out.push(parts.join(''));
  }
  return out;
}

function colIndexFromRef(ref) {
  const m = String(ref || '').match(/^([A-Z]+)/i);
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

async function extractXlsx(bytes) {
  const entries = await readZip(bytes);
  const map = new Map(entries.map((e) => [e.name.replace(/\\/g, '/'), e]));
  const readText = async (name) => {
    const e = map.get(name);
    if (!e) return '';
    return new TextDecoder('utf-8').decode(await extractZipEntry(e, { maxBytes: MAX_EXTRACT_BYTES }));
  };
  const shared = parseSharedStrings(await readText('xl/sharedStrings.xml'));
  const wb = await readText('xl/workbook.xml');
  const relsXml = await readText('xl/_rels/workbook.xml.rels');
  const rels = {};
  for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = (m[0].match(/\bId="([^"]+)"/) || [])[1];
    const target = (m[0].match(/\bTarget="([^"]+)"/) || [])[1];
    if (id && target) rels[id] = target.replace(/^\/+/, '').replace(/^xl\//, '');
  }
  const sheets = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = decodeXml((m[0].match(/\bname="([^"]*)"/) || [])[1] || `Sheet${sheets.length + 1}`);
    const rid = (m[0].match(/\br:id="([^"]+)"/) || [])[1] || (m[0].match(/\bid="([^"]+)"/) || [])[1];
    let target = rels[rid] || '';
    if (target && !target.startsWith('worksheets/')) target = target.replace(/^\/?xl\//, '');
    sheets.push({ name, path: target ? 'xl/' + target : '' });
  }
  if (!sheets.length) {
    for (const e of entries.filter((x) => /^xl\/worksheets\/sheet\d+\.xml$/.test(x.name)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) sheets.push({ name: baseName(e.name), path: e.name });
  }
  const out = [];
  const metaSheets = [];
  for (const sh of sheets) {
    let xml = '';
    try {
      if (sh.path) xml = await readText(sh.path);
      if (!xml) {
        const alt = entries.find((e) => new RegExp(`^xl/worksheets/sheet\\d+\\.xml$`).test(e.name) && e.name.endsWith(baseName(sh.path)));
        if (alt) xml = new TextDecoder('utf-8').decode(await extractZipEntry(alt, { maxBytes: MAX_EXTRACT_BYTES }));
      }
    } catch {
      xml = '';
    }
    const rows = [];
    for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      let auto = 0;
      for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cm[1] || '';
        const inner = cm[2] || '';
        const ref = (attrs.match(/\br="([^"]+)"/) || [])[1];
        const t = (attrs.match(/\bt="([^"]+)"/) || [])[1] || '';
        let ci = colIndexFromRef(ref);
        if (ci < 0) ci = auto;
        auto = ci + 1;
        let val = '';
        if (t === 'inlineStr') {
          const parts = [];
          for (const tm of inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) parts.push(decodeXml(tm[1]));
          val = parts.join('');
        } else {
          const vm = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
          const raw = vm ? decodeXml(vm[1]) : '';
          if (t === 's') val = shared[Number(raw)] ?? '';
          else if (t === 'b') val = raw === '1' ? 'TRUE' : 'FALSE';
          else val = raw;
        }
        if (val !== '') cells[ci] = String(val).replace(/\r?\n/g, ' ');
      }
      if (cells.length) rows.push(cells.map((v) => v ?? '').join('\t'));
    }
    metaSheets.push({ name: sh.name, rows: rows.length, path: sh.path });
    out.push(`## 工作表：${sh.name}\n${rows.join('\n')}`);
  }
  return { text: out.join('\n\n'), metadata: { sheets: metaSheets, sharedStrings: shared.length } };
}

async function extractPptx(bytes) {
  const entries = await readZip(bytes);
  const slides = entries
    .filter((e) => !e.dir && /^ppt\/slides\/slide\d+\.xml$/.test(e.name))
    .sort((a, b) => Number((a.name.match(/slide(\d+)\.xml/) || [])[1]) - Number((b.name.match(/slide(\d+)\.xml/) || [])[1]));
  const parts = [];
  for (let i = 0; i < slides.length; i++) {
    const xml = new TextDecoder('utf-8').decode(await extractZipEntry(slides[i], { maxBytes: MAX_EXTRACT_BYTES }));
    let text = xml.replace(/<a:br[^>]*\/>/g, '\n').replace(/<\/a:p>/g, '\n').replace(/<\/a:tr>/g, '\n').replace(/<\/a:tc>/g, '\t').replace(/<[^>]+>/g, '');
    text = decodeXml(text).replace(/[ \t]+\n/g, '\n').replace(/\n{2,}/g, '\n').trim();
    parts.push(`## 幻灯片 ${i + 1}\n${text}`);
  }
  const notes = entries.filter((e) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(e.name)).length;
  return { text: parts.join('\n\n'), metadata: { slides: slides.length, notes, entries: entries.length } };
}

async function inflateZlib(bytes) {
  if (typeof DecompressionStream !== 'function') throw new Error('当前环境不支持 PDF 流解压');
  let input = bytes;
  // 某些 PDF 流缺少 zlib 头（raw deflate），先按 zlib 解，失败再试 raw
  for (const fmt of ['deflate', 'deflate-raw']) {
    try {
      const ds = new DecompressionStream(fmt);
      const ab = await new Response(new Blob([input]).stream().pipeThrough(ds)).arrayBuffer();
      return new Uint8Array(ab);
    } catch {
      /* try next */
    }
  }
  throw new Error('无法解压 PDF 流');
}

function pdfLiteralString(raw) {
  // raw 不含两侧括号
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    let c = raw[i];
    if (c === '\\') {
      const n = raw[++i];
      if (n === undefined) break;
      if (n === 'n') bytes.push(10);
      else if (n === 'r') bytes.push(13);
      else if (n === 't') bytes.push(9);
      else if (n === 'b') bytes.push(8);
      else if (n === 'f') bytes.push(12);
      else if (n === '(' || n === ')' || n === '\\') bytes.push(n.charCodeAt(0));
      else if (n === '\r' || n === '\n') {
        if (n === '\r' && raw[i + 1] === '\n') i += 1;
      } else if (/[0-7]/.test(n)) {
        let oct = n;
        for (let k = 0; k < 2 && /[0-7]/.test(raw[i + 1] ?? ''); k++) oct += raw[++i];
        bytes.push(parseInt(oct, 8) & 0xff);
      } else bytes.push(n.charCodeAt(0));
    } else {
      bytes.push(c.charCodeAt(0));
    }
  }
  // UTF-16BE BOM
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    let s = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) s += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    return s;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
  } catch {
    return new TextDecoder('latin1').decode(new Uint8Array(bytes));
  }
}

/** 极简 PDF 内容流文本提取：支持 Tj / TJ / 单双引号串及 Td / TD / T* / ET 换行。 */
export function extractPdfContentText(content) {
  let out = '';
  let operands = [];
  let lastWasText = false;
  let i = 0;
  const len = content.length;
  const newline = () => {
    if (out && !out.endsWith('\n')) out += '\n';
  };
  const appendText = (t) => {
    if (!t) return;
    out += t;
    lastWasText = true;
  };
  while (i < len) {
    const c = content[i];
    if (c === '%') {
      while (i < len && content[i] !== '\n' && content[i] !== '\r') i++;
      continue;
    }
    if (c === '(') {
      let depth = 1;
      let j = i + 1;
      let raw = '';
      while (j < len && depth > 0) {
        const ch = content[j];
        if (ch === '\\') {
          raw += ch + (content[j + 1] ?? '');
          j += 2;
          continue;
        }
        if (ch === '(') depth++;
        else if (ch === ')') {
          depth--;
          if (depth === 0) break;
        }
        raw += ch;
        j++;
      }
      operands.push({ type: 'string', value: pdfLiteralString(raw) });
      i = j + 1;
      continue;
    }
    if (c === '<' && content[i + 1] !== '<') {
      const end = content.indexOf('>', i + 1);
      if (end > i) {
        const hexStr = content.slice(i + 1, end).replace(/\s+/g, '');
        let s = '';
        if (/^[0-9a-fA-F]+$/.test(hexStr) && hexStr.length >= 2) {
          const padded = hexStr.length % 2 ? hexStr + '0' : hexStr;
          if (padded.startsWith('FEFF')) {
            for (let k = 4; k + 3 < padded.length; k += 4) s += String.fromCharCode(parseInt(padded.slice(k, k + 4), 16));
          } else {
            try {
              const arr = new Uint8Array(padded.length / 2);
              for (let k = 0; k < arr.length; k++) arr[k] = parseInt(padded.slice(k * 2, k * 2 + 2), 16);
              s = new TextDecoder('utf-8', { fatal: true }).decode(arr);
            } catch {
              for (let k = 0; k + 1 < padded.length; k += 2) s += String.fromCharCode(parseInt(padded.slice(k, k + 2), 16));
            }
          }
        }
        operands.push({ type: 'string', value: s });
        i = end + 1;
        continue;
      }
      i++;
      continue;
    }
    if (c === '[') {
      let depth = 1;
      let j = i + 1;
      let raw = '';
      while (j < len && depth > 0) {
        const ch = content[j];
        if (ch === '\\') {
          raw += ch + (content[j + 1] ?? '');
          j += 2;
          continue;
        }
        if (ch === '[') depth++;
        else if (ch === ']') {
          depth--;
          if (depth === 0) break;
        }
        raw += ch;
        j++;
      }
      operands.push({ type: 'array', value: raw });
      i = j + 1;
      continue;
    }
    if (c === ']' || c === '>' || c === ')' || c === '{' || c === '}') {
      i++;
      continue;
    }
    if (c === '/' ) {
      let j = i + 1;
      while (j < len && !/[\s()<>\[\]{}/%]/.test(content[j])) j++;
      operands.push({ type: 'name', value: content.slice(i, j) });
      i = j;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    let j = i;
    while (j < len && !/[\s()<>\[\]{}/%]/.test(content[j])) j++;
    const tok = content.slice(i, j);
    i = j;
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok)) {
      operands.push({ type: 'number', value: Number(tok) });
      continue;
    }
    // 操作符
    if (tok === 'Tj' || tok === "'" || tok === '"') {
      if (tok !== 'Tj') newline();
      const s = [...operands].reverse().find((o) => o.type === 'string');
      if (s) appendText(s.value);
      if (tok === "'" || tok === '"') newline();
    } else if (tok === 'TJ') {
      const arr = [...operands].reverse().find((o) => o.type === 'array');
      if (arr) {
        // 解析数组里的字符串与字距
        const raw = arr.value;
        let k = 0;
        let line = '';
        while (k < raw.length) {
          if (raw[k] === '(') {
            let depth = 1;
            let m = k + 1;
            let body = '';
            while (m < raw.length && depth > 0) {
              const ch = raw[m];
              if (ch === '\\') {
                body += ch + (raw[m + 1] ?? '');
                m += 2;
                continue;
              }
              if (ch === '(') depth++;
              else if (ch === ')') {
                depth--;
                if (depth === 0) break;
              }
              body += ch;
              m++;
            }
            line += pdfLiteralString(body);
            k = m + 1;
          } else if (raw[k] === '<') {
            const e = raw.indexOf('>', k);
            if (e > k) {
              const hexStr = raw.slice(k + 1, e).replace(/\s+/g, '');
              let s = '';
              for (let q = 0; q + 1 < hexStr.length; q += 2) s += String.fromCharCode(parseInt(hexStr.slice(q, q + 2), 16));
              line += s;
              k = e + 1;
            } else k++;
          } else if (raw[k] === '-' || /\d/.test(raw[k])) {
            let e = k + 1;
            while (e < raw.length && /[\d.-]/.test(raw[e])) e++;
            const num = Number(raw.slice(k, e));
            if (Number.isFinite(num) && num < -120) line += ' ';
            k = e;
          } else k++;
        }
        appendText(line);
      }
    } else if (tok === 'Td' || tok === 'TD' || tok === 'T*' || tok === 'ET' || tok === 'Tm' || tok === 'BT') {
      if (tok === 'T*' || tok === 'ET' || tok === 'Tm') newline();
      else {
        // Td 的纵向位移很大时换行
        const nums = operands.filter((o) => o.type === 'number');
        const ty = nums.length >= 2 ? nums[nums.length - 1].value : 0;
        if (Math.abs(Number(ty)) > 2) newline();
        else if (lastWasText && out && !/[\s]$/.test(out)) out += ' ';
      }
      if (tok === 'ET') lastWasText = false;
    } else if (tok === 'BI') {
      // 跳过内联图像
      const ei = content.indexOf('EI', i);
      if (ei > 0) i = ei + 2;
    }
    operands = [];
  }
  return out;
}

async function extractPdf(bytes) {
  const raw = new TextDecoder('latin1').decode(bytes);
  const pages = (raw.match(/\/Type\s*\/Page\b/g) || []).length || undefined;
  const titleM = raw.match(/\/Title\s*\(([^)]{0,300})\)/);
  const meta = { pages, title: titleM ? pdfLiteralString(titleM[1]) : undefined, encrypted: /\/Encrypt\b/.test(raw) };
  const chunks = [];
  let pos = 0;
  let streams = 0;
  let decoded = 0;
  let failed = 0;
  const limit = Math.min(bytes.length, 24 * 1024 * 1024);
  let text = '';
  while (pos < limit && text.length < MAX_TEXT_CHARS) {
    const sIdx = raw.indexOf('stream', pos);
    if (sIdx < 0 || sIdx >= limit) break;
    // 排除 endstream 中的 stream
    if (sIdx >= 3 && raw.slice(sIdx - 3, sIdx) === 'end') {
      pos = sIdx + 6;
      continue;
    }
    let dataStart = sIdx + 6;
    if (raw[dataStart] === '\r' && raw[dataStart + 1] === '\n') dataStart += 2;
    else if (raw[dataStart] === '\n' || raw[dataStart] === '\r') dataStart += 1;
    const eIdx = raw.indexOf('endstream', dataStart);
    if (eIdx < 0) break;
    let dataEnd = eIdx;
    while (dataEnd > dataStart && (raw[dataEnd - 1] === '\n' || raw[dataEnd - 1] === '\r')) dataEnd--;
    const dict = raw.slice(Math.max(0, sIdx - 1200), sIdx);
    const streamBytes = bytes.subarray(dataStart, dataEnd);
    streams += 1;
    pos = eIdx + 9;
    let data = null;
    if (/\/FlateDecode\b/.test(dict)) {
      try {
        data = await inflateZlib(streamBytes);
        decoded += 1;
      } catch {
        failed += 1;
        continue;
      }
    } else if (/\/Filter\b/.test(dict)) {
      failed += 1;
      continue; // DCT/JPX/LZW 等非文本流跳过
    } else {
      data = streamBytes;
    }
    const content = new TextDecoder('latin1').decode(data);
    if (!/\b(BT|Tj|TJ|Tf)\b/.test(content)) continue;
    const t = extractPdfContentText(content);
    if (t.trim()) chunks.push(t.trim());
    text = chunks.join('\n');
  }
  const final = collapseBlank(text);
  meta.streams = streams;
  meta.decodedStreams = decoded;
  meta.failedStreams = failed;
  if (!final) meta.note = '未能从内容流提取到可读文本（可能为扫描件、自定义字形映射或加密 PDF）';
  return { text: final, metadata: meta };
}

/* ------------------------------------------------------------------ */
/* 压缩包                                                             */
/* ------------------------------------------------------------------ */
function isSuspiciousEntryPath(name) {
  const n = String(name || '').replace(/\\/g, '/');
  return /^([A-Za-z]:|\/)/.test(n) || /(^|\/)\.\.(\/|$)/.test(n) || /\u0000/.test(n);
}
function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB';
  return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}
function looksTextEntry(name, data) {
  const ext = extOf(name);
  if (CODE_EXT.has(ext) || TEXT_DOC_EXT.has(ext)) return true;
  if (['svg', 'html', 'htm'].includes(ext)) return true;
  const sample = data.subarray(0, Math.min(data.length, 4096));
  return !!decodeBytes(sample) && !sample.includes(0);
}
function addFinding(result, severity, id, title, detail) {
  result.risk.findings.push({ severity, id, title, detail });
  const score = severity === 'high' ? 35 : severity === 'medium' ? 18 : severity === 'low' ? 6 : 0;
  result.risk.score += score;
}

async function analyzeZipArchive(bytes, result, ext) {
  let entries;
  try {
    entries = await readZip(bytes, { maxEntries: 8192 });
  } catch (e) {
    addFinding(result, 'medium', 'archive-unreadable', '压缩包结构异常', String(e?.message || e));
    result.risk.level = 'medium';
    result.metadata.archive = { error: String(e?.message || e) };
    return;
  }
  let totalUncompressed = 0;
  let totalCompressed = 0;
  const badPaths = [];
  const encrypted = [];
  const executables = [];
  const nested = [];
  let bombRatioSuspect = 0;
  for (const e of entries) {
    totalUncompressed += e.uncompressedSize;
    totalCompressed += e.compressedSize;
    if (isSuspiciousEntryPath(e.name)) badPaths.push(e.name);
    if (e.encrypted) encrypted.push(e.name);
    const eext = extOf(e.name);
    if (EXEC_EXT.has(eext) && !['js', 'jar'].includes(eext) && !e.dir) executables.push(e.name);
    if (ARCHIVE_EXT.has(eext) && eext !== 'jar' && !e.dir) nested.push(e.name);
    if (e.uncompressedSize > 2 * 1024 * 1024 && e.compressedSize > 0 && e.uncompressedSize / e.compressedSize > 250) bombRatioSuspect += 1;
  }
  const archiveMeta = {
    format: ext === 'zip' || !ext ? 'zip' : ext,
    entries: entries.length,
    totalUncompressed,
    totalCompressed,
    encryptedCount: encrypted.length,
    pathTraversal: badPaths.slice(0, 20),
    executables: executables.slice(0, 40),
    nestedArchives: nested.slice(0, 40),
    listing: entries.slice(0, 400).map((e) => ({ path: e.name, dir: e.dir, size: e.uncompressedSize, compressedSize: e.compressedSize, encrypted: e.encrypted, method: e.method })),
    listingTruncated: entries.length > 400,
  };
  result.metadata.archive = archiveMeta;
  if (entries.length > 2048) addFinding(result, 'medium', 'archive-many-entries', '压缩包条目过多', `共 ${entries.length} 个条目，可能为压缩炸弹或大量小文件`);
  if (totalUncompressed > MAX_ARCHIVE_TOTAL) addFinding(result, 'high', 'archive-bomb-size', '疑似压缩炸弹（解压总量过大）', `声明解压总量 ${fmtBytes(totalUncompressed)}，超过安全上限 ${fmtBytes(MAX_ARCHIVE_TOTAL)}`);
  else if (bombRatioSuspect > 0) addFinding(result, 'medium', 'archive-bomb-ratio', '高压缩比条目', `${bombRatioSuspect} 个条目的压缩比超过 250 倍，已限制展开`);
  if (badPaths.length) addFinding(result, 'high', 'archive-path-traversal', '路径穿越条目（Zip Slip）', `发现 ${badPaths.length} 个绝对路径或 ../ 条目，已拒绝展开：${badPaths.slice(0, 3).join('、')}`);
  if (encrypted.length) addFinding(result, 'medium', 'archive-encrypted', '包含加密条目', `${encrypted.length} 个条目已加密，沙箱不会尝试破解`);
  if (executables.length) addFinding(result, 'high', 'archive-executable', '压缩包内含可执行载荷', `${executables.length} 个：${executables.slice(0, 5).join('、')}`);
  if (nested.length) addFinding(result, 'low', 'archive-nested', '包含嵌套压缩包', `${nested.length} 个嵌套归档未递归展开`);

  // 只读展开安全的文本 / 代码条目
  const extracted = [];
  let extractedBytes = 0;
  let totalChars = 0;
  const parts = [];
  const textEntries = entries.filter((e) => !e.dir && !e.encrypted && !isSuspiciousEntryPath(e.name) && e.method !== undefined && e.uncompressedSize <= MAX_EXTRACT_BYTES);
  for (const e of textEntries) {
    if (extracted.length >= MAX_EXTRACT_ENTRIES || extractedBytes >= MAX_EXTRACT_BYTES || totalChars >= MAX_TEXT_CHARS) break;
    const eext = extOf(e.name);
    if (!TEXT_DOC_EXT.has(eext) && !CODE_EXT.has(eext) && !['svg', 'html', 'htm'].includes(eext)) {
      // 无扩展名的小文件按魔数嗅探文本
      if (eext || e.uncompressedSize > 2 * 1024 * 1024) continue;
    }
    if (e.uncompressedSize > MAX_EXTRACT_BYTES) continue;
    try {
      const data = await extractZipEntry(e, { maxBytes: MAX_EXTRACT_BYTES });
      if (!looksTextEntry(e.name, data)) continue;
      const dec = decodeBytes(data.subarray(0, Math.min(data.length, 2 * 1024 * 1024)));
      if (!dec) continue;
      extractedBytes += data.length;
      const remain = Math.max(0, MAX_TEXT_CHARS - totalChars);
      const cut = dec.text.slice(0, Math.min(remain, 200000));
      totalChars += cut.length;
      parts.push(`### 条目：${e.name}（${fmtBytes(e.uncompressedSize)}）\n${cut}`);
      extracted.push({ path: e.name, size: e.uncompressedSize, extractedChars: cut.length });
    } catch (err) {
      result.warnings.push(`条目 ${e.name} 展开失败：${String(err?.message || err).slice(0, 120)}`);
    }
  }
  archiveMeta.extracted = extracted;
  if (entries.length && !entries.some((e) => e.dir)) archiveMeta.listingTruncated = archiveMeta.listingTruncated;
  const header = `压缩包 ${result.name}：${entries.length} 个条目，解压总量 ${fmtBytes(totalUncompressed)}。\n\n`;
  result.text = header + parts.join('\n\n');
  if (result.text.length > MAX_TEXT_CHARS) result.text = result.text.slice(0, MAX_TEXT_CHARS);
  result.truncated = totalChars >= MAX_TEXT_CHARS;
}

async function inflateGzipLimited(bytes, maxBytes = MAX_EXTRACT_BYTES) {
  if (typeof DecompressionStream !== 'function') throw new Error('当前环境不支持 GZIP 解压');
  const ds = new DecompressionStream('gzip');
  const reader = new Blob([bytes]).stream().pipeThrough(ds).getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      throw new Error(`解压数据超过安全上限 ${fmtBytes(maxBytes)}`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let p = 0;
  for (const c of chunks) {
    out.set(c, p);
    p += c.length;
  }
  return out;
}

function parseTar(data) {
  const entries = [];
  let off = 0;
  let total = 0;
  while (off + 512 <= data.length && entries.length < MAX_ARCHIVE_ENTRIES) {
    const header = data.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    let name = ascii(header, 0, 100).replace(/\0.*$/, '');
    const prefix = ascii(header, 345, 155).replace(/\0.*$/, '');
    if (prefix) name = prefix + '/' + name;
    const sizeStr = ascii(header, 124, 12).replace(/\0.*$/, '').trim();
    const size = parseInt(sizeStr, 8) || 0;
    const type = String.fromCharCode(header[156] || 48);
    const dataStart = off + 512;
    const dir = type === '5' || /\/$/.test(name);
    const entry = { name, dir, size, type, offset: dataStart };
    entries.push(entry);
    total += size;
    off = dataStart + Math.ceil(size / 512) * 512;
  }
  return { entries, total };
}

async function analyzeGzipOrTar(bytes, result, kind) {
  if (kind === 'tar') {
    const { entries, total } = parseTar(bytes);
    return analyzeTarEntries(bytes, entries, total, result);
  }
  // gzip：ISIZE 仅保留低 32 位，只作提示；实际用限量流式解压
  let data;
  try {
    data = await inflateGzipLimited(bytes, MAX_EXTRACT_BYTES);
  } catch (e) {
    addFinding(result, 'high', 'archive-bomb', 'GZIP 解压超过安全上限或数据损坏', String(e?.message || e));
    result.text = `GZIP 数据无法安全展开：${String(e?.message || e)}`;
    result.metadata.archive = { format: 'gzip', error: String(e?.message || e) };
    return;
  }
  if (data.length >= 265 && ascii(data, 257, 5) === 'ustar') {
    const { entries, total } = parseTar(data);
    result.metadata.archive = { format: 'tar.gz' };
    return analyzeTarEntries(data, entries, total, result, bytes.length);
  }
  const dec = decodeBytes(data.subarray(0, Math.min(data.length, 2 * 1024 * 1024)));
  result.metadata.archive = { format: 'gzip', innerName: stripExt(result.name), decompressedSize: data.length };
  if (dec) {
    const cut = clipText(dec.text, MAX_TEXT_CHARS);
    result.text = cut.text;
    result.truncated = cut.truncated;
    result.category = 'archive';
    result.detected = { ...result.detected, innerKind: 'text' };
  } else {
    result.text = `[GZIP 解压得到 ${fmtBytes(data.length)} 二进制数据，未执行其中的任何内容]`;
  }
}

async function analyzeTarEntries(data, entries, total, result, compressedSize = null) {
  const badPaths = entries.filter((e) => isSuspiciousEntryPath(e.name)).map((e) => e.name);
  const executables = entries.filter((e) => EXEC_EXT.has(extOf(e.name)) && !['js', 'jar'].includes(extOf(e.name))).map((e) => e.name);
  result.metadata.archive = { ...(result.metadata.archive || {}), format: compressedSize != null ? 'tar.gz' : 'tar', entries: entries.length, totalUncompressed: total, pathTraversal: badPaths.slice(0, 20), executables: executables.slice(0, 40), listing: entries.slice(0, 400).map((e) => ({ path: e.name, dir: e.dir, size: e.size })), listingTruncated: entries.length > 400 };
  if (total > MAX_ARCHIVE_TOTAL) addFinding(result, 'high', 'archive-bomb-size', '疑似压缩炸弹（解压总量过大）', `声明解压总量 ${fmtBytes(total)}`);
  else if (compressedSize && total > 10 * 1024 * 1024 && total / compressedSize > 250) addFinding(result, 'medium', 'archive-bomb-ratio', '高压缩比归档', `压缩比约 ${Math.round(total / compressedSize)} 倍`);
  if (badPaths.length) addFinding(result, 'high', 'archive-path-traversal', '路径穿越条目（Tar Slip）', badPaths.slice(0, 3).join('、'));
  if (executables.length) addFinding(result, 'high', 'archive-executable', '归档内含可执行载荷', executables.slice(0, 5).join('、'));
  let extracted = 0;
  let chars = 0;
  const parts = [];
  for (const e of entries) {
    if (extracted >= MAX_EXTRACT_ENTRIES || chars >= MAX_TEXT_CHARS) break;
    if (e.dir || e.size <= 0 || e.size > 8 * 1024 * 1024 || isSuspiciousEntryPath(e.name)) continue;
    const ext = extOf(e.name);
    if (!CODE_EXT.has(ext) && !TEXT_DOC_EXT.has(ext)) continue;
    const slice = data.subarray(e.offset, e.offset + e.size);
    const dec = decodeBytes(slice);
    if (!dec) continue;
    const cut = dec.text.slice(0, Math.min(180000, MAX_TEXT_CHARS - chars));
    chars += cut.length;
    extracted += 1;
    parts.push(`### 条目：${e.name}（${fmtBytes(e.size)}）\n${cut}`);
  }
  result.metadata.archive.extracted = entries.filter((e) => CODE_EXT.has(extOf(e.name)) || TEXT_DOC_EXT.has(extOf(e.name))).slice(0, extracted).map((e) => e.name);
  result.text = `归档 ${result.name}：${entries.length} 个条目，解压总量 ${fmtBytes(total)}。\n\n` + parts.join('\n\n');
  result.truncated = chars >= MAX_TEXT_CHARS;
}

/* ------------------------------------------------------------------ */
/* PE / 可执行文件静态分析                                             */
/* ------------------------------------------------------------------ */
function extractStrings(bytes, { minAscii = 4, maxAscii = 400, maxCount = 500, start = 0, end = bytes.length } = {}) {
  const out = [];
  const limit = Math.min(end, bytes.length);
  let i = Math.max(0, start);
  let cur = '';
  for (; i < limit && out.length < maxCount; i++) {
    const b = bytes[i];
    if (b >= 0x20 && b < 0x7f) {
      cur += String.fromCharCode(b);
    } else {
      if (cur.length >= minAscii && cur.length <= maxAscii) out.push(cur);
      cur = '';
      if (out.length >= maxCount) break;
    }
  }
  if (cur.length >= minAscii && cur.length <= maxAscii && out.length < maxCount) out.push(cur);
  // UTF-16LE 可读字符串
  let j = Math.max(0, start);
  let u = '';
  for (; j + 1 < limit && out.length < maxCount; j += 2) {
    const lo = bytes[j];
    const hi = bytes[j + 1];
    if (hi === 0 && lo >= 0x20 && lo < 0x7f) u += String.fromCharCode(lo);
    else {
      if (u.length >= minAscii && u.length <= maxAscii) out.push(u);
      u = '';
      if (out.length >= maxCount) break;
    }
  }
  if (u.length >= minAscii && u.length <= maxAscii && out.length < maxCount) out.push(u);
  return out;
}

function analyzeScriptOrPackage(bytes, result, ext) {
  result.category = 'executable';
  result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'script-static', notes: ['脚本 / 安装包不会被执行；仅做文本读取与静态危险信号扫描'] };
  const dec = decodeBytes(bytes.subarray(0, Math.min(bytes.length, 2 * 1024 * 1024)));
  const text = dec?.text || '';
  const signals = [];
  if (/powershell(?:\.exe)?\s+[^\n]{0,120}(?:-enc|-encodedcommand|-nop|-w\s+hidden|bypass|downloadstring|invoke-expression|iex\b)/i.test(text)) signals.push('PowerShell 隐藏/编码/绕过执行');
  if (/\b(?:certutil|bitsadmin)\b[^\n]{0,120}-(?:urlcache|decode|transfer)|-encodedcommand/i.test(text)) signals.push('系统工具下载或解码');
  if (/\b(?:wscript|cscript|mshta|regsvr32|rundll32)\b[^\n]{0,120}(?:javascript:|http|scrobj|\.sct|\.hta)/i.test(text)) signals.push('LOLBin 代理执行');
  if (/\bInvoke-WebRequest\b|\bInvoke-RestMethod\b|\bDownloadFile\b|\bDownloadString\b|\bcurl\s+-/i.test(text)) signals.push('网络下载');
  if (/\b(?:cmd(?:\.exe)?\s+\/c|Start-Process|ShellExecute|WScript\.Shell|CreateObject\s*\(\s*["']WScript\.Shell)/i.test(text)) signals.push('启动子进程/Shell');
  if (/\b(?:FromBase64String|\[Convert\]::FromBase64String|base64\s+-d|certutil\s+-decode)\b/i.test(text)) signals.push('Base64 解码');
  if (/\b(?:reg\s+add|New-ItemProperty|Set-ItemProperty)[^\n]{0,100}(?:Run|Services|RunOnce)/i.test(text)) signals.push('注册表持久化');
  if (signals.length >= 2) addFinding(result, 'high', 'script-chain', '脚本包含多条可疑执行链', signals.join('；'));
  else if (signals.length === 1) addFinding(result, 'medium', 'script-signal', '脚本包含可疑指令', signals.join('；'));
  result.metadata.executable = { format: ext, signals, chars: text.length };
  const excerpt = clipText(text, 200000);
  result.text = `[可执行脚本静态检查，未执行]\n类型：${result.detected.label}\n可疑信号：${signals.join('；') || '未命中规则'}\n\n${excerpt.text}`;
  result.truncated = excerpt.truncated;
}

export function analyzePE(bytes, result) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pe = { format: 'PE', warnings: [] };
  try {
    if (bytes.length < 64 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) throw new Error('缺少 MZ 头');
    const peOff = dv.getUint32(0x3c, true);
    if (peOff + 24 > bytes.length || ascii(bytes, peOff, 4) !== 'PE\0\0') throw new Error('MZ 头之后没有有效的 PE 签名（可能是 DOS 程序或损坏文件）');
    const coff = peOff + 4;
    const machine = dv.getUint16(coff, true);
    const sectionsCount = dv.getUint16(coff + 2, true);
    const timestamp = dv.getUint32(coff + 4, true);
    const optSize = dv.getUint16(coff + 16, true);
    const characteristics = dv.getUint16(coff + 18, true);
    const opt = coff + 20;
    if (opt + optSize > bytes.length) throw new Error('可选头越界');
    const magic = dv.getUint16(opt, true);
    const is64 = magic === 0x20b;
    if (magic !== 0x10b && magic !== 0x20b) throw new Error('未知的可选头魔数 ' + hex(magic));
    const entryRVA = dv.getUint32(opt + 16, true);
    let imageBase;
    if (is64 && opt + 32 <= bytes.length) imageBase = '0x' + dv.getBigUint64(opt + 24, true).toString(16).toUpperCase();
    else imageBase = hex(dv.getUint32(opt + 28, true), 8);
    const subsystem = dv.getUint16(opt + 68, true);
    const dllChars = dv.getUint16(opt + 70, true);
    const numberOfRvaAndSizes = dv.getUint32(opt + (is64 ? 108 : 92), true);
    const dirBase = opt + (is64 ? 112 : 96);
    const dataDir = (idx) => {
      if (idx >= numberOfRvaAndSizes) return { rva: 0, size: 0 };
      const off = dirBase + idx * 8;
      if (off + 8 > opt + optSize) return { rva: 0, size: 0 };
      return { rva: dv.getUint32(off, true), size: dv.getUint32(off + 4, true) };
    };
    Object.assign(pe, {
      format: is64 ? 'PE32+' : 'PE32',
      machine: hex(machine, 4),
      machineName: MACHINES[machine] || 'Unknown',
      timestamp: timestamp ? new Date(timestamp * 1000).toISOString() : null,
      characteristics: { raw: hex(characteristics, 4), executableImage: !!(characteristics & 0x0002), dll: !!(characteristics & 0x2000), largeAddressAware: !!(characteristics & 0x0020), system: !!(characteristics & 0x1000) },
      entryPoint: hex(entryRVA),
      imageBase,
      subsystem: SUBSYSTEMS[subsystem] || String(subsystem),
      dllCharacteristics: { raw: hex(dllChars, 4), aslr: !!(dllChars & 0x40), dep: !!(dllChars & 0x100), cfg: !!(dllChars & 0x4000), nxCompat: !!(dllChars & 0x100), noSeh: !!(dllChars & 0x800) },
    });
    // 节区
    const secStart = opt + optSize;
    const sections = [];
    let maxRawEnd = 0;
    for (let i = 0; i < sectionsCount && i < 256; i++) {
      const off = secStart + i * 40;
      if (off + 40 > bytes.length) break;
      const name = ascii(bytes, off, 8).replace(/\0.*$/, '');
      const virtualSize = dv.getUint32(off + 8, true);
      const virtualAddress = dv.getUint32(off + 12, true);
      const rawSize = dv.getUint32(off + 16, true);
      const rawPtr = dv.getUint32(off + 20, true);
      const chars = dv.getUint32(off + 36, true);
      const safePtr = rawPtr < bytes.length ? rawPtr : bytes.length;
      const safeSize = Math.min(rawSize, bytes.length - safePtr);
      const raw = bytes.subarray(safePtr, safePtr + safeSize);
      if (rawSize) maxRawEnd = Math.max(maxRawEnd, rawPtr + rawSize);
      sections.push({ name, virtualSize, virtualAddress: hex(virtualAddress), virtualSizeHex: fmtBytes(virtualSize), rawSize, rawPointer: hex(rawPtr), entropy: safeSize ? entropyOf(raw) : 0, readable: !!(chars & 0x40000000), writable: !!(chars & 0x80000000), executable: !!(chars & 0x20000000), containsCode: !!(chars & 0x20) });
    }
    pe.sections = sections;
    const rvaToOffset = (rva) => {
      for (const s of sections) {
        const va = parseInt(s.virtualAddress, 16);
        if (rva >= va && rva < va + Math.max(s.virtualSize, s.rawSize)) {
          const delta = rva - va;
          if (delta < s.rawSize) return parseInt(s.rawPointer, 16) + delta;
          return -1;
        }
      }
      return rva < (peOff + 512) ? rva : -1;
    };
    // 导入表
    const imports = [];
    let importCount = 0;
    const impDir = dataDir(1);
    if (impDir.rva && impDir.size) {
      let descOff = rvaToOffset(impDir.rva);
      if (descOff >= 0) {
        for (let d = 0; d < 256 && descOff + 20 <= bytes.length; d++, descOff += 20) {
          const origThunk = dv.getUint32(descOff, true);
          const nameRva = dv.getUint32(descOff + 12, true);
          const firstThunk = dv.getUint32(descOff + 16, true);
          if (!origThunk && !nameRva && !firstThunk) break;
          const nameOff = rvaToOffset(nameRva);
          const dll = nameOff >= 0 ? ascii(bytes, nameOff, 128).split('\0')[0] : '';
          const funcs = [];
          const thunkRva = origThunk || firstThunk;
          let thunkOff = rvaToOffset(thunkRva);
          if (thunkOff >= 0) {
            for (let k = 0; k < 512; k++) {
              const step = is64 ? 8 : 4;
              if (thunkOff + k * step + step > bytes.length) break;
              let val;
              let byOrdinal = false;
              if (is64) {
                const raw = dv.getBigUint64(thunkOff + k * step, true);
                if (raw === 0n) break;
                byOrdinal = (raw & (1n << 63n)) !== 0n;
                val = Number(raw & 0x7fffffffn);
              } else {
                const raw = dv.getUint32(thunkOff + k * step, true);
                if (raw === 0) break;
                byOrdinal = (raw & 0x80000000) !== 0;
                val = raw & 0x7fffffff;
              }
              if (byOrdinal) funcs.push({ name: `Ordinal_${val & 0xffff}`, ordinal: val & 0xffff });
              else {
                const fnOff = rvaToOffset(val);
                if (fnOff >= 0 && fnOff + 2 < bytes.length) funcs.push({ name: ascii(bytes, fnOff + 2, 160).split('\0')[0] });
              }
              if (funcs.length >= 600) break;
            }
          }
          if (dll || funcs.length) {
            imports.push({ dll: dll || '?', functions: funcs });
            importCount += funcs.length;
          }
        }
      }
    }
    pe.imports = imports.slice(0, 256).map((x) => ({ dll: x.dll, functions: x.functions.map((f) => f.name).slice(0, 160) }));
    pe.importCount = importCount;
    pe.delayImports = dataDir(13).rva ? 'present' : undefined;
    // 可疑 API
    const suspicious = [];
    for (const imp of imports) {
      for (const f of imp.functions) {
        for (const [re, category] of SUSPICIOUS_APIS) {
          if (re.test(f.name)) {
            suspicious.push({ api: f.name, dll: imp.dll, category });
            break;
          }
        }
      }
    }
    const grouped = {};
    for (const s of suspicious) {
      if (!grouped[s.category]) grouped[s.category] = [];
      if (grouped[s.category].length < 8 && !grouped[s.category].includes(s.api)) grouped[s.category].push(s.api);
    }
    pe.suspiciousApis = Object.entries(grouped).map(([category, apis]) => ({ category, apis }));
    if (suspicious.length) {
      const cats = pe.suspiciousApis.map((x) => x.category);
      const highCats = ['进程注入 / 内存操作', '命令 / 进程执行', '网络通信 / 下载', '钩子 / 键鼠监控', '服务 / 计划任务', '注册表修改 / 持久化'];
      const high = cats.filter((c) => highCats.includes(c));
      if (high.length >= 2) addFinding(result, 'high', 'pe-suspicious-api-chain', '导入表命中多类高风险 API', pe.suspiciousApis.map((x) => `${x.category}（${x.apis.slice(0, 4).join(', ')}）`).join('；'));
      else if (high.length === 1) addFinding(result, 'medium', 'pe-suspicious-api', '导入表命中可疑 API：' + high[0], grouped[high[0]].slice(0, 8).join(', '));
      const anti = grouped['反调试 / 环境探测'];
      if (anti?.length) addFinding(result, 'low', 'pe-antidebug', '包含反调试 / 环境探测 API', anti.slice(0, 8).join(', '));
    }
    // 数字签名
    const secDir = dataDir(4);
    pe.signature = { present: secDir.size > 0 && secDir.rva > 0, certificateTableSize: secDir.size || 0 };
    if (!pe.signature.present) addFinding(result, 'info', 'pe-unsigned', '未发现 Authenticode 证书表', '文件可能未签名，或签名已被移除');
    // 节区熵 / 可写可执行 / 加壳
    const packerNames = [];
    const highEntropy = [];
    let rwx = 0;
    for (const s of sections) {
      if (PACKER_SECTIONS.has(s.name.toLowerCase())) packerNames.push(s.name);
      if (s.rawSize >= 4096 && s.entropy >= 7.2) highEntropy.push(s);
      if (s.writable && s.executable) rwx += 1;
    }
    pe.packerHints = packerNames;
    pe.highEntropySections = highEntropy.map((s) => ({ name: s.name, entropy: s.entropy, size: s.rawSize }));
    if (packerNames.length) addFinding(result, 'medium', 'pe-packer-section', '节区名命中常见加壳器', packerNames.join(', '));
    if (highEntropy.length >= 1) addFinding(result, 'medium', 'pe-high-entropy', `${highEntropy.length} 个节区熵值 ≥ 7.2`, highEntropy.slice(0, 4).map((s) => `${s.name}(${s.entropy})`).join(', '));
    if (rwx) addFinding(result, 'high', 'pe-rwx', '存在可写且可执行的节区', `${rwx} 个 W+X 节区`);
    if (importCount <= 8 && bytes.length > 64 * 1024) addFinding(result, 'low', 'pe-few-imports', '导入函数很少', `仅 ${importCount} 个导入函数，可能经过加壳或动态解析 API`);
    // 覆盖层
    const overlay = bytes.length - Math.max(maxRawEnd, secStart + sectionsCount * 40);
    pe.overlay = { size: overlay > 0 ? overlay : 0, offset: overlay > 0 ? hex(Math.max(maxRawEnd, 0)) : null };
    if (overlay > 1024 * 1024) addFinding(result, 'low', 'pe-overlay', '存在较大的附加数据（Overlay）', `${fmtBytes(overlay)}，可能为安装包数据或附加载荷`);
    pe.overlayEntropy = overlay > 0 ? entropyOf(bytes.subarray(bytes.length - Math.min(overlay, 2 * 1024 * 1024))) : 0;
    pe.entropy = entropyOf(bytes);
    // 字符串与 IOC（优先扫描非高熵节）
    let scanBytes = bytes;
    if (bytes.length > 2 * 1024 * 1024) scanBytes = bytes.subarray(0, 2 * 1024 * 1024);
    const allStrings = extractStrings(scanBytes, { maxCount: 700 });
    const urlSet = new Set();
    const ipSet = new Set();
    const regSet = new Set();
    const pathSet = new Set();
    const cmdSuspicious = new Set();
    for (const s of allStrings) {
      for (const u of s.match(/https?:\/\/[^\s"'<>]+/gi) || []) urlSet.add(u.slice(0, 200));
      for (const ip of s.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) || []) if (!/^(?:0\.|127\.|255\.)/.test(ip)) ipSet.add(ip);
      for (const r of s.match(/HKEY_[A-Z_]+(?:\\[^\s"']+){1,8}|SOFTWARE\\[^\s"']{2,80}/gi) || []) regSet.add(r.slice(0, 160));
      for (const p of s.match(/[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\){1,6}[^\\/:*?"<>|\r\n]{1,60}/g) || []) pathSet.add(p.slice(0, 160));
      if (/powershell(?:\.exe)?\s+-(?:enc|encodedcommand|w|windowstyle|nop|executionpolicy)|cmd(?:\.exe)?\s+\/c\s|schtasks\s+\/create|reg\s+add\s|mshta\s+http|rundll32\s+javascript|certutil\s+-urlcache/i.test(s)) cmdSuspicious.add(s.slice(0, 180));
      if (/mimikatz|meterpreter|cobaltstrike|beacon\.dll|reflective.?load|keylog|ransom|encrypt.?files|bypass.?uac|disable.?defender|amsi.?bypass|sandbox.?evasion/i.test(s)) cmdSuspicious.add(s.slice(0, 180));
    }
    pe.indicators = { urls: [...urlSet].slice(0, 40), ips: [...ipSet].slice(0, 30), registry: [...regSet].slice(0, 30), paths: [...pathSet].slice(0, 30), suspiciousStrings: [...cmdSuspicious].slice(0, 30) };
    pe.stringsSample = allStrings.slice(0, 80);
    pe.stringsTotalSampled = allStrings.length;
    if (pe.indicators.urls.length || pe.indicators.ips.length) addFinding(result, 'low', 'pe-network-iocs', '字符串中发现网络地址', [...pe.indicators.urls.slice(0, 3), ...pe.indicators.ips.slice(0, 3)].join(', '));
    if (cmdSuspicious.size) addFinding(result, 'medium', 'pe-suspicious-strings', '字符串中命中可疑命令 / 工具特征', [...cmdSuspicious].slice(0, 3).join('；').slice(0, 240));
    if (pe.indicators.registry.length && suspicious.some((s) => s.category.includes('注册表'))) addFinding(result, 'low', 'pe-persistence-ioc', '存在注册表路径线索', pe.indicators.registry.slice(0, 3).join(', '));
    pe.security = { aslr: pe.dllCharacteristics.aslr, dep: pe.dllCharacteristics.dep, cfg: pe.dllCharacteristics.cfg };
    result.metadata.pe = pe;
    result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'pe-static', notes: ['只在隔离 Worker 中读取字节，不加载、不执行、不联网', 'PE 静态结构 / 导入表 / 字符串启发式，不等同于动态行为结论'] };
    const lines = [];
    lines.push('[Windows PE 可执行文件 · 隔离静态沙箱报告]');
    lines.push(`文件：${result.name}（${fmtBytes(bytes.length)}）SHA-256 ${result.sha256}`);
    lines.push(`格式：${pe.format} · ${pe.machineName} (${pe.machine}) · 子系统 ${pe.subsystem}`);
    lines.push(`编译时间戳：${pe.timestamp || '未提供'} · 入口点 ${pe.entryPoint} · 镜像基址 ${pe.imageBase}`);
    lines.push(`数字签名证书表：${pe.signature.present ? '存在（大小 ' + fmtBytes(pe.signature.certificateTableSize) + '）' : '不存在'}`);
    lines.push(`节区（${sections.length}）：` + sections.map((s) => `${s.name} ${fmtBytes(s.rawSize)} 熵${s.entropy}${s.executable ? ' X' : ''}${s.writable ? ' W' : ''}`).join('；'));
    lines.push(`导入：${imports.length} 个 DLL / ${importCount} 个函数` + (imports.length ? '；' + imports.slice(0, 20).map((x) => `${x.dll}(${x.functions.length})`).join(', ') : ''));
    if (pe.suspiciousApis.length) lines.push('可疑 API：' + pe.suspiciousApis.map((x) => `${x.category}: ${x.apis.join(', ')}`).join('；'));
    lines.push(`加壳迹象：${[...(packerNames.length ? ['节区名 ' + packerNames.join(', ')] : []), ...(highEntropy.length ? ['高熵节区 ' + highEntropy.map((s) => s.name).join(', ')] : []), ...(importCount <= 8 && bytes.length > 65536 ? ['导入函数极少'] : [])].join('；') || '未发现明显加壳迹象'}`);
    if (pe.overlay.size) lines.push(`Overlay：${fmtBytes(pe.overlay.size)} · 熵 ${pe.overlayEntropy}`);
    if (pe.indicators.urls.length || pe.indicators.ips.length) lines.push('网络线索：' + [...pe.indicators.urls.slice(0, 8), ...pe.indicators.ips.slice(0, 8)].join(', '));
    if (pe.indicators.registry.length) lines.push('注册表线索：' + pe.indicators.registry.slice(0, 6).join(', '));
    if (pe.indicators.suspiciousStrings.length) lines.push('可疑字符串：' + pe.indicators.suspiciousStrings.slice(0, 8).join(' | '));
    lines.push('说明：本报告为静态启发式结果，未运行样本；高风险判定代表需要进一步动态沙箱复核。');
    result.text = lines.join('\n');
  } catch (e) {
    pe.error = String(e?.message || e);
    result.metadata.pe = pe;
    addFinding(result, 'medium', 'pe-malformed', 'PE 结构异常或损坏', pe.error);
    result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'pe-static', notes: ['文件带有 MZ 头但未能解析为完整 PE，未执行'] };
    result.text = `[PE 静态分析失败：${pe.error}] 文件未被加载或执行。`;
  }
  return result;
}

function analyzeBasicExecutable(bytes, result, kind) {
  result.category = 'executable';
  const strings = extractStrings(bytes.subarray(0, Math.min(bytes.length, 2 * 1024 * 1024)), { maxCount: 300 });
  const urls = [...new Set(strings.flatMap((s) => s.match(/https?:\/\/[^\s"'<>]+/gi) || []))].slice(0, 20);
  result.metadata.executable = { format: kind, entropy: entropyOf(bytes), stringsSample: strings.slice(0, 60), indicators: { urls } };
  addFinding(result, 'medium', kind === 'elf' || kind === 'macho' ? 'executable-native' : 'executable-unknown', '原生可执行文件 / 未知二进制', '已完成隔离静态检查（熵、字符串、IOC），不会在本机运行');
  result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'generic-static', notes: ['没有执行任何指令；仅字节熵、字符串与 IOC 扫描'] };
  result.text = `[可执行 / 二进制静态检查，未执行]\n格式：${kind} · 大小 ${fmtBytes(bytes.length)} · 熵 ${entropyOf(bytes)}\n可读字符串 ${strings.length} 条${urls.length ? '；URL：' + urls.join(', ') : ''}\n\n${strings.slice(0, 80).join('\n')}`;
}

/* ------------------------------------------------------------------ */
/* 入口                                                               */
/* ------------------------------------------------------------------ */
/**
 * @param {{name:string,mime?:string,bytes:Uint8Array|ArrayBuffer}} file
 * @returns {Promise<object>}
 */
export async function analyzeFile(file) {
  const name = String(file?.name || 'file');
  const bytes = file?.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file?.bytes || []);
  const ext = extOf(name);
  const sha256 = await sha256Hex(bytes);
  const detected = detectType(name, bytes);
  const result = {
    name,
    size: bytes.length,
    mime: detected.mime || file?.mime || 'application/octet-stream',
    ext,
    sha256,
    detected: { kind: detected.kind, container: detected.container, label: detected.label },
    category: detected.container === 'image' ? 'image' : detected.container === 'text' && CODE_EXT.has(ext) ? 'code' : detected.container === 'pdf' || ['docx', 'xlsx', 'pptx'].includes(detected.kind) ? 'document' : detected.container === 'archive' ? 'archive' : detected.container === 'executable' ? 'executable' : detected.container === 'text' ? 'document' : 'other',
    text: '',
    preview: '',
    truncated: false,
    metadata: {},
    sandbox: { isolated: true, executed: false, network: false, staticOnly: true, parser: 'none', notes: [] },
    risk: { level: 'low', score: 0, findings: [] },
    warnings: [],
  };
  try {
    switch (detected.kind) {
      case 'png': case 'jpeg': case 'gif': case 'webp': case 'bmp': case 'ico': {
        result.category = 'image';
        result.metadata.image = imageMeta(detected.kind, bytes);
        result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'image-magic', notes: ['仅读取图片尺寸与格式；像素由支持视觉的模型解析，不执行其中数据'] };
        result.text = '';
        break;
      }
      case 'svg': {
        result.category = 'code';
        const dec = decodeBytes(bytes.subarray(0, Math.min(bytes.length, 2 * 1024 * 1024)));
        const cut = clipText(dec?.text || '', MAX_TEXT_CHARS);
        result.text = cut.text;
        result.truncated = cut.truncated;
        result.metadata.code = { language: 'svg', lines: cut.text.split('\n').length };
        if (/<script\b|onload\s*=|javascript:/i.test(cut.text)) addFinding(result, 'medium', 'svg-active-content', 'SVG 含脚本或事件属性', '作为文本查看，不渲染');
        break;
      }
      case 'pdf': {
        result.category = 'document';
        result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'pdf-text', notes: ['仅解析文本流，不渲染 PDF、不执行 JavaScript'] };
        const r = await extractPdf(bytes);
        const cut = clipText(r.text, MAX_TEXT_CHARS);
        result.text = cut.text;
        result.truncated = cut.truncated;
        result.metadata.pdf = r.metadata;
        if (/\/JavaScript\b|\/JS\b|\/OpenAction\b|\/Launch\b|\/EmbeddedFile\b/.test(new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 4 * 1024 * 1024))))) addFinding(result, 'medium', 'pdf-active-content', 'PDF 含主动内容标记', '存在 JavaScript / OpenAction / Launch / 嵌入文件等标记，仅按静态文本处理');
        if (r.metadata.encrypted) addFinding(result, 'low', 'pdf-encrypted', 'PDF 已加密', '可能无法提取全部文本');
        break;
      }
      case 'docx': {
        result.category = 'document';
        result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'docx-ooxml', notes: ['仅解压读取 OOXML 文本节点，不执行宏'] };
        const r = await extractDocx(bytes);
        const cut = clipText(r.text, MAX_TEXT_CHARS);
        result.text = cut.text;
        result.truncated = cut.truncated;
        result.metadata.docx = r.metadata;
        if (/(docm|vbaProject\.bin|macroEnabled)/i.test(name)) addFinding(result, 'medium', 'office-macro', '疑似含宏的 Word 文档', '未执行任何宏，仅提取文本');
        break;
      }
      case 'xlsx': {
        result.category = 'document';
        result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'xlsx-ooxml', notes: ['仅解析工作表单元格文本，不求值公式、不执行宏'] };
        const r = await extractXlsx(bytes);
        const cut = clipText(r.text, MAX_TEXT_CHARS);
        result.text = cut.text;
        result.truncated = cut.truncated;
        result.metadata.xlsx = r.metadata;
        if (/vbaProject\.bin/i.test(ascii(bytes, 0, Math.min(bytes.length, 200)))) addFinding(result, 'low', 'office-macro', '工作簿可能含宏', '未执行宏');
        break;
      }
      case 'pptx': {
        result.category = 'document';
        result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'pptx-ooxml', notes: ['仅提取幻灯片文本节点'] };
        const r = await extractPptx(bytes);
        const cut = clipText(r.text, MAX_TEXT_CHARS);
        result.text = cut.text;
        result.truncated = cut.truncated;
        result.metadata.pptx = r.metadata;
        break;
      }
      case 'zip': {
        result.category = 'archive';
        result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'zip-sandbox', notes: ['只读中央目录并仅展开安全的文本条目；不写入磁盘、不执行载荷'] };
        await analyzeZipArchive(bytes, result, ext);
        break;
      }
      case 'gzip': case 'tar': {
        result.category = 'archive';
        result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'gzip-tar-sandbox', notes: ['限量流式解压并检查路径/压缩比；不写入磁盘、不执行载荷'] };
        await analyzeGzipOrTar(bytes, result, detected.kind);
        break;
      }
      case 'rar': case '7z': case 'bz2': case 'xz': case 'cab': case 'iso': case 'zst': case 'lz4': {
        result.category = 'archive';
        result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'magic-only', notes: ['已识别归档格式，但未在本沙箱中解包或执行'] };
        result.metadata.archive = { format: detected.kind, extracted: false };
        result.warnings.push(`当前沙箱支持 ZIP / GZIP / TAR 展开；${detected.label} 仅完成格式识别与哈希，未提取内容`);
        addFinding(result, 'info', 'archive-unsupported', '归档格式未展开', detected.label);
        result.text = `[${detected.label}] ${result.name}，大小 ${fmtBytes(bytes.length)}。此格式不在当前解包支持范围（ZIP/GZIP/TAR），已保留哈希与格式识别结果。`;
        break;
      }
      case 'pe': {
        result.category = 'executable';
        result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'pe-static', notes: [] };
        try {
          analyzePE(bytes, result);
        } catch (e) {
          result.metadata.pe = { error: String(e?.message || e) };
          addFinding(result, 'medium', 'pe-analysis-error', 'PE 分析异常', String(e?.message || e));
          result.text = `[PE 分析异常：${String(e?.message || e)}；文件未执行]`;
        }
        break;
      }
      case 'elf': case 'macho': {
        analyzeBasicExecutable(bytes, result, detected.kind);
        break;
      }
      case 'script-or-package': {
        analyzeScriptOrPackage(bytes, result, ext);
        break;
      }
      case 'ole': {
        result.category = 'document';
        result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'magic-only', notes: ['OLE 复合文档未展开，不执行其中的宏或对象'] };
        result.warnings.push('检测到旧版 OLE 复合文档（.doc/.xls/.ppt/.msi 等）；当前仅支持 OOXML（DOCX/XLSX/PPTX）文本提取，未解析二进制内部结构');
        if (['msi', 'msp'].includes(ext)) {
          result.category = 'executable';
          addFinding(result, 'medium', 'msi-package', 'Windows 安装包', '未执行安装包，仅识别格式');
        } else if (/vba|macro/i.test(name)) addFinding(result, 'medium', 'office-macro-legacy', '可能是含宏的旧版 Office 文档', '未执行');
        result.text = `[${detected.label}] ${result.name}，大小 ${fmtBytes(bytes.length)}。当前未解析旧版 OLE 二进制结构。`;
        break;
      }
      case 'woff': case 'woff2': case 'wav': case 'mp4': case 'flac': case 'binary': {
        result.category = detected.container === 'media' ? 'media' : 'other';
        result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'magic-only', notes: ['二进制媒体/资源仅识别格式与哈希，不解析内部载荷'] };
        result.metadata.binary = { entropy: entropyOf(bytes), magic: Array.from(bytes.subarray(0, 16), (b) => b.toString(16).padStart(2, '0')).join(' ') };
        result.warnings.push(`已识别为 ${detected.label}；此类型仅保留元数据与 SHA-256，未提取内容`);
        result.text = `[${detected.label}] ${result.name}，大小 ${fmtBytes(bytes.length)}。二进制内容未当作文本解析。`;
        if (detected.kind === 'binary' && bytes.length > 0) addFinding(result, 'info', 'binary-unknown', '未知二进制格式', '仅哈希与幂等识别；不执行');
        break;
      }
      default: {
        // 文本 / 代码 / JSON / CSV / 配置
        result.category = detected.kind === 'code' ? 'code' : 'document';
        const decodeLimit = Math.min(bytes.length, 2 * 1024 * 1024);
        const dec = decodeBytes(bytes.subarray(0, decodeLimit));
        if (!dec) {
          result.category = 'other';
          result.warnings.push('疑似文本但不是可解码的 UTF-8/UTF-16/GB18030 内容，已按二进制处理');
          result.text = '';
          result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'fallback-binary', notes: ['未执行任何内容'] };
          break;
        }
        const cut = clipText(dec.text, MAX_TEXT_CHARS);
        result.text = cut.text;
        result.truncated = cut.truncated || decodeLimit < bytes.length;
        result.sandbox = { isolated: true, executed: false, network: false, staticOnly: true, parser: 'text-decode', notes: ['仅解码为文本，不运行代码'] };
        result.metadata.text = { encoding: dec.encoding, lines: cut.text ? cut.text.split('\n').length : 0, chars: cut.text.length };
        if (detected.kind === 'code' || ext === 'js' || ext === 'bat' || ext === 'cmd' || ext === 'ps1' || ext === 'vbs') {
          const imports = [...new Set([...(cut.text.match(/^\s*(?:import\s+[^;\n]+|from\s+\S+\s+import\s+[^\n]+|require\s*\(\s*['"][^'"]+['"]\s*\))/gm) || []).map((s) => s.trim().slice(0, 120))])].slice(0, 30);
          const functions = (cut.text.match(/^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\s+[A-Za-z_$][\w$]*|class\s+[A-Za-z_$][\w$]*|def\s+[A-Za-z_]\w*|func\s+[A-Za-z_]\w*|fn\s+[A-Za-z_]\w*)/gm) || []).map((s) => s.trim()).slice(0, 40);
          result.metadata.code = { language: ext, imports, symbols: functions, todos: (cut.text.match(/\b(?:TODO|FIXME|HACK|XXX)\b/g) || []).length };
          if (['ps1', 'vbs', 'bat', 'cmd'].includes(ext)) {
            const tmp = { ...result, risk: { level: 'low', score: 0, findings: [] }, detected: { ...result.detected } };
            analyzeScriptOrPackage(bytes, tmp, ext);
            result.metadata.executable = tmp.metadata.executable;
            result.risk = tmp.risk;
            result.category = 'executable';
            result.sandbox.parser = 'script-static';
            result.sandbox.notes = ['脚本文本仅作静态检查，不执行'];
            result.text = tmp.text;
          }
        } else if (detected.kind === 'json') {
          try {
            const parsed = JSON.parse(cut.text);
            result.metadata.json = { valid: true, type: Array.isArray(parsed) ? 'array' : typeof parsed, length: Array.isArray(parsed) ? parsed.length : undefined, keys: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.keys(parsed).slice(0, 50) : undefined };
          } catch {
            result.metadata.json = { valid: false };
          }
        } else if (detected.kind === 'csv') {
          const lines = cut.text.split(/\r?\n/).filter((l) => l.trim());
          const delim = detected.kind === 'csv' ? ',' : '\t';
          result.metadata.table = { rows: Math.max(0, lines.length - 1), columns: (lines[0] || '').split(delim).length, delimiter: delim };
        }
        if (ext === 'env' || /(?:^|\/)(?:id_rsa|id_ed25519|credentials|\.npmrc|\.netrc)$/i.test(name)) {
          if (/(?:PRIVATE KEY|password\s*=|secret\s*=|token\s*=|api[_-]?key\s*=)/i.test(cut.text)) addFinding(result, 'medium', 'file-may-contain-secrets', '文件可能包含凭据或私钥', '内容已提取给当前会话，请谨慎分享导出结果');
        }
      }
    }
  } catch (e) {
    result.warnings.push('解析异常：' + String(e?.message || e));
    result.sandbox.notes.push('解析过程出现异常，已保留原始哈希与元数据');
    if (!result.text) result.text = '';
  }
  if (result.category === 'executable' && result.risk.findings.length) {
    const hasHigh = result.risk.findings.some((f) => f.severity === 'high');
    const hasMed = result.risk.findings.some((f) => f.severity === 'medium');
    result.risk.level = hasHigh || (hasMed && result.risk.score >= 50) ? 'high' : hasMed || result.risk.score >= 25 ? 'medium' : result.risk.findings.some((f) => f.severity === 'high') ? 'high' : 'low';
  } else if (result.risk.findings.length) {
    const hasHigh = result.risk.findings.some((f) => f.severity === 'high');
    const hasMed = result.risk.findings.some((f) => f.severity === 'medium');
    result.risk.level = hasHigh ? 'high' : hasMed || result.risk.score >= 25 ? 'medium' : 'low';
  }
  if (detected.kind === 'pe' && result.metadata.pe && !result.metadata.pe.error) {
    const pe = result.metadata.pe;
    let lvl = 'low';
    if (result.risk.score >= 55) lvl = 'high';
    else if (result.risk.score >= 20) lvl = 'medium';
    if (pe.suspiciousApis?.length && pe.suspiciousApis.some((x) => x.category === '进程注入 / 内存操作')) result.risk.level = 'high';
    else result.risk.level = lvl;
  }
  result.risk.score = Math.min(100, result.risk.score);
  result.preview = result.text ? result.text.slice(0, 360) : '';
  result.extraction = result.extraction || { chars: result.text.length, truncated: result.truncated };
  return result;
}

/** 把分析结果压缩成给模型阅读的文本摘要（不包含图片 base64）。 */
export function attachmentDigest(result, index = 1) {
  if (!result) return '';
  const r = result;
  const lines = [];
  lines.push(`【附件 ${index}：${r.name}】${r.detected?.label || r.category} · ${fmtBytes(r.size)} · SHA-256 ${r.sha256}`);
  if (r.category === 'image') lines.push(`图片元数据：${JSON.stringify(r.metadata?.image || {})}；像素内容需由支持视觉的模型查看。`);
  if (r.metadata?.pe) {
    const pe = r.metadata.pe;
    lines.push(`PE：${pe.format || '?'} ${pe.machineName || ''} ${pe.subsystem || ''}；风险等级 ${r.risk.level}（${r.risk.score}/100）`);
  } else if (r.category === 'executable') {
    lines.push(`可执行文件静态风险：${r.risk.level}（${r.risk.score}/100）`);
  }
  if (r.risk?.findings?.length) lines.push('风险发现：' + r.risk.findings.slice(0, 6).map((f) => `[${f.severity}] ${f.title}${f.detail ? '：' + String(f.detail).slice(0, 160) : ''}`).join('；'));
  if (r.metadata?.archive) {
    const a = r.metadata.archive;
    lines.push(`归档：${a.entries ?? '?'} 个条目，解压总量 ${fmtBytes(a.totalUncompressed || 0)}，已提取文本条目 ${a.extracted?.length ?? 0}${a.executables?.length ? '，含可执行条目 ' + a.executables.length : ''}`);
  }
  if (r.metadata?.pdf) lines.push(`PDF：${r.metadata.pdf.pages || '?'} 页，解码流 ${r.metadata.pdf.decodedStreams ?? 0}/${r.metadata.pdf.streams ?? 0}`);
  if (r.metadata?.docx) lines.push(`DOCX：${r.metadata.docx.paragraphs || 0} 段，${r.metadata.docx.tables || 0} 个表格`);
  if (r.metadata?.xlsx) lines.push(`XLSX：${r.metadata.xlsx.sheets?.length || 0} 个工作表`);
  if (r.metadata?.pptx) lines.push(`PPTX：${r.metadata.pptx.slides || 0} 页幻灯片`);
  if (r.metadata?.text) lines.push(`文本：${r.metadata.text.chars} 字符 / ${r.metadata.text.lines} 行，编码 ${r.metadata.text.encoding}`);
  if (r.metadata?.code) lines.push(`代码：${r.metadata.code.language || ''}，导入 ${r.metadata.code.imports?.length || 0}，符号 ${r.metadata.code.symbols?.length || 0}`);
  if (r.warnings?.length) lines.push('提示：' + r.warnings.slice(0, 4).join('；'));
  if (r.text) {
    const excerpt = String(r.text).slice(0, 2600);
    lines.push('内容摘录：\n' + excerpt + (r.text.length > excerpt.length ? '\n…（已截取摘要，完整内容随附件提供给模型）' : ''));
  }
  return lines.join('\n');
}

export { fmtBytes };
