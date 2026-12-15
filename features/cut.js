// Feature: cut. See ARCHITECTURE.md.
// "Cut the connection": buttons in the detail header for open requests, to see how Datastar reacts.
//   Abort                    window.__sseTrace.abort(key): the network request is aborted, but Datastar gets a clean
//                            end of the stream (as if the server closed), so it finishes without a retry
//                            (exception: retry: 'always'). See "Deviations" in ARCHITECTURE.md.
//   Simulate network error   window.__sseTrace.fail(key): the stream fails with a TypeError, and Datastar retries
//                            by its retry rules (retryInterval, retryScaler, retryMaxWait, retryMaxCount).
(() => {
  const DS = window.DSPanel;
  const { h } = DS;

  const ACTIONS = {
    abort: {
      label: 'Abort',
      icon: '■',
      title: 'Aborts the request in the page (the server sees the connection close).\nDatastar gets a clean end of the stream, as if the server had closed it, and finishes without a retry.\nException: with retry: \'always\' Datastar tries again, just like when the server closes.',
      ok: 'The request was aborted. Datastar got a clean end of the stream and will not retry (unless retry: \'always\').',
    },
    fail: {
      label: 'Simulate network error',
      icon: '⚡',
      title: 'Makes the stream fail as if the network dropped (TypeError).\nDatastar then retries by its retry rules: retryInterval (1 s), retryScaler (×2), retryMaxWait (30 s) and retryMaxCount (10).',
      ok: 'Network error simulated. Datastar should retry by its retry rules.',
    },
  };
  const FOLLOW_WINDOW = 35000; // how long we wait for a possible retry after a cut

  const busy = new Map(); // key → action waiting for an answer/close
  const followUps = new Map(); // key → {action, time, timer}

  // The stream belongs to an earlier page load if a navigation with another inst has arrived since.
  function staleReason(s) {
    let lastPage = null;
    for (const r of DS.rows) if (r.kind === 'page') lastPage = r;
    if (lastPage?.inst && s.inst && lastPage.inst !== s.inst && lastPage.time > s.time) return 'The request belongs to an earlier page load and cannot be cut from here.';
    return null;
  }

  function explain(err, action) {
    const msg = String(err?.message || err || '');
    if (/is not a function|not a function|undefined is not|Cannot read/i.test(msg)) {
      return `The page does not support "${ACTIONS[action].label.toLowerCase()}" yet (window.__sseTrace.${action} is missing). Reload the page after updating the extension.`;
    }
    if (/not loaded/i.test(msg)) return msg;
    return `Could not run in the page: ${msg || 'unknown error'}`;
  }

  async function run(s, action) {
    if (busy.has(s.key)) return;
    busy.set(s.key, action);
    DS.render();
    let result;
    try {
      result = await DS.pageCall(action, s.key);
    } catch (err) {
      busy.delete(s.key);
      DS.toast(explain(err, action), 'error');
      DS.scheduleRender();
      return;
    }
    if (result === true || result?.ok === true) {
      DS.toast(ACTIONS[action].ok, 'ok');
      const prev = followUps.get(s.key);
      if (prev) clearTimeout(prev.timer);
      followUps.set(s.key, { action, time: Date.now(), timer: setTimeout(() => followUps.delete(s.key), FOLLOW_WINDOW) });
      // The buttons stay disabled until the close arrives; release them after a while regardless.
      setTimeout(() => {
        if (busy.get(s.key) === action) {
          busy.delete(s.key);
          DS.scheduleRender();
        }
      }, 4000);
    } else {
      busy.delete(s.key);
      DS.toast(
        s.closed
          ? 'The request is already closed.'
          : 'The request was not found among the open ones in the page. It may just have closed, or the page was reloaded.',
        'error',
      );
    }
    DS.scheduleRender();
  }

  DS.hook('detailActions', (s) => {
    if (s.closed) return null;
    const stale = staleReason(s);
    const pending = busy.get(s.key);
    return h(
      'span',
      { class: 'cut-actions', role: 'group', 'aria-label': 'Cut the connection' },
      Object.entries(ACTIONS).map(([action, def]) =>
        h('button', {
          type: 'button',
          class: `btn small cut-btn cut-${action}${pending === action ? ' busy' : ''}`,
          title: stale || def.title,
          disabled: stale || pending ? true : null,
          'aria-busy': pending === action ? 'true' : null,
          onclick: (e) => {
            e.stopPropagation();
            run(s, action);
          },
        }, h('span', { class: 'cut-icon', 'aria-hidden': 'true' }, def.icon), pending === action ? `${def.label} …` : def.label),
      ),
    );
  });

  // Follow-up: confirm what Datastar actually did after the cut.
  DS.hook('item', (item, s, { live }) => {
    if (!live) return;
    if (item.type === 'closed' && busy.has(item.key)) {
      busy.delete(item.key);
      DS.scheduleRender();
    }
    if (item.type === 'request' && s) {
      const of = s.meta.retry?.of || item.retryOf;
      const f = of && followUps.get(of);
      if (f) {
        clearTimeout(f.timer);
        followUps.delete(of);
        const n = s.meta.retry?.attempt;
        if (f.action === 'fail') DS.toast(`↻ Datastar is retrying${n ? `: attempt ${n}` : ''}.`, 'info');
        else DS.toast(`Datastar retried after the abort${n ? ` (attempt ${n})` : ''}. This happens with retry: 'always', which also repeats after a clean end.`, 'info');
      }
    }
    if (item.type === 'lifecycle' && item.phase === 'retries-failed') {
      const key = item.key || [...followUps.keys()].at(-1);
      if (key && followUps.has(key)) DS.toast('✕ Datastar gave up after the maximum number of attempts.', 'error');
    }
  });
  DS.hook('clear', () => {
    busy.clear();
    followUps.forEach((f) => clearTimeout(f.timer));
    followUps.clear();
  });
})();
