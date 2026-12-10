import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Keep diagnostics out of the real profile while the tests run.
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pa-test-'));

const { apply } = await import('../index.js');

const ROOT = '/api/dsh-prompt-assistant-local';

/** Minimal stand-in for the harness context the plugin actually touches. */
function makeHost({ reply = '{"suffix":"把灰色预测文字挂到输入框上方并验证 Tab 接受"}', responses, failPrepare = null, sessions = [] } = {}) {
  const routes = new Map();
  const listeners = new Map();
  const disposers = [];
  const calls = [];
  const byId = new Map(sessions.map((session) => [session.id, session]));

  const llm = {
    listModels: async () => [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-v4-flash' }],
    resolveModelInfo: async () => ({ limits: { maxOutputTokens: 8192 } }),
    prepareCall: async ({ provider, model, maxTokens }) => {
      if (failPrepare) throw new Error(failPrepare);
      return {
        config: { provider, model, maxTokens },
        stream: async function* stream(options) {
          calls.push({ provider, model, maxTokens, options });
          const result = responses?.[calls.length - 1] ?? { text: reply, finish: 'stop' };
          yield { type: 'text-delta', text: result.text };
          yield { type: 'usage', usage: { inputTokens: 300, outputTokens: 80 } };
          yield { type: 'finish', reason: { kind: result.finish } };
        },
      };
    },
  };

  const ctx = {
    get(key) {
      if (key === 'sessions') return { get: (id) => byId.get(id) };
      if (key === 'llm') return llm;
      if (key === 'sessionProjections') return { snapshot: () => ({ values: { modelSelection: { next: { provider: 'deepseek', model: 'deepseek-v4-pro' } } } }) };
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4-pro' }) };
      return undefined;
    },
    on(name, handler) {
      const bucket = listeners.get(name) ?? [];
      bucket.push(handler);
      listeners.set(name, bucket);
      return () => {};
    },
    effect(fn) {
      const result = fn();
      disposers.push(result);
      return result;
    },
    connection: {
      fetch: {
        register(definition) {
          routes.set(definition.path, definition);
          return () => routes.delete(definition.path);
        },
      },
    },
  };

  const emit = (name, ...args) => {
    for (const handler of listeners.get(name) ?? []) handler(...args);
  };
  const call = async (route, body, method = 'POST') => {
    const definition = routes.get(`${ROOT}/${route}`);
    assert.ok(definition, `route ${route} registered`);
    assert.ok(definition.methods.includes(method), `${route} accepts ${method}`);
    const request = new Request(`http://local${ROOT}/${route}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    });
    const response = await definition.fetch(request);
    return { status: response.status, body: await response.json() };
  };
  const dispose = () => {
    for (const entry of disposers.reverse()) {
      try { entry?.(); } catch { /* ignore */ }
    }
  };
  return { ctx, routes, emit, call, calls, dispose };
}

function sessionFixture(id, messages = [
  { role: 'user', content: '把智能预测修好' },
  { role: 'assistant', content: '已改完\n- [ ] 验证 Tab 接受' },
]) {
  return { id, deriveMessages: () => messages };
}

const CONFIG = { settleMs: 0, minIntervalMs: 0, timeoutMs: 5000, diagnostics: false };

test('length cutoff retries with a larger budget and never returns partial text', async (t) => {
  const complete = '先检查背景\n\n' + '保留所有内容及必要限制。'.repeat(28);
  const partial = { text: '{"prompt":"从《考点帮》《多维度》中', finish: 'max-tokens' };
  for (const retrySucceeds of [true, false]) {
    const host = makeHost({
      sessions: [sessionFixture('length-case')],
      responses: [partial, retrySucceeds ? { text: JSON.stringify({ prompt: complete }), finish: 'stop' } : partial],
    });
    t.after(host.dispose);
    apply(host.ctx, CONFIG);
    const response = await host.call('enhance', { sessionId: 'length-case', draft: '按照刚才的要求做。' });
    assert.equal(host.calls.length, 2);
    assert.ok(host.calls[1].maxTokens > host.calls[0].maxTokens);
    assert.match(host.calls[0].options.messages.at(-1).content[0].text, /验证 Tab 接受/);
    if (retrySucceeds) assert.equal(response.body.text, complete);
    else {
      assert.equal(response.body.code, 'OUTPUT_LIMIT');
      assert.equal(response.body.text, undefined);
    }
  }
});

test('a completed JSON envelope carrying a length finish is unavailable for prediction', async (t) => {
  const host = makeHost({ sessions: [sessionFixture('partial')],
    responses: [{ text: '{"suffix":"排查真实宿主的预测调用"}', finish: 'max-tokens' }],
  });
  t.after(host.dispose);
  apply(host.ctx, CONFIG);
  const response = await host.call('predict', { sessionId: 'partial', draft: '先' });
  assert.equal(response.body.code, 'OUTPUT_LIMIT');
  assert.equal(response.body.text, '');
});

const waitFor = async (probe, timeout = 2000) => {
  const started = Date.now();
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('timeout waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

test('plugin registers its routes and event listener', () => {
  const host = makeHost({ sessions: [sessionFixture('s1')] });
  apply(host.ctx, CONFIG);
  for (const route of ['state', 'predict', 'enhance', 'diag']) {
    assert.ok(host.routes.has(`${ROOT}/${route}`), `${route} route registered`);
  }
  host.dispose();
});

test('composer poll on a fresh session produces a ready prediction', async () => {
  const host = makeHost({ sessions: [sessionFixture('s1')] });
  apply(host.ctx, CONFIG);
  const started = await host.call('predict', { sessionId: 's1', draft: '' });
  assert.equal(started.body.ok, true);
  // The poll never blocks: it hands back the in-flight state and the next poll sees the result.
  assert.ok(['collecting', 'generating', 'ready'].includes(started.body.status));
  const body = await waitFor(async () => {
    const { body: next } = await host.call('predict', { sessionId: 's1', draft: '' });
    return next.status === 'ready' ? next : null;
  });
  assert.match(body.text, /输入框上方/);
  assert.equal(body.sessionId, 's1');
  assert.equal(body.model, 'deepseek-v4-flash', 'cheapest model is used for prediction');
  // The prompt must carry the recent conversation, not just an empty shell.
  const prompt = host.calls.at(-1).options.messages.at(-1).content[0].text;
  assert.match(prompt, /把智能预测修好/);
  assert.match(prompt, /验证 Tab 接受/);
  host.dispose();
});

test('turn/end schedules a prediction that the state poll observes', async () => {
  const host = makeHost({ sessions: [sessionFixture('s2')] });
  apply(host.ctx, CONFIG);
  const session = sessionFixture('s2');
  host.emit('session/event', session, { type: 'turn/start', data: { turn: 1 } });
  host.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  const ready = await waitFor(async () => {
    const { body } = await host.call('state', { sessionId: 's2', draft: '' });
    return body.status === 'ready' ? body : null;
  });
  assert.equal(ready.turn, 1);
  assert.match(ready.text, /输入框上方/);
  host.dispose();
});

test('aborted turns never start a prediction', async () => {
  const host = makeHost({ sessions: [sessionFixture('s3')] });
  apply(host.ctx, CONFIG);
  const session = sessionFixture('s3');
  host.emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted' } } });
  await new Promise((resolve) => setTimeout(resolve, 120));
  const { body } = await host.call('state', { sessionId: 's3', draft: '' });
  assert.notEqual(body.status, 'ready');
  assert.equal(host.calls.length, 0);
  host.dispose();
});

test('a failing adapter surfaces a coded failure instead of silence', async () => {
  const host = makeHost({ sessions: [sessionFixture('s4')], failPrepare: 'provider offline' });
  apply(host.ctx, CONFIG);
  const body = await waitFor(async () => {
    const { body: next } = await host.call('predict', { sessionId: 's4', draft: '' });
    return next.status === 'failed' ? next : null;
  });
  assert.equal(body.code, 'MODEL_PREPARE_FAILED');
  assert.equal(body.detail, 'Error');
  host.dispose();
});

test('generic model output is rejected as empty with a reason', async () => {
  const host = makeHost({ sessions: [sessionFixture('s5')], reply: '{"prompt":"继续完成任务"}' });
  apply(host.ctx, CONFIG);
  const body = await waitFor(async () => {
    const { body: next } = await host.call('predict', { sessionId: 's5', draft: '' });
    return next.status === 'empty' ? next : null;
  });
  assert.equal(body.code, 'TOO_GENERIC');
  assert.equal(body.text, '');
  host.dispose();
});

test('draft continuation keeps the typed prefix and rejects mismatches', async () => {
  const good = makeHost({ sessions: [sessionFixture('s6')], reply: '{"prompt":"把灰色文字再往左挪 4px"}' });
  apply(good.ctx, { ...CONFIG, suggestModel: 'deepseek-v4-flash' });
  const ready = await good.call('predict', { sessionId: 's6', draft: '把灰色文字' });
  assert.equal(ready.body.status, 'ready');
  assert.match(ready.body.text, /^把灰色文字/);
  assert.equal(ready.body.draftMatched, true);
  good.dispose();

  const bad = makeHost({ sessions: [sessionFixture('s7')], reply: '{"prompt":"另一个完全无关的建议内容"}' });
  apply(bad.ctx, { ...CONFIG, suggestModel: 'deepseek-v4-flash' });
  const rejected = await bad.call('predict', { sessionId: 's7', draft: '把灰色文字' });
  assert.equal(rejected.body.status, 'failed');
  assert.equal(rejected.body.code, 'RESPONSE_PARSE_FAILED');
  bad.dispose();
});

test('drafts and states stay per session', async () => {
  const host = makeHost({ sessions: [sessionFixture('a'), sessionFixture('b')] });
  apply(host.ctx, CONFIG);
  await host.call('predict', { sessionId: 'a', draft: '' });
  const other = await host.call('state', { sessionId: 'b', draft: '' });
  assert.equal(other.body.sessionId, 'b');
  assert.notEqual(other.body.turn, undefined);
  host.dispose();
});

test('unknown sessions and bad bodies are rejected with codes', async () => {
  const host = makeHost({ sessions: [sessionFixture('known')] });
  apply(host.ctx, CONFIG);
  const missing = await host.call('predict', { sessionId: 'ghost' });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'SESSION_UNAVAILABLE');
  const noId = await host.call('state', { draft: 'x' });
  assert.equal(noId.status, 400);
  assert.equal(noId.body.code, 'BAD_SESSION');
  host.dispose();
});

test('enhance rewrites a draft and rejects secrets or empty drafts', async () => {
  const host = makeHost({ sessions: [sessionFixture('e1')], reply: '{"prompt":"把浮动层挂到输入框上方，用浅灰色，Tab 接受，Esc 取消。"}' });
  apply(host.ctx, CONFIG);
  const done = await host.call('enhance', { sessionId: 'e1', draft: '修一下灰色文字' });
  assert.equal(done.status, 200);
  assert.match(done.body.text, /Tab 接受/);
  assert.equal(host.calls.at(-1).model, 'deepseek-v4-pro', 'enhancement keeps the session model');

  const secret = await host.call('enhance', { sessionId: 'e1', draft: 'token: abcdefgh12345678' });
  assert.equal(secret.status, 400);
  assert.equal(secret.body.code, 'SENSITIVE_DRAFT');

  const empty = await host.call('enhance', { sessionId: 'e1', draft: '   ' });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.code, 'BAD_DRAFT');
  host.dispose();
});

test('autoSuggest false keeps the pipeline idle', async () => {
  const host = makeHost({ sessions: [sessionFixture('off')] });
  apply(host.ctx, { ...CONFIG, autoSuggest: false });
  const { body } = await host.call('predict', { sessionId: 'off', draft: '' });
  assert.equal(body.disabled, true);
  assert.equal(host.calls.length, 0);
  host.dispose();
});

test('diag route returns recent entries without conversation text', async () => {
  const host = makeHost({ sessions: [sessionFixture('d1')] });
  apply(host.ctx, CONFIG);
  await host.call('predict', { sessionId: 'd1', draft: '' });
  const { body } = await host.call('diag', undefined, 'GET');
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.entries) && body.entries.length > 0);
  const stages = body.entries.map((entry) => entry.stage);
  assert.ok(stages.includes('predict:route'));
  assert.ok(stages.includes('predict:parse'));
  assert.ok(!JSON.stringify(body.entries).includes('把智能预测修好'), 'no raw conversation in diagnostics');
  host.dispose();
});
