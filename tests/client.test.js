import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8');

/** Minimal React: element factory plus hooks that never schedule work. */
function reactShim() {
  const element = (type, props, ...children) => ({
    $$element: true,
    type,
    props: props ?? {},
    children: children.flat().filter((child) => child !== null && child !== undefined && child !== false),
  });
  return {
    createElement: element,
    Fragment: Symbol('Fragment'),
    useRef: (initial) => ({ current: initial }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
  };
}

function loadClient({ withReact = true } = {}) {
  let captured = null;
  const window_ = { __ModuleLoader__: { load: (definition) => { captured = definition; } } };
  const floor = { window: window_, document: undefined };
  const requireFn = (id) => {
    if (id === 'react') {
      if (!withReact) throw new Error('no react');
      return reactShim();
    }
    throw new Error(`unexpected require ${id}`);
  };
  // The bundle is a plain script; evaluate it with a local window binding.
  const run = new Function('window', 'require', 'console', source);
  run(window_, requireFn, { warn() {} });
  assert.ok(captured, 'module loader captured the definition');
  assert.equal(captured.id, 'dsh-prompt-assistant-local');
  return captured.factory((id) => requireFn(id));
}

test('the bundle declares the plugin id and degrades without react', () => {
  const withoutReact = loadClient({ withReact: false });
  assert.equal(withoutReact.name, 'dsh-prompt-assistant-local');
  assert.equal(typeof withoutReact.apply, 'function');
});

test('apply registers the ghost overlay and the rewriter button', () => {
  const plugin = loadClient();
  const registered = [];
  let injected = 0;
  const ctx = {
    slots: {
      register: (meta, Component) => {
        registered.push({ meta, Component });
        return Component;
      },
      inject: (name, factory) => {
        injected += 1;
        assert.equal(typeof name, 'string');
        factory();
      },
    },
  };
  plugin.apply(ctx);
  assert.equal(injected, 2, 'both slots are injected through ctx.slots');
  const names = registered.map((entry) => entry.meta.name);
  assert.deepEqual(names, ['conversation.input.overlay', 'conversation.input.right']);
  assert.equal(registered[0].meta.id, 'dsh-pa-ghost');
  assert.equal(registered[1].meta.id, 'dsh-pa-rewrite');
  for (const entry of registered) assert.equal(typeof entry.Component, 'function');
});

test('the components render without touching the network', () => {
  const plugin = loadClient();
  const registered = [];
  plugin.apply({ slots: { register: (meta, Component) => registered.push({ meta, Component }), inject: (_n, f) => f() } });

  const posts = [];
  globalThis.fetch = (url, init) => {
    posts.push({ url, init });
    return Promise.resolve({ ok: true, json: async () => ({}) });
  };
  const okInput = (selector) => selector({
    draft: '把灰色文字',
    draftRev: 3,
    phase: 'plain',
    claim: null,
    attachmentIds: null,
    occurrences: null,
  });
  const props = {
    sessionId: 'session-1',
    useInput: okInput,
    inputActions: { setDraft: () => {}, captureInsertion: () => {} },
  };
  for (const entry of registered) {
    assert.doesNotThrow(() => entry.Component(props), `${entry.meta.id} renders`);
  }
  assert.equal(posts.length, 0, 'nothing is posted while rendering');
  delete globalThis.fetch;
});

test('source keeps the required affordances', () => {
  // Cheap guard rails for behaviours that only a browser can otherwise prove.
  assert.match(source, /event\.key === 'Tab'/, 'Tab accepts');
  assert.match(source, /event\.key === 'Escape'/, 'Esc dismisses');
  assert.match(source, /inputActions\.setDraft/, 'accepts through setDraft only, never auto-sends');
  assert.match(source, /compositionstart/, 'IME composition is detected');
  assert.match(source, /remote\.sessionId === sessionId/, 'ghost text is session-scoped');
  assert.match(source, /conversation\.input\.overlay/, 'overlay slot is used');
  assert.match(source, /document\.visibilityState === 'hidden'/, 'polling pauses on hidden tabs');
});
