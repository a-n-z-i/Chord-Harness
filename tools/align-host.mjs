/**
 * 原生宿主白名单对齐工具（默认只预览，不改文件）。
 *   node tools/align-host.mjs            # 预览差异
 *   node tools/align-host.mjs --apply    # 写入（自动备份 .bak-<时间戳>）
 *
 * 背景：org.chord.harness 的原生宿主会校验扩展 ID 与 origin。
 * 本扩展使用 manifest.key 固定 ID（见下方计算），因此需要把新的 origin 写入：
 *   %LOCALAPPDATA%\ChordHarness\host\config.json
 *   %LOCALAPPDATA%\ChordHarness\host\org.chord.harness.json
 * 写入后必须重启正在运行的控制器（控制器在启动时读取 config.json 并缓存 origin）。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const MANIFEST = join(ROOT, 'extension', 'manifest.json');
const APPLY = process.argv.includes('--apply');
const HOST_NAME = 'org.chord.harness';

const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
if (!manifest.key) {
  console.error('manifest.json 缺少 key，无法固定扩展 ID。');
  process.exit(1);
}
const der = Buffer.from(manifest.key, 'base64');
const hex = createHash('sha256').update(der).digest('hex').slice(0, 32);
const extId = [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
const origin = `chrome-extension://${extId}/`;

const home = process.env.CHORD_HOME || join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ChordHarness');
const configFile = join(home, 'host', 'config.json');
const hostManifest = join(home, 'host', `${HOST_NAME}.json`);

console.log('扩展 ID      :', extId);
console.log('扩展 origin  :', origin);
console.log('宿主配置目录 :', join(home, 'host'));

function patchJson(file, mutate) {
  if (!existsSync(file)) {
    console.log(`[跳过] 不存在：${file}`);
    return;
  }
  const raw = readFileSync(file, 'utf8');
  const data = JSON.parse(raw);
  const before = JSON.stringify(data);
  mutate(data);
  const changed = JSON.stringify(data) !== before;
  console.log(`${changed ? '[需更新]' : '[已一致]'} ${file}`);
  if (changed) {
    console.log('  before:', before);
    console.log('  after :', JSON.stringify(data));
  }
  if (changed && APPLY) {
    const bak = `${file}.bak-${Date.now()}`;
    copyFileSync(file, bak);
    writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
    console.log('  已写入，备份：', bak);
  }
  return changed;
}

let changed = false;
changed = patchJson(configFile, (c) => {
  c.origin = origin;
  c.extensionId = extId;
}) || changed;
changed = patchJson(hostManifest, (m) => {
  m.allowed_origins = [origin];
}) || changed;

// 检查注册表登记
for (const hive of ['HKCU', 'HKLM']) {
  for (const browser of ['Google\\Chrome', 'Microsoft\\Edge', 'Chromium']) {
    try {
      const out = execFileSync('reg', ['query', `${hive}\\Software\\${browser}\\NativeMessagingHosts\\${HOST_NAME}`, '/ve'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const m = out.match(/REG_SZ\s+(.+)/);
      console.log(`[注册表] ${hive}\\Software\\${browser}\\NativeMessagingHosts\\${HOST_NAME} → ${m ? m[1].trim() : out.trim()}`);
    } catch {
      /* 未登记 */
    }
  }
}

if (!APPLY) {
  console.log(changed ? '\n预览模式：未写入任何文件。确认后加 --apply 执行。' : '\n宿主配置已与本扩展一致。');
} else {
  console.log('\n写入完成。请重启 Chord 控制器（终止旧的 controller 进程并重新启动），使新的 origin 生效。');
}
