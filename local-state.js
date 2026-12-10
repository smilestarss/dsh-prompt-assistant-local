import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const directory = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'state', 'dsh-prompt-assistant-local');
const categories = ['验证', '修复', '文档', '科研', '继续修改', '其他'];
const outcomes = ['accepted', 'dismissed', 'edited'];

function read(name) {
  try { return JSON.parse(readFileSync(join(directory, name), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return {}; }
}

function write(name, value) {
  mkdirSync(directory, { recursive: true });
  const target = join(directory, name);
  const pending = join(directory, `${name}.${randomUUID()}.tmp`);
  writeFileSync(pending, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(pending, target);
}

export const loadSettings = () => read('settings.json');
export const saveSettings = (settings) => write('settings.json', settings);

export function categoryOf(text) {
  if (/验证|测试|验收|运行|test|verify/i.test(text)) return '验证';
  if (/修复|报错|故障|debug|fix/i.test(text)) return '修复';
  if (/文档|论文|报告|排版|document/i.test(text)) return '文档';
  if (/仿真|实验|参数|MATLAB|simulation/i.test(text)) return '科研';
  if (/修改|继续|调整|change|continue/i.test(text)) return '继续修改';
  return '其他';
}

export function rememberPreference(category, outcome) {
  if (!categories.includes(category) || !outcomes.includes(outcome)) return false;
  const counts = read('preferences.json');
  counts[category] ??= {};
  counts[category][outcome] = Math.min(1000, 1 + (Number(counts[category][outcome]) || 0));
  write('preferences.json', counts);
  return true;
}

export function preferredCategories() {
  const counts = read('preferences.json');
  return categories.map((name) => {
    const { accepted = 0, dismissed = 0, edited = 0 } = counts[name] ?? {};
    return { name, score: accepted - dismissed - edited * 0.25 };
  }).filter(({ score }) => score > 1).sort((a, b) => b.score - a.score).slice(0, 3).map(({ name }) => name);
}
