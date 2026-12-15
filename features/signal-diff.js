// Feature: signal-diff ("what changed").
//
// Shows a change table (path, before, after) for each datastar-patch-signals, a short summary in
// the event line and the "Changed since previous" row in Request.
//
// The file also owns the shared signal model `DS.sig`, which live-signals.js builds on:
//   - pure helpers: applyPatch (same semantics as Datastar's mergePatch), diffStates, reconcile, …
//   - a tracker that holds the best known signal state per page load (`inst`). It uses actual
//     snapshots from the page (`signals` messages) when they exist, and otherwise reconstructs the state from
//     the signals sent with requests and the patches that come back, in order of arrival.
(() => {
  const DS = window.DSPanel;
  const { h } = DS;

  // ---------- pure helpers ----------
  const hasOwn = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  // The same test as Datastar uses (ne): only plain objects are merged, arrays and everything else are replaced.
  // Checks the prototype chain instead of comparing with our Object.prototype, so objects from another
  // JS world (e.g. messages relayed by the test harness) also count as plain objects.
  const isObj = (v) => {
    if (v === null || typeof v !== 'object') return false;
    const p = Object.getPrototypeOf(v);
    return p === null || Object.getPrototypeOf(p) === null;
  };
  // Local signals: a segment of the path starts with "_" (Datastar's default filter /(^|\.)_/). Not sent to the server.
  const isLocalPath = (path) => /(^|\.)_/.test(path);

  function deepEqual(a, b) {
    if (a === b) return true;
    if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return Number.isNaN(a) && Number.isNaN(b);
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    for (const k of ka) if (!hasOwn(b, k) || !deepEqual(a[k], b[k])) return false;
    return true;
  }

  // Reads a value by dotted path. Returns { has, value }.
  function lookup(obj, path) {
    let cur = obj;
    for (const part of path.split('.')) {
      if (cur == null || typeof cur !== 'object' || !hasOwn(cur, part)) return { has: false, value: undefined };
      cur = cur[part];
    }
    return { has: true, value: cur };
  }

  // Builds `next`, but reuses equal subtrees from `prev`. Gives cheap comparison (===) and shares memory
  // between the snapshots in the history.
  function reconcile(prev, next) {
    if (prev === next) return prev;
    if (isObj(prev) && isObj(next)) {
      const out = {};
      let same = Object.keys(prev).length === Object.keys(next).length;
      for (const k of Object.keys(next)) {
        const v = hasOwn(prev, k) ? reconcile(prev[k], next[k]) : next[k];
        if (!hasOwn(prev, k) || v !== prev[k]) same = false;
        out[k] = v;
      }
      return same ? prev : out;
    }
    if (Array.isArray(prev) && Array.isArray(next)) return deepEqual(prev, next) ? prev : next;
    return deepEqual(prev, next) ? prev : next;
  }

  // Applies a signal patch the way Datastar 1.0.5 does (mergePatch / Jt in the bundle):
  //  - null (or undefined) deletes the key, but is ignored with onlyIfMissing
  //  - plain objects are merged recursively; if the target does not exist (or is a primitive), an empty object is created
  //    first – with onlyIfMissing too. If the target is an array, it is kept and the indexes are set.
  //  - everything else (numbers, text, booleans, arrays) replaces the value, but with onlyIfMissing only when it is missing
  // Copies only what changes (copy-on-write). Returns { next, ops } where ops describes each path touched.
  function applyPatch(state, patch, ifMissing = false) {
    const ops = [];
    const next = patchInto(isObj(state) ? state : {}, patch, !!ifMissing, '', ops);
    return { next, ops };
  }

  function patchInto(target, patch, ifm, prefix, ops) {
    let out = target;
    let copied = false;
    const write = (k, v, del) => {
      if (!copied) {
        out = Array.isArray(target) ? target.slice() : { ...target };
        copied = true;
      }
      if (del) delete out[k];
      else out[k] = v;
    };
    for (const k of Object.keys(patch)) {
      const path = prefix + k;
      const v = patch[k];
      const has = hasOwn(target, k);
      const cur = has ? target[k] : undefined;
      if (v == null) {
        if (ifm) ops.push({ path, kind: 'same', has, before: cur, after: cur, note: 'deletion ignored (onlyIfMissing)' });
        else if (has) {
          write(k, undefined, true);
          ops.push({ path, kind: 'removed', has, before: cur, after: undefined });
        } else ops.push({ path, kind: 'same', has, before: undefined, after: undefined, note: 'did not exist' });
        continue;
      }
      if (isObj(v)) {
        const keep = has && (isObj(cur) || Array.isArray(cur));
        const childOps = [];
        const child = patchInto(keep ? cur : {}, v, ifm, `${path}.`, childOps);
        if (keep) ops.push(...childOps);
        else if (has) ops.push({ path, kind: 'changed', has, before: cur, after: child }); // primitive replaced by an object
        else if (childOps.length) ops.push(...childOps);
        else ops.push({ path, kind: 'added', has, before: undefined, after: child }); // empty object created
        if (child !== cur) write(k, child);
        continue;
      }
      if (ifm && has) {
        ops.push({ path, kind: 'same', has, before: cur, after: cur, note: deepEqual(cur, v) ? null : `already exists; ${shortValue(v, 40)} ignored (onlyIfMissing)` });
        continue;
      }
      if (has && deepEqual(cur, v)) {
        ops.push({ path, kind: 'same', has, before: cur, after: cur });
        continue;
      }
      write(k, v);
      ops.push({ path, kind: has ? 'changed' : 'added', has, before: cur, after: v });
    }
    return out;
  }

  // Full comparison of two states, leaf by leaf. Plain objects are descended into, everything else is a leaf.
  // Returns rows { path, kind: added|removed|changed|same, before, after }.
  function diffStates(a, b, prefix = '', out = []) {
    const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
    for (const k of keys) {
      const path = prefix + k;
      const ha = hasOwn(a, k);
      const hb = hasOwn(b, k);
      const va = ha ? a[k] : undefined;
      const vb = hb ? b[k] : undefined;
      if (ha && hb && isObj(va) && isObj(vb)) {
        if (va === vb) countSame(va, `${path}.`, out);
        else diffStates(va, vb, `${path}.`, out);
      } else if (!hb) out.push({ path, kind: 'removed', has: true, before: va, after: undefined });
      else if (!ha) out.push({ path, kind: 'added', has: false, before: undefined, after: vb });
      else if (va === vb || deepEqual(va, vb)) out.push({ path, kind: 'same', has: true, before: va, after: vb });
      else out.push({ path, kind: 'changed', has: true, before: va, after: vb });
    }
    return out;
  }
  function countSame(obj, prefix, out) {
    for (const k of Object.keys(obj)) {
      if (isObj(obj[k]) && Object.keys(obj[k]).length) countSame(obj[k], `${prefix}${k}.`, out);
      else out.push({ path: prefix + k, kind: 'same', has: true, before: obj[k], after: obj[k] });
    }
  }

  const changedOnly = (rows) => rows.filter((r) => r.kind !== 'same');

  // Parses the signals field of a patch-signals event. Datastar joins multiple lines with \n.
  function parsePatch(e) {
    if (e.meta.sigPatch) return e.meta.sigPatch;
    const text = (e.fields.signals || []).join('\n');
    const ifMissing = /^\s*true\s*$/.test((e.fields.onlyIfMissing || [])[0] || '');
    let res;
    if (!e.fields.signals) res = { ok: false, error: 'missing the signals field', ifMissing };
    else {
      const j = DS.tryJson(text);
      if (!j.ok) res = { ok: false, error: 'not valid JSON', ifMissing };
      else if (!isObj(j.value)) res = { ok: false, error: 'must be a JSON object', ifMissing };
      else res = { ok: true, value: j.value, ifMissing };
    }
    e.meta.sigPatch = res;
    return res;
  }

  // ---------- formatting ----------
  function shortValue(v, max = 18) {
    if (v === undefined) return '∅';
    let t = typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v) ?? String(v);
    if (typeof v === 'object' && v !== null) t = Array.isArray(v) ? `[${v.length}]` : `{${Object.keys(v).length}}`;
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  }

  function oneChange(r) {
    if (r.kind === 'added') return `+${r.path}`;
    if (r.kind === 'removed') return `−${r.path}`;
    return `${r.path} ${shortValue(r.before)}→${shortValue(r.after)}`;
  }

  // Short text for the event line, e.g. "hits 1→2" or "3 changes".
  function summarize(rows) {
    const ch = changedOnly(rows);
    if (!ch.length) return 'no change';
    if (ch.length === 1) return oneChange(ch[0]);
    if (ch.length === 2) {
      const t = `${oneChange(ch[0])}, ${oneChange(ch[1])}`;
      if (t.length <= 44) return t;
    }
    return `${ch.length} changes`;
  }

  const countKinds = (rows) => rows.reduce((m, r) => ((m[r.kind] = (m[r.kind] || 0) + 1), m), {});

  // A value with syntax colours. Long texts and large objects are shortened (the whole value is in the title).
  function valueNode(v, { missingText = 'missing', max = 160 } = {}) {
    if (v === undefined) return h('span', { class: 'sd-missing' }, missingText);
    const full = JSON.stringify(v) ?? String(v);
    let text = full;
    let extra = null;
    if (text.length > max) {
      text = `${text.slice(0, max)}…`;
      extra = h('span', { class: 'sd-len' }, typeof v === 'string' ? ` (${v.length.toLocaleString('en-US')} characters)` : ` (${DS.formatBytes(DS.byteLength(full))})`);
    }
    const cls = typeof v === 'string' ? 'j-str' : typeof v === 'number' ? 'j-num' : v === null || typeof v === 'boolean' ? 'j-lit' : 'sd-obj';
    return h('span', { class: `sd-val ${cls}`, title: full.length > max ? `${full.slice(0, 2000)}${full.length > 2000 ? '…' : ''}` : null }, text, extra);
  }

  const KIND = {
    added: { sym: '+', label: 'added' },
    removed: { sym: '−', label: 'removed' },
    changed: { sym: '~', label: 'changed' },
    same: { sym: '=', label: 'unchanged' },
  };

  const showSame = new Set(); // tables where unchanged rows are shown (a key per table)

  // Change table. opts: { id (for "show unchanged"), unknownLocal (reconstructed: local signals are unknown) }
  function diffTable(rows, opts = {}) {
    const ch = changedOnly(rows);
    const same = rows.filter((r) => r.kind === 'same');
    const open = opts.id && showSame.has(opts.id);
    const shown = open || !opts.id ? rows : ch;
    const counts = countKinds(rows);
    const table = shown.length
      ? h('table', { class: 'sd-table' },
          h('colgroup', {}, h('col', { class: 'sd-c-kind' }), h('col', { class: 'sd-c-path' }), h('col', {}), h('col', {})),
          h('thead', {}, h('tr', {}, h('th', {}, h('span', { class: 'sd-sr' }, 'Type')), h('th', {}, 'Path'), h('th', {}, 'Before'), h('th', {}, 'After'))),
          h('tbody', {}, shown.map((r) => {
            const local = isLocalPath(r.path);
            const unknown = opts.unknownLocal && local && !r.has;
            return h('tr', { class: `sd-row sd-${r.kind}`, 'data-path': r.path },
              h('td', { class: 'sd-kind', title: KIND[r.kind].label }, KIND[r.kind].sym),
              h('td', { class: 'sd-path' }, h('span', { class: 'sd-path-text' }, r.path), local ? h('span', { class: 'sd-local', title: 'Local signal (starts with _): not sent to the server' }, 'local') : null),
              h('td', { class: 'sd-before' }, r.kind === 'added' && !r.has ? valueNode(undefined, { missingText: unknown ? 'unknown' : 'missing' }) : valueNode(r.before)),
              h('td', { class: 'sd-after' },
                r.kind === 'removed' ? valueNode(undefined, { missingText: 'removed' }) : r.kind === 'same' && !r.has ? valueNode(undefined, { missingText: 'missing' }) : valueNode(r.after),
                r.note ? h('span', { class: 'sd-note' }, r.note) : null));
          })))
      : null;
    const toggle = opts.id && same.length
      ? DS.btn(open ? `Hide ${same.length} unchanged` : `Show ${same.length} unchanged`, () => {
          open ? showSame.delete(opts.id) : showSame.add(opts.id);
          DS.render();
        }, { class: 'sd-more' })
      : null;
    return { table, toggle, counts, changed: ch.length, same: same.length };
  }

  function countsText(counts) {
    return ['changed', 'added', 'removed', 'same']
      .filter((k) => counts[k])
      .map((k) => `${counts[k]} ${KIND[k].label}`)
      .join(' · ');
  }

  // ---------- tracker: best known state per page load ----------
  const RACE_BEFORE = 600; // ms a snapshot can arrive before the event that caused it
  const RACE_AFTER = 80;
  const insts = new Map();
  let currentInst = null;
  let changeSeq = 0;
  const listeners = [];

  function instState(inst) {
    const id = inst || currentInst || '?';
    let t = insts.get(id);
    if (!t) {
      t = { inst: id, state: {}, live: false, known: false, lastSent: null, recent: [] };
      insts.set(id, t);
      if (insts.size > 20) insts.delete(insts.keys().next().value);
    }
    return t;
  }

  function emit(type, change) {
    for (const fn of listeners) {
      try {
        fn(type, change);
      } catch (err) {
        console.error('[sse-trace] signal listener failed', err);
      }
    }
  }

  function pushChange(t, change) {
    change.id = ++changeSeq;
    change.inst = t.inst;
    t.recent.push(change);
    if (t.recent.length > 12) t.recent.shift();
    emit('change', change);
    return change;
  }

  // A snapshot from the page (signals message or DS.pageCall('signals')).
  // cause (from the page API): 'watch' (first snapshot), 'sse' (patch from the stream `key`), 'resend' or 'page'.
  function ingestSnapshot(inst, snapshot, { time = Date.now(), cause = null, key = null, fetched = false } = {}) {
    if (!isObj(snapshot)) return null;
    const t = instState(inst);
    const before = t.state;
    const after = reconcile(before, snapshot);
    const wasLive = t.live;
    t.live = true;
    t.known = true;
    t.state = after;
    if (after === before) return null;
    const rows = changedOnly(diffStates(before, after));
    if (!rows.length) return null;
    let origin;
    if (!wasLive) origin = { kind: 'initial', fetched };
    else if (cause === 'sse' && key) {
      const s = DS.streams.get(key);
      origin = { kind: 'patch', key, idx: null, method: s ? s.method : '', url: s ? s.url : '' };
    } else if (cause === 'resend') origin = { kind: 'resend' };
    else if (cause === 'watch' || fetched) origin = { kind: 'snapshot' };
    else origin = { kind: 'page', cause };
    return pushChange(t, { time, before, after, rows, origin, sourceMode: 'live', fromSnapshot: true, snapKey: cause === 'sse' ? key : null });
  }

  // Finds a recent snapshot that already contains this patch (the snapshot came before the event).
  // The page API throttles the messages (max ~10/s), so one snapshot can cover several patches: intermediate values
  // can then be missing from the snapshot, and it is enough that the patch only touches paths the snapshot changed. claimBase tracks
  // the state after the patches already linked to the snapshot, so each patch gets the right "before".
  function claimRaced(t, s, e, patch) {
    for (const strict of [true, false]) {
      for (const c of t.recent) {
        if (!c.fromSnapshot || c.origin.kind === 'initial' || c.explained) continue;
        if (c.origin.kind === 'patch' && c.origin.idx != null && c.origin.key !== s.key) continue;
        if (c.snapKey && c.snapKey !== s.key) continue;
        if (!strict && !c.snapKey) continue; // loose match only when the snapshot says it came from this stream
        if (c.time < e.time - RACE_BEFORE || c.time > e.time + RACE_AFTER) continue;
        const base = c.claimBase || c.before;
        const { next, ops } = applyPatch(base, patch.value, patch.ifMissing);
        const eff = changedOnly(ops);
        if (!eff.length) continue;
        const fits = eff.every((op) => {
          const got = lookup(c.after, op.path);
          if (strict) return op.kind === 'removed' ? !got.has : got.has && deepEqual(got.value, op.after);
          return c.rows.some((r) => r.path === op.path || op.path.startsWith(`${r.path}.`) || r.path.startsWith(`${op.path}.`));
        });
        if (!fits) continue;
        c.claimBase = next;
        // All the changes in the snapshot are explained by patches: no more patches can claim it then.
        c.explained = !changedOnly(diffStates(next, c.after)).length;
        return { change: c, before: base };
      }
    }
    return null;
  }

  function onPatchEvent(s, e, idx) {
    const patch = parsePatch(e);
    if (!patch.ok) {
      e.meta.sigDiff = { ok: false, error: patch.error, ifMissing: patch.ifMissing };
      return;
    }
    const t = instState(s.inst);
    const ref = { kind: 'patch', key: s.key, idx, method: s.method, url: s.url, time: e.time };
    let before = t.state;
    let claimed = null;
    if (t.live) {
      claimed = claimRaced(t, s, e, patch);
      if (claimed) before = claimed.before;
    }
    const { next, ops } = applyPatch(before, patch.value, patch.ifMissing);
    e.meta.sigDiff = {
      ok: true,
      rows: ops,
      source: t.live ? 'live' : 'recon',
      ifMissing: patch.ifMissing,
      summary: summarize(ops),
    };
    if (claimed) {
      const c = claimed.change;
      (c.origins ||= []).push(ref);
      if (c.origin.kind !== 'patch' || c.origin.idx == null) c.origin = { ...ref, raced: true };
      emit('update', c);
    }
    // The snapshot that has already arrived contains the patch (and perhaps later changes): the state is up to date.
    if (claimed) return;
    const after = applyPatch(t.state, patch.value, patch.ifMissing).next;
    if (after === t.state) return;
    const rows = changedOnly(diffStates(t.state, after));
    const prev = t.state;
    t.state = after;
    t.known = true;
    if (rows.length) pushChange(t, { time: e.time, before: prev, after, rows, origin: ref, sourceMode: t.live ? 'live' : 'recon' });
  }

  function onRequest(s) {
    const t = instState(s.inst);
    const sent = DS.sentSignals(s);
    if (!sent) return;
    // "Changed since previous": compare with the previous request from the same page.
    const prev = t.lastSent;
    s.meta.sigPrev = prev
      ? { first: false, prevKey: prev.key, prevMethod: prev.method, prevUrl: prev.url, prevTime: prev.time, rows: diffStates(prev.signals, sent) }
      : { first: true };
    t.lastSent = { key: s.key, method: s.method, url: s.url, time: s.time, signals: sent };
    // Reconstruction: the signals sent are the page's current (non-local) signals.
    if (t.live) return;
    const wasEmpty = !t.known;
    const { next } = applyPatch(t.state, sent);
    t.known = true;
    if (next === t.state) return;
    const rows = changedOnly(diffStates(t.state, next));
    const prevState = t.state;
    t.state = next;
    if (rows.length) {
      pushChange(t, { time: s.time, before: prevState, after: next, rows, origin: { kind: 'request', key: s.key, method: s.method, url: s.url, first: wasEmpty }, sourceMode: 'recon' });
    }
  }

  DS.hook('item', (item, s) => {
    switch (item.type) {
      case 'page': {
        currentInst = item.inst || currentInst;
        insts.delete(item.inst); // new page load: start over
        instState(item.inst);
        emit('page', { time: item.time, inst: item.inst, url: item.url });
        break;
      }
      case 'request':
        if (!s) break;
        if (s.inst && !currentInst) currentInst = s.inst;
        onRequest(s);
        break;
      case 'event': {
        if (!s) break;
        const idx = s.events.length - 1;
        const e = s.events[idx];
        if (e && e.event === 'datastar-patch-signals') onPatchEvent(s, e, idx);
        break;
      }
      case 'signals':
        // NB: `source` is the envelope's field ('sse-trace'); the reason is in `cause` (see ARCHITECTURE.md).
        ingestSnapshot(item.inst, item.snapshot, { time: item.time, cause: item.cause ?? null, key: item.key ?? null });
        break;
      default:
    }
  });

  DS.hook('clear', () => {
    for (const t of insts.values()) t.recent = [];
    emit('clear', null);
  });

  // ---------- display ----------
  // Text for where a change came from (also used by live-signals).
  function originLabel(o) {
    if (!o) return '';
    switch (o.kind) {
      case 'patch':
        return o.url ? `patch from ${o.method} ${DS.displayPath(o.url)}` : 'patch from the server';
      case 'request':
        return o.first ? `initial state (sent with ${o.method} ${DS.displayPath(o.url)})` : `changed on the page (sent with ${o.method} ${DS.displayPath(o.url)})`;
      case 'initial':
        return 'initial state from the page';
      case 'snapshot':
        return 'snapshot from the page';
      case 'resend':
        return 'set by "Resend"';
      case 'page':
        return 'changed on the page';
      default:
        return '';
    }
  }

  const SRC_TEXT = {
    live: ['from live state', '"Before" is the page\'s actual signals (a snapshot from the page) right before the patch.'],
    recon: ['reconstructed', '"Before" is reconstructed from the signals sent with requests and the patches in order of arrival. Local changes that have not been sent yet, and local _ signals, may be missing.'],
  };

  DS.hook('eventBadge', (s, e) => {
    const d = e.meta.sigDiff;
    if (!d || !d.ok) return null;
    const ch = changedOnly(d.rows);
    return h('span', {
      class: `sd-badge${ch.length ? '' : ' none'}`,
      title: ch.length ? ch.map(oneChange).join('\n') : d.ifMissing ? 'No change (onlyIfMissing: the values already existed)' : 'No change: the values were already the same',
    }, d.summary);
  });

  DS.hook('eventBody', (s, e, idx) => {
    const d = e.meta.sigDiff;
    if (!d) return null;
    if (!d.ok) {
      return h('div', { class: 'sd-box' }, h('div', { class: 'sd-head' }, h('span', { class: 'sd-title' }, 'Changes'), h('span', { class: 'sd-err' }, `Cannot show changes. Problem with signals: ${d.error}.`)));
    }
    const t = diffTable(d.rows, { id: `ev:${s.key}:${idx}`, unknownLocal: d.source === 'recon' });
    const [srcText, srcTitle] = SRC_TEXT[d.source];
    return h('div', { class: 'sd-box' },
      h('div', { class: 'sd-head' },
        h('span', { class: 'sd-title' }, 'Changes'),
        h('span', { class: 'sd-counts' }, t.changed ? countsText(t.counts) : d.rows.length ? `no change · ${countsText(t.counts)}` : 'empty patch'),
        d.ifMissing ? h('span', { class: 'sd-flag', title: 'onlyIfMissing: only signals that are missing are set' }, 'onlyIfMissing') : null,
        h('span', { class: `sd-src ${d.source}`, title: srcTitle }, srcText)),
      t.table,
      t.toggle ? h('div', { class: 'sd-foot' }, t.toggle) : null);
  });

  DS.hook('eventActions', (s, e, idx) => {
    if (e.event !== 'datastar-patch-signals') return null;
    return DS.btn('Show in Signals', () => sig.openInSignals?.(s.key, idx), { title: 'Open the Signals view at this change' });
  });

  DS.hook('requestRows', (s) => {
    const p = s.meta.sigPrev;
    if (!p) return null;
    if (p.first) return DS.kv('Changed since previous', null, h('span', { class: 'none' }, 'first request from this page'));
    const prevExists = DS.streams.has(p.prevKey);
    const hint = h('span', {}, 'compared to ',
      prevExists
        ? h('a', { href: '#', class: 'sd-link', title: 'Go to previous request', onclick: (ev) => { ev.preventDefault(); DS.select(p.prevKey); } }, `${p.prevMethod} ${DS.displayPath(p.prevUrl)}`)
        : `${p.prevMethod} ${DS.displayPath(p.prevUrl)}`,
      ` ${DS.clock(p.prevTime).slice(0, 8)}`);
    const t = diffTable(p.rows, { id: `req:${s.key}` });
    const body = h('div', { class: 'sd-box sd-plain' },
      t.changed ? h('span', { class: 'sd-counts' }, countsText(t.counts)) : h('span', { class: 'none' }, `no changes${t.same ? ` (${DS.plural(t.same, 'signal', 'signals')} equal)` : ''}`),
      t.table,
      t.toggle ? h('div', { class: 'sd-foot' }, t.toggle) : null);
    return DS.kv('Changed since previous', hint, body);
  });

  // ---------- shared API ----------
  const sig = {
    isObj, isLocalPath, deepEqual, lookup, reconcile, applyPatch, diffStates, changedOnly, parsePatch,
    summarize, oneChange, shortValue, valueNode, diffTable, countsText, originLabel,
    get currentInst() { return currentInst; },
    stateOf: (inst) => insts.get(inst || currentInst) || null,
    ingestSnapshot,
    on(fn) { listeners.push(fn); },
    openInSignals: null, // set by live-signals.js
  };
  DS.sig = sig;
})();
