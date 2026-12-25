/**
 * 从 ai-reverse-skill 包生成浏览器扩展内嵌的网页技能模块：
 *   node tools/gen-web-skills.mjs
 * 输出 extension/lib/web-skills.js（仅内嵌网页/浏览器/JS 相关技能：SKILL.md + references/*.md）。
 */
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = process.env.REVERSE_SKILL_ROOT || 'C:\\Users\\Administrator\\ai-reverse-skill-dist\\ai-reverse-skill';
const OUT = join(__dirname, '..', 'extension', 'lib', 'web-skills.js');

// 与网页/浏览器/前端 JS 直接相关的技能（含 SRC Web 安全系列）
const IDS = [
  'browser-automation',
  'browser-capture',
  'captcha-slide-reverse',
  'js-reverse',
  'web-crawling',
  'web-js-reverse',
  'wasm-jsvmp-reverse',
  'turnstile-bypass',
  'ast-deobfuscate',
  'src-hunter-web',
  'src-hunter',
  'src-hunter-recon',
  'src-hunter-auth',
  'src-hunter-logic',
  'src-hunter-protocol',
  'src-hunter-whitebox',
  'src-hunter-ai',
];

const subsPath = join(SRC, 'subskills.json');
let subs = [];
try {
  const j = JSON.parse(readFileSync(subsPath, 'utf8'));
  subs = Array.isArray(j.subskills) ? j.subskills : Object.entries(j.subskills || {}).map(([k, v]) => ({ name: k, ...v }));
} catch {
  subs = [];
}

function titleOf(text, fallback) {
  const m = String(text).match(/^#\s+(.+)$/m);
  return m ? m[1].trim().slice(0, 80) : fallback;
}

function walkMd(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const name of readdirSync(cur)) {
      const p = join(cur, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) stack.push(p);
      else if (/\.md$/i.test(name)) out.push(p);
    }
  }
  return out.sort();
}

const skills = [];
for (const id of IDS) {
  const dir = join(SRC, 'skills', id);
  const entry = join(dir, 'SKILL.md');
  if (!existsSync(entry)) {
    console.warn('skip missing', id);
    continue;
  }
  const raw = readFileSync(entry, 'utf8');
  const meta = subs.find((x) => (x.name || x.id) === id) || {};
  const refDir = join(dir, 'references');
  const refs = walkMd(refDir).map((p) => {
    const rel = relative(dir, p).replace(/\\/g, '/');
    const content = readFileSync(p, 'utf8');
    return {
      path: rel,
      title: titleOf(content, basename(p, '.md')),
      size: content.length,
      content,
    };
  });
  const content = `> 已内嵌到 Chord Harness：以下为原始 SKILL.md 全文。原文里的本机路径（tools/ 等）或其它技能引用若在当前浏览器环境不可用，直接用现有浏览器工具（read_page / read_script / run_script / http_request / click_element 等）完成；需要更多细节时用 skill_load({id:"${id}", ref:"references/xxx.md"}) 读取参考文档。\n\n${raw}`;
  skills.push({
    id,
    name: meta.scenario || id,
    scenario: meta.scenario || '',
    triggers: Array.isArray(meta.triggers) ? meta.triggers : [],
    loadCost: meta.load_cost || 'medium',
    entry: `skills/${id}/SKILL.md`,
    content,
    sourceLength: raw.length,
    refs,
  });
  console.log(`${id}: body=${raw.length} chars, refs=${refs.length}`);
}

const catalog = skills
  .map((s) => `- ${s.id}｜${s.scenario}｜触发：${(s.triggers || []).join(' / ') || '—'}｜参考文档 ${s.refs.length} 篇`)
  .join('\n');

const js = `/**
 * 自动生成，勿手改：node tools/gen-web-skills.mjs
 * 来源：ai-reverse-skill（网页/浏览器/JS 相关技能，硬编码内嵌，供主 Agent 渐进式披露调用）。
 */
export const WEB_SKILLS = ${JSON.stringify(skills)};

export const WEB_SKILL_MAP = Object.fromEntries(WEB_SKILLS.map((s) => [s.id, s]));

export const WEB_SKILL_CATALOG = ${JSON.stringify(catalog)};

export default WEB_SKILLS;
`;
writeFileSync(OUT, js, 'utf8');
console.log('written', OUT, (js.length / 1024).toFixed(1) + ' KB', 'skills=' + skills.length);
