// Feature: warnings. Warnings that catch real errors in Datastar responses. See ARCHITECTURE.md.
//
// The rules follow Datastar 1.0.5 the way the bundle actually behaves:
//  - Only events that start with "datastar" are dispatched; unknown types without a plugin of their own are silently ignored.
//  - patch-elements: mode ∈ outer (default), inner, replace, prepend, append, before, after, remove.
//    Without a selector only outer/replace are allowed (otherwise Datastar throws PatchElementsExpectedSelector), and the
//    target is then found by the id of each top-level element. namespace ∈ html, svg, mathml.
//  - patch-signals: signals is parsed with JSON.parse, and if that fails, as a JavaScript expression.
//  - Each data line is split at the first space ("field value"). Multiple lines with the same field are joined with "\n".
//  - Responses are only used with status 200. text/html → elements, application/json → signals, text/javascript → script,
//    everything else is read as SSE.
//
// Public API (for the timeline and others):
//   DS.warnings.forEvent(s, e)  → [{ level: 'error'|'warn', message, hint }]
//   DS.warnings.forStream(s)    → the same, for the request itself
//   DS.warnings.summary(s)      → { errors, warns, total, request, events } (events = number of events with warnings)
(() => {
  const DS = window.DSPanel;
  const { h } = DS;

  const MODES = ['outer', 'inner', 'replace', 'prepend', 'append', 'before', 'after', 'remove'];
  const NAMESPACES = ['html', 'svg', 'mathml'];
  const EVENT_TYPES = ['datastar-patch-elements', 'datastar-patch-signals'];
  const FIELDS = {
    'datastar-patch-elements': ['selector', 'mode', 'elements', 'namespace', 'useViewTransition', 'viewTransitionSelector'],
    'datastar-patch-signals': ['signals', 'onlyIfMissing'],
  };
  const MULTILINE = new Set(['elements', 'signals']);
  const OLD_FIELDS = {
    fragments: 'The field is called "elements" in Datastar 1.0.',
    mergeMode: 'The field is called "mode" in Datastar 1.0 (morph is now called outer).',
    settleDuration: 'settleDuration was removed in Datastar 1.0; use CSS transitions or useViewTransition.',
    paths: 'remove-signals no longer exists; send the signals as null in "signals" to remove them.',
    script: 'execute-script no longer exists; send the script as a <script> element.',
  };
  const OLD_MODES = {
    morph: 'outer',
    upsertattributes: null,
  };
  const OUTDATED = {
    'datastar-merge-fragments': {
      now: 'datastar-patch-elements',
      hint: 'Change to "event: datastar-patch-elements". The fields are now called elements (was fragments) and mode (was mergeMode; morph is now called outer). Update the Datastar SDK on the server to 1.0.',
    },
    'datastar-remove-fragments': {
      now: 'datastar-patch-elements with mode remove',
      hint: 'Send "event: datastar-patch-elements" with "data: selector …" and "data: mode remove". Update the Datastar SDK on the server to 1.0.',
    },
    'datastar-merge-signals': {
      now: 'datastar-patch-signals',
      hint: 'Change to "event: datastar-patch-signals"; the signals and onlyIfMissing fields are the same. Update the Datastar SDK on the server to 1.0.',
    },
    'datastar-remove-signals': {
      now: 'datastar-patch-signals with null values',
      hint: 'Remove signals by sending them as null, e.g. "data: signals {"name": null}". Update the Datastar SDK on the server to 1.0.',
    },
    'datastar-execute-script': {
      now: 'datastar-patch-elements with a <script> element',
      hint: 'Send the script as an element: "data: selector body", "data: mode append", "data: elements <script>…</script>". The 1.0 SDKs have an ExecuteScript helper that does this.',
    },
  };
  const OK_TYPES = ['text/event-stream', 'text/html', 'application/json', 'text/javascript'];
  const URL_LIMIT = 8000;

  const err = (message, hint) => ({ level: 'error', message, hint });
  const warn = (message, hint) => ({ level: 'warn', message, hint });
  const short = (t, n = 60) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
  const limit = () => DS.sizes?.LIMIT ?? 10 * 1024;
  const fmt = (n) => DS.formatBytes(n);

  // Simple Levenshtein for "did you mean …?"
  function distance(a, b) {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
    }
    return d[a.length][b.length];
  }
  function suggest(word, options, max = 3) {
    let best = null;
    let bestD = Infinity;
    for (const o of options) {
      const dd = distance(word.toLowerCase(), o.toLowerCase());
      if (dd < bestD) {
        bestD = dd;
        best = o;
      }
    }
    return bestD <= max ? best : null;
  }

  // Tries to turn a JavaScript object (e.g. {a: 1, 'b': 'x',}) into JSON without running code.
  // Returns true if it will probably work when Datastar evaluates it as JS, false if it is a syntax error
  // or refers to variables/functions (which would have failed or been unknown in the page).
  function relaxedParses(src) {
    let out = '';
    let i = 0;
    const n = src.length;
    while (i < n) {
      const c = src[i];
      if (c === '"' || c === "'") {
        let j = i + 1;
        let str = '';
        while (j < n && src[j] !== c) {
          if (src[j] === '\\' && j + 1 < n) {
            str += src[j] + src[j + 1];
            j += 2;
          } else {
            str += src[j] === '"' ? '\\"' : src[j];
            j++;
          }
        }
        if (j >= n) return false;
        out += `"${c === "'" ? str.replace(/\\'/g, "'") : str}"`;
        i = j + 1;
      } else if (/[A-Za-z_$]/.test(c)) {
        let j = i;
        while (j < n && /[\w$]/.test(src[j])) j++;
        const word = src.slice(i, j);
        let k = j;
        while (k < n && /\s/.test(src[k])) k++;
        if (src[k] === ':') out += JSON.stringify(word);
        else if (word === 'true' || word === 'false' || word === 'null') out += word;
        else return false;
        i = j;
      } else if (c === ',') {
        let k = i + 1;
        while (k < n && /\s/.test(src[k])) k++;
        if (src[k] !== '}' && src[k] !== ']') out += c;
        i++;
      } else {
        out += c;
        i++;
      }
    }
    try {
      JSON.parse(out);
      return true;
    } catch {
      return false;
    }
  }

  const fieldVal = (f, k) => (f[k] ? f[k].join('\n') : null);
  const isBoolText = (v) => /^(true|false)$/.test(v.trim());

  // ---------- rules per event ----------
  function fieldWarnings(e) {
    const out = [];
    const known = FIELDS[e.event];
    for (const line of e.data) {
      if (line !== '' && !line.includes(' ')) {
        out.push(warn(
          `The data line "${short(line, 40)}" is missing a space`,
          `Datastar reads each line as "field value" and splits at the first space. Without a space the field name is wrong (the last character is cut). Write e.g. "data: ${short(line, 24)} <value>".`,
        ));
      }
    }
    for (const [k, vals] of Object.entries(e.fields)) {
      // Fields that only come from lines without a space are already reported above.
      if (!e.data.some((l) => l.startsWith(`${k} `))) continue;
      if (!known.includes(k)) {
        const guess = suggest(k, known, 3);
        out.push(warn(
          `Unknown field "${k}" is ignored`,
          OLD_FIELDS[k] || (guess ? `Did you mean "${guess}"? Valid fields for ${e.event.replace(/^datastar-/, '')}: ${known.join(', ')}.` : `Valid fields for ${e.event.replace(/^datastar-/, '')}: ${known.join(', ')}.`),
        ));
      } else if (!MULTILINE.has(k) && vals.length > 1) {
        out.push(err(
          `The field "${k}" appears ${vals.length} times`,
          `Datastar joins the lines with a line break ("${short(vals.join('\\n'), 40)}"), and the value becomes invalid. Send the field only once.`,
        ));
      }
    }
    return out;
  }

  function elementsWarnings(e) {
    const out = [];
    const f = e.fields;
    const info = DS.inspectTargets ? DS.inspectTargets(e) : null;
    const modeRaw = fieldVal(f, 'mode');
    const mode = modeRaw == null ? 'outer' : modeRaw.trim();
    const selector = (fieldVal(f, 'selector') || '').trim();
    const ns = (fieldVal(f, 'namespace') || 'html').trim();
    const html = (f.elements || []).join('\n');
    let modeOk = true;
    // Fields that appear several times are already reported (the value becomes "a\nb"); do not report follow-on errors for them.
    const dup = (k) => (f[k]?.length ?? 0) > 1;
    if (dup('mode') || dup('namespace') || dup('selector')) modeOk = false;

    if (modeOk && !MODES.includes(mode)) {
      modeOk = false;
      const lower = mode.toLowerCase();
      const old = Object.prototype.hasOwnProperty.call(OLD_MODES, lower) ? OLD_MODES[lower] : undefined;
      let hint;
      if (MODES.includes(lower)) hint = `Mode is written in lower case: "${lower}".`;
      else if (old) hint = `"${mode}" is the name from before Datastar 1.0; use "${old}".`;
      else if (old === null) hint = `"${mode}" does not exist in Datastar 1.0. Use outer to replace (morph) the element.`;
      else {
        const guess = suggest(mode, MODES, 2);
        hint = `${guess ? `Did you mean "${guess}"? ` : ''}Valid values: outer (default), inner, replace, prepend, append, before, after, remove.`;
      }
      out.push(err(`Unknown mode "${short(mode, 30)}"`, `Datastar throws PatchElementsInvalidMode and the event is not applied. ${hint}`));
    }
    if (modeOk && !NAMESPACES.includes(ns)) {
      modeOk = false;
      out.push(err(`Unknown namespace "${short(ns, 30)}"`, 'Datastar throws PatchElementsInvalidNamespace. Valid values: html (default), svg, mathml.'));
    }

    let selectorOk = !dup('selector');
    if (selector && selectorOk) {
      try {
        document.createDocumentFragment().querySelector(selector);
      } catch (ex) {
        selectorOk = false;
        out.push(err(`Invalid CSS selector "${short(selector, 40)}"`, `The browser does not accept the selector, so Datastar finds no targets. ${ex.message}`));
      }
    }

    if (modeOk) {
      if (!selector && mode !== 'outer' && mode !== 'replace') {
        out.push(err(
          `mode ${mode} requires a selector`,
          `Without a selector Datastar can only use outer/replace (the target is found by id). Datastar throws PatchElementsExpectedSelector. Add e.g. "data: selector #list".`,
        ));
      } else if (!selector) {
        // outer/replace without a selector: every top-level element must have an id.
        if (!html.trim()) {
          out.push(err('Neither selector nor elements', 'The event does nothing. Send elements with ids that exist in the page, or selector and mode (e.g. mode remove).'));
        } else if (info) {
          for (const tag of info.noId) {
            out.push(err(
              `<${tag}> has no id, and there is no selector`,
              `Without a selector Datastar finds the target by the id of each top-level element, so <${tag}> is not inserted anywhere. Give the element an id that exists in the page (<${tag} id="…">), or send "selector" and "mode" (e.g. mode inner).`,
            ));
          }
          if (info.parsed.text) {
            out.push(warn('Top-level text without a selector is ignored', 'Without a selector only elements with an id are used. Wrap the text in an element with an id, or send a selector and mode inner.'));
          }
        }
      } else if (!html.trim() && ['prepend', 'append', 'before', 'after'].includes(mode)) {
        out.push(warn(`Empty elements with mode ${mode}`, 'There is nothing to insert, so the event does nothing. Check that the server actually rendered content.'));
      } else if (!html.trim() && (mode === 'outer' || mode === 'replace')) {
        out.push(warn(`Empty elements with mode ${mode}`, `The target ${selector} is replaced with nothing. Use "mode remove" if the element should be removed, or "mode inner" to empty it.`));
      }
    }

    const vt = fieldVal(f, 'useViewTransition');
    if (vt != null && !isBoolText(vt)) out.push(warn(`useViewTransition "${short(vt, 20)}" is read as false`, 'Datastar only turns on view transitions when the value is exactly "true".'));

    // Targets that did not exist in the page when the event arrived (checked immediately for live events).
    const missing = selectorOk && modeOk ? e.meta.warnFind?.missing || [] : [];
    for (const t of missing) {
      out.push(t.kind === 'id'
        ? err(
            `Could not find ${t.label} in the page`,
            `There was no element with id "${t.id}" when the event arrived, so Datastar skipped it (PatchElementsNoTargetsFound in the console). Check the spelling, that the element exists before the patch, or send a selector and mode (e.g. append to a container) for new elements.`,
          )
        : err(
            `Selector ${short(t.label, 40)} matched nothing`,
            `No elements matched when the event arrived, so Datastar did nothing (PatchElementsNoTargetsFound in the console). Check the selector against the page in the Elements panel.`,
          ));
    }
    return out;
  }

  function signalsWarnings(e) {
    const out = [];
    const f = e.fields;
    if (!f.signals) {
      out.push(err('Missing signals', 'Datastar throws PatchSignalsExpectedSignals. Send "data: signals {…}".'));
    } else {
      const src = f.signals.join('\n');
      const j = DS.tryJson(src);
      if (!j.ok) {
        if (src.trim() && relaxedParses(src)) {
          out.push(warn(
            'signals is not valid JSON',
            'Datastar then falls back to evaluating the text as JavaScript, which works for e.g. {a: 1}, but is slower and hides errors. Have the server send real JSON (keys and strings in double quotes).',
          ));
        } else {
          out.push(err(
            `Invalid JSON in signals: ${j.error.message}`,
            'Datastar throws an error, and the signals in this event are not applied. Build JSON with a serialiser on the server instead of putting strings together by hand.',
          ));
        }
      } else if (j.value === null || typeof j.value !== 'object' || Array.isArray(j.value)) {
        out.push(err(
          `signals must be a JSON object, not ${Array.isArray(j.value) ? 'a list' : j.value === null ? 'null' : typeof j.value}`,
          'Datastar merges signals into the signal tree (JSON Merge Patch), so the value must be an object, e.g. {"hits": 3}.',
        ));
      }
    }
    const oim = fieldVal(f, 'onlyIfMissing');
    if (oim != null && !isBoolText(oim)) out.push(warn(`onlyIfMissing "${short(oim, 20)}" is read as false`, 'Datastar only turns on onlyIfMissing when the value is exactly "true".'));
    return out;
  }

  function computeEvent(s, e) {
    const name = e.event;
    const isDsEvent = name.startsWith('datastar');
    if (!s.datastar && !isDsEvent) return [];
    if (OUTDATED[name]) {
      const o = OUTDATED[name];
      return [err(`Outdated event "${name.replace(/^datastar-/, '')}" (before Datastar 1.0)`, `Datastar 1.0 ignores it. The new one is called ${o.now}. ${o.hint}`)];
    }
    if (!EVENT_TYPES.includes(name)) {
      if (isDsEvent) {
        const guess = suggest(name, EVENT_TYPES, 4);
        return [err(
          `Unknown Datastar event "${short(name, 40)}"`,
          `Datastar 1.0 ignores it${guess ? `. Did you mean "${guess}"?` : ''} Valid types are datastar-patch-elements and datastar-patch-signals (unless you have registered a watcher plugin of your own).`,
        )];
      }
      return [warn(
        name === 'message' ? 'Event without an "event:" line is ignored' : `The event "${short(name, 40)}" is ignored by Datastar`,
        'Datastar only uses events that start with "datastar". Add e.g. "event: datastar-patch-elements" or "event: datastar-patch-signals" before the data lines.',
      )];
    }
    const out = fieldWarnings(e);
    out.push(...(name === 'datastar-patch-elements' ? elementsWarnings(e) : signalsWarnings(e)));
    return out;
  }

  const byLevel = (a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1);

  function forEvent(s, e) {
    const gen = e.meta.warnFind ? 1 : 0;
    if (!e.meta.warn || e.meta.warn.gen !== gen) e.meta.warn = { gen, list: computeEvent(s, e).sort(byLevel) };
    return e.meta.warn.list;
  }

  // ---------- rules per request ----------
  function forStream(s) {
    const out = [];
    const st = s.status;
    if (st != null && st >= 400) {
      out.push(err(
        `Response with status ${st}`,
        s.datastar
          ? 'Datastar does not use the content of error responses, so the page is not updated, and a datastar-fetch event of type error is sent. See Response for the server\'s message. With retry: \'error\' Datastar retries automatically.'
          : 'The server answered with an error. See Response for the message.',
      ));
    } else if (s.datastar && st != null && st > 200 && st < 300 && st !== 204) {
      out.push(warn(
        `Datastar only uses responses with status 200 (got ${st})`,
        `Datastar ignores the content of responses with other status codes, including 2xx such as ${st}, so no events are applied. Answer with 200, or 204 when there is no content.`,
      ));
    }
    if (s.datastar && st === 200) {
      const ct = (s.contentType || '').toLowerCase();
      if (!ct) {
        out.push(warn('The response has no Content-Type', 'Datastar then reads the response as SSE. Set Content-Type: text/event-stream (or text/html, application/json, text/javascript).'));
      } else if (!OK_TYPES.some((t) => ct.includes(t))) {
        out.push(warn(
          `Unexpected content type "${short(ct.split(';')[0], 40)}"`,
          'Datastar expects text/event-stream (SSE), text/html (elements), application/json (signals) or text/javascript (script). Other types are read as SSE and rarely do what you want. Check Content-Type on the server.',
        ));
      }
    }
    if (s.closed && DS.isErrorClose(s)) {
      const r = String(s.closed.reason);
      if (r === 'aborted from SSE Trace' || /AbortError/.test(r)) {
        // Deliberate abort (from the user, or Datastar aborting by itself, e.g. when an error response has been read
        // or a new request replaces the old one): no warning.
      } else if (r === 'simulated network error') {
        out.push(warn('Simulated network error (from SSE Trace)', 'Datastar behaves as with a real break and retries after retryInterval.'));
      } else if (/^failed:/.test(r)) {
        out.push(err(
          `The request ${short(r, 80)}`,
          'The browser never got a response (network, CORS or the server is down). See the Network panel and the server log. Datastar retries after retryInterval (default 1 s, doubling, max 10 attempts).',
        ));
      } else {
        out.push(err(
          `The stream was broken: ${short(r, 80)}`,
          'The connection closed before the server finished the response (network, a timeout in a proxy, or the server crashed mid-stream). Datastar retries after retryInterval (default 1 s, doubling, max 10 attempts). Check the server log and the timeouts in proxies.',
        ));
      }
    }
    const sent = DS.sizes?.sent(s);
    if (sent && sent.bytes > limit()) {
      const longUrl = sent.where === 'query' && s.url.length > URL_LIMIT;
      if (longUrl) {
        out.push(err(
          `Large signals in the URL: ${fmt(sent.bytes)} (the URL is ${fmt(s.url.length)})`,
          'Many servers and proxies reject URLs over about 8 kB (414 URI Too Long). Use @post instead of @get, make large signals local with _ before the name ($_name), or limit with filterSignals: {exclude: /…/}.',
        ));
      } else {
        out.push(warn(
          `Large signals sent: ${fmt(sent.bytes)}`,
          `All signals except local ones (_ before the name) are sent with every request. Make large values local ($_name), or limit with filterSignals: {include: /…/, exclude: /…/} in @${s.method.toLowerCase()}(). The warning limit is ${fmt(limit())}.`,
        ));
      }
    }
    return out.sort(byLevel);
  }

  // Summary per request, cached on the number of events and the findings generation.
  function summary(s) {
    const req = forStream(s);
    const m = s.meta;
    const gen = m.warnGen || 0;
    let agg = m.warnAgg;
    if (!agg || agg.gen !== gen || agg.n > s.events.length) agg = m.warnAgg = { gen, n: 0, errors: 0, warns: 0, events: 0 };
    for (let i = agg.n; i < s.events.length; i++) {
      const list = forEvent(s, s.events[i]);
      if (list.length) agg.events++;
      for (const w of list) w.level === 'error' ? agg.errors++ : agg.warns++;
    }
    agg.n = s.events.length;
    const reqErr = req.filter((w) => w.level === 'error').length;
    const errors = agg.errors + reqErr;
    const warns = agg.warns + req.length - reqErr;
    return { errors, warns, total: errors + warns, request: req, events: agg.events };
  }

  DS.warnings = { forEvent, forStream, summary };

  // ---------- checking targets in the page (live events only; buffered ones are marked with e.meta.warnSkipped) ----------
  // Modes where the target still exists after the patch, so the check is reliable whether or not Datastar has
  // applied the event before we ask: inner/prepend/append/before/after keep the target. outer/replace morph/replace
  // the target, so it is only checked when the new content itself matches (without a selector: the id). remove is never checked:
  // there the target is gone afterwards even when all went well.
  function checkable(e) {
    const info = DS.inspectTargets?.(e);
    if (!info || !info.targets.length) return [];
    const { mode, selector, parsed } = info;
    if (!MODES.includes(mode) || mode === 'remove') return [];
    if (!selector) return mode === 'outer' || mode === 'replace' ? info.targets.filter((t) => t.kind === 'id') : [];
    try {
      document.createDocumentFragment().querySelector(selector);
    } catch {
      return [];
    }
    if (['inner', 'prepend', 'append', 'before', 'after'].includes(mode)) return info.targets;
    // outer/replace with a selector
    const matchesNew = parsed.elements.some((el) => {
      try {
        return el.matches(selector);
      } catch {
        return false;
      }
    });
    return matchesNew ? info.targets : [];
  }

  let queue = [];
  let flushTimer = null;
  let apiMissing = false;
  function flushFinds() {
    flushTimer = null;
    const jobs = queue;
    queue = [];
    if (!jobs.length) return;
    const sels = jobs.flatMap((j) => j.targets.map((t) => t.selector));
    const expr = `(() => {
      const api = window.__sseTrace;
      if (!api || typeof api.find !== 'function') return null;
      return ${JSON.stringify(sels)}.map((sel) => { try { return api.find(sel); } catch (err) { return { found: 0, error: String(err) }; } });
    })()`;
    DS.pageEval(expr)
      .then((res) => {
        if (!Array.isArray(res)) {
          apiMissing = true; // older page without the API: stay quiet
          return;
        }
        apiMissing = false;
        let i = 0;
        for (const job of jobs) {
          const missing = [];
          for (const t of job.targets) {
            const r = res[i++];
            if (r && !r.error && !r.found) missing.push(t);
          }
          job.e.meta.warnFind = { missing, checked: job.targets.length, time: Date.now() };
          if (missing.length) job.s.meta.warnGen = (job.s.meta.warnGen || 0) + 1;
        }
        DS.scheduleRender();
      })
      .catch(() => {
        /* the page cannot be reached (navigation, closed tab): no warning */
      });
  }

  DS.hook('item', (item, s, opts) => {
    if (!s || item.type !== 'event') return;
    const e = s.events[s.events.length - 1];
    if (!e || e.event !== 'datastar-patch-elements') return;
    const targets = checkable(e);
    if (!targets.length) return;
    if (!opts?.live) {
      // The event arrived before the panel was opened (buffered). The page may have changed since, so a check now would give
      // false hits. We mark it instead, so the user can see that the check was skipped (does not count as a warning).
      e.meta.warnSkipped = true;
      return;
    }
    queue.push({ s, e, targets });
    if (!flushTimer) flushTimer = setTimeout(flushFinds, 0);
  });
  DS.hook('clear', () => {
    queue = [];
  });

  // ---------- display ----------
  const ICON = { error: '✖', warn: '⚠' };
  const topLevel = (list) => (list.some((w) => w.level === 'error') ? 'error' : 'warn');
  const countText = (errors, warns) =>
    [errors ? DS.plural(errors, 'error', 'errors') : null, warns ? DS.plural(warns, 'warning', 'warnings') : null].filter(Boolean).join(' and ');

  function badge(level, n, title) {
    return h('span', { class: `warn-badge ${level}`, title, 'aria-label': title }, h('span', { 'aria-hidden': 'true' }, '⚠'), String(n));
  }

  function item(w) {
    return h('div', { class: `warn-item ${w.level}`, role: 'note' },
      h('span', { class: 'warn-icon', 'aria-hidden': 'true' }, ICON[w.level]),
      h('div', { class: 'warn-text' },
        h('div', { class: 'warn-msg' }, w.message),
        w.hint ? h('div', { class: 'warn-hint' }, w.hint) : null));
  }

  DS.hook('eventBadge', (s, e) => {
    const list = forEvent(s, e);
    if (!list.length) return null;
    return badge(topLevel(list), list.length, list.map((w) => `${ICON[w.level]} ${w.message}`).join('\n'));
  });

  // Discreet note (not a warning) when the target check was skipped for a buffered event.
  const SKIP_MSG = 'Target check not run: the event arrived before the panel was opened';
  const SKIP_HINT = 'SSE Trace checks whether the targets exist in the page as the event arrives. For events from before the panel was opened this cannot be done afterwards (the page has changed since, so it would give false hits). Resend the request with the panel open to get the check.';
  const skipped = (e) => !!e.meta.warnSkipped && !e.meta.warnFind;
  function skipNote(text, hint, showHint = false) {
    return h('div', { class: 'warn-skip', role: 'note', title: showHint ? null : hint },
      h('span', { class: 'warn-skip-icon', 'aria-hidden': 'true' }, 'ⓘ'),
      h('span', { class: 'warn-skip-text' }, text, showHint ? h('span', { class: 'warn-skip-hint' }, ` ${hint}`) : null));
  }

  DS.hook('eventBody', (s, e) => {
    const list = forEvent(s, e);
    const note = skipped(e) ? skipNote(SKIP_MSG, SKIP_HINT) : null;
    if (!list.length) return note;
    return h('div', { class: 'warn-list' }, list.map(item), note);
  });

  DS.hook('streamBadge', (s) => {
    const sum = summary(s);
    if (!sum.total) return null;
    const where = [sum.request.length ? 'on the request' : null, sum.events ? `in ${DS.plural(sum.events, 'event', 'events')}` : null].filter(Boolean).join(' and ');
    return badge(sum.errors ? 'error' : 'warn', sum.total, `${countText(sum.errors, sum.warns)} ${where}`);
  });

  // A card of its own at the top: everything that is wrong with the request, with links to the events.
  const MAX_EVENT_ROWS = 100;
  DS.hook('cards', {
    order: 5,
    render(s) {
      const sum = summary(s);
      let nSkipped = 0;
      for (const e of s.events) if (skipped(e)) nSkipped++;
      if (!sum.total && !nSkipped) return null;
      const skipEl = nSkipped
        ? skipNote(
            nSkipped === s.events.length && nSkipped === 1
              ? SKIP_MSG
              : `Target check not run for ${DS.plural(nSkipped, 'event', 'events')}: ${nSkipped === 1 ? 'it' : 'they'} arrived before the panel was opened`,
            SKIP_HINT, true)
        : null;
      if (!sum.total) {
        // No warnings, but the check was skipped: show it neutrally, so "no warnings" is not taken at face value.
        return DS.card(
          'warnings',
          h('span', { class: 'warn-title none' }, 'Warnings'),
          'none found · target check not run',
          null,
          h('div', { class: 'warn-card' }, skipEl),
        );
      }
      const evRows = [];
      let more = 0;
      s.events.forEach((e, idx) => {
        const list = forEvent(s, e);
        if (!list.length) return;
        if (evRows.length >= MAX_EVENT_ROWS) {
          more++;
          return;
        }
        const lvl = topLevel(list);
        evRows.push(h('button', {
          class: `warn-ev ${lvl}`,
          type: 'button',
          title: `${list.map((w) => `${ICON[w.level]} ${w.message}`).join('\n')}\n\nClick to open the event`,
          onclick: (ev) => {
            ev.stopPropagation();
            DS.revealEvent(s.key, idx);
          },
        },
        h('span', { class: 'warn-icon', 'aria-hidden': 'true' }, ICON[lvl]),
        h('span', { class: `warn-type ${DS.typeClass(e.event)}` }, e.event.replace(/^datastar-/, '')),
        h('span', { class: 'warn-ev-msg' }, list[0].message, list.length > 1 ? h('span', { class: 'warn-more' }, ` +${list.length - 1}`) : null),
        h('span', { class: 'warn-dt' }, `+${DS.ms(e.time - s.time)}`)));
      });
      return DS.card(
        'warnings',
        h('span', { class: `warn-title ${sum.errors ? 'error' : 'warn'}` }, h('span', { class: 'warn-title-icon', 'aria-hidden': 'true' }, '⚠'), ` Warnings (${sum.total})`),
        countText(sum.errors, sum.warns),
        null,
        h('div', { class: 'warn-card' },
          sum.request.length ? h('div', { class: 'warn-list' }, sum.request.map(item)) : null,
          evRows.length ? h('div', { class: 'warn-evs' },
            h('div', { class: 'warn-evs-head' }, `In ${DS.plural(sum.events, 'event', 'events')}`),
            evRows,
            more ? h('div', { class: 'warn-evs-more' }, `… and ${DS.plural(more, 'event', 'events')} more`) : null) : null,
          skipEl),
      );
    },
  });

  // ---------- filter in the toolbar ----------
  const KEY = 'sse-trace-warn-only';
  const input = h('input', { type: 'checkbox', id: 'warnOnly' });
  input.checked = !!DS.store.get(KEY, false);
  const count = h('span', { class: 'warn-filter-count' });
  const label = h('label', { class: 'check warn-filter', title: 'Show only requests with errors or warnings' }, input, ' Warnings only', count);
  input.addEventListener('change', () => {
    DS.store.set(KEY, input.checked);
    DS.render();
  });
  DS.addToolbar(label);
  DS.hook('streamFilter', (s) => !input.checked || summary(s).total > 0);
  DS.hook('afterRender', () => {
    let n = 0;
    for (const s of DS.streams.values()) if ((!DS.ui.onlyDs.checked || s.datastar) && summary(s).total) n++;
    const text = n ? ` (${n})` : '';
    if (count.textContent !== text) count.textContent = text;
    label.classList.toggle('has', n > 0);
  });
})();
