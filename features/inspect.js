// Feature: inspect. "Show in Elements" and highlighting on the page for datastar-patch-elements. See ARCHITECTURE.md.
//
// Targets of an event:
//  - `selector` if given (also for mode remove),
//  - otherwise the top-level elements in `elements` the way Datastar finds them: the id (`#id`), or
//    <html>/<body>/<head>, which hit the document's own elements.
// The targets are computed once per event and cached in e.meta.inspect. No calls to the page while rendering.
(() => {
  const DS = window.DSPanel;
  const { h } = DS;

  const MAX_BUTTONS = 3;
  const cssEscape = (v) => (globalThis.CSS?.escape ? CSS.escape(v) : String(v).replace(/[^\w-]/g, (c) => `\\${c}`));

  // Parses the elements text roughly like Datastar (template, with the svg/mathml namespaces).
  // Returns { elements: Element[], text: boolean (non-empty top-level text), special: 'html'|'head'|'body'|… }
  function parseElements(html, namespace) {
    const out = { elements: [], text: false, special: [] };
    if (!html) return out;
    // Whole documents/head/body: Datastar patches the document's own elements (ignoring <svg> in the content).
    const plain = html.replace(/<svg(\s[^>]*>|>)([\s\S]*?)<\/svg>/gim, '');
    if (/<\/html>/i.test(plain)) out.special.push('html');
    else {
      if (/<\/head>/i.test(plain)) out.special.push('head');
      if (/<\/body>/i.test(plain)) out.special.push('body');
    }
    if (out.special.length) return out;
    const tpl = document.createElement('template');
    const wrap = namespace === 'svg' ? 'svg' : namespace === 'mathml' ? 'math' : '';
    tpl.innerHTML = wrap ? `<${wrap}>${html}</${wrap}>` : html;
    const root = wrap ? tpl.content.querySelector(wrap) || tpl.content : tpl.content;
    out.elements = [...root.children];
    out.text = [...root.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim() !== '');
    return out;
  }

  // One target: { label (shown), selector (for find/highlight/inspect), kind: 'selector'|'id'|'doc', id? }
  function computeTargets(e) {
    const f = e.fields || {};
    const selector = f.selector ? f.selector.join('\n').trim() : '';
    const mode = f.mode ? f.mode.join('\n').trim() : 'outer';
    const namespace = f.namespace ? f.namespace.join('\n').trim() : 'html';
    const html = (f.elements || []).join('\n');
    const parsed = parseElements(html, namespace);
    let targets = [];
    if (selector) {
      targets = [{ label: selector, selector, kind: 'selector' }];
    } else if (mode === 'outer' || mode === 'replace') {
      // Without a selector Datastar works out the target from the id of each top-level element.
      if (parsed.special.length) {
        targets = parsed.special.map((t) => ({ label: `<${t}>`, selector: t, kind: 'doc' }));
      } else {
        for (const el of parsed.elements) {
          const id = el.getAttribute('id');
          if (id) targets.push({ label: `#${id}`, selector: `#${cssEscape(id)}`, kind: 'id', id });
        }
      }
    }
    const noId = selector || parsed.special.length ? [] : parsed.elements.filter((el) => !el.getAttribute('id')).map((el) => el.tagName.toLowerCase());
    return { targets, selector, mode, namespace, parsed, noId, html };
  }

  // Public: targets of an event (cached). Other features (warnings) use this.
  function targetsFor(e) {
    if (e.event !== 'datastar-patch-elements') return null;
    if (!e.meta.inspect) e.meta.inspect = computeTargets(e);
    return e.meta.inspect;
  }
  DS.inspectTargets = targetsFor;
  DS.inspectParseElements = parseElements;

  // ---------- calls to the page ----------
  // All calls are silent on error: the page API can be missing (old page, not loaded yet).
  let highlighted = null; // the selector currently highlighted
  let hoverToken = 0;
  function highlight(selector) {
    if (selector === highlighted) return;
    highlighted = selector;
    const token = ++hoverToken;
    DS.pageCall('highlight', selector).catch(() => {
      if (token === hoverToken) highlighted = null;
    });
  }

  async function inspectTarget(t) {
    const expr = `(() => {
      let el = null;
      try { el = document.querySelector(${JSON.stringify(t.selector)}); } catch (err) { return { found: false, error: String(err && err.message || err) }; }
      if (!el) return { found: false };
      inspect(el);
      return { found: true };
    })()`;
    try {
      const r = await DS.pageEval(expr);
      if (!r || !r.found) DS.toast(r?.error ? `Invalid selector ${t.label}` : `Could not find ${t.label} in the page now`, 'error');
      return !!r?.found;
    } catch (err) {
      DS.toast(`Could not run in the page: ${err.message || err}`, 'error');
      return false;
    }
  }

  const short = (s, n = 36) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const joinSelectors = (targets) => targets.map((t) => t.selector).join(', ');

  // ---------- the event line: target chip ----------
  DS.hook('eventBadge', (s, e) => {
    const info = targetsFor(e);
    if (!info || !info.targets.length) return null;
    const first = info.targets[0];
    const extra = info.targets.length - 1;
    const missing = e.meta.warnFind?.missing?.length;
    const title = [
      info.mode === 'remove' ? 'Removes' : 'Target',
      ': ',
      info.targets.map((t) => t.label).join(', '),
      missing ? '\nDid not exist in the page when the event arrived.' : '',
      '\nClick to show in Elements. Hover to highlight on the page.',
    ].join('');
    return h(
      'span',
      {
        class: `insp-chip${info.mode === 'remove' ? ' remove' : ''}${missing ? ' missing' : ''}`,
        title,
        onclick: (ev) => {
          // Do not open/close the event; show the target instead.
          ev.preventDefault();
          ev.stopPropagation();
          inspectTarget(first);
        },
      },
      h('span', { class: 'insp-ring', 'aria-hidden': 'true' }, '◎'),
      h('span', { class: 'insp-label' }, first.label),
      extra > 0 ? h('span', { class: 'insp-more' }, `+${extra}`) : null,
    );
  });

  // ---------- highlighting while hovering over the event line ----------
  DS.hook('eventHover', (s, e, idx, entering) => {
    const info = targetsFor(e);
    if (!info || !info.targets.length) return;
    if (entering) highlight(joinSelectors(info.targets));
    else highlight(null);
  });

  // ---------- opened event: buttons ----------
  DS.hook('eventActions', (s, e) => {
    const info = targetsFor(e);
    if (!info || !info.targets.length) return null;
    const shown = info.targets.slice(0, MAX_BUTTONS);
    const rest = info.targets.slice(MAX_BUTTONS);
    const one = info.targets.length === 1;
    const nodes = shown.map((t) => {
      const b = DS.btn(one ? 'Show in Elements' : `Show ${short(t.label, 28)}`, () => inspectTarget(t), {
        class: 'insp-btn',
        title: `Show ${t.label} in the Elements panel (highlighted on the page on hover)`,
      });
      b.dataset.target = t.selector;
      b.addEventListener('mouseenter', () => highlight(t.selector));
      b.addEventListener('mouseleave', () => highlight(null));
      return b;
    });
    if (rest.length) {
      const more = h('span', { class: 'insp-rest', title: rest.map((t) => t.label).join('\n') }, `+${rest.length}`);
      more.addEventListener('mouseenter', () => highlight(joinSelectors(rest)));
      more.addEventListener('mouseleave', () => highlight(null));
      nodes.push(more);
    }
    return nodes;
  });

  // Rendering replaces the DOM under the mouse, and then mouseleave never comes. Remove the highlight if nothing
  // with a target is under the mouse any more after a new render.
  let checkTimer = null;
  const stillHovering = () => !!document.querySelector('#detail .event > summary:hover, #detail .insp-btn:hover, #detail .insp-rest:hover');
  DS.hook('afterRender', () => {
    if (!highlighted) return;
    clearTimeout(checkTimer);
    checkTimer = setTimeout(() => {
      if (highlighted && !stillHovering()) highlight(null);
    }, 150);
  });
  document.documentElement.addEventListener('mouseleave', () => highlighted && highlight(null));
  window.addEventListener('blur', () => highlighted && highlight(null));

  // Test hook (used by the tests): the current highlight.
  DS.inspectState = () => ({ highlighted });
})();
