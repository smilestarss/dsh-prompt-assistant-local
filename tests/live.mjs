// Windows live verification. Uses a real DSH Web host and the configured DSH provider.
// Run from a dedicated test profile. The access token is held in process memory.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

const install = process.env.DSH_INSTALL;
if (!install) throw new Error('Set DSH_INSTALL to the DeepSeek Harness installation directory.');
const profile = process.env.DSH_PA_TEST_PROFILE || 'web';
const out = process.argv[2];
if (!out) throw new Error('Provide the directory for live verification evidence.');
mkdirSync(out, { recursive: true });
const userData = mkdtempSync(join(tmpdir(), 'dsh-pa-chrome-'));
const chrome = [
  process.env.DSH_PA_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].find((file) => file && existsSync(file));
if (!chrome) throw new Error('Chrome or Edge unavailable');

const children = [];
function launch(file, args, options) {
  const child = spawn(file, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...options });
  children.push(child);
  let output = '';
  child.stdout.on('data', (bytes) => { output = (output + bytes.toString()).slice(-12000); });
  child.stderr.on('data', (bytes) => { output = (output + bytes.toString()).slice(-12000); });
  return { child, output: () => output };
}

async function until(label, test, ms = 15000) {
  const deadline = Date.now() + ms;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await test();
      if (result) return result;
    } catch (error) {
      lastError = error.message;
    }
    await sleep(150);
  }
  throw new Error(`${label} timed out${lastError ? `: ${lastError}` : ''}`);
}

const report = { startedAt: new Date().toISOString(), profile, checks: [] };
const check = (name, detail) => { report.checks.push({ name, detail }); console.log(name, JSON.stringify(detail)); };
let cdp;
let evaluate;
let capture;
const rawPort = Number(process.env.DSH_PA_TEST_PORT || 53021);

try {
  const app = launch(join(install, 'DeepSeek Harness.exe'), [
    join(install, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js'),
    '--profile', profile, '--port', String(rawPort), '--host', '127.0.0.1', '--no-open',
  ], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  const auth = await until('DSH startup', () => app.output().match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/)?.[0], 22000);
  launch(chrome, [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--lang=zh-CN',
    '--window-size=1320,900', `--remote-debugging-port=${rawPort + 1}`, `--user-data-dir=${userData}`, 'about:blank',
  ]);
  const tab = await until('Chrome CDP', async () => (await (await fetch(`http://127.0.0.1:${rawPort + 1}/json/list`)).json()).find((row) => row.type === 'page'));
  cdp = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { cdp.onopen = resolve; cdp.onerror = reject; });
  const pending = new Map();
  let sessionId = '';
  let sentCount = 0;
  let next = 0;
  cdp.onmessage = (event) => {
    const { id, result, error, method, params } = JSON.parse(event.data);
    if (method === 'Network.requestWillBeSent') {
      const { url, postData } = params.request;
      if (url.includes('/dsh-prompt-assistant-local/state') && postData) {
        try { sessionId = JSON.parse(postData).sessionId ?? ''; } catch { /* unrelated request */ }
      }
      if (/session.*(?:send|turn)/.test(url) && params.request.method === 'POST') sentCount += 1;
    }
    const settle = pending.get(id);
    if (!settle) return;
    pending.delete(id);
    if (error) settle.reject(new Error(error.message));
    else settle.resolve(result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    pending.set(id, { resolve, reject });
    cdp.send(JSON.stringify({ id, method, params }));
  });
  evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result.value;
  };
  const js = (...args) => evaluate(`(${args[0]})(${args.slice(1).map(JSON.stringify).join(',')})`);
  const screenshot = async (name) => {
    const result = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(out, name + '.png'), Buffer.from(result.data, 'base64'));
  };
  capture = screenshot;
  const api = (route, body) => js(async (route, body) => {
    const response = await fetch('/api/dsh-prompt-assistant-local/' + route, body === null ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }, route, body ?? null);

  await send('Page.navigate', { url: auth });
  await send('Network.enable');
  await until('DSH page', () => evaluate('document.readyState === "complete" && document.body.innerText.length > 0'));
  const version = await until('Active plugin routes', async () => {
    const response = await api('settings');
    return response.data?.version && { version: response.data.version, config: response.data.config };
  });
  check('真实宿主和配置', version);
  const editor = '[data-composer-seat] [contenteditable="true"]';
  const button = (label) => js((label) => {
    const b = [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === label || el.getAttribute('aria-label') === label);
    if (!b || b.disabled) return false;
    b.click();
    return true;
  }, label);
  const focus = async () => {
    await button('继续');
    await button('知道了');
    const box = await js((selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { x: rect.left + 15, y: rect.top + 12 };
    }, editor);
    if (!box) return false;
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent',
      { type, ...box, button: 'left', clickCount: 1 });
    return js((selector) => document.querySelector(selector) === document.activeElement, editor);
  };
  const key = async (name, code, modifiers = 0) => {
    const keyCode = { Tab: 9, Escape: 27, Enter: 13, Backspace: 8, A: 65 }[name];
    for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent',
      { type, key: name === 'A' ? 'a' : name, code, modifiers, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
  };
  const enterDraft = async (text) => {
    await until('Composer editor', focus);
    if ((await draftText()).trim()) {
      await key('A', 'KeyA', 2);
      await key('Backspace', 'Backspace');
      await until('Old draft cleared', async () => !(await draftText()).trim());
      await until('Focus after clearing', focus);
    }
    await sleep(150);
    await send('Input.insertText', { text });
    if (!(await draftText()).trim()) {
      await until('Focus before input retry', focus);
      await sleep(100);
      if (!(await draftText()).trim()) await send('Input.insertText', { text });
    }
    await until('Draft inserted', async () => (await draftText()).trimEnd() === text, 6000);
  };
  const draftText = () => js((selector) => {
    const el = document.querySelector(selector);
    if (!el) return '';
    if (el.children.length && [...el.children].every((item) => item.tagName === 'P')) {
      return [...el.children].map((item) => item.innerText.replace(/\n$/, '')).join('\n');
    }
    return el.innerText.replace(/\n\n/g, '\n');
  }, editor);
  const ghostText = () => evaluate('document.querySelector("[data-dsh-pa-ghost]")?.innerText ?? ""');
  const sendMessage = () => until('Send test message', () => js(() => {
    const el = document.querySelector('[data-composer-seat] button[aria-label="发送消息"]');
    if (!el || el.disabled) return false;
    el.click();
    return true;
  }));
  const pageSummary = () => evaluate(`({title: document.title,
    route: location.pathname + location.hash.replace(/token=[^&]+/g,''),
    buttons: [...document.querySelectorAll('button')].slice(0,35).map(e=>[e.textContent.trim().slice(0,32),e.title,e.getAttribute('aria-label')]),
    seat: !!document.querySelector('[data-composer-seat]'),
    rewrite: !!document.querySelector('[data-dsh-pa-rewrite]')})`);
  if (process.env.DSH_PA_ERROR_TEST) {
    await button('继续');
    const id = await until('Real session for request error test', () => sessionId);
    const result = await api('predict', { sessionId: id, draft: '列出可以核对网格收敛的标准' });
    report.errorTest = result.data;
    check('真实预测失败或超时', { status: result.data.status, code: result.data.code, textOffered: Boolean(result.data.text) });
    const expected = process.env.DSH_PA_ERROR_TEST;
    if (result.data.text || !result.data.code?.startsWith(expected)) throw new Error(`Expected an empty prediction with code ${expected}`);
  } else if (process.env.DSH_PA_HISTORY_TEST === '1') {
    await button('继续');
    const title = process.env.DSH_PA_HISTORY_TITLE;
    const openHistory = () => until('Open existing test conversation', () => js((title) => {
      const node = [...document.querySelectorAll('span,a,button')].find((el) => el.textContent.trim() === title && el.getClientRects().length > 0);
      if (!node) return false;
      node.click();
      return true;
    }, title));
    const previous = sessionId;
    await openHistory();
    const historicalId = await until('Switched to historical test session', () => sessionId && sessionId !== previous && sessionId);
    if ((await draftText()).trim()) await enterDraft('');
    const originalGhost = await until('Historical prediction', ghostText, 35000);
    check('无缓存历史会话预测', { title, ghost: originalGhost });
    await until('Composer focus before IME', focus);
    await send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
    await until('Ghost hidden during active composition', async () => !(await ghostText()));
    await key('Tab', 'Tab');
    if ((await draftText()).includes(originalGhost)) throw new Error('Tab accepted a ghost during composition');
    await send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
    check('浏览器合成事件及输入保护', { hiddenDuringComposition: true, appliedByTab: false });
    const before = Date.now();
    await enterDraft('先把 CSV 的编码');
    const requestStarted = await until('Started prediction before interruption', async () => {
      const { data } = await api('diag?limit=80');
      return data.entries?.some((item) => item.stage === 'predict:start' && item.reason === 'draft-continuation' && Date.parse(item.t) >= before);
    });
    for (const chunk of ['、', '换行', '和', '引号']) {
      await send('Input.insertText', { text: chunk });
      await sleep(90);
    }
    const finalDraft = await draftText();
    await until('Latest draft predicted', async () => {
      const { data } = await api('state', { sessionId: historicalId, draft: finalDraft });
      return data.draftMatched && ['ready', 'empty', 'failed'].includes(data.status);
    }, 35000);
    const burst = await api('diag?limit=150');
    const records = burst.data.entries?.filter((item) => Date.parse(item.t) >= before) ?? [];
    check('快速输入与请求失效', {
      requestStarted,
      draft: finalDraft,
      continuationCalls: records.filter((item) => item.stage === 'predict:start' && item.reason === 'draft-continuation').length,
      cancellationEvents: records.filter((item) => /predict:abort|predict:cancelled/.test(item.stage)).length,
    });
    await button('新建会话');
    await until('Blank session after switching', async () => sessionId !== historicalId && !(await ghostText()));
    check('切换会话隔离', { noOldGhost: true });
    report.metrics = records.filter((item) => item.stage === 'predict:stream-done');
  } else if (process.env.DSH_PA_COMPARE === '1') {
    const original = '只回复文字，不调用工具。我们在对比两组 HG 模式仿真的网格收敛。给出怎么对照、如何算通过的两句话。不要自行设定误差阈值。';
    const rewrite = await api('enhance', { draft: original });
    if (!rewrite.data.text) throw new Error(rewrite.data.code ?? 'Enhancement failed');
    report.comparison = [];
    for (const [kind, prompt] of [['原稿', original], ['增强', rewrite.data.text]]) {
      if (kind === '增强') {
        const previous = sessionId;
        await button('新建会话');
        await until('Fresh composer', () => sessionId && sessionId !== previous);
      }
      await enterDraft(prompt);
      await button('收起侧边栏');
      const since = Date.now();
      await sendMessage();
      await until('Real chat reply ended', async () => {
        const result = await api('diag?limit=80');
        return result.data.entries?.some((event) => event.stage === 'event:turn' && event.type === 'turn/end'
          && Date.parse(event.t) >= since && event.session === sessionId);
      }, 80000);
      await sleep(420);
      const answer = await js((prompt) => {
        const body = document.body.innerText;
        const promptAt = body.lastIndexOf(prompt);
        if (promptAt < 0) return '';
        return body.slice(promptAt + prompt.length).split(/\n(?:优化|用量\s)/)[0].trim();
      }, prompt);
      if (!answer) throw new Error('The sent prompt and reply were not found in the UI');
      report.comparison.push({ kind, prompt, answer });
      check(`实际回答对照（${kind}）`, { prompt, answer });
      await screenshot(kind === '原稿' ? 'dsh-original-answer' : 'dsh-enhanced-answer');
    }
    const diagnostics = await api('diag?limit=100');
    report.metrics = diagnostics.data.entries?.filter((item) => /^(enhance|predict):stream-done$/.test(item.stage));
  } else if (process.env.DSH_PA_LIMIT_TEST === '1') {
    const draft = '仅整理下面的测试清单，逐项保留所有编号、文件名和数值。\n' + Array.from({ length: 28 }, (_, i) =>
      `第 ${i + 1} 项保留文件 sample-${i + 1}.csv 和阈值 ${500 + i}。`).join('\n');
    const result = await api('enhance', { draft });
    check('真实模型低预算异常', { status: result.status, code: result.data.code, textOffered: typeof result.data.text === 'string' });
    const diagnostics = await api('diag?limit=140');
    report.metrics = diagnostics.data.entries?.filter((item) => item.stage === 'enhance:stream-done');
    report.diagnostics = diagnostics.data.entries?.filter((item) => item.stage === 'enhance:retry');
    if (result.data.text || result.data.code !== 'OUTPUT_LIMIT' || report.metrics?.length !== 2) {
      throw new Error('The real provider did not yield two rejected length stops');
    }
  } else if (process.env.DSH_PA_PROBE === '1') {
    await enterDraft('为什么月球表面的重力加速度比地球小？');
    await sleep(650);
    check('界面入口', await pageSummary());
    check('输入状态', await evaluate(`[...document.querySelectorAll('[data-composer-seat]')].map(s=>[...s.querySelectorAll('textarea,[contenteditable="true"],[data-dsh-pa-rewrite]')].map(e=>({tag:e.tagName,html:e.outerHTML.slice(0,350),text:e.innerText,disabled:e.disabled,active:e===document.activeElement})))`));
    await screenshot('dsh-ui');
  } else {
    await until('Enhance button', () => evaluate('!!document.querySelector("[data-dsh-pa-rewrite]")'), 20000);
    if (process.env.DSH_PA_PREDICTION_ONLY !== '1') {
    const original = '为什么月球表面的重力加速度比地球小？';
    await enterDraft(original);
    await button('收起侧边栏');
    await until('Enhance enabled', () => evaluate(`(() => { const button = document.querySelector('[data-dsh-pa-rewrite]'); if(!button||button.disabled) return false; button.click(); return true; })()`));
    const preview = await until('Model rewrite preview', () => evaluate('document.querySelector("[data-dsh-pa-preview] textarea")?.value'), 65000);
    check('真实界面短问题增强', { original, preview });
    await screenshot('dsh-enhance-preview');
    const edited = preview + '\n请用一个公式说明。';
    await js((text) => {
      const el = document.querySelector('[data-dsh-pa-preview] textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, edited);
    await until('Adopt', () => button('采用'));
    await until('Editor exactly matches edited preview', async () => (await draftText()).trimEnd() === edited);
    await until('Undo', () => button('撤销增强'));
    await until('Editor returns the original', async () => (await draftText()).trimEnd() === original);
    check('编辑、采用、撤销', { restored: true });
    await button('提示词助手设置');
    await until('Native settings', () => evaluate('!!document.querySelector("[data-dsh-pa-settings] input")'));
    await until('Settings panel fully within viewport', () => evaluate(`(() => {
      const rect = document.querySelector('[data-dsh-pa-settings]')?.getBoundingClientRect();
      return rect && rect.top >= 42 && rect.bottom <= innerHeight;
    })()`));
    await screenshot('dsh-settings');
    await button('关闭');
    if (process.env.DSH_PA_UI_ONLY === '1') {
      const diagnostics = await api('diag?limit=80');
      report.metrics = diagnostics.data.entries?.filter((item) => /^(enhance|predict):stream-done$/.test(item.stage));
      check('设置面板在视窗内', { screenshots: ['dsh-enhance-preview.png', 'dsh-settings.png'] });
    } else {
    const matrix = [
      ['歧义指令', '把它处理一下。'],
      ['MATLAB 仿真与范围', '仅修改 demo.m，计算波长 1064 nm 的高斯光束，保留 $z_R=\\pi w_0^2/\\lambda$。步进 0.25 mm，其他内容不要动。'],
      ['复杂编程', '修改 D:\\tmp\\demo.js 的 CSV 导入入口，处理 BOM、空行和缺失值，保留旧 API；遇到坏行给出行号，不能写入源文件，补上可重复的验证步骤。'],
      ['长文档与多约束', '仅修改讲义第五节的习题配套说明。' + Array.from({ length: 9 }, (_, i) =>
        `要求 ${i + 1}。核对第 ${i + 1} 组题目与图文；保留已有编号、排序、难度、解答和参考书出处。发现题干或图示缺失时列出缺失处，等待确认；其他节、原题和表格不要修改。`).join('\n') + '\n末项：从《考点帮》《多维度》中核对原题出处，找不到时标为待核实。'],
      ['开放探讨', '聊聊为什么有时候增加采样点数也不能消除数值振荡。'],
    ];
    const matrixResults = [];
    for (const [name, draft] of matrix) {
      const result = await api('enhance', { draft });
      matrixResults.push({ name, draft, status: result.status, ...result.data });
    }
    for (const row of matrixResults) check(row.name, { status: row.status, chars: row.text?.length, code: row.code, latencyMs: row.latencyMs });
    report.enhancement = matrixResults;
    }
    }

    if (process.env.DSH_PA_UI_ONLY !== '1') {
    await button('收起侧边栏');
    await enterDraft('只回答文本，勿调用工具、勿修改文件。假设你刚修完 CSV 导入程序但还没有测试。列出下一步要做的三项检查，并明确哪项尚未验证。');
    await sendMessage();
    const ghost = await until('Real round completion ghost', ghostText, 90000);
    check('真实回合结束、空草稿预测', { ghost, sessionCaptured: Boolean(sessionId) });
    await screenshot('dsh-ghost');
    const before = sentCount;
    await focus();
    await key('Tab', 'Tab');
    await until('Tab accepts exact prediction', async () => (await draftText()).trimEnd() === ghost.trimEnd());
    check('Tab 采纳', { draftMatches: true, extraSendRequests: sentCount - before });
    await enterDraft('先验证 CSV 导入');
    const inline = await until('Typed continuation ghost', ghostText, 50000);
    check('真实输入停顿续写', { draft: await draftText(), suffix: inline });
    await screenshot('dsh-inline');
    await key('Escape', 'Escape');
    await until('Esc hides ghost', async () => !(await ghostText()));
    check('Esc 取消', { draft: await draftText() });
    if (sessionId) {
      const followUp = await api('enhance', { sessionId, draft: '继续，只解决第一个和第三个问题，其他内容不要动。' });
      check('沿用真实会话前文', { status: followUp.status, ...followUp.data });
    }

    const diagnostics = await api('diag?limit=240');
    report.metrics = diagnostics.data.entries?.filter((item) => /^(enhance|predict):stream-done$/.test(item.stage));
    report.diagnostics = diagnostics.data.entries?.map(({ stage, code, finish, ms, budget }) => ({ stage, code, finish, ms, budget }));
    report.ui = await pageSummary();
    }
  }
} catch (error) {
  report.failure = String(error?.message ?? error).replace(/token=[^\s&]+/g, 'token=[hidden]');
  if (evaluate) {
    report.ui = await evaluate(`({title:document.title,seat:!!document.querySelector('[data-composer-seat]'),
       rewrite:!!document.querySelector('[data-dsh-pa-rewrite]'),error:[...document.querySelectorAll('[role="status"]')].map(el=>el.innerText).filter(Boolean).slice(0,6)})`).catch(() => null);
  }
  if (capture) await capture('dsh-failure').catch(() => {});
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  cdp?.close();
  for (const child of children.reverse()) child.kill();
  writeFileSync(join(out, 'live-results.json'), JSON.stringify(report, null, 2));
}
