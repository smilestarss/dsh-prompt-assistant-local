/**
 * Prompt assistant client half.
 *
 * Registers two conversation slots:
 *  - `conversation.input.overlay` — the grey next-instruction ghost (Tab accepts,
 *    Esc dismisses) painted over the composer without touching its DOM.
 *  - `conversation.input.right`  — the ✨ rewrite button with a preview popover.
 *
 * Nothing here mutates the Lexical editor directly: the ghost is a sibling
 * absolutely positioned element, so IME composition, caret behaviour and
 * Lexical state stay exactly as the host left them.
 */
window.__ModuleLoader__.load({
  id: 'dsh-prompt-assistant-local',
  factory(require) {
    const module = { exports: {} };
    module.exports.name = 'dsh-prompt-assistant-local';
    module.exports.inject = ['slots'];

    let React;
    try { React = require('react'); } catch { React = null; }
    if (!React) {
      module.exports.apply = (ctx) => {
        console.warn('[dsh-pa] react unavailable; prompt assistant inactive');
        try { void ctx; } catch { /* ignore */ }
      };
      return module.exports;
    }
    const { useCallback, useEffect, useMemo, useRef, useState } = React;
    const h = React.createElement;

    const ROOT = '/api/dsh-prompt-assistant-local';
    const POLL_MS = 1200;
    const DRAFT_DEBOUNCE_MS = 700;
    const GHOST_COLOR = 'var(--dsh-text-tertiary, #8b93a1)';
    let lastRewrite = null;

    function post(path, body, signal) {
      return fetch(`${ROOT}/${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      }).then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || payload?.ok === false) {
          const error = new Error(payload?.code || `HTTP_${response.status}`);
          error.code = payload?.code || `HTTP_${response.status}`;
          error.status = response.status;
          throw error;
        }
        return payload;
      });
    }

    /** Client-side diagnostics; throttled so a busy composer cannot flood the log. */
    const beacons = { at: 0, last: '' };
    function beacon(event, data = {}) {
      const key = `${event}:${data.status ?? ''}:${data.detail ?? ''}`;
      const now = Date.now();
      if (key === beacons.last && now - beacons.at < 4000) return;
      beacons.last = key;
      beacons.at = now;
      try {
        void post('diag', { event, ...data }).catch(() => {});
      } catch { /* ignore */ }
    }

    const plainPhase = (phase) => phase === 'plain';

    /** Read the composer snapshot through the injected selector hook. */
    function useComposer(useInput) {
      const draft = useInput((state) => state?.draft ?? '');
      const draftRev = useInput((state) => state?.draftRev ?? 0);
      const phase = useInput((state) => state?.phase ?? '');
      const claim = useInput((state) => state?.claim ?? null);
      const attachments = useInput((state) => state?.attachmentIds ?? null);
      const occurrences = useInput((state) => state?.occurrences ?? null);
      const empty = !claim && !(attachments?.length) && !(occurrences?.length);
      // `plain` only means "plain text mode" so a continuation ghost still shows.
      return { draft, draftRev, phase, claim, attachments, occurrences, empty, plain: plainPhase(phase) };
    }

    function writeDraft(inputActions, snapshot, text) {
      if (!inputActions || typeof inputActions.setDraft !== 'function') throw new Error('NO_INPUT_ACTIONS');
      try { inputActions.captureInsertion?.(); } catch { /* optional */ }
      const before = snapshot.draftRev;
      inputActions.setDraft(text);
      beacon('draft:written', { chars: text.length, rev: before });
    }

    const styleCache = new Map();
    function copyTypography(source, extra = {}) {
      if (!source) return extra;
      const key = source;
      let cached = styleCache.get(key);
      if (!cached) {
        const computed = window.getComputedStyle(source);
        cached = {
          fontFamily: computed.fontFamily,
          fontSize: computed.fontSize,
          fontWeight: computed.fontWeight,
          lineHeight: computed.lineHeight,
          letterSpacing: computed.letterSpacing,
          fontStyle: computed.fontStyle,
        };
        styleCache.set(key, cached);
        if (styleCache.size > 16) styleCache.delete(styleCache.keys().next().value);
      }
      return { ...cached, ...extra };
    }

    function seatOf(marker) {
      if (!marker) return null;
      try { return marker.closest('[data-composer-seat]'); } catch { return null; }
    }

    function editorOf(seat) {
      if (!seat) return null;
      const nodes = seat.querySelectorAll('textarea, [contenteditable="true"]');
      for (const node of nodes) {
        if (node.getAttribute('aria-hidden') === 'true') continue;
        if (node === document.activeElement) return node;
      }
      return nodes.length === 1 ? nodes[0] : (nodes[0] ?? null);
    }

    /** Placeholder node rendered by the host when the draft is empty. */
    function placeholderOf(seat) {
      return seat ? seat.querySelector('[data-composer-placeholder]') : null;
    }

    /**
     * Origin of the containing block that a `position: fixed` child is laid out
     * against. Composers often carry `will-change: transform`, which turns the
     * seat itself into that containing block, so viewport coordinates have to be
     * rebased or the ghost lands twice as far down the page.
     */
    function originOf(node) {
      let current = node?.parentElement ?? null;
      while (current && current !== document.body && current !== document.documentElement) {
        const style = window.getComputedStyle(current);
        const willChange = style.willChange || '';
        if (style.transform !== 'none'
          || style.perspective !== 'none'
          || style.filter !== 'none'
          || (style.backdropFilter && style.backdropFilter !== 'none')
          || /transform|perspective|filter|translate|rotate|scale/.test(willChange)) {
          const rect = current.getBoundingClientRect();
          return { x: rect.left, y: rect.top };
        }
        current = current.parentElement;
      }
      return { x: 0, y: 0 };
    }

    function caretRect(editor) {
      const selection = window.getSelection?.();
      if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return null;
      const range = selection.getRangeAt(0);
      if (!editor.contains(range.startContainer) && range.startContainer !== editor) return null;
      const after = range.cloneRange();
      after.setEnd(editor, editor.childNodes.length);
      if (after.toString().length || !editor.contains(document.activeElement) && editor !== document.activeElement) return null;
      const rects = range.getClientRects();
      const last = rects.length > 0 ? rects[rects.length - 1] : range.getBoundingClientRect();
      if (!last || (!last.width && !last.height)) return null;
      return { left: last.left, right: last.right, top: last.top, height: last.height || 20 };
    }

    // ---------------------------------------------------------------- ghost --
    function GhostOverlay(props) {
      const { sessionId, useInput, inputActions } = props ?? {};
      const snapshot = useComposer(useInput);
      const markerRef = useRef(null);
      const [remote, setRemote] = useState(null);
      const [box, setBox] = useState(null);
      const [dismissed, setDismissed] = useState('');
      const composing = useRef(false);
      const [ime, setIme] = useState(false);
      const draftRef = useRef('');
      /** Set right after Tab so the accepted text does not trigger a new call. */
      const suppress = useRef('');
      const accepted = useRef(null);
      draftRef.current = snapshot.draft ?? '';

      const key = remote ? `${remote.turn}:${remote.text}` : '';
      /**
       * The host returns the whole predicted line (typed prefix included) so the
       * preview can be placed at the caret without rewriting the editor; only the
       * tail beyond what the user already typed is drawn.
       */
      const shownText = useMemo(() => {
        const full = remote?.text ?? '';
        const typed = snapshot.draft ?? '';
        return full.startsWith(typed) ? full.slice(typed.length) : '';
      }, [remote?.text, snapshot.draft]);
      const visible = Boolean(
        remote
        && remote.sessionId === sessionId
        && remote.status === 'ready'
        && remote.draft === snapshot.draft
        && remote.autoSuggest !== false
        && typeof remote.text === 'string'
        && shownText.length > 0
        && snapshot.plain
        && snapshot.empty
        && !ime
        && dismissed !== key,
      );

      useEffect(() => {
        beacon('ghost:mounted', { sessionId });
        return () => beacon('ghost:unmounted', { sessionId });
      }, [sessionId]);

      // Reset local state whenever the visible session changes.
      useEffect(() => {
        setRemote(null);
        setDismissed('');
        setBox(null);
        suppress.current = '';
        accepted.current = null;
      }, [sessionId]);

      useEffect(() => {
        const previous = accepted.current;
        if (!previous || !previous.seen || previous.text === snapshot.draft) {
          if (previous?.text === snapshot.draft) previous.seen = true;
          return;
        }
        accepted.current = null;
        if (snapshot.draft && snapshot.draft !== previous.text) {
          void post('feedback', { sessionId, outcome: 'edited' }).catch(() => {});
        }
      }, [sessionId, snapshot.draft]);

      const fetchState = useCallback(async (draft, signal) => {
        try {
          const payload = await post('state', { sessionId, draft }, signal);
          if (signal.aborted || draftRef.current !== draft) return;
          setRemote((previous) => {
            if (previous?.status !== payload.status) {
              beacon('state:changed', { sessionId, status: payload.status, detail: payload.code || '' });
            }
            return payload;
          });
        } catch (error) {
          if (signal.aborted || draftRef.current !== draft) return;
          beacon('state:failed', { sessionId, status: 'failed', detail: error.code || error.message });
          setRemote((previous) => ({ sessionId, status: 'failed', code: error.code || 'HTTP', text: '', diagnostics: previous?.diagnostics }));
        }
      }, [sessionId]);

      // Poll only while this session is on screen.
      useEffect(() => {
        if (!sessionId) return undefined;
        const controller = new AbortController();
        let timer;
        const tick = async () => {
          if (document.visibilityState !== 'hidden' && !composing.current) await fetchState(draftRef.current, controller.signal);
          if (!controller.signal.aborted) timer = setTimeout(tick, POLL_MS);
        };
        void tick();
        return () => { controller.abort(); clearTimeout(timer); };
      }, [sessionId, fetchState]);

      // Continuation predictions: debounce the typed text instead of firing per keystroke.
      useEffect(() => {
        if (!sessionId || ime || !snapshot.plain || !snapshot.empty || remote?.inlineSuggest === false || remote?.autoSuggest === false) return undefined;
        const draft = snapshot.draft ?? '';
        const trimmed = draft.trim();
        if (trimmed.length < 2 || draft === suppress.current ||
          (lastRewrite?.sessionId === sessionId && lastRewrite?.text === draft)) return undefined;
        const controller = new AbortController();
        let sent = false;
        const timer = setTimeout(() => {
          if (document.visibilityState === 'hidden' || composing.current) return;
          sent = true;
          beacon('draft:request', { sessionId, chars: trimmed.length });
          post('predict', { sessionId, draft }, controller.signal)
            .then((payload) => {
              if (controller.signal.aborted || draftRef.current !== draft) return;
              beacon('predict:continuation', { sessionId, status: payload.status, chars: payload.text?.length ?? 0 });
              setRemote(payload);
            })
            .catch((error) => {
              if (!controller.signal.aborted) beacon('predict:continuation-failed', { sessionId, detail: error.code || error.message });
            });
        }, DRAFT_DEBOUNCE_MS);
        return () => {
          clearTimeout(timer);
          controller.abort();
          if (sent) void post('cancel', { sessionId, draft }).catch(() => {});
        };
      }, [sessionId, snapshot.draft, snapshot.plain, snapshot.empty, ime, remote?.inlineSuggest === false, remote?.autoSuggest === false]);

      // Track IME composition so neither ghost nor key handling interferes.
      useEffect(() => {
        const onStart = (event) => {
          if (!seatOf(markerRef.current)?.contains(event.target)) return;
          composing.current = true;
          setIme(true);
        };
        const onEnd = () => { composing.current = false; setIme(false); };
        document.addEventListener('compositionstart', onStart, true);
        document.addEventListener('compositionend', onEnd, true);
        return () => {
          document.removeEventListener('compositionstart', onStart, true);
          document.removeEventListener('compositionend', onEnd, true);
        };
      }, []);

      // Geometry: placeholder box when empty, caret when continuing a draft.
      useEffect(() => {
        if (!visible) {
          setBox(null);
          return undefined;
        }
        let frame = 0;
        const measure = () => {
          const seat = seatOf(markerRef.current);
          const empty = !snapshot.draft;
          const anchor = empty ? placeholderOf(seat) : editorOf(seat);
          if (!anchor) {
            setBox(null);
            beacon('ghost:anchor-missing', { sessionId, detail: empty ? 'placeholder' : 'editor' });
            return;
          }
          if (empty) {
            const rect = anchor.getBoundingClientRect();
            if (!rect.width && !rect.height) return;
            setBox({
              mode: 'empty',
              left: rect.left,
              top: rect.top,
              width: Math.max(120, rect.width),
              maxWidth: Math.max(160, rect.width),
              style: copyTypography(anchor, { color: GHOST_COLOR, opacity: 0.85 }),
            });
          } else {
            const rect = caretRect(anchor);
            if (!rect) { setBox(null); return; }
            setBox({
              mode: 'caret',
              left: rect.right + 1,
              top: rect.top,
              width: 'auto',
              maxWidth: Math.max(180, window.innerWidth - rect.right - 40),
              style: copyTypography(anchor, { color: GHOST_COLOR, opacity: 0.8 }),
            });
          }
        };
        measure();
        const timer = setInterval(() => { if (!composing.current) measure(); }, 350);
        const onResize = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(measure); };
        window.addEventListener('resize', onResize);
        return () => {
          clearInterval(timer);
          window.removeEventListener('resize', onResize);
          cancelAnimationFrame(frame);
        };
      }, [visible, snapshot.draft, key, remote?.status]);

      // Hide the host placeholder while our ghost occupies the same spot.
      useEffect(() => {
        if (!visible || box?.mode !== 'empty') return undefined;
        const seat = seatOf(markerRef.current);
        const placeholder = placeholderOf(seat);
        if (!placeholder) return undefined;
        const previous = placeholder.style.visibility;
        placeholder.style.visibility = 'hidden';
        beacon('ghost:placeholder-hidden', { sessionId, chars: remote?.text?.length ?? 0 });
        return () => { placeholder.style.visibility = previous || ''; };
      }, [visible, box?.mode, sessionId, remote?.text]);

      useEffect(() => {
        if (visible && box) beacon('ghost:rendered', { sessionId, chars: remote?.text?.length ?? 0, detail: box.mode });
      }, [visible, remote?.text, box?.mode, sessionId]);

      const accept = useCallback(() => {
        if (!visible || !remote?.text) return;
        try {
          writeDraft(inputActions, snapshot, remote.text);
          suppress.current = remote.text;
          accepted.current = { text: remote.text, seen: false };
          void post('feedback', { sessionId, outcome: 'accepted' }).catch(() => {});
          setDismissed(`${remote.turn}:${remote.text}`);
          beacon('ghost:accepted', { sessionId, chars: remote.text.length, detail: box?.mode ?? '' });
        } catch (error) {
          beacon('ghost:accept-failed', { sessionId, detail: error.message });
        }
      }, [visible, remote, inputActions, snapshot, sessionId, box?.mode]);

      const dismiss = useCallback(() => {
        if (!visible) return;
        setDismissed(key);
        const draft = draftRef.current;
        void post('feedback', { sessionId, outcome: 'dismissed' })
          .catch(() => {}).then(() => post('cancel', { sessionId, draft, dismiss: true })).catch(() => {});
        beacon('ghost:dismissed', { sessionId });
      }, [visible, key, sessionId]);

      useEffect(() => {
        const onKey = (event) => {
          if (!visible || !box || !inputActions?.setDraft) return;
          if (event.isComposing || event.keyCode === 229 || composing.current) return;
          const seat = seatOf(markerRef.current);
          const editor = editorOf(seat);
          const target = event.target;
          const inside = editor && (editor === target || editor.contains?.(target));
          if (!inside) return;
          if (box.mode === 'caret' && !caretRect(editor)) return;
          if (event.key === 'Tab' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
            event.preventDefault();
            event.stopPropagation();
            accept();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            dismiss();
          }
        };
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [visible, box, inputActions, accept, dismiss]);

      const origin = originOf(markerRef.current);
      const badge = (() => {
        if (!remote?.diagnostics) return null;
        if (!['failed', 'empty', 'generating', 'collecting', 'pending'].includes(remote.status)) return null;
        if (remote.sessionId !== sessionId) return null;
        const label = {
          pending: '预测：排队',
          collecting: '预测：读取上下文',
          generating: '预测：生成中',
          empty: `预测：无合适结果${remote.code ? ` (${remote.code})` : ''}`,
          failed: `预测失败${remote.code ? ` (${remote.code})` : ''}`,
        }[remote.status] ?? '';
        if (!label) return null;
        const seat = seatOf(markerRef.current);
        const rect = seat?.getBoundingClientRect();
        if (!rect) return null;
        return h('div', {
          'data-dsh-pa-badge': 'true',
          style: {
            position: 'fixed',
            left: `${Math.round(rect.left - origin.x)}px`,
            top: `${Math.round(rect.top - origin.y - 18)}px`,
            font: '11px/1.4 system-ui, sans-serif',
            color: remote.status === 'failed' ? '#d97706' : '#94a3b8',
            pointerEvents: 'none',
            zIndex: 40,
            whiteSpace: 'nowrap',
          },
        }, label);
      })();

      const node = h('div', { ref: markerRef, 'data-dsh-pa-marker': 'ghost', style: { display: 'contents' } });
      if (!box || !visible || !shownText) return h(React.Fragment, null, node, badge);
      const ghost = h('div', {
        'data-dsh-pa-ghost': 'true',
        'aria-hidden': 'true',
        style: {
          position: 'fixed',
          left: `${Math.round(box.left - origin.x)}px`,
          top: `${Math.round(box.top - origin.y)}px`,
          maxWidth: `${Math.round(box.maxWidth)}px`,
          width: box.mode === 'empty' ? `${Math.round(box.width)}px` : 'auto',
          whiteSpace: box.mode === 'empty' ? 'pre-wrap' : 'pre',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          pointerEvents: 'none',
          zIndex: 30,
          userSelect: 'none',
          ...box.style,
        },
      }, shownText);
      const hint = h('div', {
        'data-dsh-pa-hint': 'true',
        'aria-hidden': 'true',
        style: {
          position: 'fixed',
          left: `${Math.round(box.left - origin.x)}px`,
          top: `${Math.round(box.top - origin.y + (parseFloat(box.style.lineHeight) || 22) + 4)}px`,
          font: '11px/1.3 system-ui, sans-serif',
          color: 'var(--dsh-text-tertiary, #94a3b8)',
          opacity: 0.75,
          pointerEvents: 'none',
          zIndex: 30,
          whiteSpace: 'nowrap',
        },
      }, 'Tab 接受 · Esc 取消');
      return h(React.Fragment, null, node, ghost, hint, badge);
    }

    // -------------------------------------------------------------- rewrite --
    const errors = {
      OUTPUT_LIMIT: '模型两次达到输出上限。请提高增强输出上限，或缩短草稿后重试。',
      RESPONSE_PARSE_FAILED: '模型响应格式不完整，请重新生成。',
      MODEL_INCOMPLETE: '模型未正常完成回复，请重新生成。',
      CONSTRAINTS_CHANGED: '结果遗漏了草稿中的路径、文件名、公式或数值，请重新生成或保留原稿。',
      SENSITIVE_DRAFT: '草稿可能含凭据，请移除后重试。',
      TIMEOUT: '模型请求超时，请重试或提高超时设置。',
      CANCELLED: '已取消生成。',
      NO_MODEL: '当前会话与 DSH 默认设置均未提供可用模型。',
      MODEL_PREPARE_FAILED: 'DSH 无法准备所选模型，请检查插件的模型配置。',
      MODEL_STREAM_FAILED: '模型请求失败，请检查 DSH 网络或模型状态。',
      ENHANCE_DISABLED: '提示词增强已关闭。',
      BAD_DRAFT: '草稿为空或超过输入长度上限。',
      BUSY: '该会话已有增强请求正在运行。',
    };

    const panelStyle = {
      position: 'absolute', right: 8, bottom: 'calc(100% + 8px)',
      width: 'min(560px, 80vw)', overflow: 'auto', boxSizing: 'border-box',
      padding: '12px', borderRadius: 10, border: '1px solid var(--dsh-border, #d0d7de)',
      background: 'var(--dsh-surface, #fff)', color: 'var(--dsh-text, #1f2328)',
      boxShadow: '0 8px 24px #0003', font: '13px/1.55 system-ui, sans-serif', zIndex: 60,
    };
    const actionsStyle = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' };
    const inputStyle = {
      color: 'inherit', background: 'transparent', boxSizing: 'border-box', width: '100%',
      border: '1px solid var(--dsh-border, #d0d7de)', borderRadius: 6, padding: 8, font: 'inherit',
    };
    const buttonFor = (title, action, primary = false, extra = {}) => h('button', {
      type: 'button', onClick: action, style: {
        ...buttonStyle(primary),
        opacity: extra.disabled ? 0.6 : 1,
        cursor: extra.disabled ? 'not-allowed' : 'pointer',
      }, ...extra,
    }, title);

    function ComposerPanel({ children, ...props }) {
      const panel = useRef(null);
      const [layout, setLayout] = useState({ maxHeight: 'min(340px, 45vh)', below: false });
      useEffect(() => {
        const seat = seatOf(panel.current);
        if (!seat) return undefined;
        const measure = () => {
          const bounds = seat.getBoundingClientRect();
          const above = bounds.top - 58;
          const below = window.innerHeight - bounds.bottom - 12;
          const placeBelow = above < 180 && below > above;
          const maxHeight = Math.max(90, Math.min(window.innerHeight * 0.7, placeBelow ? below : above));
          setLayout((value) => value.below === placeBelow && value.maxHeight === maxHeight
            ? value : { maxHeight, below: placeBelow });
        };
        measure();
        window.addEventListener('resize', measure);
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
        observer?.observe(seat);
        return () => { window.removeEventListener('resize', measure); observer?.disconnect(); };
      }, []);
      const placement = layout.below ? { top: 'calc(100% + 8px)', bottom: 'auto' } : {};
      return h('section', { ...props, ref: panel, style: { ...panelStyle, ...placement, maxHeight: layout.maxHeight } }, children);
    }

    function SettingsPanel({ onClose, onSaved }) {
      const [form, setForm] = useState(null);
      const [status, setStatus] = useState('正在读取设置…');
      const [changed, setChanged] = useState({});
      const [saving, setSaving] = useState(false);
      const [usage, setUsage] = useState(null);
      useEffect(() => {
        const controller = new AbortController();
        fetch(`${ROOT}/settings`, { cache: 'no-store', signal: controller.signal })
          .then((result) => result.ok ? result.json() : Promise.reject(new Error(`HTTP_${result.status}`)))
          .then(({ config }) => { setForm(config); setStatus(''); })
          .catch(() => { if (!controller.signal.aborted) setStatus('读取设置失败'); });
        return () => controller.abort();
      }, []);
      const update = (key, value) => {
        setForm((old) => ({ ...old, [key]: value }));
        setChanged((old) => ({ ...old, [key]: value }));
      };
      const save = async () => {
        setSaving(true);
        setStatus('正在保存…');
        try {
          const { config } = await post('settings', changed);
          setForm(config);
          setChanged({});
          onSaved(config);
          setStatus('已保存');
        } catch (failure) {
          setStatus(`保存失败（${failure.code || 'HTTP'}）`);
        } finally { setSaving(false); }
      };
      const readUsage = async () => {
        try {
          const result = await fetch(`${ROOT}/diag?limit=400`, { cache: 'no-store' });
          const data = await result.json();
          if (!result.ok || !data.ok) throw new Error('DIAG_UNAVAILABLE');
          setUsage(data.entries);
        } catch { setStatus('诊断读取失败'); }
      };
      const toggles = [
        ['enhanceEnabled', '提示词增强'], ['autoSuggest', '自动预测'], ['inlineSuggest', '输入中续写'],
        ['learnPreferences', '本地学习偏好'], ['diagnostics', '输入框调试状态'],
      ];
      const numbers = [
        ['historyChars', '历史长度（字符）', 1000, 24000], ['historyTokens', '历史 Token 预算（估算）', 256, 12000],
        ['enhanceTokens', '增强输出上限', 128, 6000], ['suggestTokens', '预测输出上限', 64, 1500],
        ['timeoutMs', '超时（毫秒）', 1000, 90000], ['maxDraftChars', '草稿长度上限', 100, 12000],
      ];
      const field = (label, child) => h('label', { key: label, style: { display: 'grid', gap: 3 } }, label, child);
      const metric = (stage) => {
        const calls = usage.filter((item) => item.stage === `${stage}:stream-done`);
        const started = usage.filter((item) => item.stage === `${stage}:route`).length;
        const failures = usage.filter((item) => item.stage === `${stage}:failed` || item.stage === `${stage}:stream-failed`).length;
        const totals = (key) => calls.some((item) => Number.isFinite(item[key]))
          ? calls.reduce((sum, item) => sum + (item[key] || 0), 0) : '无数据';
        return `${stage === 'enhance' ? '增强' : '预测'} ${started} 次调用 / ${failures} 次错误 · 输入 ${totals('inputTokens')} · 输出 ${totals('outputTokens')} · 耗时 ${totals('ms')} ms`;
      };
      return h(ComposerPanel, { 'aria-label': '提示词助手设置', 'data-dsh-pa-settings': 'true' },
        h('strong', null, '提示词助手设置'),
        form && h('fieldset', { disabled: saving, style: { display: 'grid', border: 0, padding: 0, gap: 9, margin: '8px 0' } },
          h('div', { style: actionsStyle }, toggles.map(([key, label]) => h('label', { key },
            h('input', { type: 'checkbox', checked: form[key], onChange: (e) => update(key, e.target.checked) }), label))),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 145px), 1fr))', gap: 8 } },
            ...['enhance', 'suggest'].flatMap((mode) => {
              const prefix = mode === 'enhance' ? '增强' : '预测';
              return ['Provider', 'Model', 'Reasoning'].map((key, i) => {
                const name = mode + key;
                return field(prefix + ['供应商', '模型', '推理强度'][i], i === 2
                  ? h('select', { value: form[name], style: inputStyle, onChange: (e) => update(name, e.target.value) },
                    ['inherit', 'off', 'low', 'medium', 'high', 'max'].map((value, index) => h('option', { key: value, value },
                      ['继承', '关闭或最低', '低', '中', '高', '最高'][index])))
                  : h('input', { value: form[name], placeholder: '沿用会话', style: inputStyle, onChange: (e) => update(name, e.target.value) }));
              });
            }),
            ...numbers.map(([key, label, min, max]) => field(label,
              h('input', { type: 'number', value: form[key], min, max, style: inputStyle, onChange: (e) => update(key, e.target.value) }))))),
        h('div', { style: actionsStyle },
          buttonFor('保存', save, true, { disabled: saving || !Object.keys(changed).length }),
          buttonFor('调用统计', readUsage),
          buttonFor('关闭', onClose)),
        status && h('p', { role: 'status' }, status),
        usage && h('div', { role: 'status', style: { marginTop: 8 } },
          h('div', null, '当前宿主近期辅助调用'),
          h('div', null, metric('enhance')),
          h('div', null, metric('predict')),
          h('details', null, h('summary', null, '诊断事件'),
            h('pre', { style: { whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto' } },
              usage.slice(-35).map(({ t, stage, code, detail }) => `${t} ${stage} ${code || detail || ''}`).join('\n')))));
    }

    function RewriteButton(props) {
      const { sessionId, useInput, inputActions } = props ?? {};
      const snapshot = useComposer(useInput);
      const [busy, setBusy] = useState(false);
      const [preview, setPreview] = useState(null);
      const [undo, setUndo] = useState(null);
      const [error, setError] = useState('');
      const [settings, setSettings] = useState(false);
      const [enabled, setEnabled] = useState(true);
      const [expanded, setExpanded] = useState(false);
      const [notice, setNotice] = useState('');
      const request = useRef(null);
      const latest = useRef(null);
      const draft = snapshot.draft ?? '';
      latest.current = { sessionId, draft, revision: snapshot.draftRev };
      const canRun = enabled && snapshot.plain && snapshot.empty && draft.trim().length > 0;

      useEffect(() => {
        const controller = new AbortController();
        fetch(`${ROOT}/settings`, { cache: 'no-store', signal: controller.signal })
          .then((res) => res.json()).then(({ config }) => { if (config) setEnabled(config.enhanceEnabled); })
          .catch(() => {});
        return () => { controller.abort(); request.current?.abort(); request.current = null; };
      }, [sessionId]);

      useEffect(() => { if (!draft) setNotice(''); }, [draft]);

      useEffect(() => {
        setBusy(false);
        setPreview(null);
        setUndo(null);
        setError('');
      }, [sessionId]);

      const run = async () => {
        if (!canRun || request.current) return;
        const original = latest.current;
        const controller = new AbortController();
        request.current = controller;
        setBusy(true);
        setPreview(null);
        setSettings(false);
        setError('');
        setNotice('');
        try {
          const payload = await post('enhance', { sessionId, draft }, controller.signal);
          if (request.current !== controller) return;
          if (latest.current.draft !== original.draft || latest.current.revision !== original.revision) {
            setError('草稿已变化，请用当前草稿重新生成。');
            return;
          }
          setPreview({ ...original, text: payload.text });
          setExpanded(false);
          beacon('enhance:preview', { sessionId, chars: payload.text.length });
        } catch (failure) {
          if (request.current !== controller) return;
          setError(errors[failure.code] || `生成失败（${failure.code || 'HTTP'}）`);
          beacon('enhance:failed', { sessionId, detail: failure.code });
        } finally {
          if (request.current === controller) {
            request.current = null;
            setBusy(false);
          }
        }
      };

      const adopt = () => {
        if (!preview?.text.trim()) return;
        if (preview.sessionId !== sessionId || preview.draft !== draft || preview.revision !== snapshot.draftRev || !snapshot.plain || !snapshot.empty) {
          setError('当前草稿和预览的原稿不一致，请重新生成。');
          return;
        }
        try {
          lastRewrite = { sessionId, text: preview.text };
          writeDraft(inputActions, snapshot, preview.text);
          setUndo({ original: preview.draft, adopted: preview.text });
          setPreview(null);
          setNotice('已填入草稿');
          beacon('enhance:applied', { sessionId, chars: preview.text.length });
        } catch { setError('无法写入输入框。'); }
      };

      const restore = () => {
        if (!undo || draft !== undo.adopted || !snapshot.plain || !snapshot.empty) return;
        try {
          lastRewrite = { sessionId, text: undo.original };
          writeDraft(inputActions, snapshot, undo.original);
          setUndo(null);
          setNotice('已恢复原稿');
        } catch { setError('无法恢复原稿。'); }
      };

      const cancel = () => {
        request.current?.abort();
        request.current = null;
        setBusy(false);
        setPreview(null);
        setError('');
        setNotice('');
      };

      const copy = async () => {
        try { await navigator.clipboard.writeText(preview.text); setNotice('已复制'); }
        catch {
          const editor = document.querySelector('[data-dsh-pa-preview] textarea');
          editor?.focus();
          editor?.select();
          setNotice('剪贴板访问失败，已选中文字，可按 Ctrl+C 复制。');
        }
      };

      const panel = preview && h(ComposerPanel, { 'data-dsh-pa-preview': 'true', 'aria-label': '提示词优化预览' },
        h('strong', null, '优化预览'),
        h('details', { style: { margin: '6px 0' } },
          h('summary', null, '查看原稿'),
          h('div', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '22vh', overflow: 'auto' } }, preview.draft)),
        h('textarea', {
          'aria-label': '编辑优化后的提示词', value: preview.text, spellCheck: false,
          onChange: (e) => setPreview({ ...preview, text: e.target.value }),
          rows: expanded ? 21 : Math.min(12, Math.max(4, preview.text.split('\n').length + Math.ceil(preview.text.length / 60))),
          style: { ...inputStyle, display: 'block', marginBottom: 8, maxHeight: expanded ? '48vh' : '30vh', resize: 'vertical' },
        }),
        h('div', { style: actionsStyle },
          buttonFor('采用', adopt, true, { disabled: !preview.text.trim() }),
          buttonFor('取消', cancel),
          buttonFor('重新生成', run, false, { disabled: !canRun }),
          buttonFor('复制', copy),
          buttonFor(expanded ? '收起' : '展开全文', () => setExpanded(!expanded))),
        (error || notice) && h('div', { role: 'status' }, error || notice));
      return h(React.Fragment, null,
        buttonFor(busy ? '优化中…' : '优化', run, false, { 'data-dsh-pa-rewrite': 'true', disabled: !canRun || busy, title: '优化提示词' }),
        busy && buttonFor('取消生成', cancel),
        undo && draft === undo.adopted && buttonFor('撤销增强', restore),
        buttonFor('⚙', () => { setSettings(!settings); setPreview(null); }, false, { title: '提示词助手设置', 'aria-label': '提示词助手设置' }),
        !preview && (error || notice) && h('span', { role: 'status', style: { margin: '0 6px', fontSize: 12 } }, error || notice),
        panel,
        settings && h(SettingsPanel, { onClose: () => setSettings(false), onSaved: (config) => setEnabled(config.enhanceEnabled) }));
    }

    function buttonStyle(primary) {
      return {
        height: '26px',
        padding: '0 10px',
        borderRadius: '6px',
        border: `1px solid ${primary ? 'transparent' : 'var(--dsh-border, #d0d7de)'}`,
        background: primary ? 'var(--dsh-accent, #1f6feb)' : 'transparent',
        color: primary ? '#fff' : 'inherit',
        font: '12px/1 system-ui, sans-serif',
        cursor: 'pointer',
      };
    }

    module.exports.name = 'dsh-prompt-assistant-local';
    module.exports.inject = ['slots'];
    module.exports.apply = function apply(ctx) {
      const mount = (Component, meta) => ctx.slots.inject(meta.name, () => ctx.slots.register(meta, Component));
      mount(GhostOverlay, { name: 'conversation.input.overlay', id: 'dsh-pa-ghost', order: 55 });
      mount(RewriteButton, { name: 'conversation.input.right', id: 'dsh-pa-rewrite', order: 55 });
      beacon('plugin:applied', {});
    };
    return module.exports;
  },
});
