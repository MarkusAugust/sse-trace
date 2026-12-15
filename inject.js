// Runs in the page's own JS world (world: MAIN) before the page's scripts.
// Wraps window.fetch, mirrors SSE streams and Datastar responses to the panel,
// and exposes window.__sseTrace (see "Page API" in ARCHITECTURE.md).
(() => {
  if (window.__sseTraceInstalled) return;
  window.__sseTraceInstalled = true;

  const SRC = 'sse-trace';
  const CTL = 'sse-trace-ctl'; // control messages from the extension (bridge.js) to the page
  const INST = Math.random().toString(36).slice(2, 8);
  const BODY_LIMIT = 200_000;
  const origFetch = window.fetch;
  let seq = 0;

  const post = (msg) => {
    try {
      window.postMessage({ source: SRC, inst: INST, ...msg }, '*');
    } catch {
      /* messages that cannot be cloned are dropped */
    }
  };

  const headerEntries = (h) => {
    if (!h) return [];
    if (h instanceof Headers) return [...h.entries()];
    if (Array.isArray(h)) return h;
    return Object.entries(h);
  };

  const isDatastarRequest = (input, init) => {
    const h = init?.headers ?? (input instanceof Request ? input.headers : null);
    return headerEntries(h).some(([k]) => String(k).toLowerCase() === 'datastar-request');
  };

  const describeBody = (body) => {
    if (body == null) return null;
    if (typeof body === 'string') return body.slice(0, BODY_LIMIT);
    if (body instanceof URLSearchParams) return body.toString();
    if (body instanceof FormData) {
      return [...body.entries()]
        .map(([k, v]) => `${k}=${typeof v === 'string' ? v : `[file: ${v.name}, ${v.size} B]`}`)
        .join('\n');
    }
    return `[${Object.prototype.toString.call(body).slice(8, -1)}]`;
  };

  // Blocks made up only of comments (e.g. ": keepalive") are not events.
  const hasFields = (raw) => raw.split('\n').some((l) => l.trim() !== '' && !l.startsWith(':'));

  const bodyKind = (body) => {
    if (body == null) return null;
    if (typeof body === 'string') return 'text';
    if (body instanceof URLSearchParams) return 'urlencoded';
    if (body instanceof FormData) return 'formdata';
    return 'other';
  };

  // Pure JSON copy (no cycles, functions or DOM nodes). null if that is not possible.
  const toJson = (v) => {
    try {
      const s = JSON.stringify(v);
      return s === undefined ? null : JSON.parse(s);
    } catch {
      return null;
    }
  };
  const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

  // Describes an element as tag#id.class (for JSON messages).
  const describeEl = (el) => {
    if (!el || typeof el !== 'object' || !el.tagName) return null;
    let s = el.tagName.toLowerCase();
    if (el.id) s += `#${el.id}`;
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3) : [];
    for (const c of cls) s += `.${c}`;
    return s;
  };

  // The path without the datastar parameter; used to recognise retries of the same request.
  const requestPath = (url) => {
    try {
      const u = new URL(url);
      u.searchParams.delete('datastar');
      u.hash = '';
      return u.href;
    } catch {
      return String(url);
    }
  };

  // ---------- correlation between Datastar events and requests ----------
  // Datastar sends "started" right before it calls fetch (synchronously), and "retrying" before a retry
  // (which begins with setTimeout). We use this to link element -> key and retry -> previous key.
  const elKey = new WeakMap(); // element -> the key of the last request from that element
  const reqInfo = new Map(); // key -> {method, path, origin, attempt} (bounded size)
  let pendingStart = null; // {el, key} between "started" and fetch
  let pendingRetries = []; // [{el, prevKey, method, path, origin, attempt, time}]
  let nextOrigin = null; // set synchronously around calls from resend()
  let patchCtx = null; // {key} while Datastar applies an SSE event (for the signal source)
  let patchSource = null; // 'resend' while resend() patches signals
  const resendEls = new WeakSet(); // temporary elements used by resend()

  const rememberReq = (key, info) => {
    reqInfo.set(key, info);
    if (reqInfo.size > 500) reqInfo.delete(reqInfo.keys().next().value);
  };

  const takeRetry = (method, path) => {
    const now = Date.now();
    pendingRetries = pendingRetries.filter((r) => now - r.time < 5 * 60_000);
    for (let i = pendingRetries.length - 1; i >= 0; i--) {
      const r = pendingRetries[i];
      if (r.method === method && r.path === path) {
        pendingRetries.splice(i, 1);
        return r;
      }
    }
    return null;
  };

  // ---------- open requests that can be cut ----------
  // key -> {key, ac, state:'pending'|'streaming', mode:null|'abort'|'fail', cut(mode)}
  const live = new Map();
  const REASON = { abort: 'aborted from SSE Trace', fail: 'simulated network error' };

  // Combines the page's signal with our own (AbortSignal.any exists from Chrome 116).
  function combineSignals(pageSignal, own) {
    if (!pageSignal) return { signal: own, cleanup: () => {} };
    if (typeof AbortSignal.any === 'function') return { signal: AbortSignal.any([pageSignal, own]), cleanup: () => {} };
    const c = new AbortController();
    const onPage = () => c.abort(pageSignal.reason);
    const onOwn = () => c.abort(own.reason);
    if (pageSignal.aborted) c.abort(pageSignal.reason);
    else pageSignal.addEventListener('abort', onPage, { once: true });
    own.addEventListener('abort', onOwn, { once: true });
    return {
      signal: c.signal,
      cleanup: () => {
        pageSignal.removeEventListener('abort', onPage);
        own.removeEventListener('abort', onOwn);
      },
    };
  }

  // Mirrors SSE bytes to the panel as `event` messages.
  function sseMirror(key) {
    const dec = new TextDecoder();
    let buf = '';
    let ended = false;
    const flush = (final) => {
      buf = buf.replace(/\r\n|\r(?!$)/g, '\n');
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (hasFields(raw)) post({ type: 'event', key, time: Date.now(), raw });
      }
      if (final && hasFields(buf)) {
        post({ type: 'event', key, time: Date.now(), raw: buf });
        buf = '';
      }
    };
    return {
      push(chunk) {
        if (ended) return;
        buf += dec.decode(chunk, { stream: true });
        flush(false);
      },
      end(reason) {
        if (ended) return;
        ended = true;
        buf += dec.decode();
        flush(true);
        post({ type: 'closed', key, time: Date.now(), reason });
      },
    };
  }

  // Creates a Response with a proxy stream we control (for SSE responses). One reader on the original; each chunk goes both to
  // the proxy (which the page/Datastar reads) and to the mirror. Status, headers, url, redirected and type are kept.
  function wrapBody(entry, res, mirror) {
    const reader = res.body.getReader();
    let ctrl;
    let done = false;
    const finish = () => {
      done = true;
      live.delete(entry.key);
      entry.cleanup();
    };
    const proxy = new ReadableStream({
      start(c) {
        ctrl = c;
      },
      cancel(reason) {
        // The page stopped reading (reader.cancel()).
        if (done) return;
        finish();
        mirror.end('closed by the client');
        reader.cancel(reason).catch(() => {});
      },
    });
    entry.state = 'streaming';
    entry.cut = (mode) => {
      if (done) return false;
      entry.mode = mode;
      finish();
      mirror.end(REASON[mode]);
      try {
        // abort: a clean end of the stream. Datastar 1.0.5 treats an AbortError that does not come from its own
        // signal as an error and retries; a clean end gives "finished" without a retry (like a deliberate abort).
        if (mode === 'abort') ctrl.close();
        else ctrl.error(new TypeError('network error'));
      } catch {
        /* already closed */
      }
      reader.cancel().catch(() => {});
      try {
        entry.ac?.abort();
      } catch {
        /* ignore */
      }
      return true;
    };
    (async () => {
      try {
        for (;;) {
          const { value, done: d } = await reader.read();
          if (done) return;
          if (d) break;
          mirror.push(value);
          ctrl.enqueue(value);
        }
        if (done) return;
        finish();
        mirror.end('completed');
        ctrl.close();
      } catch (err) {
        if (done) return;
        if (entry.mode) {
          // Cut while the response was on its way (race between abort/fail and the response).
          entry.cut(entry.mode);
          return;
        }
        finish();
        mirror.end(err?.name === 'AbortError' ? 'closed by the client' : String(err));
        try {
          ctrl.error(err);
        } catch {
          /* ignore */
        }
      }
    })();
    const out = withProps(new Response(proxy, { status: res.status, statusText: res.statusText, headers: res.headers }), res);
    if (entry.mode) entry.cut(entry.mode);
    return out;
  }

  // url, redirected and type cannot be set in the Response constructor; copy them from the original.
  function withProps(out, res) {
    for (const p of ['url', 'redirected', 'type']) {
      try {
        Object.defineProperty(out, p, { value: res[p], configurable: true, enumerable: true });
      } catch {
        /* ignore */
      }
    }
    return out;
  }

  window.fetch = async function (input, init) {
    const isDs = isDatastarRequest(input, init);
    const key = `${INST}:${++seq}`;
    const url = new URL(input instanceof Request ? input.url : String(input), location.href).href;
    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const path = requestPath(url);

    // Correlation (synchronous, before the first await).
    let origin = nextOrigin;
    nextOrigin = null;
    let retryOf = null;
    let attempt = 0;
    if (isDs) {
      let linkEl = null;
      if (pendingStart) {
        linkEl = pendingStart.el;
        pendingStart.key = key;
        pendingStart = null;
      } else {
        const r = takeRetry(method, path);
        if (r) {
          linkEl = r.el;
          retryOf = r.prevKey;
          attempt = r.attempt;
          origin = origin || r.origin;
        }
      }
      if (linkEl) elKey.set(linkEl, key);
    }
    rememberReq(key, { method, path, origin, attempt });

    const meta = {
      key,
      url,
      method,
      datastar: isDs,
      headers: headerEntries(init?.headers ?? (input instanceof Request ? input.headers : null)).map(([k, v]) => [String(k), String(v)]),
      body: describeBody(init?.body),
      bodyKind: bodyKind(init?.body),
      time: Date.now(),
    };
    if (origin) meta.origin = origin;
    if (retryOf) {
      meta.retryOf = retryOf;
      meta.attempt = attempt;
    }
    let announced = false;
    const announce = () => {
      if (!announced) post({ type: 'request', ...meta });
      announced = true;
    };

    // Requests shown before the response (Datastar and resend) can be cut before the response arrives too.
    const early = isDs || !!origin;
    let entry = null;
    let args = arguments;
    if (early) {
      announce();
      const ac = new AbortController();
      const pageSignal = init?.signal ?? (input instanceof Request ? input.signal : null);
      const { signal, cleanup } = combineSignals(pageSignal, ac.signal);
      entry = {
        key,
        ac,
        state: 'pending',
        mode: null,
        cleanup,
        cut(mode) {
          if (entry.mode) return false;
          entry.mode = mode;
          ac.abort();
          return true;
        },
      };
      live.set(key, entry);
      args = [input, { ...(init || {}), signal }];
    }

    let res;
    try {
      res = await origFetch.apply(this, args);
    } catch (err) {
      if (entry) {
        live.delete(key);
        entry.cleanup();
        if (entry.mode) {
          post({ type: 'closed', key, time: Date.now(), reason: REASON[entry.mode] });
          if (entry.mode === 'fail') throw new TypeError('Failed to fetch');
          // Datastar finishes without a retry on 204.
          if (isDs) return new Response(null, { status: 204 });
          throw err;
        }
        post({ type: 'closed', key, time: Date.now(), reason: `failed: ${err?.message || err}` });
      }
      throw err;
    }

    const contentType = res.headers.get('content-type') || '';
    const isSse = contentType.includes('text/event-stream');
    if (!early && !isSse) return res;

    announce();
    post({ type: 'response', key, time: Date.now(), status: res.status, contentType });

    if (entry?.mode && !isSse) {
      // Cut while we were waiting for the response (race): behave as if the response never came.
      live.delete(key);
      entry.cleanup();
      post({ type: 'closed', key, time: Date.now(), reason: REASON[entry.mode] });
      if (entry.mode === 'fail') throw new TypeError('Failed to fetch');
      if (isDs) return new Response(null, { status: 204 });
      return res;
    }
    if (!res.body) {
      if (entry) {
        live.delete(key);
        entry.cleanup();
      }
      post({ type: 'closed', key, time: Date.now(), reason: 'empty response' });
      return res;
    }
    if (!isSse) {
      // Ordinary responses (Datastar/resend): read the whole response ourselves and give the page a copy. Datastar reads the whole
      // response with text() anyway, but aborts without reading when status != 200; this way the panel still gets the text (e.g.
      // the error message in a 500 response), and an abort after reading does not show up as "AbortError" in the panel.
      const sink = textSink(key);
      let buf;
      try {
        buf = await res.arrayBuffer();
      } catch (err) {
        live.delete(key);
        entry.cleanup();
        if (entry.mode) {
          sink.end(REASON[entry.mode]);
          if (entry.mode === 'fail') throw new TypeError('Failed to fetch');
          if (isDs) return new Response(null, { status: 204 });
          throw err;
        }
        sink.end(err?.name === 'AbortError' ? 'closed by the client' : String(err));
        throw err;
      }
      live.delete(key);
      entry.cleanup();
      sink.push(new Uint8Array(buf));
      sink.end('completed');
      try {
        return withProps(new Response(buf, { status: res.status, statusText: res.statusText, headers: res.headers }), res);
      } catch {
        return res; // (cannot happen for responses with a body, but be careful)
      }
    }
    if (!entry) entry = { key, ac: null, state: 'streaming', mode: null, cleanup: () => {}, cut: () => false };
    live.set(key, entry);
    // SSE is mirrored as events. We read the chunks that are passed on ourselves, so the mirror has everything before the page does.
    const sink = sseMirror(key);
    try {
      return wrapBody(entry, res, sink);
    } catch {
      // Falls back to plain mirroring of a clone (as in v1).
      live.delete(key);
      entry.cleanup();
      readClone(res.clone(), sink);
      return res;
    }
  };

  // Collects an ordinary response into one `body` message.
  function textSink(key) {
    const dec = new TextDecoder();
    let text = '';
    let len = 0;
    let ended = false;
    const add = (t) => {
      len += t.length;
      if (text.length < BODY_LIMIT) text += t;
    };
    return {
      push(chunk) {
        if (!ended) add(dec.decode(chunk, { stream: true }));
      },
      end(reason) {
        if (ended) return;
        ended = true;
        add(dec.decode());
        if (reason === 'completed' || text) {
          post({ type: 'body', key, time: Date.now(), text: text.slice(0, BODY_LIMIT), truncated: len > BODY_LIMIT });
        }
        post({ type: 'closed', key, time: Date.now(), reason });
      },
    };
  }

  async function readClone(res, sink) {
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        sink.push(value);
      }
      sink.end('completed');
    } catch (err) {
      sink.end(err?.name === 'AbortError' ? 'closed by the client' : String(err));
    }
  }

  // ---------- Datastar detection ----------
  let dsSeen = false;
  const datastarSeen = () =>
    dsSeen ||
    (dsSeen = !!document.querySelector?.('script[src*="datastar" i], link[rel="modulepreload"][href*="datastar" i]'));

  // ---------- lifecycle (datastar-fetch) ----------
  const PHASES = new Set(['started', 'finished', 'error', 'retrying', 'retries-failed']);
  document.addEventListener('datastar-fetch', (e) => {
    const d = e.detail;
    if (!d || typeof d.type !== 'string') return;
    dsSeen = true;
    const el = d.el;
    if (!PHASES.has(d.type)) {
      // SSE events Datastar applies (datastar-patch-signals etc.). Our listener runs before Datastar's
      // own, so we know which stream a following signal change came from.
      const key = el ? elKey.get(el) : undefined;
      patchCtx = key ? { key } : null;
      queueMicrotask(() => {
        patchCtx = null;
      });
      return;
    }
    const detail = { el: describeEl(el) };
    const argsJson = toJson(d.argsRaw);
    if (argsJson && Object.keys(argsJson).length) detail.args = argsJson;

    if (d.type === 'started') {
      if (el && resendEls.has(el)) nextOrigin = 'resend';
      const slot = { el, key: null };
      pendingStart = slot;
      // fetch is called synchronously right after "started"; the key is known in the next microtask.
      queueMicrotask(() => {
        if (pendingStart === slot) pendingStart = null;
        if (nextOrigin === 'resend' && resendEls.has(el)) nextOrigin = null;
        const msg = { type: 'lifecycle', time: Date.now(), phase: d.type, detail };
        if (slot.key) msg.key = slot.key;
        post(msg);
      });
      return;
    }
    const key = el ? elKey.get(el) : undefined;
    if (d.type === 'retrying' && key) {
      const info = reqInfo.get(key);
      if (info) {
        const attempt = (info.attempt || 0) + 1;
        detail.attempt = attempt;
        pendingRetries.push({ el, prevKey: key, method: info.method, path: info.path, origin: info.origin, attempt, time: Date.now() });
        if (pendingRetries.length > 50) pendingRetries.shift();
      }
    }
    const msg = { type: 'lifecycle', time: Date.now(), phase: d.type, detail };
    if (key) msg.key = key;
    post(msg);
  });
  document.addEventListener('datastar-ready', () => {
    dsSeen = true;
  });

  // ---------- signals ----------
  // 1) Always: builds up the state from "datastar-signal-patch" (from document_start, so it is complete).
  // 2) When possible: reads Datastar's root directly (correct values for computed too), through the same module instance
  //    (dynamic import of the same URL) or a short-lived, hidden element with data-init.
  let patchState = {};
  let patchSeen = false;

  // mergePatch semantics: null deletes, objects are merged, everything else is replaced.
  const mergeInto = (target, patch) => {
    for (const k of Object.keys(patch)) {
      const v = patch[k];
      if (v === null) delete target[k];
      else if (isPlain(v)) {
        if (!isPlain(target[k])) target[k] = {};
        mergeInto(target[k], v);
      } else target[k] = v;
    }
    return target;
  };
  // Merges two patches (null is kept as "deleted").
  const combinePatch = (a, b) => {
    for (const k of Object.keys(b)) {
      const v = b[k];
      if (isPlain(v) && isPlain(a[k])) combinePatch(a[k], v);
      else a[k] = isPlain(v) ? combinePatch({}, v) : v;
    }
    return a;
  };

  document.addEventListener('datastar-signal-patch', (e) => {
    dsSeen = true;
    patchSeen = true;
    const raw = e.detail;
    const key = patchCtx?.key;
    const source = patchSource || (key ? 'sse' : 'page');
    // Read in a microtask: the event can arrive in the middle of a Datastar effect, and reading signals there
    // would have registered dependencies.
    queueMicrotask(() => {
      const patch = toJson(raw);
      if (!isPlain(patch)) return;
      mergeInto(patchState, patch);
      queueEmit(patch, source, key);
    });
  });

  let dsApi = null; // {via, root, peek(fn), mergePatch(p), action(name, url, opts)}
  let modulePromise = null;
  let grabPromise = null;

  const dsError = (name, ctx) => new Error(`${name}${ctx ? ` ${JSON.stringify(toJson(ctx))}` : ''}`);

  function moduleApi(m, url) {
    return {
      via: 'module',
      url,
      root: m.root,
      peek(fn) {
        if (typeof m.startPeeking === 'function') m.startPeeking();
        try {
          return fn();
        } finally {
          if (typeof m.stopPeeking === 'function') m.stopPeeking();
        }
      },
      mergePatch: (p) => m.mergePatch(p),
      action(name, url, opts) {
        const fn = m.actions[name];
        if (typeof fn !== 'function') throw new Error(`Datastar has no action @${name}`);
        const el = document.createElement('sse-trace-resend');
        resendEls.add(el);
        return fn({ el, evt: undefined, error: dsError, cleanups: new Map() }, url, opts);
      },
    };
  }

  // Put a value into the root proxy with mergePatch semantics (used when we only have the root).
  const mergeIntoRoot = (proxy, patch) => {
    for (const k of Object.keys(patch)) {
      const v = patch[k];
      if (v === null) {
        if (k in proxy) proxy[k] = null;
      } else if (isPlain(v) && k in proxy && isPlain(toJson(proxy[k]))) mergeIntoRoot(proxy[k], v);
      else proxy[k] = v;
    }
  };

  function elementApi(root, act, el) {
    return {
      via: 'element',
      root,
      peek: (fn) => act('peek', undefined, fn),
      mergePatch: (p) => mergeIntoRoot(root, p),
      action(name, url, opts) {
        resendEls.add(el);
        return act(name, undefined, url, opts);
      },
    };
  }

  // The same URL gives the same module instance. We only import URLs the page itself has loaded as a module,
  // so Datastar is never started twice.
  function fromModule() {
    if (modulePromise) return modulePromise;
    modulePromise = (async () => {
      const urls = new Set();
      for (const s of document.querySelectorAll('script[type="module"][src]')) if (/datastar/i.test(s.src)) urls.add(s.src);
      for (const l of document.querySelectorAll('link[rel="modulepreload"][href]')) if (/datastar/i.test(l.href)) urls.add(l.href);
      for (const u of urls) {
        try {
          const m = await import(u);
          if (m && m.root && typeof m.mergePatch === 'function' && m.actions) return moduleApi(m, u);
        } catch {
          /* CSP or another error; try the next one */
        }
      }
      return null;
    })();
    // Try again later if the script did not exist yet.
    modulePromise.then((api) => {
      if (!api) modulePromise = null;
    });
    return modulePromise;
  }

  // Fallback: a hidden, short-lived element with data-init gives us `$` (the root) and `__action`.
  function fromElement() {
    if (grabPromise) return grabPromise;
    grabPromise = new Promise((resolve) => {
      const name = `__sseTraceProbe_${Math.random().toString(36).slice(2)}`;
      const el = document.createElement('sse-trace-probe');
      el.hidden = true;
      el.style.display = 'none';
      el.setAttribute('aria-hidden', 'true');
      el.setAttribute('data-init', `window.${name} && window.${name}($, __action)`);
      let settled = false;
      let tries = 0;
      const done = (api) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        try {
          delete window[name];
        } catch {
          window[name] = undefined;
        }
        el.remove();
        resolve(api);
      };
      window[name] = (root, act) => done(root && typeof act === 'function' ? elementApi(root, act, el) : null);
      const insert = () => document.documentElement.appendChild(el);
      insert();
      // Restore it if something removed the element before Datastar got to run it; give up after 3 s.
      const timer = setInterval(() => {
        if (++tries > 30) return done(null);
        if (!el.isConnected) insert();
      }, 100);
    });
    grabPromise.then((api) => {
      if (!api) grabPromise = null;
    });
    return grabPromise;
  }

  // Ensures access to Datastar. The element variant is only used with `allowElement` and when Datastar has been detected.
  function ensureDs(allowElement) {
    if (dsApi) return Promise.resolve(dsApi);
    return fromModule().then((api) => {
      if (api || dsApi) return (dsApi = dsApi || api);
      if (!allowElement || !datastarSeen()) return null;
      return fromElement().then((a) => (dsApi = dsApi || a));
    });
  }

  function snapshot() {
    if (dsApi) {
      try {
        const v = dsApi.peek(() => JSON.stringify(dsApi.root));
        if (v) return JSON.parse(v);
      } catch {
        /* falls back to the built-up state */
      }
    }
    return patchSeen || dsSeen ? toJson(patchState) : null;
  }

  // Emitting `signals` (throttling: max ~10/s, the last state is always sent).
  const EMIT_MS = 100;
  let watching = false;
  let lastEmit = 0;
  let emitTimer = null;
  let pending = null; // {patch, source, key}

  function queueEmit(patch, source, key) {
    if (!watching) return;
    if (!pending) pending = { patch: null, source, key: null };
    if (patch) pending.patch = combinePatch(pending.patch || {}, patch);
    pending.source = source;
    if (key) pending.key = key;
    if (emitTimer) return;
    // Always asynchronous: never read signals in the middle of an effect.
    emitTimer = setTimeout(flushEmit, Math.max(0, lastEmit + EMIT_MS - Date.now()));
  }

  function flushEmit() {
    emitTimer = null;
    if (!watching || !pending) return;
    lastEmit = Date.now();
    const msg = { type: 'signals', time: lastEmit, snapshot: snapshot(), cause: pending.source };
    if (pending.patch) msg.patch = pending.patch;
    if (pending.key) msg.key = pending.key;
    pending = null;
    post(msg);
  }

  // ---------- highlighting ----------
  const HL = { host: null, layer: null, selector: null, els: [], boxes: [], raf: 0, lastQuery: 0 };
  const HL_MAX = 100;

  const isOurs = (el) => el === HL.host || (el.tagName && /^SSE-TRACE-/.test(el.tagName));

  function queryAll(selector) {
    return [...document.querySelectorAll(selector)].filter((el) => !isOurs(el));
  }

  function hlEnsure() {
    if (!HL.host) {
      const host = document.createElement('sse-trace-overlay');
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText =
        'all:initial;position:fixed;inset:0;display:block;pointer-events:none;z-index:2147483647;';
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = `<style>
        :host{all:initial}
        .box{position:fixed;box-sizing:border-box;background:rgba(111,168,220,.55);outline:1px solid rgba(26,115,232,.9);pointer-events:none}
        .label{position:fixed;max-width:min(480px,calc(100vw - 8px));box-sizing:border-box;padding:3px 7px;border-radius:3px;
          background:#fff;color:#222;font:11px/1.35 Menlo,Consolas,monospace;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
          box-shadow:0 1px 4px rgba(0,0,0,.35);pointer-events:none}
        .sel{color:#881280} .size{color:#666;margin-left:8px} .more{color:#1a1aa6;margin-left:8px}
      </style><div class="layer"></div>`;
      HL.host = host;
      HL.layer = shadow.querySelector('.layer');
    }
    if (!HL.host.isConnected) document.documentElement.appendChild(HL.host);
  }

  function hlClear() {
    HL.selector = null;
    HL.els = [];
    if (HL.raf) cancelAnimationFrame(HL.raf);
    HL.raf = 0;
    window.removeEventListener('scroll', hlSchedule, true);
    window.removeEventListener('resize', hlSchedule);
    if (HL.host) {
      HL.layer.textContent = '';
      HL.boxes = [];
      HL.host.remove();
    }
  }

  function hlSchedule() {
    if (HL.selector && !HL.raf) HL.raf = requestAnimationFrame(hlFrame);
  }

  function hlFrame() {
    HL.raf = 0;
    if (!HL.selector) return;
    hlEnsure();
    const now = performance.now();
    if (now - HL.lastQuery > 250) {
      try {
        HL.els = queryAll(HL.selector).slice(0, HL_MAX);
      } catch {
        HL.els = [];
      }
      HL.lastQuery = now;
    }
    hlDraw();
    // Follows scrolling, size and changes (morph) for as long as the highlight is shown.
    HL.raf = requestAnimationFrame(hlFrame);
  }

  function hlDraw() {
    const { layer } = HL;
    const els = HL.els.filter((el) => el.isConnected);
    while (HL.boxes.length < els.length) {
      const b = document.createElement('div');
      b.className = 'box';
      layer.appendChild(b);
      HL.boxes.push(b);
    }
    while (HL.boxes.length > els.length) HL.boxes.pop().remove();
    let label = layer.querySelector('.label');
    if (!els.length) {
      label?.remove();
      return;
    }
    els.forEach((el, i) => {
      const r = el.getBoundingClientRect();
      const s = HL.boxes[i].style;
      s.left = `${r.left}px`;
      s.top = `${r.top}px`;
      s.width = `${Math.max(r.width, 1)}px`;
      s.height = `${Math.max(r.height, 1)}px`;
    });
    if (!label) {
      label = document.createElement('div');
      label.className = 'label';
      label.innerHTML = '<span class="sel"></span><span class="size"></span><span class="more"></span>';
      layer.appendChild(label);
    }
    const r = els[0].getBoundingClientRect();
    label.children[0].textContent = HL.selector;
    label.children[1].textContent = `${Math.round(r.width * 100) / 100} × ${Math.round(r.height * 100) / 100}`;
    label.children[2].textContent = els.length > 1 ? `${els.length} matches` : '';
    const lh = 20;
    let top = r.top - lh - 4;
    if (top < 2) top = r.bottom + 4;
    if (top > innerHeight - lh - 2) top = Math.max(2, Math.min(r.top + 2, innerHeight - lh - 2));
    label.style.top = `${top}px`;
    label.style.left = `${Math.max(2, Math.min(r.left, innerWidth - 200))}px`;
  }

  // ---------- page API ----------
  const methodAction = { GET: 'get', POST: 'post', PUT: 'put', PATCH: 'patch', DELETE: 'delete', QUERY: 'query' };
  const SKIP_HEADERS = new Set(['datastar-request', 'accept', 'content-type', 'content-length', 'last-event-id']);

  function doResendDatastar(api, spec, method, url) {
    if (spec.signals && isPlain(spec.signals)) {
      patchSource = 'resend';
      try {
        api.mergePatch(spec.signals);
      } finally {
        // The signal patch event arrives synchronously; the source is read there.
        patchSource = null;
      }
    }
    const headers = {};
    for (const [k, v] of headerEntries(spec.headers)) if (!SKIP_HEADERS.has(String(k).toLowerCase())) headers[k] = String(v);
    const opts = Object.keys(headers).length ? { headers } : {};
    nextOrigin = 'resend';
    let p;
    try {
      p = api.action(methodAction[method], url, opts);
    } finally {
      nextOrigin = null;
    }
    Promise.resolve(p).catch((err) => console.warn('[sse-trace] resend failed', err));
  }

  const api = {
    version: 2,

    find(selector) {
      try {
        const els = queryAll(String(selector));
        const out = { found: els.length };
        if (els[0]) {
          out.tag = els[0].tagName.toLowerCase();
          if (els[0].id) out.id = els[0].id;
        }
        return out;
      } catch (err) {
        return { found: 0, error: String(err?.message || err) };
      }
    },

    highlight(selector) {
      if (selector == null || selector === '') {
        hlClear();
        return { found: 0 };
      }
      let els;
      try {
        els = queryAll(String(selector));
      } catch (err) {
        hlClear();
        return { found: 0, error: String(err?.message || err) };
      }
      HL.selector = String(selector);
      HL.els = els.slice(0, HL_MAX);
      HL.lastQuery = performance.now();
      hlEnsure();
      hlDraw();
      window.addEventListener('scroll', hlSchedule, true);
      window.addEventListener('resize', hlSchedule);
      hlSchedule();
      return { found: els.length };
    },

    abort(key) {
      const e = live.get(key);
      return e ? e.cut('abort') : false;
    },

    fail(key) {
      const e = live.get(key);
      return e ? e.cut('fail') : false;
    },

    live() {
      return [...live.values()].filter((e) => !e.mode).map((e) => e.key);
    },

    resend(spec) {
      try {
        spec = spec || {};
        const mode = spec.mode === 'raw' ? 'raw' : 'datastar';
        const method = String(spec.method || 'GET').toUpperCase();
        if (!spec.url) return { ok: false, message: 'Missing url' };
        const u = new URL(spec.url, location.href);
        if (mode === 'raw') {
          const init = { method, headers: headerEntries(spec.headers).map(([k, v]) => [String(k), String(v)]) };
          if (spec.body != null && method !== 'GET' && method !== 'HEAD') init.body = String(spec.body);
          nextOrigin = 'resend';
          let p;
          try {
            p = window.fetch(u.href, init);
          } finally {
            nextOrigin = null;
          }
          // Read and discard the response (the mirror shows it in the panel; the DOM is not changed).
          p.then((res) => res.body?.pipeTo(new WritableStream()).catch(() => {})).catch(() => {});
          return { ok: true, message: `Sent raw: ${method} ${u.pathname}${u.search}` };
        }
        if (!methodAction[method]) return { ok: false, message: `Datastar does not support the method ${method}` };
        u.searchParams.delete('datastar');
        const url = u.origin === location.origin ? u.pathname + u.search + u.hash : u.href;
        if (dsApi) {
          doResendDatastar(dsApi, spec, method, url);
          return { ok: true, message: `Sent via Datastar: @${methodAction[method]}('${url}')` };
        }
        if (!datastarSeen()) return { ok: false, message: 'Datastar was not found on the page' };
        ensureDs(true).then((a) => {
          if (a) doResendDatastar(a, spec, method, url);
          else console.warn('[sse-trace] resend: could not get access to Datastar on the page');
        });
        return { ok: true, message: `Sending via Datastar: @${methodAction[method]}('${url}')` };
      } catch (err) {
        return { ok: false, message: String(err?.message || err) };
      }
    },

    watchSignals(on) {
      if (!on) {
        watching = false;
        clearTimeout(emitTimer);
        emitTimer = null;
        pending = null;
        return { ok: true };
      }
      watching = true;
      const seen = datastarSeen() || patchSeen;
      // First snapshot once we have (or have tried to get) access to the root.
      const first = () => queueEmit(null, 'watch', null);
      if (dsApi) first();
      else ensureDs(true).then(first, first);
      return seen ? { ok: true } : { ok: true, reason: 'Datastar has not been detected on the page yet' };
    },

    signals() {
      if (!dsApi && (dsSeen || patchSeen)) ensureDs(true);
      return snapshot();
    },

    // Extra (outside the contract): state for debugging.
    status() {
      return {
        version: 2,
        inst: INST,
        datastar: datastarSeen() || patchSeen,
        via: dsApi ? dsApi.via : null,
        watching,
        live: api.live().length,
        highlight: HL.selector,
      };
    },
  };

  window.__sseTrace = api;
  window.__sseTraceLoaded = true;

  // Control messages from the extension (bridge.js), e.g. when the last panel for the tab closes.
  window.addEventListener('message', (e) => {
    if (e.source !== window || e.data?.source !== CTL) return;
    if (e.data.cmd === 'panel-closed') {
      hlClear();
      api.watchSignals(false);
    }
  });

  // Fetch the Datastar module early (no DOM change) once Datastar has started.
  document.addEventListener(
    'datastar-ready',
    () => {
      fromModule().then((a) => {
        if (a && !dsApi) dsApi = a;
      });
    },
    { once: true },
  );

  post({ type: 'page', url: location.href, time: Date.now() });
})();
