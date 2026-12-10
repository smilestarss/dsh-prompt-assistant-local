import test from 'node:test';
import assert from 'node:assert/strict';
import {
  boundedHistory,
  configOf,
  DEFAULTS,
  digestOf,
  hashText,
  hasSecret,
  modelPayload,
  openTasksOf,
  parseEnhancement,
  parsePrediction,
  missingLiterals,
  pickFastModel,
  redact,
  suggestPrompt,
  textOf,
} from '../core.js';

test('configOf clamps numbers and keeps defaults', () => {
  const config = configOf({ suggestTokens: 99999, timeoutMs: -5, settleMs: 'x', suggestModel: ' deepseek-v4-flash ' });
  assert.equal(config.suggestTokens, 1500);
  assert.equal(config.timeoutMs, 1000);
  assert.equal(config.settleMs, DEFAULTS.settleMs);
  assert.equal(config.suggestModel, 'deepseek-v4-flash');
  assert.equal(config.autoSuggest, true);
  assert.equal(configOf({ autoSuggest: false }).autoSuggest, false);
});

test('secrets are detected and redacted', () => {
  assert.equal(hasSecret('key sk-abcdefghijklmnopqrstuvwx'), true);
  assert.equal(hasSecret('普通的中文草稿'), false);
  assert.match(redact('token: abcdefgh12345678'), /\[REDACTED\]/);
});

test('textOf accepts strings, text blocks and plain content', () => {
  assert.equal(textOf('  hi '), 'hi');
  assert.equal(textOf({ content: 'raw' }), 'raw');
  assert.equal(textOf({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }), 'a\nb');
  assert.equal(textOf(null), '');
});

test('boundedHistory keeps the newest messages inside the budget', () => {
  const messages = Array.from({ length: 10 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `m${index}`.padEnd(5, '-') }));
  const kept = boundedHistory(messages, 12);
  assert.ok(kept.length > 0 && kept.length < messages.length, `kept ${kept.length}`);
  assert.equal(kept.at(-1).text, 'm9---');
  assert.deepEqual(boundedHistory([], 100), []);
});

test('openTasksOf picks unchecked boxes and next-step lines only', () => {
  const reply = ['做完了 A', '- [ ] 补一个跨会话隔离测试', '下一步：跑真实客户端验证', '普通正文'].join('\n');
  const tasks = openTasksOf(reply);
  assert.equal(tasks.length, 2);
  assert.match(tasks[0], /跨会话隔离测试/);
});

test('digestOf splits last user/assistant and builds a transcript', () => {
  const digest = digestOf([
    { role: 'user', text: '改插件' },
    { role: 'assistant', text: '已改完\n- [ ] 验证' },
    { role: 'user', text: '继续' },
  ]);
  assert.equal(digest.lastUser, '继续');
  assert.match(digest.lastAssistant, /已改完/);
  assert.equal(digest.openTasks.length, 1);
  assert.match(digest.transcript, /用户：改插件/);
});

test('prediction input separates untrusted context and draft', () => {
  const digest = digestOf([{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'ok\n- [ ] 收尾' }]);
  const body = JSON.parse(suggestPrompt({ digest, draft: '把灰色文字' }));
  assert.equal(body.草稿, '把灰色文字');
  assert.deepEqual(body.未完成线索, ['收尾']);
  assert.match(body.对话, /用户：hi/);
});

test('multiline enhancement retains every character and rejects partial JSON', () => {
  const text = '修改以下内容\n\n1. 路径 D:\\lab\\a.m；λ = 1064 nm。\n2. ' + '详'.repeat(280);
  const { text: parsed } = parseEnhancement(JSON.stringify({ prompt: text }), 1000);
  assert.equal(parsed, text);
  assert.equal(parseEnhancement('{"prompt":"从这两本书中', 1000).reason, 'RESPONSE_PARSE_FAILED');
  assert.equal(parseEnhancement(JSON.stringify({ prompt: text }), 180).reason, 'OUTPUT_TOO_LONG');
  assert.deepEqual(missingLiterals('修改 D:\\lab\\a.m，保持 1064 nm', '修改 D:\\lab\\a.m，保持 1064 nm'), []);
  assert.deepEqual(missingLiterals('保持 1064 nm', '改成 1064 mm'), ['1064 nm']);
});

test('prediction uses exact draft and rejects excessive or generic suffixes', () => {
  assert.equal(parsePrediction('{"suffix":" 图层并运行回归"}', '调整  Ghost').text, '调整  Ghost 图层并运行回归');
  assert.equal(parsePrediction('{"suffix":""}', '').reason, 'NO_SUGGESTION');
  assert.equal(parsePrediction('{"suffix":"请详细说明"}', '').reason, 'TOO_GENERIC');
  assert.equal(parsePrediction(JSON.stringify({ suffix: '长'.repeat(400) }), '').reason, 'INVALID_SUGGESTION');
  assert.equal(parsePrediction('{"suffix":"中断', '').reason, 'RESPONSE_PARSE_FAILED');
});

test('pickFastModel prefers cheap models and falls back to the session model', () => {
  const catalog = [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-v4-flash' }];
  assert.equal(pickFastModel(catalog, 'deepseek-v4-pro'), 'deepseek-v4-flash');
  assert.equal(pickFastModel([{ id: 'deepseek-v4-pro' }], 'deepseek-v4-pro'), 'deepseek-v4-pro');
  assert.equal(pickFastModel([], 'x'), 'x');
  assert.equal(pickFastModel([{ id: 'text-embedding' }], 'session-model'), 'session-model');
});

test('modelPayload keeps the system prompt and ends with the instruction', () => {
  const payload = modelPayload([], 'SYS', 'USER');
  assert.equal(payload.system, 'SYS');
  assert.equal(payload.messages.length, 1);
  assert.deepEqual(payload.messages[0], { role: 'user', content: [{ type: 'text', text: 'USER' }] });
});

test('hashText is stable and short', () => {
  assert.equal(hashText('abc'), hashText('abc'));
  assert.equal(hashText('abc').length, 12);
  assert.notEqual(hashText('abc'), hashText('abd'));
});
