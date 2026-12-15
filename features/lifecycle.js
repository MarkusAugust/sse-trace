// Feature: lifecycle. See ARCHITECTURE.md.
// Receives Datastar's own "datastar-fetch" events (the `lifecycle` message type from the page), links them to the right
// request and builds chains of retries. Shows the "Datastar" row in the Response card, a badge in the list and
// buttons to step between the attempts. The timeline (timeline.js) gets its data through DS.lifecycle.
//
// Datastar 1.0.5 sends these phases (`detail.type` on "datastar-fetch"):
//   started         once per action, right before the first fetch
//   error           the server answered with status ≥ 400 (detail: {status})
//   retrying        an attempt failed; Datastar waits retryInterval and tries again (new fetch = new request)
//   retries-failed  the maximum number of retries (retryMaxCount) is used up; Datastar gives up
//   finished        once per action, at the end (also after errors, aborts and retries-failed)
// The event names (datastar-patch-elements/-signals) are also sent when Datastar processes them.
(() => {
  const DS = window.DSPanel;
  const { h } = DS;

  const PHASES = {
    started: { label: 'started', short: 'start', kind: 'info', title: 'Datastar started the action (@get, @post …)' },
    finished: { label: 'completed', short: 'completed', kind: 'info', title: 'Datastar is done with the action (also sent after errors, aborts and when it gives up)' },
    error: { label: 'error status', short: 'error', kind: 'error', title: 'The server answered with status 400 or higher' },
    retrying: { label: 'retrying', short: '↻ retry', kind: 'warn', title: 'The attempt failed. Datastar waits (retryInterval) and tries again with a new request' },
    'retries-failed': { label: 'gave up', short: '✕ gave up', kind: 'error', title: 'Datastar gave up: the maximum number of retries (retryMaxCount) is used up' },
  };

  // How long an unknown "started" waits for its request, and how long a "retrying" waits for the next attempt.
  const STARTED_WINDOW = 1500;
  const RETRY_WINDOW = 35000; // Datastar's retryMaxWait is 30 s by default

  let pendingByKey = new Map(); // key → [entry] (the lifecycle event came before the request)
  let pendingStarted = []; // [{entry, inst, time}]
  let pendingRetry = []; // [{from, inst, method, path, time}]

  const pathOf = (url) => DS.parseUrl(url)?.pathname ?? url;
  const isPatch = (phase) => /^datastar-/.test(phase || '');

  function normalize(item) {
    const phase = String(item.phase ?? item.detail?.type ?? 'unknown');
    const def = PHASES[phase];
    const detail = item.detail && typeof item.detail === 'object' ? item.detail : item.detail != null ? { verdi: item.detail } : null;
    let label = def?.label ?? phase.replace(/^datastar-/, '');
    let short = def?.short ?? label;
    // Datastar puts status in argsRaw ({status: '500'}); the page sends it as detail.args.
    const status = detail?.status ?? detail?.args?.status;
    if (phase === 'error' && status) {
      label = `error status ${status}`;
      short = `error ${status}`;
    }
    return {
      time: item.time ?? Date.now(),
      phase,
      detail,
      label,
      short,
      kind: def?.kind ?? (isPatch(phase) ? 'patch' : 'info'),
      title: def?.title ?? (isPatch(phase) ? 'Datastar processed the event' : `Datastar phase "${phase}"`),
      guessed: false,
      status: status ?? null,
    };
  }

  const entries = (s) => s?.meta?.lifecycle || [];
  const has = (s, phase) => entries(s).some((x) => x.phase === phase);

  function attach(s, entry) {
    const list = (s.meta.lifecycle ||= []);
    let i = list.length;
    while (i > 0 && list[i - 1].time > entry.time) i--;
    list.splice(i, 0, entry);
    if (entry.phase === 'retrying') {
      pendingRetry.push({ from: s.key, inst: s.inst, method: s.method, path: pathOf(s.url), time: entry.time });
    }
  }

  // Links `next` in as a retry after `prev`.
  function link(prev, next) {
    if (next.meta.retry?.of) return;
    if (prev) {
      prev.meta.retry ||= { attempt: 1, of: null, next: null };
      prev.meta.retry.next = next.key;
    }
    next.meta.retry = { attempt: (prev?.meta.retry?.attempt ?? 1) + 1, of: prev?.key ?? null, next: null };
    pendingRetry = pendingRetry.filter((p) => p.from !== prev?.key);
  }

  // Streams from the same page load, newest first.
  function candidates(item) {
    const out = [];
    for (const s of DS.streams.values()) if (s.datastar && (!item.inst || !s.inst || s.inst === item.inst)) out.push(s);
    return out.sort((a, b) => b.time - a.time);
  }
  const isTail = (s) => !s.meta.retry?.next;

  // Best guess when the page did not say which request the phase belongs to.
  function guess(item, entry) {
    const list = candidates(item);
    const t = entry.time;
    switch (entry.phase) {
      case 'started':
        return list.find((s) => s.time <= t + 50 && t - s.time < 500 && !has(s, 'started') && !s.meta.retry?.of) || null;
      case 'error':
        return (
          list.find((s) => (s.status ?? 0) >= 400 && !has(s, 'error') && (!entry.status || String(s.status) === String(entry.status))) ||
          null
        );
      case 'retrying':
      case 'retries-failed':
        return (
          list.find((s) => isTail(s) && s.closed && !has(s, 'retrying') && !has(s, 'retries-failed') && Math.abs(s.closed.time - t) < 2000) ||
          list.find((s) => isTail(s) && !has(s, 'retrying') && !has(s, 'retries-failed')) ||
          null
        );
      case 'finished': {
        const open = list.filter((s) => isTail(s) && !has(s, 'finished'));
        const closed = open.filter((s) => s.closed).sort((a, b) => Math.abs(a.closed.time - t) - Math.abs(b.closed.time - t));
        return (closed[0] && Math.abs(closed[0].closed.time - t) < 2000 ? closed[0] : null) || open[0] || null;
      }
      default:
        return list.find((s) => !s.closed) || list[0] || null;
    }
  }

  function onLifecycle(item) {
    const entry = normalize(item);
    if (item.key) {
      const s = DS.streams.get(item.key);
      if (s) attach(s, entry);
      else {
        const list = pendingByKey.get(item.key) || [];
        list.push(entry);
        pendingByKey.set(item.key, list);
      }
      return;
    }
    if (entry.phase === 'started') {
      // "started" is sent right before fetch, so the request usually comes right after.
      const s = guess(item, entry);
      if (s) attach(s, { ...entry, guessed: true });
      else pendingStarted.push({ entry: { ...entry, guessed: true }, inst: item.inst, time: entry.time });
      return;
    }
    const s = guess(item, entry);
    if (s) attach(s, { ...entry, guessed: true });
  }

  function onRequest(item, s) {
    // Lifecycle events that came before the request
    const early = pendingByKey.get(s.key);
    if (early) {
      pendingByKey.delete(s.key);
      early.forEach((e) => attach(s, e));
    }
    // Retry: reported by the page, otherwise after a "retrying" for the same path
    if (item.retryOf) {
      const prev = DS.streams.get(item.retryOf) || null;
      link(prev, s);
      // The previous attempt was removed from the log: use the page's counter (`attempt` = number of retries, 1 = the first).
      if (!prev) Object.assign(s.meta.retry, { of: item.retryOf, attempt: (Number(item.attempt) || 1) + 1 });
    } else if (s.datastar) {
      const path = pathOf(s.url);
      const idx = pendingRetry.findIndex((p) => (!p.inst || p.inst === s.inst) && p.method === s.method && p.path === path && s.time - p.time < RETRY_WINDOW && p.from !== s.key);
      if (idx !== -1) {
        const prev = DS.streams.get(pendingRetry[idx].from);
        pendingRetry.splice(idx, 1);
        if (prev && isTail(prev)) link(prev, s);
      }
    }
    // "started" without a key, waiting for a request
    if (s.datastar && !s.meta.retry?.of && !has(s, 'started')) {
      const idx = pendingStarted.findIndex((p) => (!p.inst || p.inst === s.inst) && s.time - p.time < STARTED_WINDOW && s.time >= p.time - 50);
      if (idx !== -1) attach(s, pendingStarted.splice(idx, 1)[0].entry);
    }
    // Clean up old waiting entries
    const now = s.time;
    pendingStarted = pendingStarted.filter((p) => now - p.time < STARTED_WINDOW);
    pendingRetry = pendingRetry.filter((p) => now - p.time < RETRY_WINDOW);
  }

  DS.hook('item', (item, s) => {
    if (item.type === 'lifecycle') {
      onLifecycle(item);
      DS.scheduleRender();
    } else if (item.type === 'request' && s) onRequest(item, s);
  });
  DS.hook('clear', () => {
    pendingByKey = new Map();
    pendingStarted = [];
    pendingRetry = [];
  });

  // ---------- queries (used by the timeline and cut.js) ----------
  // All attempts in the chain `s` is part of, in order.
  function chain(s) {
    if (!s?.meta?.retry) return s ? [s] : [];
    let first = s;
    const seen = new Set([s.key]);
    while (first.meta.retry?.of && DS.streams.get(first.meta.retry.of) && !seen.has(first.meta.retry.of)) {
      first = DS.streams.get(first.meta.retry.of);
      seen.add(first.key);
    }
    const out = [first];
    let cur = first;
    while (cur.meta.retry?.next && DS.streams.get(cur.meta.retry.next) && !out.includes(DS.streams.get(cur.meta.retry.next))) {
      cur = DS.streams.get(cur.meta.retry.next);
      out.push(cur);
    }
    return out;
  }

  const gaveUp = (s) => chain(s).some((x) => has(x, 'retries-failed'));
  const chainDone = (s) => chain(s).some((x) => has(x, 'finished') || has(x, 'retries-failed'));

  DS.lifecycle = {
    PHASES,
    entries, // (s) => [{time, phase, label, short, kind, title, detail, guessed}]
    // Entries to show in the timeline (without the event names, which are already shown as events).
    timelineEntries: (s) => entries(s).filter((x) => x.kind !== 'patch'),
    retry: (s) => s?.meta?.retry || null,
    chain,
    gaveUp,
    attemptLabel: (s) => (s?.meta?.retry ? `attempt ${s.meta.retry.attempt}` : null),
  };

  // ---------- UI ----------
  const fmtDur = (n) => DS.ms(Math.max(0, n)); // DS.ms formats the number already
  const stateOf = (x) => (!x.closed ? 'live' : DS.isErrorClose(x) || (x.status ?? 0) >= 400 ? 'error' : 'ok');
  const stateIcon = { live: '●', error: '✕', ok: '✓' };

  // Badge in the list: "↻ attempt 2", and "✕ gave up" on the attempt where Datastar gave up.
  DS.hook('streamBadge', (s) => {
    const r = s.meta.retry;
    const out = [];
    if (r) out.push(h('span', { class: 'lc-badge', title: r.of ? `Retry from Datastar (previous: ${r.of})` : 'First attempt; Datastar retried afterwards' }, `↻ attempt ${r.attempt}`));
    if (has(s, 'retries-failed')) out.push(h('span', { class: 'lc-badge err', title: PHASES['retries-failed'].title }, '✕ gave up'));
    return out.length ? h('span', { class: 'lc-badges' }, out) : null;
  });

  const goTo = (key) => {
    if (DS.streams.has(key)) DS.select(key);
    else DS.toast('The attempt is no longer in the log', 'error');
  };

  // Buttons to step between attempts at the top of the details.
  DS.hook('detailActions', (s) => {
    const r = s.meta.retry;
    if (!r) return null;
    const c = chain(s);
    const prev = r.of && DS.streams.get(r.of);
    const next = r.next && DS.streams.get(r.next);
    const total = chainDone(s) ? ` of ${c.length}` : '';
    return h(
      'span',
      { class: 'lc-nav', role: 'group', 'aria-label': 'Attempt' },
      DS.btn('‹', () => prev && goTo(prev.key), { class: 'lc-step', title: prev ? `Previous attempt (attempt ${r.attempt - 1})` : 'This is the first attempt' }),
      h('span', { class: 'lc-nav-label', title: 'Datastar retried after a break' }, `↻ attempt ${r.attempt}${total}`),
      DS.btn('›', () => next && goTo(next.key), { class: 'lc-step', title: next ? `Next attempt (attempt ${r.attempt + 1})` : 'No later attempts' }),
    );
  });

  function phaseChip(s, x) {
    const dt = x.time - s.time;
    const names = { el: 'element', args: 'arguments', status: 'status', attempt: 'retry no.' };
    const extra = x.detail
      ? Object.entries(x.detail).filter(([k, v]) => k !== 'type' && v != null).map(([k, v]) => `${names[k] || k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
      : [];
    return h(
      'span',
      { class: `lc-chip ${x.kind}`, title: [x.title, `${DS.clock(x.time)} (${dt < 0 ? '−' : '+'}${fmtDur(Math.abs(dt))})`, ...extra, x.guessed ? 'Linked to the request by time (the page did not say which one)' : null].filter(Boolean).join('\n') },
      h('b', {}, x.label),
      h('span', { class: 'lc-dt' }, `${dt < 0 ? '−' : '+'}${fmtDur(Math.abs(dt))}`),
      x.guessed ? h('span', { class: 'lc-guess', 'aria-label': 'assumed' }, '≈') : null,
    );
  }

  function datastarRow(s) {
    const list = entries(s);
    const r = s.meta.retry;
    if (!list.length && !r) return null;
    const parts = [];
    // The phases in order. The event names are merged into a count.
    const main = list.filter((x) => x.kind !== 'patch');
    const patches = list.length - main.length;
    if (main.length || patches) {
      parts.push(
        h('div', { class: 'lc-phases' },
          main.map((x, i) => [i ? h('span', { class: 'lc-arrow', 'aria-hidden': 'true' }, '→') : null, phaseChip(s, x)]),
          patches ? h('span', { class: 'lc-patches', title: 'Events Datastar processed (datastar-patch-*)' }, `${patches} processed`) : null),
      );
    }
    if (r) {
      const c = chain(s);
      const done = chainDone(s);
      parts.push(
        h('div', { class: 'lc-chain' },
          h('span', { class: 'lc-chain-label' }, `Attempt ${r.attempt}${done ? ` of ${c.length}` : ''}:`),
          c.map((x) => {
            const st = stateOf(x);
            const cur = x === s;
            return h('button', {
              class: `lc-try ${st}${cur ? ' current' : ''}`,
              type: 'button',
              'aria-current': cur ? 'true' : null,
              title: `Attempt ${x.meta.retry?.attempt ?? '?'} · ${DS.clock(x.time)} · ${x.closed ? x.closed.reason : 'open'}${cur ? ' (shown now)' : ''}`,
              onclick: (e) => {
                e.stopPropagation();
                if (!cur) goTo(x.key);
              },
            }, `${stateIcon[st]} ${x.meta.retry?.attempt ?? '?'}`);
          }),
          !r.next && has(s, 'retrying') && !done ? h('span', { class: 'lc-wait' }, 'waiting for a retry …') : null),
      );
    }
    if (gaveUp(s)) {
      const c = chain(s);
      parts.push(h('div', { class: 'lc-fail', role: 'alert' }, `✕ Datastar gave up after ${DS.plural(c.length, 'attempts', 'attempts')} (retryMaxCount is used up).`));
    }
    const trigger = list.find((x) => typeof x.detail?.el === 'string')?.detail.el;
    // SSE Trace's own helper elements (from "Resend") are shown by name, not as an internal tag name.
    const own = trigger && /^sse-trace-(resend|probe)\b/.test(trigger);
    if (own) parts.push(h('div', { class: 'lc-trigger', title: `Internal element: ${trigger}` }, 'triggered by "Resend" in SSE Trace'));
    else if (trigger) parts.push(h('div', { class: 'lc-trigger' }, 'triggered by ', h('code', {}, trigger)));
    const hint = r ? `↻ attempt ${r.attempt}` : `${DS.plural(main.length, 'phase', 'phases')}`;
    return DS.kv('Datastar', hint, h('div', { class: 'lc-row' }, parts));
  }

  try {
    DS.hook('responseRows', datastarRow);
  } catch {
    // Older core without responseRows: show the row in a small card of its own right after Response.
    DS.hook('cards', { order: 21, render: (s) => {
      const row = datastarRow(s);
      return row ? DS.card('lifecycle', 'Datastar', DS.lifecycle.attemptLabel(s) || `${entries(s).length} phases`, null, row) : null;
    } });
  }
})();
