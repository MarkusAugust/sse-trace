// The core of the DevTools panel. Receives messages, holds state and draws the list and the details.
// Features hook in through window.DSPanel (see ARCHITECTURE.md) from their own files under features/.
(() => {
  const $ = (id) => document.getElementById(id);
  const ui = {
    toolbar: $('toolbar'),
    toolbarExtra: $('toolbarExtra'),
    views: $('views'),
    main: $('main'),
    streams: $('streams'),
    split: $('split'),
    detail: $('detail'),
    viewHost: $('viewHost'),
    filter: $('filter'),
    preserve: $('preserve'),
    onlyDs: $('onlyDs'),
    follow: $('follow'),
    clear: $('clear'),
    stats: $('stats'),
    toast: $('toast'),
  };

  let rows = [];
  const streams = new Map();
  const openEvents = new Set();
  const rawShown = new Set();
  let selected = null;
  let followNewest = true;
  let port = null;
  let lastDetailKey = null;
  let activeView = 'requests';

  // ---------- extension points ----------
  const hooks = {
    beforeIngest: [], // (item) => false to drop the message
    item: [], // (item, stream|undefined) after the core has handled the message
    clear: [], // () when everything is cleared
    trim: [], // (removedStreams[]) when old requests are removed
    streamBadge: [], // (s) => Node|null, shown after the path in the list
    streamSub: [], // (s) => string|null, added to the subtext in the list
    detailActions: [], // (s) => Node|Node[]|null, buttons in the sticky header
    requestRows: [], // (s) => Node|Node[]|null, extra rows at the bottom of Request
    requestActions: [], // (s) => Node|Node[]|null, buttons in the Request heading
    cards: [], // { order, render(s) => Node|null }  Request=10, Response=20, Events=30
    eventBadge: [], // (s, e, idx) => Node|null, in the event line before the preview
    eventBody: [], // (s, e, idx) => Node|Node[]|null, at the top of an opened event
    eventActions: [], // (s, e, idx) => Node|Node[]|null, buttons in an opened event
    eventHover: [], // (s, e, idx, entering: boolean)
    afterRender: [], // () after each render
    responseRows: [], // (s) => Node|Node[]|null, extra rows in Response (after the facts line)
    streamFilter: [], // (s) => false to hide the request in the list
  };
  const views = []; // { id, label, render(container), onShow?(), onHide?() }

  const callAll = (name, ...args) => {
    const out = [];
    for (const fn of hooks[name]) {
      try {
        const r = name === 'cards' ? fn.render(...args) : fn(...args);
        if (r != null && r !== false) out.push(r);
      } catch (err) {
        console.error(`[sse-trace] hook ${name} failed`, err);
      }
    }
    return out.flat();
  };

  // ---------- helpers ----------
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat(3)) {
      if (c == null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  const clock = (t) => {
    const d = new Date(t);
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  };
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const ms = (n) => (n < 1000 ? `${Math.round(n)} ms` : `${(n / 1000).toFixed(n < 10000 ? 2 : 1)} s`);
  const byteLength = (str) => new TextEncoder().encode(str ?? '').length;
  const formatBytes = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} kB` : `${(n / 1024 / 1024).toFixed(2)} MB`);
  const bytes = (str) => formatBytes(byteLength(str));
  const parseUrl = (u) => {
    try {
      return new URL(u);
    } catch {
      return null;
    }
  };
  const displayPath = (u) => {
    const url = parseUrl(u);
    if (!url) return u;
    const params = [...url.searchParams].filter(([k]) => k !== 'datastar');
    const qs = new URLSearchParams(params).toString();
    return url.pathname + (qs ? `?${qs}` : '');
  };
  const tryJson = (text) => {
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch (error) {
      return { ok: false, error };
    }
  };
  const statusClass = (s) => (s == null ? '' : s >= 400 ? 'err' : s >= 300 ? 'redirect' : 'ok');

  // The signals sent with a request, as an object (or null).
  function sentSignals(s) {
    const url = parseUrl(s.url);
    const src = url?.searchParams.get('datastar') ?? (s.datastar && s.bodyKind === 'text' ? s.body : null);
    if (src == null) return null;
    const j = tryJson(src);
    return j.ok && j.value && typeof j.value === 'object' ? j.value : null;
  }

  // ---------- syntax colours ----------
  function jsonView(value) {
    const text = JSON.stringify(value, null, 2) ?? String(value);
    const out = [];
    const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    let last = 0;
    for (const m of text.matchAll(re)) {
      if (m.index > last) out.push(text.slice(last, m.index));
      if (m[1]) {
        out.push(h('span', { class: m[2] ? 'j-key' : 'j-str' }, m[1]));
        if (m[2]) out.push(m[2]);
      } else if (m[3]) out.push(h('span', { class: 'j-lit' }, m[3]));
      else out.push(h('span', { class: 'j-num' }, m[0]));
      last = m.index + m[0].length;
    }
    out.push(text.slice(last));
    return h('pre', { class: 'code' }, out);
  }

  function htmlView(src) {
    const out = [];
    let last = 0;
    for (const m of src.matchAll(/<\/?[^>]+>/g)) {
      if (m.index > last) out.push(src.slice(last, m.index));
      const tag = m[0];
      const tm = tag.match(/^(<\/?)([\w:-]+)([\s\S]*?)(\/?>)$/);
      if (!tm) {
        out.push(h('span', { class: 'h-tag' }, tag));
      } else {
        out.push(h('span', { class: 'h-tag' }, tm[1] + tm[2]));
        let a = 0;
        const attrs = tm[3];
        for (const am of attrs.matchAll(/([^\s=]+)(?:(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'>]+))?/g)) {
          if (am.index > a) out.push(attrs.slice(a, am.index));
          out.push(h('span', { class: am[1].startsWith('data-') ? 'h-ds' : 'h-attr' }, am[1]));
          if (am[2]) {
            out.push(am[2]);
            out.push(h('span', { class: 'h-val' }, am[3]));
          }
          a = am.index + am[0].length;
        }
        out.push(attrs.slice(a));
        out.push(h('span', { class: 'h-tag' }, tm[4]));
      }
      last = m.index + tag.length;
    }
    out.push(src.slice(last));
    return h('pre', { class: 'code' }, out);
  }

  const textView = (t) => h('pre', { class: 'code' }, t);
  const smartView = (t) => {
    const j = tryJson(t);
    return j.ok ? jsonView(j.value) : textView(t);
  };

  // ---------- copying and notifications ----------
  let toastTimer = null;
  function toast(message, kind = 'info') {
    ui.toast.textContent = message;
    ui.toast.className = `toast show ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (ui.toast.className = 'toast'), 2600);
  }

  function copy(text, btn) {
    // navigator.clipboard is often blocked in DevTools panels, so we use execCommand.
    const ta = h('textarea', { style: 'position:fixed;opacity:0;left:-9999px' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    try {
      document.execCommand('copy');
      if (btn) {
        const old = btn.textContent;
        btn.textContent = 'Copied';
        btn.classList.add('done');
        setTimeout(() => {
          btn.textContent = old;
          btn.classList.remove('done');
        }, 1200);
      }
    } finally {
      ta.remove();
    }
  }

  const btn = (label, onclick, extra = {}) =>
    h('button', { class: `btn small${extra.class ? ` ${extra.class}` : ''}`, title: extra.title, onclick: (e) => { e.stopPropagation(); onclick(e); } }, label);
  const copyBtn = (label, getText) => btn(label, (e) => copy(getText(), e.currentTarget));

  const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
  function curlFor(s) {
    const parts = ['curl -N'];
    if (s.method !== 'GET') parts.push(`-X ${s.method}`);
    parts.push(shq(s.url));
    for (const [k, v] of s.headers || []) parts.push(`-H ${shq(`${k}: ${v}`)}`);
    if (s.body != null && s.bodyKind === 'text') parts.push(`--data-raw ${shq(s.body)}`);
    else if (s.body != null && s.bodyKind === 'urlencoded') parts.push(`--data ${shq(s.body)}`);
    return parts.join(' \\\n  ');
  }

  // ---------- running in the page ----------
  // Runs an expression in the inspected page (the page's own JS world). The result must be serialisable as JSON.
  // In DevTools: chrome.devtools.inspectedWindow.eval. In the test harness: window.parent.__harnessPageEval.
  function pageEval(expr) {
    if (globalThis.chrome?.devtools?.inspectedWindow) {
      return new Promise((resolve, reject) =>
        chrome.devtools.inspectedWindow.eval(expr, (result, exc) => {
          if (exc && (exc.isException || exc.isError)) reject(new Error(exc.value || exc.description || 'eval failed'));
          else resolve(result);
        }),
      );
    }
    try {
      if (window.parent !== window && typeof window.parent.__harnessPageEval === 'function') {
        return Promise.resolve(window.parent.__harnessPageEval(expr));
      }
    } catch (err) {
      return Promise.reject(err);
    }
    return Promise.reject(new Error('Cannot run code in the page here'));
  }
  // Calls a method on window.__sseTrace in the page. The arguments are sent as JSON.
  const pageCall = (method, ...args) =>
    pageEval(`window.__sseTrace ? window.__sseTrace.${method}(...${JSON.stringify(args)}) : (() => { throw new Error('The SSE Trace script is not loaded in the page. Reload the page.'); })()`);

  // ---------- storage ----------
  const store = {
    get(k, fallback = null) {
      try {
        const v = localStorage.getItem(k);
        return v == null ? fallback : JSON.parse(v);
      } catch {
        return fallback;
      }
    },
    set(k, v) {
      try {
        localStorage.setItem(k, JSON.stringify(v));
      } catch {
        /* ignore */
      }
    },
  };

  // ---------- SSE parsing ----------
  function parseEvent(raw) {
    const ev = { event: 'message', data: [], id: null, retry: null, raw };
    for (const line of raw.split('\n')) {
      if (line === '' || line.startsWith(':')) continue;
      const i = line.indexOf(':');
      const field = i === -1 ? line : line.slice(0, i);
      let val = i === -1 ? '' : line.slice(i + 1);
      if (val.startsWith(' ')) val = val.slice(1);
      if (field === 'event') ev.event = val;
      else if (field === 'data') ev.data.push(val);
      else if (field === 'id') ev.id = val;
      else if (field === 'retry') ev.retry = val;
    }
    const fields = {};
    for (const d of ev.data) {
      const sp = d.indexOf(' ');
      const k = sp === -1 ? d : d.slice(0, sp);
      const v = sp === -1 ? '' : d.slice(sp + 1);
      (fields[k] ||= []).push(v);
    }
    ev.fields = fields;
    return ev;
  }

  // ---------- state ----------
  function clearAll() {
    rows = [];
    streams.clear();
    openEvents.clear();
    rawShown.clear();
    evLimit.clear();
    selected = null;
    followNewest = ui.follow.checked;
    callAll('clear');
  }

  function ingest(item, { live = true } = {}) {
    for (const fn of hooks.beforeIngest) {
      try {
        if (fn(item, { live }) === false) return;
      } catch (err) {
        console.error('[sse-trace] beforeIngest failed', err);
      }
    }
    let s;
    switch (item.type) {
      case 'page':
        if (!ui.preserve.checked) clearAll();
        // With "Preserve log": streams from an earlier page load can never complete.
        for (const old of streams.values()) {
          if (!old.closed && old.inst !== item.inst) old.closed = { time: item.time, reason: 'page reloaded' };
        }
        rows.push({ kind: 'page', url: item.url, time: item.time, inst: item.inst });
        break;
      case 'request': {
        s = {
          key: item.key, inst: item.inst, url: item.url, method: item.method, datastar: item.datastar,
          headers: item.headers || [], body: item.body, bodyKind: item.bodyKind,
          time: item.time, status: null, contentType: '', events: [], text: null, truncated: false, closed: null,
          meta: {},
        };
        streams.set(item.key, s);
        rows.push({ kind: 'stream', s });
        break;
      }
      case 'response':
      case 'event':
      case 'body':
      case 'closed': {
        s = streams.get(item.key);
        if (!s) break;
        if (item.type === 'response') {
          s.status = item.status;
          s.contentType = item.contentType;
        } else if (item.type === 'event') {
          s.events.push({ time: item.time, ...parseEvent(item.raw), meta: {} });
        } else if (item.type === 'body') {
          s.text = item.text;
          s.truncated = item.truncated;
        } else if (item.type === 'closed') {
          s.closed = { time: item.time, reason: item.reason };
        }
        break;
      }
      default:
        if (item.key) s = streams.get(item.key);
    }
    for (const fn of hooks.item) {
      try {
        fn(item, s, { live });
      } catch (err) {
        console.error('[sse-trace] item hook failed', err);
      }
    }
  }

  // Removes the oldest requests until at most `max` remain.
  function trimTo(max) {
    const streamRows = rows.filter((r) => r.kind === 'stream');
    if (streamRows.length <= max) return;
    const remove = new Set(streamRows.slice(0, streamRows.length - max).map((r) => r.s));
    rows = rows.filter((r) => r.kind !== 'stream' || !remove.has(r.s));
    // remove navigation rows that no longer have requests after them
    rows = rows.filter((r, i) => r.kind !== 'page' || rows.slice(i + 1).some((x) => x.kind === 'stream'));
    for (const s of remove) streams.delete(s.key);
    callAll('trim', [...remove]);
    if (!streams.has(selected)) selected = null;
  }

  // Closes that are deliberate or normal do not count as errors.
  const isErrorClose = (s) => s.closed && !/^(completed|empty response|closed by the client|aborted from SSE Trace|page reloaded)$/.test(s.closed.reason);

  // ---------- list ----------
  const filterQuery = () => ui.filter.value.trim().toLowerCase();
  const matches = (s, q) =>
    !q ||
    s.url.toLowerCase().includes(q) ||
    (s.body && s.body.toLowerCase().includes(q)) ||
    (s.text && s.text.toLowerCase().includes(q)) ||
    s.events.some((e) => e.raw.toLowerCase().includes(q));

  function visibleRows() {
    const q = filterQuery();
    const passes = (st) =>
      hooks.streamFilter.every((fn) => {
        try {
          return fn(st) !== false;
        } catch (err) {
          console.error('[sse-trace] streamFilter failed', err);
          return true;
        }
      });
    return rows.filter((r) => r.kind === 'page' || ((!ui.onlyDs.checked || r.s.datastar) && matches(r.s, q) && passes(r.s)));
  }

  function selectStream(key) {
    selected = key;
    followNewest = false;
    ui.follow.checked = false;
    render();
  }

  function renderList(vis) {
    const atBottom = ui.streams.scrollHeight - ui.streams.scrollTop - ui.streams.clientHeight < 4;
    // The list is redrawn; keep keyboard focus on the same row.
    const focusedKey = document.activeElement?.closest?.('#streams .row')?.dataset.key ?? null;
    ui.streams.replaceChildren(
      ...vis.map((r) => {
        if (r.kind === 'page') {
          return h('div', { class: 'nav-sep', title: r.url }, h('span', {}, clock(r.time)), h('span', { class: 'url' }, `↻ ${displayPath(r.url)}`));
        }
        const s = r.s;
        const dotClass = !s.closed ? 'live' : isErrorClose(s) || (s.status ?? 0) >= 400 ? 'error' : '';
        const dur = s.closed ? ms(s.closed.time - s.time) : 'open';
        const sub = [clock(s.time), dur, s.events.length ? plural(s.events.length, 'event', 'events') : s.contentType.split(';')[0] || null, ...callAll('streamSub', s)]
          .filter(Boolean)
          .join(' · ');
        return h(
          'div',
          {
            class: `row${selected === s.key ? ' selected' : ''}`, title: s.url, 'data-key': s.key, role: 'option',
            'aria-selected': String(selected === s.key), tabindex: selected === s.key ? '0' : '-1',
            onclick: () => selectStream(s.key),
          },
          h('span', { class: `dot ${dotClass}` }),
          h('span', { class: `method ${s.method}` }, s.method),
          h('span', { class: 'path-wrap' }, h('span', { class: 'path' }, displayPath(s.url)), callAll('streamBadge', s)),
          h('span', { class: `status ${statusClass(s.status)}` }, s.status ?? (s.closed ? '–' : '…')),
          h('span', { class: 'sub' }, sub),
        );
      }),
    );
    if (atBottom) ui.streams.scrollTop = ui.streams.scrollHeight;
    // Make sure exactly one row can be reached with Tab, even if the selected request is filtered out.
    if (!ui.streams.querySelector('.row[tabindex="0"]')) ui.streams.querySelector('.row')?.setAttribute('tabindex', '0');
    if (focusedKey) ui.streams.querySelector(`.row[data-key="${CSS.escape(focusedKey)}"]`)?.focus({ preventScroll: true });
  }

  // Keyboard in the list: arrow up/down (and Home/End) selects a request, like in DevTools' own network list.
  ui.streams.setAttribute('role', 'listbox');
  ui.streams.addEventListener('keydown', (e) => {
    const rowsEls = [...ui.streams.querySelectorAll('.row')];
    if (!rowsEls.length) return;
    const cur = rowsEls.findIndex((r) => r === document.activeElement);
    let next = null;
    if (e.key === 'ArrowDown') next = Math.min(rowsEls.length - 1, cur + 1);
    else if (e.key === 'ArrowUp') next = Math.max(0, cur === -1 ? 0 : cur - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = rowsEls.length - 1;
    else if ((e.key === 'Enter' || e.key === ' ') && cur !== -1) next = cur;
    if (next == null) return;
    e.preventDefault();
    const key = rowsEls[next].dataset.key;
    rowsEls[next].focus();
    selectStream(key);
    ui.streams.querySelector(`.row[data-key="${CSS.escape(key)}"]`)?.scrollIntoView({ block: 'nearest' });
  });

  // ---------- details ----------
  const kv = (label, hint, value) =>
    h('div', { class: 'kv' }, h('div', { class: 'k' }, label, hint ? h('small', {}, hint) : null), h('div', { class: 'v' }, value));
  const fact = (label, value) => h('div', { class: 'fact' }, h('span', { class: 'k' }, label), h('span', { class: 'v' }, value));

  // Sections can be collapsed by clicking the heading. The choice is remembered between sessions.
  const collapsed = new Set(store.get('sse-trace-collapsed', []));
  function toggleSection(id) {
    collapsed.has(id) ? collapsed.delete(id) : collapsed.add(id);
    store.set('sse-trace-collapsed', [...collapsed]);
    render();
  }

  function card(id, title, summary, actions, ...body) {
    const isCollapsed = collapsed.has(id);
    const head = h(
      'div',
      {
        class: 'card-head',
        role: 'button',
        tabindex: '0',
        'aria-expanded': String(!isCollapsed),
        title: isCollapsed ? 'Click to show' : 'Click to collapse',
        onclick: (e) => {
          if (!e.target.closest('button, input, select, textarea, a')) toggleSection(id);
        },
        onkeydown: (e) => {
          if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
            e.preventDefault();
            toggleSection(id);
          }
        },
      },
      h('span', { class: 'chev' }, '▶'),
      h('h3', {}, title),
      h('span', { class: 'card-summary' }, isCollapsed ? summary : ''),
      isCollapsed ? null : h('span', { class: 'card-actions' }, actions),
    );
    return h('div', { class: `card${isCollapsed ? ' collapsed' : ''}`, 'data-section': id }, head, isCollapsed ? null : h('div', { class: 'card-body' }, body));
  }

  function paramsTable(pairs) {
    return h('table', { class: 'params' }, pairs.map(([k, v]) => h('tr', {}, h('td', {}, k), h('td', {}, v === '' ? h('span', { class: 'none' }, '(empty)') : v))));
  }

  function requestCard(s) {
    const url = parseUrl(s.url);
    const items = [];
    if (url) {
      const rest = new URLSearchParams([...url.searchParams].filter(([k]) => k !== 'datastar')).toString();
      const hasDs = url.searchParams.has('datastar');
      items.push(
        kv('URL', null, h('div', { class: 'url-line' },
          h('span', { class: 'origin' }, url.origin),
          h('span', { class: 'pathpart' }, url.pathname),
          rest ? h('span', { class: 'qs' }, `?${rest}`) : null,
          hasDs ? h('span', { class: 'ds-hint' }, `${rest ? '&' : '?'}datastar=… see Signals`) : null)),
      );
    } else {
      items.push(kv('URL', null, h('span', { class: 'mono' }, s.url)));
    }

    const params = url ? [...url.searchParams] : [];
    const plain = params.filter(([k]) => k !== 'datastar');
    items.push(kv('Query parameters', plain.length ? `${plain.length} total` : null, plain.length ? paramsTable(plain) : h('span', { class: 'none' }, 'none')));

    const dsParam = url?.searchParams.get('datastar');
    if (dsParam != null) {
      const j = tryJson(dsParam);
      items.push(kv('Signals', 'query: datastar', j.ok ? jsonView(j.value) : textView(dsParam)));
    }

    if (s.body != null) {
      const ct = (s.headers.find(([k]) => k.toLowerCase() === 'content-type') || [])[1];
      const hint = [ct, bytes(s.body)].filter(Boolean).join(' · ');
      let view;
      if (s.bodyKind === 'urlencoded') view = paramsTable([...new URLSearchParams(s.body)]);
      else if (s.bodyKind === 'formdata') view = paramsTable(s.body.split('\n').map((l) => [l.split('=')[0], l.slice(l.indexOf('=') + 1)]));
      else view = smartView(s.body);
      const isSignals = s.datastar && s.bodyKind === 'text' && tryJson(s.body).ok;
      items.push(kv(isSignals ? 'Body (signals)' : 'Body', hint, view));
    } else if (s.method !== 'GET') {
      items.push(kv('Body', null, h('span', { class: 'none' }, 'none')));
    }

    items.push(kv('Headers', s.headers.length ? `${s.headers.length} total` : null, s.headers.length ? paramsTable(s.headers) : h('span', { class: 'none' }, 'no custom headers')));
    items.push(...callAll('requestRows', s));

    const sig = sentSignals(s);
    const sigCount = sig ? Object.keys(sig).length : null;
    const summary = [
      plural(plain.length, 'query parameter', 'query parameters'),
      sigCount != null ? plural(sigCount, 'signal', 'signals') : null,
      s.body != null && sigCount == null ? `body ${bytes(s.body)}` : null,
      plural(s.headers.length, 'header', 'headers'),
    ].filter(Boolean).join(' · ');
    return card('request', 'Request', summary, [...callAll('requestActions', s), copyBtn('Copy URL', () => s.url), copyBtn('Copy as curl', () => curlFor(s))], items);
  }

  function responseCard(s) {
    const stateText = s.closed ? `${s.closed.reason} after ${ms(s.closed.time - s.time)}` : 'open';
    const items = [
      h('div', { class: 'facts' },
        fact('Status', h('span', { class: `status ${statusClass(s.status)}` }, s.status ?? 'waiting…')),
        fact('Content type', h('span', { class: 'mono' }, s.contentType || '–')),
        fact('State', s.closed ? stateText : h('span', { class: 'status ok' }, 'open'))),
    ];
    items.push(...callAll('responseRows', s));
    if (s.text != null) {
      const view = s.contentType.includes('html') ? htmlView(s.text) : smartView(s.text);
      items.push(kv(s.truncated ? 'Response (truncated)' : 'Response', bytes(s.text), view));
    }
    const summary = [s.status ?? 'waiting', s.contentType.split(';')[0] || null, stateText].filter(Boolean).join(' · ');
    return card('response', 'Response', summary, s.text != null ? copyBtn('Copy response', () => s.text) : null, items);
  }

  function typeClass(name) {
    if (name === 'datastar-patch-elements') return 'elements';
    if (name === 'datastar-patch-signals') return 'signals';
    return 'other';
  }

  function eventView(s, e, idx) {
    const id = `${s.key}:${idx}`;
    const f = e.fields;
    let preview;
    let main;
    let copyText;
    const metaFields = (skip) =>
      Object.entries(f)
        .filter(([k]) => k !== skip)
        .map(([k, v]) => h('span', { class: 'field' }, h('b', {}, k), v.join(' ')));

    let meta = [];
    if (e.event === 'datastar-patch-elements') {
      const html = (f.elements || []).join('\n');
      meta = metaFields('elements');
      preview = (f.selector ? `${f.selector[0]}  ` : '') + html.replace(/\s+/g, ' ');
      main = html ? htmlView(html) : h('span', { class: 'none' }, 'no elements (e.g. remove)');
      copyText = html;
    } else if (e.event === 'datastar-patch-signals') {
      const json = (f.signals || []).join('\n');
      meta = metaFields('signals');
      preview = json.replace(/\s+/g, ' ');
      main = smartView(json);
      copyText = json;
    } else {
      preview = e.data.join(' ');
      main = textView(e.data.join('\n') || '(no data)');
      copyText = e.data.join('\n');
    }
    if (e.id != null) meta.push(h('span', { class: 'field' }, h('b', {}, 'id'), e.id));
    if (e.retry != null) meta.push(h('span', { class: 'field' }, h('b', {}, 'retry'), e.retry));

    const showRaw = rawShown.has(id);
    const isOpen = openEvents.has(id);
    const summaryEl = h(
      'summary',
      {},
      h('span', { class: 'chev' }, '▶'),
      h('span', { class: 't' }, clock(e.time)),
      h('span', { class: 'dt' }, `+${ms(e.time - s.time)}`),
      h('span', { class: `type ${typeClass(e.event)}` }, e.event.replace(/^datastar-/, '')),
      h('span', { class: 'preview-wrap' }, callAll('eventBadge', s, e, idx), h('span', { class: 'preview' }, preview.slice(0, 240))),
    );
    summaryEl.addEventListener('mouseenter', () => callAll('eventHover', s, e, idx, true));
    summaryEl.addEventListener('mouseleave', () => callAll('eventHover', s, e, idx, false));

    const d = h(
      'details',
      { class: 'event', open: isOpen, 'data-ev': idx },
      summaryEl,
      isOpen
        ? h(
            'div',
            { class: 'ev-body' },
            callAll('eventBody', s, e, idx),
            meta.length ? h('div', { class: 'ev-meta' }, meta) : null,
            main,
            h(
              'div',
              { class: 'ev-actions' },
              callAll('eventActions', s, e, idx),
              copyBtn('Copy content', () => copyText),
              btn(showRaw ? 'Hide raw data' : 'Show raw data', () => {
                showRaw ? rawShown.delete(id) : rawShown.add(id);
                render();
              }),
            ),
            showRaw ? textView(e.raw) : null,
          )
        : null,
    );
    d.addEventListener('toggle', () => {
      const was = openEvents.has(id);
      d.open ? openEvents.add(id) : openEvents.delete(id);
      if (was !== d.open) scheduleRender();
    });
    return d;
  }

  function visibleEvents(s) {
    const q = filterQuery();
    const urlHit = q && (s.url.toLowerCase().includes(q) || (s.body || '').toLowerCase().includes(q));
    return s.events.map((e, i) => [e, i]).filter(([e]) => !q || urlHit || e.raw.toLowerCase().includes(q));
  }

  // Only the newest events are drawn, so the panel stays fast with thousands of events too.
  const EVENT_WINDOW = 150;
  const evLimit = new Map(); // key -> how many of the newest are shown
  function eventsCard(s) {
    const all = visibleEvents(s);
    const limit = evLimit.get(s.key) || EVENT_WINDOW;
    const list = all.length > limit ? all.slice(all.length - limit) : all;
    const hidden = all.length - list.length;
    const count = all.length === s.events.length ? `${s.events.length}` : `${all.length} of ${s.events.length}`;
    const allOpen = list.length && list.every(([, i]) => openEvents.has(`${s.key}:${i}`));
    const last = s.events[s.events.length - 1];
    const summary = last ? `last: ${last.event.replace(/^datastar-/, '')} +${ms(last.time - s.time)}` : 'none yet';
    return card(
      'events',
      `Events (${count})`,
      summary,
      list.length
        ? btn(allOpen ? 'Close all' : 'Open all', () => {
            list.forEach(([, i]) => (allOpen ? openEvents.delete(`${s.key}:${i}`) : openEvents.add(`${s.key}:${i}`)));
            render();
          })
        : null,
      hidden
        ? h('div', { class: 'events-more' },
            h('span', {}, `${plural(hidden, 'older event', 'older events')} hidden to keep the panel fast.`),
            btn(`Show ${Math.min(hidden, 500)} more`, () => { evLimit.set(s.key, limit + 500); render(); }),
            hidden > 500 ? btn(`Show all ${all.length}`, () => { evLimit.set(s.key, Infinity); render(); }) : null)
        : null,
      h('div', { class: 'events' }, list.map(([e, i]) => eventView(s, e, i))),
      s.closed ? h('p', { class: 'closed-note' }, `The stream is closed: ${s.closed.reason}.`) : null,
    );
  }

  // Opens an event and scrolls to it.
  function revealEvent(key, idx) {
    if (selected !== key) {
      selected = key;
      followNewest = false;
      ui.follow.checked = false;
    }
    collapsed.delete('events');
    openEvents.add(`${key}:${idx}`);
    const st = streams.get(key);
    if (st) {
      const all = visibleEvents(st);
      const pos = all.findIndex(([, i]) => i === idx);
      const need = pos === -1 ? 0 : all.length - pos;
      if (need > (evLimit.get(key) || EVENT_WINDOW)) evLimit.set(key, need + 20);
    }
    render();
    const el = ui.detail.querySelector(`.event[data-ev="${idx}"]`);
    if (el) {
      el.scrollIntoView({ block: 'center' });
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 900);
    }
  }

  // Fixed order: Request=10, Response=20, Events=30. Features can add their own cards.
  const coreCards = [
    { order: 10, render: requestCard },
    { order: 20, render: responseCard },
    { order: 30, render: (s) => (s.contentType.includes('text/event-stream') || s.events.length ? eventsCard(s) : null) },
  ];

  const headObserver = new ResizeObserver((entries) => {
    for (const e of entries) ui.detail.style.setProperty('--head-h', `${Math.ceil(e.target.getBoundingClientRect().height)}px`);
  });

  function renderDetail() {
    const s = streams.get(selected);
    if (!s) {
      lastDetailKey = null;
      ui.detail.replaceChildren(
        h('div', { class: 'empty-state' }, h('h2', {}, 'No requests yet'), h('p', {}, 'Trigger a Datastar request on the page and it will show up here.')),
      );
      return;
    }
    const switched = lastDetailKey !== s.key;
    lastDetailKey = s.key;
    const scrollTop = ui.detail.scrollTop;
    const atBottom = ui.detail.scrollHeight - ui.detail.scrollTop - ui.detail.clientHeight < 4;
    const state = !s.closed
      ? h('span', { class: 'live' }, s.status == null ? '● waiting for response' : '● open stream')
      : isErrorClose(s)
        ? h('span', { class: 'err' }, s.closed.reason)
        : h('span', {}, s.closed.reason);
    const isSse = s.contentType.includes('text/event-stream');

    const cards = [...coreCards, ...hooks.cards]
      .slice()
      .sort((a, b) => a.order - b.order)
      .map((c) => {
        try {
          return c.render(s);
        } catch (err) {
          console.error('[sse-trace] card failed', err);
          return null;
        }
      });
    const actions = callAll('detailActions', s);

    ui.detail.replaceChildren(
      h(
        'div',
        { class: 'detail-inner' },
        h('div', { class: 'detail-head' },
          h('div', { class: 'title' },
            h('span', { class: `method ${s.method}` }, s.method),
            h('span', { class: 'path' }, displayPath(s.url)),
            s.status != null ? h('span', { class: `status ${statusClass(s.status)}` }, s.status) : null),
          h('div', { class: 'summary-line' },
            state,
            h('span', {}, `started ${clock(s.time)}`),
            s.closed ? h('span', {}, `lasted ${ms(s.closed.time - s.time)}`) : null,
            isSse ? h('span', {}, plural(s.events.length, 'event', 'events')) : null),
          actions.length ? h('div', { class: 'detail-actions' }, actions) : null),
        cards,
      ),
    );
    const head = ui.detail.querySelector('.detail-head');
    if (head) headObserver.observe(head);
    if (switched) ui.detail.scrollTop = 0;
    else if (atBottom && !s.closed) ui.detail.scrollTop = ui.detail.scrollHeight;
    else ui.detail.scrollTop = scrollTop;
  }

  // ---------- views (tabs in the toolbar) ----------
  function addView(view) {
    views.push(view);
    renderViewTabs();
  }
  function showView(id) {
    if (activeView === id) return;
    const prev = views.find((v) => v.id === activeView);
    prev?.onHide?.();
    activeView = id;
    const v = views.find((x) => x.id === id);
    ui.main.hidden = id !== 'requests';
    ui.viewHost.hidden = id === 'requests';
    renderViewTabs();
    if (v) {
      v.onShow?.();
      renderActiveView();
    } else {
      render();
    }
  }
  function renderViewTabs() {
    if (!views.length) {
      ui.views.hidden = true;
      return;
    }
    ui.views.hidden = false;
    const all = [{ id: 'requests', label: 'Requests' }, ...views];
    ui.views.replaceChildren(
      ...all.map((v) => h('button', { class: `tab${activeView === v.id ? ' active' : ''}`, 'data-view': v.id, onclick: () => showView(v.id) }, v.label)),
    );
  }
  function renderActiveView() {
    const v = views.find((x) => x.id === activeView);
    if (!v) return;
    try {
      v.render(ui.viewHost);
    } catch (err) {
      console.error('[sse-trace] view failed', err);
    }
  }

  // render() draws everything. The core's own scheduling skips the details when the message does not concern the selected request.
  function render({ detail = true } = {}) {
    const vis = visibleRows();
    const visStreams = vis.filter((r) => r.kind === 'stream');
    const before = selected;
    if ((followNewest || !streams.has(selected)) && visStreams.length) selected = visStreams[visStreams.length - 1].s.key;
    if (activeView === 'requests') {
      renderList(vis);
      if (detail || before !== selected || lastDetailKey !== selected) renderDetail();
    } else {
      renderActiveView();
    }
    const live = visStreams.filter((r) => !r.s.closed).length;
    const total = visStreams.reduce((n, r) => n + r.s.events.length, 0);
    ui.stats.textContent = `${plural(visStreams.length, 'request', 'requests')} · ${live} open · ${plural(total, 'event', 'events')}`;
    callAll('afterRender');
  }

  // Scheduled rendering. If rendering is slow (many events), renders are spread out so the panel still responds.
  let pending = false;
  let pendingDetail = false;
  let lastDur = 0;
  let lastEnd = 0;
  function scheduleRender(opts) {
    if (!opts || opts.detail !== false) pendingDetail = true;
    if (pending) return;
    pending = true;
    const gap = Math.min(1000, lastDur * 2);
    const wait = Math.max(0, lastEnd + gap - performance.now());
    const run = () =>
      requestAnimationFrame(() => {
        pending = false;
        const detail = pendingDetail;
        pendingDetail = false;
        const t = performance.now();
        render({ detail });
        lastEnd = performance.now();
        lastDur = lastEnd - t;
      });
    if (wait > 1) setTimeout(run, wait);
    else run();
  }

  // ---------- public API for features ----------
  const DS = {
    // helpers
    h, clock, ms, plural, bytes, byteLength, formatBytes, parseUrl, displayPath, tryJson, statusClass, sentSignals,
    jsonView, htmlView, textView, smartView, copy, btn, copyBtn, curlFor, toast, kv, fact, card, paramsTable,
    parseEvent, typeClass, isErrorClose, store,
    // state
    get streams() { return streams; },
    get rows() { return rows; },
    get selected() { return selected; },
    get selectedStream() { return streams.get(selected) || null; },
    get activeView() { return activeView; },
    filterQuery, matches, visibleEvents,
    isEventOpen: (key, idx) => openEvents.has(`${key}:${idx}`),
    // actions
    select: selectStream, revealEvent, render: () => render(), scheduleRender: () => scheduleRender(), trimTo, clearAll, showView, addView, ingest,
    pageEval, pageCall,
    isDevtools: !!globalThis.chrome?.devtools,
    ui,
    hook(name, fn) {
      if (!hooks[name]) throw new Error(`Unknown hook: ${name}`);
      hooks[name].push(fn);
      scheduleRender();
    },
    addToolbar(...nodes) {
      ui.toolbarExtra.append(...nodes);
    },
  };
  window.DSPanel = DS;

  // ---------- controls ----------
  ui.clear.addEventListener('click', () => {
    clearAll();
    port?.postMessage({ kind: 'clear' });
    render();
  });
  ui.filter.addEventListener('input', scheduleRender);
  ui.onlyDs.addEventListener('change', scheduleRender);
  ui.follow.addEventListener('change', () => {
    followNewest = ui.follow.checked;
    scheduleRender();
  });

  const savedWidth = Number(store.get('sse-trace-list-width'));
  if (savedWidth) ui.streams.style.width = `${savedWidth}px`;
  // The divider can also be moved with the arrow keys.
  ui.split.tabIndex = 0;
  ui.split.setAttribute('aria-label', 'List width');
  ui.split.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 80 : 20;
    const cur = ui.streams.getBoundingClientRect().width;
    let w = null;
    if (e.key === 'ArrowLeft') w = cur - step;
    else if (e.key === 'ArrowRight') w = cur + step;
    if (w == null) return;
    e.preventDefault();
    w = Math.max(200, Math.min(w, ui.main.clientWidth - 320));
    ui.streams.style.width = `${w}px`;
    store.set('sse-trace-list-width', Math.round(w));
  });
  ui.split.addEventListener('pointerdown', (e) => {
    ui.split.setPointerCapture(e.pointerId);
    ui.split.classList.add('dragging');
    const left = ui.main.getBoundingClientRect().left;
    const move = (ev) => {
      const w = Math.max(200, Math.min(ev.clientX - left, ui.main.clientWidth - 320));
      ui.streams.style.width = `${w}px`;
    };
    const up = () => {
      ui.split.classList.remove('dragging');
      ui.split.removeEventListener('pointermove', move);
      ui.split.removeEventListener('pointerup', up);
      store.set('sse-trace-list-width', parseInt(ui.streams.style.width, 10));
    };
    ui.split.addEventListener('pointermove', move);
    ui.split.addEventListener('pointerup', up);
  });

  // ---------- connection ----------
  // Started after all the feature files are loaded, so they get the buffered messages too.
  function onMessage(msg) {
    if (msg.kind === 'backlog') {
      clearAll();
      msg.items.forEach((item) => ingest(item, { live: false }));
    } else if (msg.kind === 'item') {
      ingest(msg.item, { live: true });
      const it = msg.item;
      const touchesDetail = it.type === 'page' || it.type === 'request' || !it.key || it.key === selected;
      scheduleRender({ detail: touchesDetail });
      return;
    }
    scheduleRender();
  }

  function init() {
    if (globalThis.chrome?.devtools) {
      if (chrome.devtools.panels.themeName === 'dark') document.documentElement.classList.add('dark');
      let first = true;
      const connect = () => {
        port = chrome.runtime.connect({ name: 'sse-trace-panel' });
        port.onMessage.addListener((msg) => {
          // After a restart of the background the buffer is empty; keep what the panel already has.
          if (msg.kind === 'backlog' && !first) return;
          first = false;
          onMessage(msg);
        });
        port.onDisconnect.addListener(() => setTimeout(connect, 500));
        port.postMessage({ kind: 'init', tabId: chrome.devtools.inspectedWindow.tabId });
      };
      connect();
    } else {
      // Used when the panel is opened outside DevTools, e.g. in a test harness.
      window.__dsPanelFeed = onMessage;
      window.__dsPanelReady = true;
    }
    render();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else setTimeout(init, 0);
})();
