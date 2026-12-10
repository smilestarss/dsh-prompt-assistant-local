/**
 * Prompt assistant host half: per-session next-instruction prediction plus the
 * composer-draft enhancer.
 *
 * Prediction lifecycle, one model call per (turn, draft) pair:
 *   turn/end  → pending → (settleMs) → collecting → generating → ready|empty|failed
 *   turn/start→ abort anything in flight, back to idle
 * The client polls `/state`; a `pending` state is what actually starts the call,
 * so a session nobody has open costs nothing.
 */
import {
  configOf,
  conflictsWithScope,
  boundedHistory,
  digestOf,
  enhanceBudget,
  enhancePrompt,
  hasSecret,
  hashText,
  missingLiterals,
  modelPayload,
  parseEnhancement,
  parsePrediction,
  pickFastModel,
  redact,
  suggestPrompt,
  ENHANCE_SYSTEM,
  SUGGEST_SYSTEM,
} from './core.js';
import { location as diagLocation, recent as diagRecent, record, setEcho } from './diag.js';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { categoryOf, loadSettings, preferredCategories, rememberPreference, saveSettings } from './local-state.js';

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

export const name = 'dsh-prompt-assistant-local';
export const inject = ['connection', 'llm'];

const ROOT = '/api/dsh-prompt-assistant-local';
const MAX_BODY = 200000;

const reply = (data, status = 200) => Response.json(data, {
  status,
  headers: { 'Cache-Control': 'no-store' },
});
const ok = (data) => reply({ ok: true, ...data });
const fail = (code, status = 400, extra = {}) => reply({ ok: false, code, ...extra }, status);

const errorText = (error) => typeof error?.name === 'string' && /^[A-Za-z]+Error$/.test(error.name)
  ? error.name : 'Error';
const errorCode = (error) => {
  const name = String(error?.message ?? '').split(':', 1)[0];
  return /^[A-Z][A-Z0-9_]{2,50}$/.test(name) ? name : 'MODEL_FAILED';
};

export function apply(ctx, rawConfig = {}) {
  let overrides = {};
  try { overrides = loadSettings(); } catch (error) { record('settings:read-failed', { error: errorText(error) }); }
  let config = configOf({ ...rawConfig, ...overrides });
  const lifetime = new AbortController();
  setEcho(config.diagnostics && process.env.DSH_PA_DEBUG === '1');

  /** sessionId → prediction state. */
  const states = new Map();
  /** sessionId → pending settle timer. */
  const timers = new Map();
  /** sessionId → in-flight enhancer controller. */
  const enhancing = new Map();
  let inflight = 0;

  record('plugin:apply', {
    version: VERSION,
    autoSuggest: config.autoSuggest,
    diagnostics: config.diagnostics,
    suggestTokens: config.suggestTokens,
    timeoutMs: config.timeoutMs,
  });

  const service = (key) => {
    try { return ctx.get(key); } catch { return undefined; }
  };

  const sessionOf = (id) => {
    if (typeof id !== 'string' || !id) return undefined;
    try { return service('sessions')?.get(id); } catch { return undefined; }
  };

  function stateOf(id) {
    let state = states.get(id);
    if (!state) {
      state = {
        turn: -1,
        status: 'idle',
        text: '',
        code: '',
        detail: '',
        draftKey: '',
        draft: '',
        provider: '',
        model: '',
        startedAt: 0,
        finishedAt: 0,
        latencyMs: 0,
        lastCallAt: 0,
        cacheHit: false,
      };
      states.set(id, state);
    }
    states.delete(id);
    states.set(id, state);
    if (states.size > 128) {
      const [oldest, dropped] = states.entries().next().value ?? [];
      if (oldest && dropped) {
        dropped.controller?.abort?.();
        clearTimeout(timers.get(oldest));
        timers.delete(oldest);
        states.delete(oldest);
      }
    }
    return state;
  }

  /**
   * Only an idle or freshly-ended turn may start a call. A failed or empty
   * state waits for the next turn instead of being retried on every poll.
   */
  const mayAutoStart = (state) => !state.running && !state.controller && !state.dismissed
    && (state.status === 'idle' || state.status === 'pending');

  const publicState = (id, draft = '') => {
    const state = states.get(id);
    if (!state) return { status: 'idle', turn: -1, text: '', code: '', detail: '', provider: '', model: '', latencyMs: 0, autoSuggest: config.autoSuggest, diagnostics: config.diagnostics };
    return {
      status: state.status,
      turn: state.turn,
      text: state.status === 'ready' && state.draftKey === hashText(draft) ? state.text : '',
      code: state.code,
      detail: state.detail,
      provider: state.provider,
      model: state.model,
      latencyMs: state.latencyMs,
      draftMatched: state.draftKey === hashText(draft),
      autoSuggest: config.autoSuggest,
      diagnostics: config.diagnostics,
      inlineSuggest: config.inlineSuggest,
      enhanceEnabled: config.enhanceEnabled,
    };
  };

  function abortInFlight(state, why) {
    if (state.controller) {
      state.controller.abort();
      state.controller = null;
      record('predict:abort', { why, session: state.sessionId });
    }
  }

  function clearTimer(id) {
    const timer = timers.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.delete(id);
    }
  }

  /** Everything the predictor needs, or a thrown Error naming the failed stage. */
  function contextFor(session, mode) {
    let derived;
    try {
      derived = session.deriveMessages();
    } catch (error) {
      record('context:failed', { stage: 'deriveMessages', error: errorText(error) });
      throw new Error(`CONTEXT_DERIVE_FAILED: ${errorText(error)}`);
    }
    // Conservative character budget for mixed CJK/Latin context, before framing.
    const budget = Math.min(config.historyChars, config.historyTokens, mode === 'suggest' ? 5500 : Infinity);
    const history = boundedHistory(derived, budget);
    if (history.length === 0) {
      record('context:empty', { messages: Array.isArray(derived) ? derived.length : 0 });
      return { history, digest: digestOf(history) };
    }
    return { history, digest: digestOf(history) };
  }

  async function routeFor(session, mode) {
    const prefix = mode === 'enhance' ? 'enhance' : 'suggest';
    const pinnedProvider = config[`${prefix}Provider`];
    const pinnedModel = config[`${prefix}Model`];
    // A provider without a model cannot be resolved, but a model alone can: the
    // provider is then taken from the session (or the global default).
    if (pinnedProvider && !pinnedModel) throw new Error('MODEL_PAIR_REQUIRED');
    if (pinnedProvider && pinnedModel) {
      return { provider: pinnedProvider, model: pinnedModel, source: 'config' };
    }
    let selection;
    try {
      selection = service('sessionProjections')?.snapshot(session, ['modelSelection'])?.values?.modelSelection;
    } catch (error) {
      record('route:projection-failed', { error: errorText(error) });
    }
    let route = selection?.next ?? selection?.lastUsed;
    let source = 'session';
    if (!route?.provider || !route?.model) {
      source = 'default';
      try { route = service('agentDefaultModel')?.currentSelection(); } catch (error) {
        record('route:default-failed', { error: errorText(error) });
      }
    }
    if (typeof route?.provider !== 'string' || (typeof route?.model !== 'string' && !pinnedModel)) {
      record('route:missing', { session: session?.id, selection: !!selection });
      throw new Error('NO_MODEL');
    }
    return { provider: route.provider, model: pinnedModel || route.model, source: pinnedModel ? `${source}/pinned` : source };
  }

  /** Prefer the provider's cheapest fast model: prediction is a 100-token answer. */
  async function fastModelFor(provider, fallback, signal) {
    if (config.suggestModel) return { model: config.suggestModel, picked: 'config' };
    let catalog = [];
    try {
      catalog = await service('llm')?.listModels(provider) ?? [];
    } catch (error) {
      record('route:list-models-failed', { provider, error: errorText(error) });
      return { model: fallback, picked: 'fallback' };
    }
    signal?.throwIfAborted?.();
    if (!Array.isArray(catalog) || catalog.length === 0) return { model: fallback, picked: 'fallback' };
    const picked = pickFastModel(catalog, fallback);
    return { model: picked || fallback, picked: picked && picked !== fallback ? 'fast' : 'session', catalog: catalog.length };
  }

  async function modelControls(provider, model, budget, requestedEffort, signal) {
    let maxTokens = budget;
    let reasoningEffort;
    try {
      const info = await service('llm')?.resolveModelInfo(provider, model, signal);
      const cap = info?.limits?.maxOutputTokens ?? info?.maxOutputTokens ?? info?.context?.maxOutputTokens;
      if (Number.isInteger(cap) && cap > 0) maxTokens = Math.min(budget, cap);
      const options = info?.reasoning?.efforts?.map(({ id }) => id) ?? [];
      if (requestedEffort !== 'inherit') {
        reasoningEffort = options.includes(requestedEffort) ? requestedEffort
          : requestedEffort === 'off' ? options[0] : undefined;
      }
    } catch (error) {
      signal?.throwIfAborted?.();
      record('route:model-info-failed', { provider, model, error: errorText(error) });
    }
    return reasoningEffort === undefined ? { maxTokens } : { maxTokens, reasoningEffort };
  }

  /** One model round trip with explicit stage logging at every failure point. */
  async function callModel({ session, mode, system, user, budget, signal }) {
    const stage = mode === 'enhance' ? 'enhance' : 'predict';
    const started = Date.now();
    const route = await routeFor(session, mode);
    let model = route.model;
    let picked = route.source;
    if (mode === 'suggest') {
      const choice = await fastModelFor(route.provider, route.model, signal);
      model = choice.model;
      picked = `${route.source}/${choice.picked}`;
    }
    const controls = await modelControls(route.provider, model, budget, config[`${mode}Reasoning`], signal);
    const tokens = controls.maxTokens;
    record(`${stage}:route`, { provider: route.provider, model, ...controls, picked });

    let prepared;
    try {
      prepared = await service('llm').prepareCall({ provider: route.provider, model, ...controls }, signal);
    } catch (error) {
      record(`${stage}:prepare-failed`, { provider: route.provider, model, error: errorText(error) });
      throw new Error(`MODEL_PREPARE_FAILED: ${errorText(error)}`);
    }
    signal.throwIfAborted?.();
    record(`${stage}:prepared`, {
      provider: prepared?.config?.provider,
      model: prepared?.config?.model,
      maxTokens: prepared?.config?.maxTokens,
    });

    const payload = modelPayload([], system, user);
    let raw = '';
    let reasoningChars = 0;
    let finish;
    let usage;
    try {
      for await (const chunk of prepared.stream({
        ...prepared.config,
        system: payload.system,
        messages: payload.messages,
        signal,
      })) {
        signal?.throwIfAborted?.();
        if (chunk?.type === 'text-delta') raw += String(chunk.text ?? '');
        else if (chunk?.type === 'reasoning-delta') reasoningChars += chunk.text?.length ?? 0;
        else if (chunk?.type === 'usage') usage = chunk.usage;
        else if (chunk?.type === 'finish') {
          finish = chunk.reason?.kind ?? chunk.reason;
          usage = chunk.usage ?? usage;
        }
        if (raw.length > 32000) throw new Error('OUTPUT_TOO_LONG');
      }
    } catch (error) {
      if (signal?.aborted) {
        record(`${stage}:aborted`, { ms: Date.now() - started });
        throw error;
      }
      record(`${stage}:stream-failed`, { error: errorText(error), chars: raw.length });
      throw new Error(`MODEL_STREAM_FAILED: ${errorText(error)}`);
    }
    if (signal?.aborted) throw new Error('ABORTED');
    const metrics = {
      provider: route.provider, model, budget: tokens, finish,
      inputTokens: usage?.inputTokens,
      outputTokens: usage?.outputTokens,
      cacheReadTokens: usage?.cacheReadTokens,
      cacheWriteTokens: usage?.cacheWriteTokens,
      reasoningTokens: usage?.reasoningTokens,
      ms: Date.now() - started,
    };
    record(`${stage}:stream-done`, {
      ...metrics,
      chars: raw.length,
      reasoningChars,
    });
    if (!['stop', 'max-tokens', 'length'].includes(finish)) throw new Error('MODEL_INCOMPLETE');
    return { raw, ...metrics, limited: finish !== 'stop' };
  }

  async function predict(id, { draft = '', force = false, reason = 'poll', requestSignal } = {}) {
    const session = sessionOf(id);
    const state = stateOf(id);
    if (!session) {
      record('predict:no-session', { session: id, reason });
      state.status = 'failed';
      state.code = 'SESSION_UNAVAILABLE';
      state.detail = 'session not found';
      return state;
    }
    const draftKey = hashText(draft);
    if (state.running || (state.dismissed && state.draftKey === draftKey)) return state;
    if (!force && state.status === 'ready' && state.draftKey === draftKey) {
      state.cacheHit = true;
      return state;
    }
    // A just-finished failure or empty answer for the same draft is not retried
    // instantly: the next turn (or a changed draft) clears it.
    if (!force && state.draftKey === draftKey && (state.status === 'failed' || state.status === 'empty')
      && Date.now() - state.finishedAt < 8000) {
      state.code = state.code || 'CACHED_MISS';
      return state;
    }
    if (state.controller) {
      if (state.draftKey === draftKey) return state;
      abortInFlight(state, 'superseded');
    }
    const now = Date.now();
    clearTimer(id);
    state.dismissed = false;
    state.sessionId = id;
    state.draft = draft;
    state.draftKey = draftKey;
    state.status = 'collecting';
    state.code = '';
    state.detail = '';
    state.cacheHit = false;
    state.startedAt = now;
    record('predict:start', { session: id, reason, draftChars: draft.length, turn: state.turn });

    const controller = new AbortController();
    state.controller = controller;
    const deadline = AbortSignal.timeout(config.timeoutMs);
    const signal = AbortSignal.any([controller.signal, lifetime.signal, deadline, ...(requestSignal ? [requestSignal] : [])]);
    let hasSlot = false;

    try {
      await waitForSlot(signal, config.minIntervalMs - (now - state.lastCallAt));
      hasSlot = true;
      state.lastCallAt = Date.now();
      const { history, digest } = contextFor(session, 'suggest');
      record('context:ok', { session: id, messages: history.length, lastUserChars: digest.lastUser.length, lastAssistantChars: digest.lastAssistant.length, openTasks: digest.openTasks.length, transcriptChars: digest.transcript.length });
      if (history.length === 0 && (!draft || draft.trim().length < 4)) {
        state.status = 'empty';
        state.code = 'NO_HISTORY';
        state.detail = 'no user/assistant messages yet';
        state.finishedAt = Date.now();
        record('predict:no-history', { session: id });
        return state;
      }
      state.status = 'generating';
      let preferences;
      if (config.learnPreferences) {
        try { preferences = preferredCategories(); } catch (error) { record('preferences:read-failed', { error: errorText(error) }); }
      }
      const user = suggestPrompt({ digest, draft, project: projectOf(session), preferences });
      record('predict:prompt', { chars: user.length });
      const budget = draft ? Math.max(96, Math.round(config.suggestTokens / 2)) : config.suggestTokens;
      const result = await callModel({
        session,
        mode: 'suggest',
        system: SUGGEST_SYSTEM,
        user,
        budget,
        signal,
      });
      signal.throwIfAborted();
      if (state.controller !== controller) return state;
      let verdict = result.limited ? { text: '', reason: 'OUTPUT_LIMIT' } : parsePrediction(result.raw, draft);
      if (verdict.text && conflictsWithScope(digest.lastUser, draft, verdict.text)) {
        verdict = { text: '', reason: 'SCOPE_CONFLICT' };
      }
      record('predict:parse', { accepted: verdict.reason === 'OK', reason: verdict.reason, chars: verdict.text.length });
      state.provider = result.provider;
      state.model = result.model;
      state.latencyMs = result.ms;
      state.finishedAt = Date.now();
      if (!verdict.text) {
        state.status = ['NO_SUGGESTION', 'TOO_GENERIC', 'SCOPE_CONFLICT'].includes(verdict.reason) ? 'empty' : 'failed';
        state.code = verdict.reason;
        state.detail = `rejected by parser: ${verdict.reason}`;
        state.text = '';
      } else {
        state.status = 'ready';
        state.text = verdict.text;
        state.code = '';
        state.detail = '';
        record('predict:ready', { session: id, chars: verdict.text.length, ms: result.ms, model: result.model });
      }
    } catch (error) {
      if (state.controller !== controller) return state;
      const aborted = signal.aborted;
      state.finishedAt = Date.now();
      state.latencyMs = state.finishedAt - state.startedAt;
      if (aborted) {
        state.status = deadline.aborted ? 'failed' : 'idle';
        state.code = deadline.aborted ? 'TIMEOUT' : 'ABORTED';
        state.detail = errorText(error);
        record('predict:aborted', { session: id, error: errorText(error) });
      } else {
        state.status = 'failed';
        state.code = errorCode(error);
        state.detail = errorText(error).slice(0, 240);
        state.text = '';
        record('predict:failed', { session: id, code: state.code, detail: state.detail });
      }
    } finally {
      if (hasSlot) inflight -= 1;
      if (state.controller === controller) state.controller = null;
    }
    return state;
  }

  async function waitForSlot(signal, delay) {
    const earliest = Date.now() + Math.max(0, delay);
    while (inflight >= 2 || Date.now() < earliest) {
      await sleep(Math.min(125, Math.max(20, earliest - Date.now())), undefined, { signal });
    }
    signal.throwIfAborted();
    inflight += 1;
  }

  function projectOf(session) {
    const cwd = session?.header?.cwd ?? session?.cwd;
    return typeof cwd === 'string' ? redact(cwd).slice(0, 400) : undefined;
  }

  /** Start prediction soon after a turn completes; the poll path also starts it. */
  function schedulePredict(id, reason) {
    clearTimer(id);
    if (!config.autoSuggest) return;
    const timer = setTimeout(() => {
      timers.delete(id);
      const state = states.get(id);
      if (!state || api.signal.aborted) return;
      if (state.status === 'ready' || state.status === 'generating' || state.visibleDraft
        || Date.now() - (state.visibleAt ?? 0) > 4500) return;
      void predict(id, { draft: '', reason });
    }, Math.max(50, config.settleMs));
    timers.set(id, timer);
  }

  const api = { signal: lifetime.signal };

  ctx.on('session/event', (session, event) => {
    const id = session?.id;
    const type = event?.type;
    if (typeof id !== 'string' || !['turn/start', 'turn/end', 'tool/result'].includes(type)) return;
    const turn = Number(event?.data?.turn);
    const state = stateOf(id);
    const turnNumber = Number.isFinite(turn) ? turn : state.turn + Number(type === 'turn/start');
    const reason = event?.data?.reason?.kind ?? '';
    if (type === 'tool/result') {
      // Tool loops remain active until turn/end. For a result appended outside a
      // running turn, mark its context dirty and coalesce the refresh.
      if (!state.running) {
        abortInFlight(state, 'tool-result');
        state.status = 'pending';
        state.dismissed = false;
        schedulePredict(id, 'tool-result');
      }
      return;
    }
    record('event:turn', { session: id, type, turn, reason, known: event.data?.reason?.kind });
    if (type === 'turn/start') {
      clearTimer(id);
      abortInFlight(state, 'turn-start');
      state.turn = turnNumber;
      state.status = 'idle';
      state.text = '';
      state.code = '';
      state.detail = '';
      state.running = true;
      state.dismissed = false;
      enhancing.get(id)?.abort();
      return;
    }
    if (state.endedTurn === turnNumber && !state.running) return;
    state.running = false;
    state.turn = turnNumber;
    state.endedTurn = turnNumber;
    state.dismissed = false;
    abortInFlight(state, 'turn-end');
    if (!['aborted', 'cancelled', 'canceled', 'interrupted'].includes(reason)) {
      state.status = 'pending';
      state.text = '';
      schedulePredict(id, `turn-end:${reason}`);
    } else {
      state.status = 'cancelled';
    }
  });

  async function bodyOf(request) {
    const declared = Number(request.headers.get('content-length') ?? 0);
    if (declared > MAX_BODY) throw new Error('BAD_BODY');
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength > MAX_BODY) throw new Error('BAD_BODY');
    return bytes.byteLength === 0 ? {} : JSON.parse(new TextDecoder().decode(bytes));
  }

  const register = (path, methods, handler) => ctx.effect(() => ctx.connection.fetch.register({
    path: `${ROOT}/${path}`,
    methods,
    requestBody: 'buffered',
    fetch: handler,
  }));

  register('state', ['POST'], async (request) => {
    try {
      const body = await bodyOf(request);
      const id = body?.sessionId;
      if (typeof id !== 'string') return fail('BAD_SESSION');
      const session = sessionOf(id);
      if (!session) return fail('SESSION_UNAVAILABLE', 404);
      const state = stateOf(id);
      const draft = typeof body?.draft === 'string' ? body.draft.slice(0, config.maxDraftChars) : '';
      state.visibleAt = Date.now();
      state.visibleDraft = draft;
      const changedDraft = state.draftKey !== hashText(draft);
      if (config.autoSuggest && !draft && !state.running && changedDraft && !state.controller
        && ['ready', 'empty', 'failed', 'cancelled'].includes(state.status) && state.draft) {
        state.status = 'pending';
        state.dismissed = false;
      }
      if (config.autoSuggest && !draft && mayAutoStart(state) && !timers.has(id)) {
        record('state:autostart', { session: id, status: state.status, draftChars: draft.length });
        void predict(id, { draft: '', reason: 'composer-poll' });
      }
      return ok({ sessionId: id, ...publicState(id, draft), draft });
    } catch (error) {
      record('route:state-failed', { error: errorText(error) });
      return fail('BAD_BODY');
    }
  });

  register('predict', ['POST'], async (request) => {
    let body;
    try { body = await bodyOf(request); } catch { return fail('BAD_BODY'); }
    const id = body?.sessionId;
    const draft = typeof body?.draft === 'string' ? body.draft.slice(0, config.maxDraftChars) : '';
    if (typeof id !== 'string') return fail('BAD_SESSION');
    const session = sessionOf(id);
    if (!session) return fail('SESSION_UNAVAILABLE', 404);
    if (!config.autoSuggest || (draft && !config.inlineSuggest)) return ok({ sessionId: id, ...publicState(id, draft), disabled: true });
    if (!draft.trim()) {
      const state = stateOf(id);
      if (mayAutoStart(state)) void predict(id, { draft: '', reason: 'predict-route' });
      return ok({ sessionId: id, ...publicState(id) });
    }
    if (hasSecret(draft)) {
      record('predict:secret-draft', { session: id, chars: draft.length });
      return ok({ sessionId: id, ...publicState(id), status: 'empty', code: 'SENSITIVE_DRAFT' });
    }
    await predict(id, { draft, reason: 'draft-continuation', requestSignal: request.signal });
    return ok({ sessionId: id, ...publicState(id, draft), draft });
  });

  register('cancel', ['POST'], async (request) => {
    let body;
    try { body = await bodyOf(request); } catch { return fail('BAD_BODY'); }
    const state = states.get(body?.sessionId);
    if (state && state.draftKey === hashText(body?.draft ?? '') && !state.running) {
      abortInFlight(state, 'composer-cancel');
      clearTimer(body.sessionId);
      state.dismissed = body.dismiss === true;
      state.status = state.dismissed ? 'cancelled' : (state.status === 'ready' ? 'ready' : 'idle');
      record('predict:cancelled', { dismissed: state.dismissed });
    }
    return ok({});
  });

  register('enhance', ['POST'], async (request) => {
    if (!config.enhanceEnabled) return fail('ENHANCE_DISABLED', 403);
    let body;
    try { body = await bodyOf(request); } catch { return fail('BAD_BODY'); }
    const id = body?.sessionId;
    const draft = body?.draft;
    if (typeof draft !== 'string' || !draft.trim() || draft.length > config.maxDraftChars) return fail('BAD_DRAFT');
    const session = sessionOf(id);
    if (id && !session) return fail('SESSION_UNAVAILABLE', 404);
    if (hasSecret(draft)) return fail('SENSITIVE_DRAFT');
    if (enhancing.has(id)) return fail('BUSY', 409);
    const controller = new AbortController();
    enhancing.set(id, controller);
    const deadline = AbortSignal.timeout(config.timeoutMs);
    const signal = AbortSignal.any([controller.signal, lifetime.signal, request.signal, deadline]);
    try {
      const { history } = session ? contextFor(session, 'enhance') : { history: [] };
      const user = enhancePrompt(draft, history, projectOf(session));
      const budget = enhanceBudget(draft, history, config.enhanceTokens);
      await waitForSlot(signal, 0);
      try {
        const run = (budget, input = user) => callModel({
          session, mode: 'enhance', system: ENHANCE_SYSTEM, user: input, budget, signal,
        });
        let result = await run(budget);
        const inspect = (result) => {
          if (result.limited) return { reason: 'OUTPUT_LIMIT' };
          const verdict = parseEnhancement(result.raw, config.maxDraftChars * 2);
          if (!verdict.text) return verdict;
          const missing = missingLiterals(draft, verdict.text);
          return missing.length ? { reason: 'CONSTRAINTS_CHANGED', missing } : verdict;
        };
        let verdict = inspect(result);
        let retried = false;
        if (['OUTPUT_LIMIT', 'CONSTRAINTS_CHANGED', 'RESPONSE_PARSE_FAILED'].includes(verdict.reason)) {
          retried = true;
          record('enhance:retry', { reason: verdict.reason, missingCount: verdict.missing?.length });
          const guidance = {
            OUTPUT_LIMIT: '上次输出达到长度上限。重新生成完整结果，删除赘述并保留全部约束。',
            CONSTRAINTS_CHANGED: '上次遗漏原稿中的字面信息。按原稿顺序保留每项的编号、数值、文件名、路径和公式。重复条目也保留。如不能安全改写，原样返回完整草稿。',
            RESPONSE_PARSE_FAILED: '上次未返回可解析 JSON。重新输出完整对象，正确转义字符串中的换行与反斜杠。',
          };
          result = await run(Math.min(config.enhanceTokens, Math.ceil(budget * 2)),
            JSON.stringify({ ...JSON.parse(user), 重试原因: guidance[verdict.reason], 原稿缺失字面信息: verdict.missing }));
          verdict = inspect(result);
        }
        if (!verdict.text) return fail(verdict.reason, 422);
        record('enhance:done', { chars: verdict.text.length, retried });
        return ok({ text: verdict.text, retried, model: result.model, latencyMs: result.ms });
      } finally {
        inflight -= 1;
      }
    } catch (error) {
      const code = deadline.aborted ? 'TIMEOUT' : signal.aborted ? 'CANCELLED' : errorCode(error);
      record('enhance:failed', { code, error: errorText(error) });
      return fail(code, 422);
    } finally {
      if (enhancing.get(id) === controller) enhancing.delete(id);
    }
  });

  register('settings', ['GET', 'POST'], async (request) => {
    if (request.method === 'GET') return ok({ config, version: VERSION });
    try {
      const update = await bodyOf(request);
      if (!update || typeof update !== 'object' || Array.isArray(update)) return fail('BAD_BODY');
      const change = Object.fromEntries(Object.keys(config).filter((key) => Object.hasOwn(update, key)).map((key) => [key, update[key]]));
      const next = configOf({ ...config, ...change });
      if (['enhanceProvider', 'enhanceModel', 'suggestProvider', 'suggestModel'].some((key) => hasSecret(next[key]))) return fail('SENSITIVE_SETTING');
      const normalized = Object.fromEntries(Object.keys(change).map((key) => [key, next[key]]));
      const nextOverrides = { ...overrides, ...normalized };
      saveSettings(nextOverrides);
      overrides = nextOverrides;
      config = next;
      setEcho(config.diagnostics && process.env.DSH_PA_DEBUG === '1');
      for (const [id, state] of states) {
        clearTimer(id);
        abortInFlight(state, 'settings-changed');
        state.status = 'idle';
        state.text = '';
        state.dismissed = false;
      }
      return ok({ config, version: VERSION });
    } catch (error) {
      record('settings:save-failed', { error: errorText(error) });
      return fail('SETTINGS_SAVE_FAILED', 422);
    }
  });

  register('feedback', ['POST'], async (request) => {
    if (!config.learnPreferences) return ok({});
    try {
      const body = await bodyOf(request);
      const state = states.get(body?.sessionId);
      const category = state?.text && categoryOf(state.text);
      if (category && body.outcome !== 'edited') rememberPreference(category, body.outcome);
      if (body.outcome === 'accepted' && category) state.acceptedCategory = category;
      if (body.outcome === 'edited' && state?.acceptedCategory) {
        rememberPreference(state.acceptedCategory, 'edited');
        state.acceptedCategory = '';
      }
      return ok({});
    } catch (error) {
      record('preferences:write-failed', { error: errorText(error) });
      return fail('FEEDBACK_WRITE_FAILED', 422);
    }
  });

  register('diag', ['GET', 'POST'], async (request) => {
    if (request.method === 'POST') {
      try {
        const body = await bodyOf(request);
        const tag = (value) => typeof value === 'string' && /^[a-z0-9:_-]{1,55}$/i.test(value) ? value : undefined;
        record(`client:${tag(body?.event) ?? 'unknown'}`, {
          status: tag(body?.status),
          detail: tag(body?.detail),
          chars: Number.isFinite(body?.chars) ? body.chars : undefined,
        });
      } catch { /* beacons are best-effort */ }
      return ok({});
    }
    const url = new URL(request.url ?? `${ROOT}/diag`, 'http://localhost');
    const limit = Number(url.searchParams.get('limit') ?? 80);
    return ok({ version: VERSION, file: diagLocation(), entries: diagRecent(limit) });
  });

  ctx.effect(() => () => {
    lifetime.abort();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const state of states.values()) state.controller?.abort();
    for (const controller of enhancing.values()) controller.abort();
    states.clear();
    enhancing.clear();
    record('plugin:dispose');
  });
}
