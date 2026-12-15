// Feature: live-signals – the "Signals" view with the page's current signals and a history of changes.
//
// The state comes from the shared tracker in signal-diff.js (DS.sig). When the page API exists, watching is
// turned on with watchSignals(true), and the `signals` messages give actual snapshots. Otherwise
// the state is shown reconstructed from requests and patches, clearly marked.
(() => {
  const DS = window.DSPanel;
  const { h } = DS;
  const sig = DS.sig;
  if (!sig) {
    console.error('[sse-trace] live-signals needs signal-diff.js');
    return;
  }

  const HISTORY_MAX = 300; // number of changes remembered
  const FLASH_MS = 1400; // how long a changed value is highlighted
  const COALESCE_MS = 1200; // rapid changes to the same path from the page (e.g. typing) are merged
  const LONG_STRING = 240; // longer texts are shortened in the tree
  const MAX_CHILDREN = 200; // more children than this are not shown until asked for
  const RETRY = [250, 600, 1200, 2500, 5000];

  // ---------- state ----------
  const api = { status: 'unknown', reason: null, timer: null, attempt: 0, inflight: false, again: false };
  let history = []; // oldest first; shown newest on top
  let entrySeq = 0;
  let selectedId = null;
  let query = '';
  const collapsed = new Map(); // path → true/false (overrides the default)
  const expandedStrings = new Set();
  const showAllChildren = new Set();
  const changedAt = new Map(); // path → performance.now() for highlighting
  let treeVer = 0;
  let histVer = 0;

  const isContainer = (v) => sig.isObj(v) || Array.isArray(v);
  const selectedEntry = () => (selectedId == null ? null : history.find((x) => x.id === selectedId) || null);
  const current = () => sig.stateOf(sig.currentInst);

  // ---------- history ----------
  const ancestorsOf = (path) => {
    const parts = path.split('.');
    return parts.map((_, i) => parts.slice(0, i + 1).join('.'));
  };

  function markFlash(rows) {
    const now = performance.now();
    for (const r of rows) for (const p of ancestorsOf(r.path)) changedAt.set(p, now);
    if (changedAt.size > 2000) {
      for (const [p, t] of changedAt) if (now - t > FLASH_MS) changedAt.delete(p);
    }
  }

  const samePaths = (a, b) => a.length === b.length && a.every((r, i) => r.path === b[i].path);

  function addChange(c) {
    const last = history[history.length - 1];
    // Typing in a field gives one change per keystroke: merge with the previous one when the path(s) are the same.
    if (
      last && last.kind === 'change' && last.origin.kind === 'page' && c.origin.kind === 'page' &&
      last.inst === c.inst && last.id !== selectedId && c.time - last.time < COALESCE_MS && samePaths(last.rows, c.rows)
    ) {
      last.after = c.after;
      last.time = c.time;
      last.changeIds.push(c.id);
      last.merged += 1;
      last.rows = sig.changedOnly(sig.diffStates(last.before, last.after));
      if (!last.rows.length) {
        history.pop(); // back to the starting point: no net change
      }
    } else {
      history.push({
        id: ++entrySeq, kind: 'change', time: c.time, inst: c.inst, origin: c.origin, rows: c.rows,
        before: c.before, after: c.after, changeIds: [c.id], refs: c.origin.kind === 'patch' && c.origin.idx != null ? [{ key: c.origin.key, idx: c.origin.idx }] : [], merged: 1,
      });
    }
    trimHistory();
    if (c.inst === sig.currentInst) markFlash(c.rows);
  }

  function trimHistory() {
    if (history.length <= HISTORY_MAX) return;
    history = history.slice(history.length - HISTORY_MAX);
    if (selectedId != null && !history.some((x) => x.id === selectedId)) selectedId = null;
  }

  sig.on((type, c) => {
    if (type === 'change') {
      addChange(c);
      if (!selectedId) treeVer++;
    } else if (type === 'update') {
      const entry = history.find((x) => x.kind === 'change' && x.changeIds.includes(c.id));
      if (entry) {
        entry.origin = c.origin;
        entry.refs = (c.origins || []).map((o) => ({ key: o.key, idx: o.idx }));
      }
    } else if (type === 'page') {
      history.push({ id: ++entrySeq, kind: 'page', time: c.time, inst: c.inst, url: c.url });
      trimHistory();
      changedAt.clear();
      selectedId = null;
      treeVer++;
      reconnectSoon();
    } else if (type === 'clear') {
      history = [];
      selectedId = null;
      treeVer++;
    }
    histVer++;
  });

  // ---------- connection to the page ----------
  function setStatus(status, reason = null) {
    if (api.status !== status || api.reason !== reason) {
      api.status = status;
      api.reason = reason;
      treeVer++;
    }
  }

  function scheduleConnect(delay) {
    clearTimeout(api.timer);
    api.timer = setTimeout(connect, delay);
  }

  function reconnectSoon() {
    api.attempt = 0;
    setStatus('unknown');
    if (api.inflight) api.again = true;
    else scheduleConnect(60);
  }

  function retryLater() {
    scheduleConnect(RETRY[Math.min(api.attempt++, RETRY.length - 1)]);
  }

  async function connect() {
    clearTimeout(api.timer);
    if (api.inflight) {
      api.again = true;
      return;
    }
    api.inflight = true;
    const inst = sig.currentInst;
    try {
      const avail = await DS.pageEval(
        '(() => { const i = window.__sseTrace; return !i ? "missing" : typeof i.watchSignals !== "function" ? "old" : "ok"; })()',
      );
      if (avail !== 'ok') {
        setStatus(avail === 'old' ? 'old-api' : 'no-api');
        retryLater();
        return;
      }
      const r = await DS.pageCall('watchSignals', true);
      if (r && r.ok) {
        setStatus('ok', r.reason ? String(r.reason) : null);
        api.attempt = 0;
        // status() (outside the contract) tells which page load the snapshot belongs to, if it exists.
        const res = await DS.pageEval(
          '(() => { const i = window.__sseTrace; let inst = null; try { inst = i.status ? i.status().inst : null; } catch {} return { inst, snap: i.signals() }; })()',
        );
        const snap = res && res.snap;
        const owner = (res && res.inst) || inst;
        if (sig.isObj(snap) && (owner === sig.currentInst || (res && res.inst))) sig.ingestSnapshot(owner, snap, { fetched: true });
        // Datastar is not ready yet: watching is on, but keep asking until we have a snapshot.
        if (!(current() && current().live)) retryLater();
      } else {
        setStatus('no-datastar', r && r.reason ? String(r.reason) : null);
        retryLater();
      }
    } catch (err) {
      setStatus('error', err && err.message ? err.message : String(err));
      retryLater();
    } finally {
      api.inflight = false;
      if (api.again) {
        api.again = false;
        scheduleConnect(60);
      }
      histVer++;
      DS.scheduleRender();
    }
  }

  // ---------- "Show in Signals" from an event ----------
  sig.openInSignals = (key, idx) => {
    const entry = [...history].reverse().find((x) => x.kind === 'change' && x.refs.some((r) => r.key === key && r.idx === idx));
    selectedId = entry ? entry.id : null;
    treeVer++;
    histVer++;
    DS.showView('signals');
    DS.render();
    if (entry) {
      const el = ui.hist.querySelector(`[data-entry="${entry.id}"]`);
      if (el) {
        scrollIntoPanel(el);
        el.classList.add('ls-pulse');
        setTimeout(() => el.classList.remove('ls-pulse'), 900);
      }
    } else {
      DS.toast('This patch changed no signals – showing the current state', 'info');
    }
  };

  // Only scrolls within the view (scrollIntoView can also move the panel's document and hide the toolbar).
  function scrollIntoPanel(el) {
    let box = el.parentElement;
    while (box && box !== ui.root && !(box.scrollHeight > box.clientHeight && /(auto|scroll)/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
    if (!box || box === ui.root) return;
    const r = el.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    const top = b.top + 34; // room for the sticky section heading
    if (r.top < top) box.scrollTop -= top - r.top;
    else if (r.bottom > b.bottom) box.scrollTop += Math.min(r.bottom - b.bottom, r.top - top);
  }

  // ---------- DOM skeleton (built once, so the search field and scrolling survive updates) ----------
  const ui = {};
  function build() {
    ui.status = h('span', { class: 'ls-status' });
    ui.count = h('span', { class: 'ls-count' });
    ui.search = h('input', {
      class: 'search ls-search', type: 'search', placeholder: 'Filter by path, e.g. filter.year', 'aria-label': 'Filter signals by path',
      oninput: () => {
        query = ui.search.value.trim();
        treeVer++;
        update();
      },
    });
    ui.expandBtn = DS.btn('Expand all', () => setAllCollapsed(false), { title: 'Show all levels of the tree' });
    ui.collapseBtn = DS.btn('Collapse all', () => setAllCollapsed(true), { title: 'Collapse all objects' });
    ui.copyBtn = DS.btn('Copy as JSON', (e) => {
      const st = displayed().state;
      DS.copy(JSON.stringify(st ?? {}, null, 2), e.currentTarget);
    }, { title: 'Copy the state shown' });
    ui.treeHead = h('div', { class: 'ls-sec-head' });
    ui.banner = h('div', { class: 'ls-banner', hidden: true });
    ui.tree = h('div', { class: 'ls-tree', role: 'tree', 'aria-label': 'Signals' });
    ui.tree.addEventListener('click', onTreeClick);
    ui.histHead = h('div', { class: 'ls-sec-head' });
    ui.hist = h('ol', { class: 'ls-hist', 'aria-label': 'History' });
    ui.root = h('div', { class: 'ls' },
      h('div', { class: 'ls-bar' },
        h('span', { class: 'ls-bar-info' }, ui.status, ui.count),
        ui.search,
        h('span', { class: 'ls-bar-actions' }, ui.expandBtn, ui.collapseBtn, ui.copyBtn)),
      h('div', { class: 'ls-body' },
        h('section', { class: 'ls-col ls-col-tree' }, ui.treeHead, ui.banner, h('div', { class: 'ls-scroll' }, ui.tree)),
        h('section', { class: 'ls-col ls-col-hist' }, ui.histHead, h('div', { class: 'ls-scroll' }, ui.hist))));
  }

  // What to show in the tree: the selected point in the history or the current state.
  function displayed() {
    const entry = selectedEntry();
    if (entry && entry.kind === 'change') return { state: entry.after, entry };
    const t = current();
    return { state: t && t.known ? t.state : null, entry: null, t };
  }

  function setAllCollapsed(value) {
    const st = displayed().state;
    const walk = (obj, prefix) => {
      for (const k of Object.keys(obj)) {
        const v = obj[k];
        if (!isContainer(v)) continue;
        const p = prefix ? `${prefix}.${k}` : k;
        collapsed.set(p, value);
        walk(v, p);
      }
    };
    if (st) walk(st, '');
    treeVer++;
    update();
  }

  function onTreeClick(e) {
    const more = e.target.closest('[data-more-str]');
    if (more) {
      const p = more.getAttribute('data-more-str');
      expandedStrings.has(p) ? expandedStrings.delete(p) : expandedStrings.add(p);
      treeVer++;
      return update();
    }
    const kids = e.target.closest('[data-more-kids]');
    if (kids) {
      showAllChildren.add(kids.getAttribute('data-more-kids'));
      treeVer++;
      return update();
    }
    const tog = e.target.closest('.ls-tog, .ls-row.ls-box > .ls-key');
    if (!tog) return;
    const row = tog.closest('.ls-row');
    const p = row.getAttribute('data-path');
    collapsed.set(p, !row.classList.contains('ls-collapsed'));
    treeVer++;
    update();
  }

  // ---------- tree ----------
  function leafNode(v, path) {
    if (typeof v === 'string') {
      const long = v.length > LONG_STRING;
      const open = expandedStrings.has(path);
      const shown = long && !open ? `${JSON.stringify(v.slice(0, LONG_STRING)).slice(0, -1)}…"` : JSON.stringify(v);
      return h('span', { class: 'ls-val j-str' }, shown,
        long ? h('button', { class: 'ls-more', 'data-more-str': path, title: open ? 'Shorten' : 'Show the whole text' }, open ? 'shorten' : `show all ${v.length.toLocaleString('en-US')} characters`) : null);
    }
    if (typeof v === 'number') return h('span', { class: 'ls-val j-num' }, String(v));
    if (v === null || typeof v === 'boolean') return h('span', { class: 'ls-val j-lit' }, String(v));
    return h('span', { class: 'ls-val' }, JSON.stringify(v) ?? String(v));
  }

  function buildRows(state, marks) {
    const rows = [];
    const q = query.toLowerCase();
    const now = performance.now();
    const visit = (obj, prefix, depth, filter, parentLocal) => {
      const out = [];
      const keys = Object.keys(obj);
      const limit = showAllChildren.has(prefix) ? keys.length : MAX_CHILDREN;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (i >= limit && !filter) {
          out.push(h('div', { class: 'ls-row ls-row-more', style: `--d:${depth}` },
            h('button', { class: 'ls-more', 'data-more-kids': prefix }, `show ${keys.length - limit} more`)));
          break;
        }
        const v = obj[k];
        const path = prefix ? `${prefix}.${k}` : k;
        const box = isContainer(v);
        const ownLocal = !Array.isArray(obj) && k.startsWith('_');
        const local = parentLocal || ownLocal;
        const hit = filter && path.toLowerCase().includes(filter);
        let children = null;
        if (box) {
          const size = Object.keys(v).length;
          let isCollapsed = collapsed.has(path) ? collapsed.get(path) : size > 30 || depth >= 5;
          if (filter && !hit) {
            // no match itself: show only if a child matches, and then expanded
            children = visit(v, path, depth + 1, filter, local);
            if (!children.length) continue;
            isCollapsed = false;
          } else if (!isCollapsed) {
            children = visit(v, path, depth + 1, hit ? '' : filter, local);
          }
          out.push(rowNode({ k, v, path, depth, box, size, isCollapsed, ownLocal, local, hit, arrayKey: Array.isArray(obj), marks, now }));
          if (children && !isCollapsed) out.push(...children);
        } else {
          if (filter && !hit) continue;
          out.push(rowNode({ k, v, path, depth, box, ownLocal, local, hit, arrayKey: Array.isArray(obj), marks, now }));
        }
      }
      return out;
    };
    rows.push(...visit(state, '', 0, q, false));
    return rows;
  }

  function rowNode({ k, v, path, depth, box, size, isCollapsed, ownLocal, local, hit, arrayKey, marks, now }) {
    const cls = ['ls-row'];
    if (box) cls.push('ls-box');
    if (box && isCollapsed) cls.push('ls-collapsed');
    if (local) cls.push('ls-local');
    if (hit) cls.push('ls-hit');
    let style = `--d:${depth}`;
    const t = changedAt.get(path);
    if (!marks && t != null && now - t < FLASH_MS) {
      cls.push('ls-flash');
      style += `;animation-delay:${-Math.round(now - t)}ms`;
    }
    const mark = marks && marks.get(path);
    if (mark) cls.push(`ls-mark ls-mark-${mark}`);
    return h('div', { class: cls.join(' '), style, 'data-path': path, title: path, role: 'treeitem', 'aria-expanded': box ? String(!isCollapsed) : null },
      box ? h('button', { class: 'ls-tog', 'aria-label': isCollapsed ? `Expand ${path}` : `Collapse ${path}`, tabindex: '0' }, '▶') : h('span', { class: 'ls-tog-sp' }),
      h('span', { class: `ls-key${arrayKey ? ' ls-idx' : ''}` }, k),
      h('span', { class: 'ls-colon' }, ':'),
      box
        ? h('span', { class: 'ls-sum' }, Array.isArray(v) ? `[${size}]` : `{${size}}`, isCollapsed && size ? h('span', { class: 'ls-peek' }, ` ${peek(v)}`) : null)
        : leafNode(v, path),
      ownLocal ? h('span', { class: 'sd-local', title: 'Local signal (starts with _): not sent to the server' }, 'local') : null);
  }

  // Short preview of a collapsed object: { open: true, year: 2026 }
  function peek(v) {
    const parts = [];
    let len = 0;
    for (const k of Object.keys(v)) {
      const x = v[k];
      const val = isContainer(x) ? (Array.isArray(x) ? `[${x.length}]` : '{…}') : sig.shortValue(x, 16);
      const p = Array.isArray(v) ? val : `${k}: ${val}`;
      len += p.length + 2;
      if (len > 70) {
        parts.push('…');
        break;
      }
      parts.push(p);
    }
    return Array.isArray(v) ? `[ ${parts.join(', ')} ]` : `{ ${parts.join(', ')} }`;
  }

  function countLeaves(obj) {
    let n = 0;
    let local = 0;
    const walk = (o, prefix) => {
      for (const k of Object.keys(o)) {
        const p = prefix ? `${prefix}.${k}` : k;
        if (sig.isObj(o[k]) && Object.keys(o[k]).length) walk(o[k], p);
        else {
          n++;
          if (sig.isLocalPath(p)) local++;
        }
      }
    };
    walk(obj, '');
    return { n, local };
  }

  // ---------- rendering ----------
  function emptyState(title, text, actions) {
    return h('div', { class: 'empty-state ls-empty' }, h('h2', {}, title), h('p', {}, text), actions ? h('p', { class: 'ls-empty-actions' }, actions) : null);
  }

  function notLiveReason() {
    switch (api.status) {
      case 'no-api':
        return 'The SSE Trace script is not in the page. Reload the page (after installing or updating the extension).';
      case 'old-api':
        return 'The page runs an older version of the SSE Trace script without signal watching. Reload the page.';
      case 'no-datastar':
        return `Datastar was not found in the page${api.reason ? ` (${api.reason})` : ''}.`;
      case 'error':
        return `Could not contact the page${api.reason ? `: ${api.reason}` : ''}.`;
      case 'ok':
        return api.reason ? `${api.reason}.` : 'Watching is on; waiting for the first snapshot from the page.';
      default:
        return 'Connecting to the page …';
    }
  }

  function renderStatus(d) {
    const t = d.t || current();
    let chip;
    if (t && t.live) chip = h('span', { class: 'ls-chip live', title: 'The signals are mirrored directly from the page' }, h('span', { class: 'ls-dot' }), 'live');
    else if (t && t.known) chip = h('span', { class: 'ls-chip recon', title: `Reconstructed from requests and patches. ${notLiveReason()}` }, 'reconstructed');
    else chip = h('span', { class: 'ls-chip off', title: notLiveReason() }, api.status === 'unknown' ? 'connecting …' : 'not connected');
    ui.status.replaceChildren(chip);
    if (d.state) {
      const c = countLeaves(d.state);
      ui.count.textContent = `${DS.plural(c.n, 'signal', 'signals')}${c.local ? ` · ${c.local} local` : ''}`;
    } else ui.count.textContent = '';
    const has = !!d.state && Object.keys(d.state).length > 0;
    ui.copyBtn.disabled = !d.state;
    ui.expandBtn.disabled = !has;
    ui.collapseBtn.disabled = !has;
  }

  let renderedTree = { ver: -1, state: undefined };
  function renderTree(d) {
    if (renderedTree.ver === treeVer && renderedTree.state === d.state) return;
    renderedTree = { ver: treeVer, state: d.state };
    const entry = d.entry;
    // heading
    if (entry) {
      ui.treeHead.replaceChildren(
        h('h3', {}, `State at ${DS.clock(entry.time)}`),
        h('span', { class: 'ls-sec-sub' }, sig.originLabel(entry.origin)),
        DS.btn('Back to now', () => select(null), { class: 'ls-now', title: 'Show current state' }));
    } else {
      ui.treeHead.replaceChildren(h('h3', {}, 'Current signals'));
    }
    // banner for reconstructed state
    const t = d.t;
    if (!entry && t && t.known && !t.live) {
      ui.banner.hidden = false;
      ui.banner.replaceChildren(
        h('b', {}, 'Not live. '),
        'The state is reconstructed from the signals sent with requests and the patches that came back. Changes on the page only show when they are sent, and local _ signals are missing. ',
        h('span', { class: 'ls-reason' }, notLiveReason()));
    } else ui.banner.hidden = true;

    if (!d.state) {
      const retry = DS.btn('Try again now', () => {
        api.attempt = 0;
        connect();
      });
      const msg = api.status === 'unknown'
        ? emptyState('Connecting to the page …', 'Getting the signals from the page.')
        : api.status === 'no-datastar' || api.status === 'ok'
          ? emptyState('No Datastar signals yet', `${notLiveReason()} The view updates by itself when Datastar starts or a request is sent.`, retry)
          : emptyState('The signals are not available', `${notLiveReason()} Retrying automatically.`, retry);
      ui.tree.replaceChildren(msg);
      return;
    }
    if (!Object.keys(d.state).length) {
      ui.tree.replaceChildren(emptyState('No signals', 'The page has no signals.'));
      return;
    }
    let marks = null;
    if (entry) {
      marks = new Map();
      for (const r of entry.rows) {
        const anc = ancestorsOf(r.path);
        anc.forEach((p, i) => {
          if (i < anc.length - 1) { if (!marks.has(p)) marks.set(p, 'anc'); } else marks.set(p, r.kind);
        });
      }
    }
    const rows = buildRows(d.state, marks);
    ui.tree.replaceChildren(...(rows.length ? rows : [h('div', { class: 'ls-nohit' }, `No paths contain "${query}".`)]));
  }

  function select(id) {
    selectedId = selectedId === id ? null : id;
    treeVer++;
    histVer++;
    update();
  }

  let renderedHist = -1;
  function renderHistory() {
    if (renderedHist === histVer) return;
    renderedHist = histVer;
    const changes = history.filter((x) => x.kind === 'change').length;
    ui.histHead.replaceChildren(
      h('h3', {}, 'History'),
      h('span', { class: 'ls-sec-sub' }, changes ? `${DS.plural(changes, 'change', 'changes')}${history.length >= HISTORY_MAX ? ` (last ${HISTORY_MAX})` : ''}` : ''),
      DS.btn('Clear history', () => {
        history = [];
        selectedId = null;
        treeVer++;
        histVer++;
        update();
      }, { class: 'ls-clear', title: 'Remove all changes from the history' }));
    ui.histHead.querySelector('.ls-clear').disabled = !history.length;
    if (!history.length) {
      ui.hist.replaceChildren(h('li', { class: 'ls-hist-empty' }, 'No changes yet. Changes to the signals (patches from the server and changes on the page) show up here.'));
      return;
    }
    const items = [];
    for (let i = history.length - 1; i >= 0; i--) {
      const x = history[i];
      if (x.kind === 'page') {
        items.push(h('li', { class: 'ls-sep', title: x.url }, h('span', { class: 'ls-time' }, DS.clock(x.time)), h('span', { class: 'ls-sep-url' }, `↻ new page load ${DS.displayPath(x.url)}`)));
        continue;
      }
      const sel = x.id === selectedId;
      const kind = x.origin.kind;
      items.push(h('li', { class: `ls-entry${sel ? ' selected' : ''}`, 'data-entry': x.id },
        h('button', { class: 'ls-entry-btn', 'aria-pressed': String(sel), title: sel ? 'Click to go back to the current state' : 'Click to see the state at this point in time', onclick: () => select(x.id) },
          h('span', { class: 'ls-time' }, DS.clock(x.time)),
          h('span', { class: `ls-origin ${kind}` }, sig.originLabel(x.origin)),
          x.merged > 1 ? h('span', { class: 'ls-merged', title: `${x.merged} rapid changes merged` }, `×${x.merged}`) : null,
          h('span', { class: 'ls-entry-sum' }, kind === 'initial' || x.origin.first ? DS.plural(countLeaves(x.after).n, 'signal', 'signals') : sig.summarize(x.rows))),
        sel ? entryDetail(x) : null));
    }
    ui.hist.replaceChildren(...items);
  }

  function entryDetail(x) {
    const t = sig.diffTable(x.rows, {});
    const acts = [];
    const ref = x.refs.find((r) => DS.streams.has(r.key));
    if (ref) {
      acts.push(DS.btn('Go to event', () => {
        DS.showView('requests');
        DS.revealEvent(ref.key, ref.idx);
      }, { title: 'Open the patch event in Requests' }));
    } else if (x.origin.key && DS.streams.has(x.origin.key)) {
      acts.push(DS.btn('Go to request', () => {
        DS.showView('requests');
        DS.select(x.origin.key);
      }));
    }
    acts.push(DS.copyBtn('Copy state', () => JSON.stringify(x.after, null, 2)));
    return h('div', { class: 'ls-entry-detail' }, t.table, h('div', { class: 'ls-entry-actions' }, acts));
  }

  function update() {
    if (!ui.root) return;
    const d = displayed();
    renderStatus(d);
    renderTree(d);
    renderHistory();
  }

  function render(container) {
    if (!ui.root) build();
    if (ui.root.parentNode !== container || container.childNodes.length !== 1) container.replaceChildren(ui.root);
    update();
  }

  DS.addView({
    id: 'signals',
    label: 'Signals',
    render,
    onShow() {
      if (api.status !== 'ok' && !api.inflight) {
        api.attempt = 0;
        scheduleConnect(0);
      }
    },
  });

  // Start watching when the panel starts.
  scheduleConnect(150);
})();
