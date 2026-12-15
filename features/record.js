// Feature 5: record, pause and a limit on the number of requests.
//
// - Recording off: new requests are ignored entirely. Streams already in the list (or in the pause queue)
//   still get their messages, so they do not end up half done. Navigation is not recorded while recording is off;
//   the list is kept, and a navigation row is inserted before the first new request when recording is turned on again.
// - Pause: the view is frozen. All messages (navigation too) are queued in order of arrival and applied
//   together on "Resume", so nothing is lost or duplicated.
// - Limit: keeps at most N requests (DS.trimTo). The choice is remembered.
(() => {
  const DS = window.DSPanel;
  const { h } = DS;

  const LIMIT_KEY = 'sse-trace-record-limit';
  const LIMITS = [50, 200, 1000, 0]; // 0 = unlimited
  const DEFAULT_LIMIT = 1000;

  let recording = true;
  let paused = false;
  let replaying = false; // true while the queue is being applied; everything passes through then
  let queue = []; // [{ item, live }]
  let queuedRequests = 0;
  let queuedEvents = 0;
  let ignoredCount = 0; // requests ignored since recording was turned off
  const ignoredKeys = new Set(); // streams that were ignored; the rest of their messages are dropped too
  let missedPage = null; // last navigation while recording was off
  let limit = Number(DS.store.get(LIMIT_KEY, DEFAULT_LIMIT));
  if (!LIMITS.includes(limit)) limit = DEFAULT_LIMIT;

  // ---------- message filter ----------
  DS.hook('beforeIngest', (item, { live }) => {
    if (replaying) return true;

    // The recording filter is evaluated when the message arrives, not when the queue is applied.
    if (item.key && ignoredKeys.has(item.key)) return false;
    if (!recording) {
      // Buffered messages (live=false) are history and always pass through.
      // Requests started with "Resend" are shown too; the user asked for them.
      if (item.type === 'request' && live && item.origin !== 'resend') {
        ignoredKeys.add(item.key);
        if (ignoredKeys.size > 5000) ignoredKeys.delete(ignoredKeys.values().next().value);
        ignoredCount++;
        updateUi();
        return false;
      }
      if (item.type === 'page' && live) {
        missedPage = item;
        updateUi();
        return false;
      }
    } else if (missedPage && item.type === 'request' && live) {
      // First new request after recording was turned on again: show the navigation we skipped first.
      if (paused) queue.push({ item: missedPage, live: true, keepList: true });
      else ingestKeepingList(missedPage);
      missedPage = null;
    }

    if (paused) {
      queue.push({ item, live });
      if (item.type === 'request') queuedRequests++;
      else if (item.type === 'event') queuedEvents++;
      scheduleUi();
      return false;
    }
    return true;
  });

  // Inserts the navigation row we skipped while recording was off, without clearing the list
  // (the user turned recording off precisely to keep it).
  function ingestKeepingList(page) {
    const preserve = DS.ui.preserve;
    const was = preserve.checked;
    preserve.checked = true;
    replaying = true;
    try {
      DS.ingest(page, { live: true });
    } finally {
      replaying = false;
      preserve.checked = was;
    }
  }

  // The limit is enforced after each new request.
  DS.hook('item', (item) => {
    if (item.type === 'request' && limit > 0 && DS.streams.size > limit) DS.trimTo(limit);
  });

  // "Clear" while paused also discards the queue: everything in it came before the click.
  // (Navigation applied from the queue clears too, but then replaying=true and the queue must stay.)
  DS.hook('clear', () => {
    if (replaying) return;
    if (queue.length) {
      queue = [];
      queuedRequests = 0;
      queuedEvents = 0;
      updateUi();
    }
  });

  // ---------- actions ----------
  function setRecording(on) {
    if (recording === on) return;
    recording = on;
    if (!on) ignoredCount = 0;
    // When turned on: the navigation row is inserted before the next request (see beforeIngest).
    // If paused, that happens when the queue is applied.
    updateUi();
  }

  function setPaused(on) {
    if (paused === on) return;
    paused = on;
    if (!on) flush();
    updateUi();
  }

  // Applies the queue in order. Synchronous, so no new messages can slip in along the way.
  function flush() {
    const items = queue;
    queue = [];
    queuedRequests = 0;
    queuedEvents = 0;
    for (const { item, live, keepList } of items) {
      if (keepList) {
        ingestKeepingList(item);
        continue;
      }
      replaying = true;
      try {
        DS.ingest(item, { live });
      } finally {
        replaying = false;
      }
    }
    DS.render();
  }

  function setLimit(n) {
    limit = n;
    DS.store.set(LIMIT_KEY, n);
    if (n > 0 && DS.streams.size > n) {
      const before = DS.streams.size;
      DS.trimTo(n);
      DS.render();
      DS.toast(`Removed ${DS.plural(before - DS.streams.size, 'older request', 'older requests')}`, 'info');
    }
    updateUi();
  }

  // ---------- toolbar ----------
  const recBtn = h('button', {
    class: 'btn rec-btn',
    type: 'button',
    onclick: () => setRecording(!recording),
  }, h('span', { class: 'rec-icon', 'aria-hidden': 'true' }));

  const pauseBtn = h('button', {
    class: 'btn rec-pause',
    type: 'button',
    onclick: () => setPaused(!paused),
  }, h('span', { class: 'rec-pause-icon', 'aria-hidden': 'true' }), h('span', { class: 'rec-pause-label' }));

  const limitSel = h('select', {
    class: 'rec-limit',
    title: 'How many requests to keep. The oldest are removed first.',
    'aria-label': 'Number of requests to keep',
    onchange: (e) => setLimit(Number(e.target.value)),
  }, LIMITS.map((n) => h('option', { value: String(n) }, n ? `Max ${n}` : 'Unlimited')));
  limitSel.value = String(limit);

  DS.addToolbar(h('span', { class: 'rec-tools', role: 'group', 'aria-label': 'Record' }, recBtn, pauseBtn, limitSel));

  // ---------- status strip below the toolbar ----------
  const stripe = h('div', { class: 'rec-stripe', role: 'region', 'aria-label': 'Recording status', hidden: true });
  DS.ui.toolbar.after(stripe);

  let uiPending = false;
  function scheduleUi() {
    if (uiPending) return;
    uiPending = true;
    requestAnimationFrame(() => {
      uiPending = false;
      updateUi();
    });
  }

  function updateUi() {
    recBtn.classList.toggle('on', recording);
    recBtn.setAttribute('aria-pressed', String(recording));
    const recTitle = recording
      ? 'Recording. Click to stop (new requests are ignored)'
      : 'Recording is off. Click to start again';
    recBtn.title = recTitle;
    recBtn.setAttribute('aria-label', recording ? 'Stop recording' : 'Start recording');

    pauseBtn.classList.toggle('on', paused);
    pauseBtn.setAttribute('aria-pressed', String(paused));
    pauseBtn.title = paused ? 'Resume: apply the queued messages' : 'Pause: freeze the view, new messages are queued';
    pauseBtn.querySelector('.rec-pause-label').textContent = paused ? (queue.length ? `${queue.length}` : 'Resume') : '';
    pauseBtn.setAttribute('aria-label', paused ? `Resume (${queue.length} queued)` : 'Pause the view');

    const parts = [];
    if (paused) {
      const what = [
        queuedEvents ? DS.plural(queuedEvents, 'event', 'events') : null,
        queuedRequests ? DS.plural(queuedRequests, 'new request', 'new requests') : null,
      ].filter(Boolean).join(', ');
      const reqs = what ? ` (${what})` : '';
      parts.push(h('span', { class: 'rec-seg rec-seg-pause' },
        h('span', { class: 'rec-seg-icon', 'aria-hidden': 'true' }, '❚❚'),
        h('b', {}, 'Paused'),
        h('span', { class: 'rec-count' }, ` – ${DS.plural(queue.length, 'message', 'messages')} queued${reqs}`),
        h('button', { class: 'rec-link', type: 'button', onclick: () => setPaused(false) }, 'Resume')));
    }
    if (!recording) {
      const extra = [
        ignoredCount ? `${DS.plural(ignoredCount, 'request', 'requests')} ignored` : 'new requests are ignored',
        missedPage ? 'the page was reloaded, the list is kept' : null,
      ].filter(Boolean).join(' · ');
      parts.push(h('span', { class: 'rec-seg rec-seg-off' },
        h('span', { class: 'rec-seg-icon rec-dot-off', 'aria-hidden': 'true' }),
        h('b', {}, 'Recording off'),
        h('span', { class: 'rec-count' }, ` – ${extra}`),
        h('button', { class: 'rec-link', type: 'button', onclick: () => setRecording(true) }, 'Start recording')));
    }
    stripe.hidden = !parts.length;
    stripe.classList.toggle('paused', paused);
    // Only replace the content when the text actually changes, so focus on "Resume" is not lost with every message.
    const sig = parts.map((p) => p.textContent).join('|');
    if (stripe.dataset.sig !== sig) {
      const hadFocus = stripe.contains(document.activeElement) ? document.activeElement.textContent : null;
      stripe.replaceChildren(...parts);
      stripe.dataset.sig = sig;
      if (hadFocus) [...stripe.querySelectorAll('button')].find((b) => b.textContent === hadFocus)?.focus();
    }
  }
  updateUi();

  // For use by resend.js and tests.
  DS.record = {
    get recording() { return recording; },
    get paused() { return paused; },
    get queued() { return queue.length; },
    get queuedEvents() { return queuedEvents; },
    get limit() { return limit; },
    setRecording, setPaused, setLimit,
  };
})();
