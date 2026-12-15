// Feature 9: "Resend" and "Edit and send".
//
// - In the Request heading: a split button "↻ Resend" (via Datastar, so the page is updated) with a menu
//   for "with the page's current signals", "as raw fetch" (inspect only, the DOM is not changed) and "Edit and send…".
// - The main button repeats the request as it was: via Datastar the signals in the page are first set back to
//   the values from the original request (Datastar always sends the page's signals). This is stated clearly in
//   the tooltip and menu, and the toast after sending says which signals were actually changed in the page.
// - Editing happens in a card of its own right below Request (order 15). The form is one persistent DOM tree that is moved
//   into each new render, so what you type survives the panel being redrawn (e.g. during a long stream).
// - Sending goes through DS.pageCall('resend', spec) (window.__sseTrace.resend in the page). The new request
//   is recognised by origin:'resend', marked "↻ resent" and selected automatically.
(() => {
  const DS = window.DSPanel;
  const { h } = DS;

  const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
  const QUERY_METHODS = ['GET', 'DELETE']; // Datastar puts the signals in ?datastar= for these, otherwise in a JSON body
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const sendKeyHint = isMac ? '⌘+Enter' : 'Ctrl+Enter';

  let pending = null; // { fromKey, mode, url, at, viaForm }
  let sending = false;

  // ---------- helpers ----------
  // The URL without the datastar parameter (the page adds that itself).
  function stripDatastar(u, base) {
    let url;
    try {
      url = new URL(u, base);
    } catch {
      return null;
    }
    const had = url.searchParams.has('datastar');
    url.searchParams.delete('datastar');
    return { href: url.href, had };
  }

  const modeLabel = (mode, current) => (mode === 'raw' ? 'raw fetch' : current ? 'via Datastar, the page\'s signals' : 'via Datastar');

  const MAIN_TITLE_DS = 'Repeat the request as it was, via Datastar.\nThe signals in the page are first set back to the values from the original request (anything changed since is overwritten). The page is updated.\nTo keep the page\'s current signals, choose that in the ▾ menu.';

  // Builds the spec for window.__sseTrace.resend.
  // Via Datastar: the signals are patched into the page, and Datastar builds the URL/body and headers itself.
  // Raw fetch: the page sends the URL, body and headers as they are, so the signals are encoded here the way Datastar would
  // (?datastar= for GET/DELETE, otherwise a JSON body). The original headers are included (Datastar-Request among them,
  // so the request shows up under "Datastar only").
  function buildSpec({ url, method, mode, signals, body, headers }) {
    const spec = { url, method, mode };
    if (mode === 'datastar') {
      if (signals) spec.signals = signals;
      return spec;
    }
    let hdrs = (headers || []).map(([k, v]) => [String(k), String(v)]);
    if (signals) {
      if (QUERY_METHODS.includes(method)) {
        const u = new URL(url);
        u.searchParams.set('datastar', JSON.stringify(signals));
        spec.url = u.href;
      } else {
        spec.body = JSON.stringify(signals);
        if (!hdrs.some(([k]) => k.toLowerCase() === 'content-type')) hdrs.push(['Content-Type', 'application/json']);
      }
    } else if (body != null && body !== '' && !QUERY_METHODS.includes(method)) {
      spec.body = body;
    }
    if (spec.body == null) hdrs = hdrs.filter(([k]) => k.toLowerCase() !== 'content-type');
    if (hdrs.length) spec.headers = hdrs;
    return spec;
  }

  // current: via Datastar without `signals` in the spec, so Datastar sends the page's current signals.
  function specFrom(s, mode, { current = false } = {}) {
    return buildSpec({
      url: stripDatastar(s.url)?.href ?? s.url,
      method: s.method,
      mode,
      signals: s.datastar && !(current && mode === 'datastar') ? DS.sentSignals(s) : null,
      body: !s.datastar && (s.bodyKind === 'text' || s.bodyKind === 'urlencoded') ? s.body : null,
      headers: s.headers,
    });
  }

  // Makes errors from pageCall understandable.
  function friendlyError(err) {
    const msg = String(err?.message || err || '');
    if (/not loaded in the page/i.test(msg)) return 'The SSE Trace script is not loaded in the page. Reload the page.';
    if (/is not a function/i.test(msg)) {
      return 'The page runs a version of the SSE Trace script without "Resend". Update the extension and reload the page.';
    }
    return `Could not resend: ${msg || 'unknown error'}`;
  }

  // The page's current signals: preferably from the page itself, otherwise the last known state from the signal model (DS.sig).
  async function currentSignals(inst) {
    try {
      const v = await DS.pageCall('signals');
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {
      /* older page without signals(): try the signal model */
    }
    const st = DS.sig?.stateOf?.(inst);
    return st && st.known ? st.state : null;
  }

  // Which signals in the page change when `patch` is merged in (same semantics as Datastar's mergePatch)?
  // Returns a short text, e.g. `query set to "shoes"`, '' if nothing changes, or null if it cannot be
  // determined.
  function changedText(current, patch) {
    if (!current || !patch || !DS.sig?.applyPatch) return null;
    let ops;
    try {
      ops = DS.sig.applyPatch(current, patch).ops.filter((o) => o.kind !== 'same');
    } catch {
      return null;
    }
    if (!ops.length) return '';
    const val = (v) => (DS.sig.shortValue ? DS.sig.shortValue(v, 32) : JSON.stringify(v));
    const one = (o) => (o.kind === 'removed' ? `${o.path} removed` : `${o.path} set to ${val(o.after)}`);
    const shown = ops.slice(0, 3).map(one);
    if (ops.length > 3) shown.push(`and ${ops.length - 3} more`);
    return shown.join(', ');
  }

  async function send(spec, { fromKey, viaForm = false } = {}) {
    if (sending) return false;
    sending = true;
    refreshForm();
    const current = spec.mode === 'datastar' && !spec.signals;
    let before = null;
    try {
      if (spec.mode === 'datastar' && spec.signals) before = await currentSignals(DS.streams.get(fromKey)?.inst);
    } catch {
      before = null; // the detail in the toast is optional
    }
    pending = { fromKey, mode: spec.mode, current, url: stripDatastar(spec.url)?.href ?? spec.url, at: Date.now(), viaForm };
    try {
      let res;
      try {
        res = await DS.pageCall('resend', spec);
      } catch (err) {
        pending = null;
        DS.toast(friendlyError(err), 'error');
        return false;
      }
      if (!res || res.ok === false) {
        pending = null;
        DS.toast(`Could not resend: ${res?.message || 'the page did not answer'}`, 'error');
        return false;
      }
      let text = res.message || (spec.mode === 'raw' ? 'Sent as raw fetch – the page is not changed' : 'Resent via Datastar');
      if (current) text += ' with the page\'s current signals';
      else if (spec.mode === 'datastar') {
        const changed = changedText(before, spec.signals);
        if (changed) text += `. In the page: ${changed}`;
        else if (changed === '') text += '. The signals in the page were already the same';
      }
      if (DS.record?.paused) text += '. The view is paused – press "Resume" to see it.';
      DS.toast(text, 'ok');
      if (edit && viaForm) edit.sent = true;
      return true;
    } finally {
      sending = false;
      refreshForm();
    }
  }

  // ---------- recognising new requests ----------
  DS.hook('item', (item, s, { live }) => {
    if (item.type !== 'request' || !s) return;
    const p = pending && item.time >= pending.at - 2000 && item.time <= pending.at + 30000 ? pending : null;
    // Fallback if the page does not mark the request: the same URL right after we sent.
    const looksLikeOurs = !item.origin && p && stripDatastar(item.url)?.href === p.url && item.time <= p.at + 5000;
    if (item.origin !== 'resend' && !looksLikeOurs) return;
    // Retries (retryOf) inherit from the attempt before.
    const prev = item.retryOf ? DS.streams.get(item.retryOf)?.meta.resend : null;
    if (prev) {
      s.meta.resend = { ...prev };
      return;
    }
    s.meta.resend = { mode: p?.mode || null, current: !!p?.current, from: p?.fromKey ?? null };
    if (p && live) {
      pending = null;
      if (edit && p.viaForm) edit.boundKey = s.key; // the form follows along to the new request
      setTimeout(() => {
        if (!DS.streams.has(s.key)) return;
        if (DS.ui.follow.checked) DS.render();
        else DS.select(s.key);
      }, 0);
    }
  });

  DS.hook('clear', () => {
    edit = null;
    closeMenu(false);
  });

  // ---------- badges ----------
  const badge = (s, long) => {
    const r = s.meta.resend;
    return h('span', {
      class: 'rs-badge',
      title: `Resent from SSE Trace (${modeLabel(r.mode, r.current)})`,
    }, long ? `↻ resent${r.mode ? ` · ${modeLabel(r.mode, r.current)}` : ''}` : '↻ resent');
  };

  DS.hook('streamBadge', (s) => (s.meta.resend ? badge(s, false) : null));
  DS.hook('detailActions', (s) => {
    if (!s.meta.resend) return null;
    const from = s.meta.resend.from;
    return [
      badge(s, true),
      from && DS.streams.has(from) ? DS.btn('Show original', () => DS.select(from), { title: 'Go to the request this one was resent from' }) : null,
    ];
  });

  // ---------- buttons in Request ----------
  DS.hook('requestActions', (s) => {
    const defaultMode = s.datastar ? 'datastar' : 'raw';
    const main = h('button', {
      class: 'btn small rs-main',
      type: 'button',
      disabled: sending || null,
      title: s.datastar
        ? MAIN_TITLE_DS
        : 'Send the same request again as raw fetch (not a Datastar request).',
      onclick: (e) => {
        e.stopPropagation();
        send(specFrom(s, defaultMode), { fromKey: s.key });
      },
    }, '↻ Resend');
    const caret = h('button', {
      class: 'btn small rs-caret',
      type: 'button',
      'data-rs-anchor': s.key,
      'aria-haspopup': 'menu',
      'aria-expanded': String(!!menu),
      'aria-label': 'More ways to resend',
      title: 'More ways to resend',
      onclick: (e) => {
        e.stopPropagation();
        menu ? closeMenu(true) : openMenu(s, e.detail === 0);
      },
      onkeydown: (e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          openMenu(s, true);
        }
      },
    }, '▾');
    const editBtn = DS.btn('Edit and send…', () => openEditor(s), { class: 'rs-edit-btn', title: 'Change method, URL and signals before sending' });
    return [h('span', { class: 'rs-split' }, main, caret), editBtn];
  });

  // ---------- menu (lives in body, so it survives new renders) ----------
  let menu = null; // { el, key }
  function openMenu(s, focusFirst) {
    closeMenu(false);
    const item = (label, hint, onclick, disabled) =>
      h('button', {
        class: 'rs-menu-item', type: 'button', role: 'menuitem', tabindex: '-1', disabled: disabled || null,
        onclick: () => {
          closeMenu(false);
          onclick();
        },
      }, h('span', { class: 'rs-menu-label' }, label), hint ? h('span', { class: 'rs-menu-hint' }, hint) : null);
    const el = h('div', { class: 'rs-menu', role: 'menu', 'aria-label': 'Resend' },
      item('Resend via Datastar', s.datastar ? 'The signals in the page are set back to the values from the original request' : 'Not a Datastar request', () => send(specFrom(s, 'datastar'), { fromKey: s.key }), !s.datastar),
      item('Resend via Datastar with the page\'s current signals', s.datastar ? 'The signals in the page are kept; same method and URL' : 'Not a Datastar request', () => send(specFrom(s, 'datastar', { current: true }), { fromKey: s.key }), !s.datastar),
      item('Resend as raw fetch', 'Inspect only – the page is not changed', () => send(specFrom(s, 'raw'), { fromKey: s.key })),
      h('div', { class: 'rs-menu-sep', role: 'separator' }),
      item('Edit and send…', 'Change method, URL and signals', () => openEditor(s)));
    el.addEventListener('keydown', (e) => {
      const items = [...el.querySelectorAll('.rs-menu-item:not([disabled])')];
      const i = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') items[(i + 1) % items.length]?.focus();
      else if (e.key === 'ArrowUp') items[(i - 1 + items.length) % items.length]?.focus();
      else if (e.key === 'Home') items[0]?.focus();
      else if (e.key === 'End') items[items.length - 1]?.focus();
      else if (e.key === 'Tab') closeMenu(false);
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    document.body.append(el);
    menu = { el, key: s.key };
    positionMenu();
    setExpanded(true);
    if (focusFirst) el.querySelector('.rs-menu-item:not([disabled])')?.focus();
  }

  function anchorEl() {
    return menu ? DS.ui.detail.querySelector(`[data-rs-anchor="${CSS.escape(menu.key)}"]`) : null;
  }
  function setExpanded(v) {
    anchorEl()?.setAttribute('aria-expanded', String(v));
  }

  function positionMenu() {
    if (!menu) return;
    const a = anchorEl();
    if (!a || DS.selected !== menu.key) return closeMenu(false);
    const r = a.getBoundingClientRect();
    const m = menu.el;
    const w = m.offsetWidth;
    const hgt = m.offsetHeight;
    const left = Math.max(4, Math.min(r.right - w, window.innerWidth - w - 4));
    // Below the button if there is room, otherwise above (low height when DevTools is docked at the bottom).
    const below = r.bottom + 2;
    const top = below + hgt <= window.innerHeight - 4 ? below : Math.max(4, r.top - hgt - 2);
    m.style.left = `${left}px`;
    m.style.top = `${top}px`;
  }

  function closeMenu(returnFocus) {
    if (!menu) return;
    const anchor = anchorEl();
    menu.el.remove();
    menu = null;
    anchor?.setAttribute('aria-expanded', 'false');
    if (returnFocus) anchor?.focus();
  }

  document.addEventListener('pointerdown', (e) => {
    if (menu && !menu.el.contains(e.target) && !e.target.closest?.('.rs-caret')) closeMenu(false);
  }, true);
  // Esc closes the menu wherever focus is in the panel (also on ▾ after a mouse click). Caught in the capture phase and
  // stopped, so DevTools does not also open/close the console drawer.
  document.addEventListener('keydown', (e) => {
    if (!menu || e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    const focusInside = menu.el.contains(document.activeElement) || document.activeElement === anchorEl();
    closeMenu(focusInside);
  }, true);
  window.addEventListener('resize', () => positionMenu());
  DS.ui.detail.addEventListener('scroll', () => positionMenu(), { passive: true });

  // ---------- edit form ----------
  let edit = null; // { boundKey, sourceKey, datastar, el, fields…, sent, focus }

  // Small JSON check that gives a position and clear error messages (JSON.parse's own messages vary between browsers).
  function jsonError(text) {
    let i = 0;
    const n = text.length;
    const fail = (msg, pos = i) => {
      throw { pos, msg };
    };
    const ws = () => {
      while (i < n && /\s/.test(text[i])) i++;
    };
    const describe = (c) => (c === undefined ? 'the end' : c === '\n' ? 'a line break' : `"${c}"`);
    function string() {
      const start = i;
      i++;
      for (;;) {
        if (i >= n) fail('The string is never closed – a closing quote (") is missing', start);
        const c = text[i];
        if (c === '"') {
          i++;
          return;
        }
        if (c === '\\') {
          const e = text[i + 1];
          if (e === 'u') {
            if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) fail('Invalid \\u escape: needs four hexadecimal digits');
            i += 6;
          } else if (e !== undefined && '"\\/bfnrt'.includes(e)) i += 2;
          else fail(`Invalid escape sequence "\\${e ?? ''}"`);
          continue;
        }
        if (c < ' ') fail(c === '\n' ? 'A line break inside a string must be written as \\n' : 'Control characters in a string must be escaped');
        i++;
      }
    }
    function value() {
      ws();
      const c = text[i];
      if (c === '{') return object();
      if (c === '[') return array();
      if (c === '"') return string();
      if (c === "'") fail('Use double quotes (") in JSON, not single quotes');
      if (c === '-' || (c >= '0' && c <= '9')) {
        const m = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
        m.lastIndex = i;
        const r = m.exec(text);
        if (!r) fail('Invalid number');
        i += r[0].length;
        return;
      }
      for (const lit of ['true', 'false', 'null']) {
        if (text.startsWith(lit, i)) {
          i += lit.length;
          return;
        }
      }
      if (c === undefined) fail('The JSON ends too early – a value is missing');
      if (/[A-Za-z_$]/.test(c)) fail('Unknown word – text must be in double quotes (only true, false and null are allowed without)');
      fail(`Unexpected character: ${describe(c)}`);
    }
    function object() {
      i++;
      ws();
      if (text[i] === '}') {
        i++;
        return;
      }
      for (;;) {
        ws();
        const c = text[i];
        if (c !== '"') {
          if (c === '}') fail('A comma after the last property is not allowed in JSON');
          if (c === "'") fail('Property names must be in double quotes ("), not single quotes');
          if (c === undefined) fail('The JSON ends too early – missing "}"');
          if (/[A-Za-z_$]/.test(c)) fail('Property names must be in double quotes, e.g. "query"');
          fail(`Expected a property name in double quotes, found ${describe(c)}`);
        }
        string();
        ws();
        if (text[i] !== ':') fail(`Expected ":" after the property name, found ${describe(text[i])}`);
        i++;
        value();
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return;
        }
        fail(text[i] === undefined ? 'The JSON ends too early – missing "}"' : `Expected "," or "}", found ${describe(text[i])}`);
      }
    }
    function array() {
      i++;
      ws();
      if (text[i] === ']') {
        i++;
        return;
      }
      for (;;) {
        ws();
        if (text[i] === ']') fail('A comma after the last element is not allowed in JSON');
        value();
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return;
        }
        fail(text[i] === undefined ? 'The JSON ends too early – missing "]"' : `Expected "," or "]", found ${describe(text[i])}`);
      }
    }
    try {
      ws();
      if (text[i] !== '{') {
        if (i >= n) return null; // empty is allowed (see hint)
        return { pos: i, msg: 'The signals must be a JSON object, e.g. {"query": "shoes"}' };
      }
      value();
      ws();
      if (i < n) fail(`Unexpected text after the end of the object: ${describe(text[i])}`);
      return null;
    } catch (e) {
      if (e && typeof e.pos === 'number') return e;
      return { pos: 0, msg: String(e) };
    }
  }

  function lineCol(text, pos) {
    const before = text.slice(0, pos).split('\n');
    return { line: before.length, col: before[before.length - 1].length + 1 };
  }

  function openEditor(s) {
    closeMenu(false);
    const sig = s.datastar ? DS.sentSignals(s) : null;
    const strip = stripDatastar(s.url);
    edit = {
      boundKey: s.key,
      sourceKey: s.key,
      datastar: !!s.datastar,
      base: s.url,
      original: {
        method: s.method,
        url: strip?.href ?? s.url,
        text: s.datastar ? (sig ? JSON.stringify(sig, null, 2) : '') : (s.bodyKind === 'text' || s.bodyKind === 'urlencoded' ? s.body ?? '' : ''),
        mode: s.datastar ? 'datastar' : 'raw',
      },
      headers: s.headers || [],
      sent: false,
      focus: { active: false, field: null, start: 0, end: 0 },
      textScroll: 0,
    };
    buildForm();
    DS.render();
    const card = DS.ui.detail.querySelector('.rs-edit');
    card?.scrollIntoView({ block: 'nearest' });
    const target = edit.datastar ? edit.f.text : edit.f.url;
    target.focus({ preventScroll: true });
    target.setSelectionRange(0, 0);
  }

  function closeEditor() {
    const key = edit?.boundKey;
    edit = null;
    DS.render();
    // Back to the button that opened the form.
    const b = DS.selected === key ? DS.ui.detail.querySelector('.rs-edit-btn') : null;
    b?.focus({ preventScroll: true });
  }

  function buildForm() {
    const o = edit.original;
    const methods = METHODS.includes(o.method) ? METHODS : [...METHODS, o.method];
    const f = {};
    f.method = h('select', { class: 'rs-input rs-method', id: 'rs-method', 'aria-label': 'Method' }, methods.map((m) => h('option', { value: m }, m)));
    f.method.value = o.method;
    f.url = h('input', { class: 'rs-input rs-url', id: 'rs-url', type: 'text', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'URL', 'aria-describedby': 'rs-url-hint' });
    f.url.value = o.url;
    f.urlHint = h('div', { class: 'rs-hint', id: 'rs-url-hint' });
    f.text = h('textarea', {
      class: 'rs-input rs-text', id: 'rs-text', spellcheck: 'false', autocomplete: 'off', wrap: 'off',
      rows: String(Math.min(10, Math.max(3, o.text.split('\n').length))),
      'aria-label': edit.datastar ? 'Signals as JSON' : 'Body', 'aria-describedby': 'rs-text-msg',
    });
    f.text.value = o.text;
    f.textMsg = h('div', { class: 'rs-msg', id: 'rs-text-msg', 'aria-live': 'polite' });
    const radio = (value, label, hint, disabled) => {
      const input = h('input', { type: 'radio', name: 'rs-mode', value, disabled: disabled || null });
      input.checked = o.mode === value;
      return h('label', { class: `rs-radio${disabled ? ' disabled' : ''}` }, input, h('span', {}, h('b', {}, label), h('small', {}, hint)));
    };
    f.modes = h('div', { class: 'rs-modes', role: 'radiogroup', 'aria-label': 'Mode' },
      radio('datastar', 'Via Datastar', edit.datastar ? 'the signals above are set in the page, and the page is updated' : 'only for Datastar requests', !edit.datastar),
      radio('raw', 'Raw fetch', 'inspect only, the page is not changed'));
    f.send = h('button', { class: 'btn rs-send', type: 'submit' }, 'Send');
    f.cancel = h('button', { class: 'btn rs-cancel', type: 'button', onclick: () => closeEditor() }, 'Abort');
    f.format = DS.btn('Format', () => formatJson(), { class: 'rs-format', title: 'Tidy up the indentation' });
    f.reset = DS.btn('Reset', () => resetForm(), { class: 'rs-reset', title: 'Back to the values from the selected request' });

    const el = h('form', { class: 'rs-form', novalidate: true, onsubmit: (e) => { e.preventDefault(); submit(); } },
      DS.kv('Method and URL', null, h('div', {}, h('div', { class: 'rs-urlrow' }, f.method, f.url), f.urlHint)),
      DS.kv(edit.datastar ? 'Signals' : 'Body', edit.datastar ? 'JSON' : 'raw text',
        h('div', { class: 'rs-textwrap' },
          h('div', { class: 'rs-texttools' }, edit.datastar ? f.format : null, f.reset),
          f.text, f.textMsg)),
      DS.kv('Mode', null, f.modes),
      h('div', { class: 'rs-actions' }, f.send, f.cancel, h('span', { class: 'rs-hint' }, `${sendKeyHint} sends`)));

    // Keep track of focus and selection, so they can be restored after the panel has been redrawn.
    const remember = (e) => {
      const t = e.target;
      if (!t.matches?.('input, textarea, select, button')) return;
      edit.focus.active = true;
      edit.focus.field = t;
      if (t.selectionStart != null) {
        edit.focus.start = t.selectionStart;
        edit.focus.end = t.selectionEnd;
      }
    };
    for (const ev of ['focusin', 'input', 'keyup', 'pointerup', 'select']) el.addEventListener(ev, remember);
    edit.remember = remember;
    el.addEventListener('focusout', (ev) => {
      // If the user moves focus to something else in the panel (e.g. the list), the form must not take it back.
      if (ev.relatedTarget && !el.contains(ev.relatedTarget) && edit) edit.focus.active = false;
      const e0 = edit;
      setTimeout(() => {
        if (e0 && edit === e0 && !e0.el.contains(document.activeElement)) e0.focus.active = false;
      }, 0);
    });
    f.text.addEventListener('scroll', () => (edit.textScroll = f.text.scrollTop), { passive: true });
    el.addEventListener('input', () => validate());
    el.addEventListener('change', () => validate());
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        submit();
      }
    });
    edit.el = el;
    edit.f = f;
    validate();
  }

  function currentMode() {
    return edit.el.querySelector('input[name="rs-mode"]:checked')?.value || 'raw';
  }

  // Reads and checks the form. Returns { spec } or { error }.
  function readForm() {
    const f = edit.f;
    const method = f.method.value;
    const mode = currentMode();
    const urlRaw = f.url.value.trim();
    const res = { method, mode, urlError: null, textError: null, urlHad: false };
    if (!urlRaw) res.urlError = 'URL is missing';
    else {
      const u = stripDatastar(urlRaw, edit.base);
      if (!u) res.urlError = 'Invalid URL';
      else {
        res.url = u.href;
        res.urlHad = u.had;
      }
    }
    const text = f.text.value;
    if (edit.datastar) {
      const err = jsonError(text);
      if (err) res.textError = err;
      else if (text.trim()) res.signals = JSON.parse(text);
    } else {
      res.body = text;
    }
    return res;
  }

  function validate() {
    if (!edit) return null;
    const f = edit.f;
    const r = readForm();
    const q = QUERY_METHODS.includes(r.method);

    // Hint below the URL: show where the signals end up.
    const parts = [];
    if (r.urlError) {
      parts.push(h('span', { class: 'rs-err-text' }, r.urlError));
    } else if (edit.datastar) {
      const empty = !r.textError && r.signals == null;
      const what = empty
        ? r.mode === 'datastar' ? 'The page\'s current signals' : 'No signals'
        : 'The signals below';
      if (empty && r.mode === 'raw') parts.push(h('span', {}, 'No signals are sent (the field is empty).'));
      else if (q) parts.push(h('span', {}, `${what} are added automatically as `), h('code', {}, '?datastar={…}'));
      else parts.push(h('span', {}, `${what} are sent automatically as a JSON body.`));
      if (r.urlHad) parts.push(h('span', { class: 'rs-warn-text' }, ' The datastar parameter in the URL is removed.'));
    } else {
      parts.push(h('span', {}, q ? 'No body is sent with ' + r.method + '.' : 'The text below is sent as the body.'));
    }
    f.urlHint.replaceChildren(...parts);
    f.url.setAttribute('aria-invalid', String(!!r.urlError));

    // Message below the text field.
    if (r.textError) {
      const text = f.text.value;
      const { line, col } = lineCol(text, r.textError.pos);
      const lineText = text.split('\n')[line - 1] ?? '';
      // Show an excerpt around the error with a marker below.
      const from = Math.max(0, col - 1 - 40);
      const snippet = lineText.slice(from, from + 80);
      const caretAt = col - 1 - from;
      f.textMsg.className = 'rs-msg error';
      f.textMsg.replaceChildren(
        h('div', { class: 'rs-msg-line' },
          h('b', {}, `Line ${line}, column ${col}: `), r.textError.msg, ' ',
          h('button', { class: 'rs-link', type: 'button', onclick: () => goTo(r.textError.pos) }, 'Go to the error')),
        h('pre', { class: 'rs-snippet', 'aria-hidden': 'true' }, `${snippet}\n${' '.repeat(Math.max(0, caretAt))}^`));
      f.text.setAttribute('aria-invalid', 'true');
    } else {
      f.text.setAttribute('aria-invalid', 'false');
      if (edit.datastar && r.signals) {
        const n = Object.keys(r.signals).length;
        f.textMsg.className = 'rs-msg ok';
        f.textMsg.replaceChildren(`Valid JSON · ${DS.plural(n, 'signal', 'signals')} at the top level`);
      } else if (edit.datastar) {
        f.textMsg.className = 'rs-msg';
        f.textMsg.replaceChildren(r.mode === 'datastar' ? 'Empty: no signals are changed before sending.' : 'Empty: no signals are sent.');
      } else {
        f.textMsg.className = 'rs-msg';
        f.textMsg.replaceChildren();
      }
    }
    const invalid = !!(r.urlError || r.textError);
    refreshForm(invalid);
    return r;
  }

  function refreshForm(invalid) {
    if (!edit?.f) return;
    const f = edit.f;
    if (invalid === undefined) invalid = f.send.dataset.invalid === 'true';
    f.send.dataset.invalid = String(invalid);
    f.send.disabled = invalid || sending;
    f.send.textContent = sending ? 'Sending…' : 'Send';
    f.send.title = invalid ? 'Fix the error first' : `Send (${sendKeyHint})`;
    f.cancel.textContent = edit.sent ? 'Close' : 'Abort';
  }

  function goTo(pos) {
    const t = edit.f.text;
    t.focus();
    t.setSelectionRange(pos, Math.min(pos + 1, t.value.length));
  }

  function formatJson() {
    const t = edit.f.text;
    if (!t.value.trim() || jsonError(t.value)) return validate();
    t.value = JSON.stringify(JSON.parse(t.value), null, 2);
    validate();
  }

  function resetForm() {
    const o = edit.original;
    edit.f.method.value = o.method;
    edit.f.url.value = o.url;
    edit.f.text.value = o.text;
    for (const r of edit.el.querySelectorAll('input[name="rs-mode"]')) r.checked = r.value === o.mode;
    validate();
  }

  function submit() {
    if (!edit || sending) return;
    const r = validate();
    if (r.urlError || r.textError) {
      DS.toast(r.textError ? `Invalid JSON: ${r.textError.msg}` : r.urlError, 'error');
      if (r.textError) goTo(r.textError.pos);
      else edit.f.url.focus();
      return;
    }
    const spec = buildSpec({
      url: r.url,
      method: r.method,
      mode: r.mode,
      signals: edit.datastar ? r.signals : null,
      body: edit.datastar ? null : r.body,
      headers: edit.headers,
    });
    send(spec, { fromKey: edit.boundKey, viaForm: true });
  }

  document.addEventListener('selectionchange', () => {
    const t = edit?.f?.text;
    if (t && document.activeElement === t) edit.remember({ target: t });
  });

  // The card: its own, not collapsible (it is temporary and should always be shown open while editing).
  DS.hook('cards', {
    order: 15,
    render(s) {
      if (!edit || edit.boundKey !== s.key) return null;
      const summary = edit.sent ? 'Sent – change it and send again, or close' : `Prefilled from ${s.method} ${DS.displayPath(s.url)}`;
      return h('div', { class: 'card rs-edit', 'data-section': 'resend-edit' },
        h('div', { class: 'card-head rs-edit-head' },
          h('h3', {}, 'Edit and send'),
          h('span', { class: 'card-summary rs-edit-summary' }, summary),
          h('span', { class: 'card-actions' },
            h('button', { class: 'btn small rs-close', type: 'button', 'aria-label': 'Close editor', title: 'Close', onclick: () => closeEditor() }, '✕'))),
        h('div', { class: 'card-body' }, edit.el));
    },
  });

  // After each render: restore focus/selection in the form and move the menu to the new button.
  DS.hook('afterRender', () => {
    if (menu) {
      positionMenu();
      setExpanded(!!menu);
    }
    if (!edit?.el?.isConnected) return;
    const t = edit.f.text;
    if (t.scrollTop !== edit.textScroll) t.scrollTop = edit.textScroll;
    const fs = edit.focus;
    // Only restore focus when the render itself lost it (focus fell to body), never when the user has moved it.
    const lost = !document.activeElement || document.activeElement === document.body;
    if (fs.active && lost && fs.field && edit.el.contains(fs.field) && document.activeElement !== fs.field) {
      fs.field.focus({ preventScroll: true });
      if (fs.field.setSelectionRange && fs.field.selectionStart != null) {
        try {
          fs.field.setSelectionRange(fs.start, fs.end);
        } catch {
          /* not all fields support selection */
        }
      }
      if (fs.field === t) t.scrollTop = edit.textScroll;
    }
  });

  // For tests and debugging.
  DS.resend = { send, specFrom, jsonError, openEditor: (key) => DS.streams.get(key) && openEditor(DS.streams.get(key)) };
})();
