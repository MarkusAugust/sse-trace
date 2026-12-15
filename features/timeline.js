// Feature: timeline. See ARCHITECTURE.md.
// The "Timeline" card per request: one marker per SSE event on a time axis from start to end (or "now" for
// open streams), Datastar's own phases as vertical lines, and long pauses as hatched areas. Closely spaced
// events are placed in rows, and if it gets too tight they are merged into a cluster with a count (a click gives a list).
// There is also a global "Timeline" view (waterfall) with all requests on a shared time axis.
//
// The drawing is simple divs positioned in percent, so the card is only redrawn when the content changes, when the width
// changes noticeably (the row layout depends on pixels) and regularly while an open stream is selected and visible.
(() => {
  const DS = window.DSPanel;
  const { h } = DS;

  const MARK_W = 8; // marker width in px
  const MARK_GAP = 3; // minimum gap between markers in the same row
  const LANE_H = 14;
  const MAX_LANES = 3;
  const INSET = 6; // space on the left/right of the plot, so markers at the edges are not cut off
  const PAUSE_MIN = 1000; // pauses shorter than this are never marked
  const PAUSE_FACTOR = 4; // … and they must be at least this many times the usual gap (median)
  const TICK_MS = 250; // update interval for open streams

  // ---------- formatting ----------
  function dur(n) {
    n = Math.max(0, n);
    if (n < 1000) return `${Math.round(n)} ms`;
    if (n < 10000) return `${(n / 1000).toFixed(2)} s`;
    if (n < 100000) return `${(n / 1000).toFixed(1)} s`;
    const total = Math.round(n / 1000);
    const m = Math.floor(total / 60);
    const sec = total % 60;
    if (m >= 120) return `${(n / 3600000).toFixed(1)} h`;
    return sec ? `${m} min ${sec} s` : `${m} min`;
  }
  const rel = (n) => `${n < 0 ? '−' : '+'}${dur(Math.abs(n))}`;
  // Milliseconds without rounding to seconds, for lists of closely spaced events.
  const exactRel = (n) => `+${Math.round(n).toLocaleString('en-US')} ms`;

  function niceStep(raw) {
    if (raw >= 10000) {
      for (const st of [10e3, 15e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3]) if (st >= raw) return st;
      return Math.ceil(raw / 3600e3) * 3600e3;
    }
    const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return m * p;
    return 10 * p;
  }
  function tickLabel(v, step, span) {
    if (v === 0) return '0';
    if (step < 1000 && span < 2000) return `${Math.round(v)} ms`;
    if (step >= 60000 || span >= 600000) {
      const total = Math.round(v / 1000);
      const m = Math.floor(total / 60);
      const sec = total % 60;
      return sec ? `${m}:${String(sec).padStart(2, '0')}` : `${m} min`;
    }
    const dec = step % 1000 === 0 ? 0 : step % 100 === 0 ? 1 : 2;
    return `${(v / 1000).toFixed(dec).replace(/\.0+$/, '')} s`;
  }
  function ticks(span, widthPx) {
    const target = Math.max(2, Math.floor(widthPx / 90));
    const step = niceStep(span / target);
    const out = [];
    for (let v = 0; v <= span + 1e-6 && out.length < 60; v += step) out.push(v);
    return { step, list: out };
  }

  // ---------- events ----------
  function preview(e) {
    const f = e.fields || {};
    if (e.event === 'datastar-patch-elements') {
      const html = (f.elements || []).join(' ').replace(/\s+/g, ' ').trim();
      const sel = f.selector ? `${f.selector[0]} ` : '';
      const mode = f.mode ? `[${f.mode[0]}] ` : '';
      return (sel + mode + html).trim() || '(no elements)';
    }
    if (e.event === 'datastar-patch-signals') return (f.signals || []).join(' ').replace(/\s+/g, ' ').trim() || '(no signals)';
    return e.data.join(' ').trim() || '(no data)';
  }
  const typeName = (e) => e.event.replace(/^datastar-/, '');

  // Errors from the warnings. Tolerates several formats: a list, {list|warnings: [...]}, or one object.
  function warnErrors(s, e, idx) {
    const fn = DS.warnings?.forEvent;
    if (typeof fn !== 'function') return null;
    let r;
    try {
      r = fn(s, e, idx);
    } catch {
      return null;
    }
    if (!r) return null;
    const list = Array.isArray(r) ? r : Array.isArray(r.list) ? r.list : Array.isArray(r.warnings) ? r.warnings : [r];
    const errs = list.filter((w) => w && /^(error|err)$/i.test(String(w.level ?? w.severity ?? w.kind ?? '')));
    return errs.length ? errs : null;
  }
  const warnText = (w) => w.message ?? w.text ?? w.title ?? w.label ?? String(w);

  // ---------- statistics ----------
  function stats(s, end) {
    const ev = s.events;
    const n = ev.length;
    const diffs = [];
    for (let i = 1; i < n; i++) diffs.push(ev[i].time - ev[i - 1].time);
    const sorted = diffs.slice().sort((a, b) => a - b);
    const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
    const thr = Math.max(PAUSE_MIN, PAUSE_FACTOR * median);
    const gaps = [];
    if (!n) {
      if (end - s.time >= thr) gaps.push({ from: s.time, to: end, kind: s.closed ? 'empty' : 'silent' });
    } else {
      if (ev[0].time - s.time >= thr) gaps.push({ from: s.time, to: ev[0].time, kind: 'first' });
      for (let i = 1; i < n; i++) if (diffs[i - 1] >= thr) gaps.push({ from: ev[i - 1].time, to: ev[i].time, kind: 'pause' });
      if (end - ev[n - 1].time >= thr) gaps.push({ from: ev[n - 1].time, to: end, kind: s.closed ? 'tail' : 'silent' });
    }
    const longest = diffs.length ? Math.max(...diffs) : 0;
    return { n, thr, gaps, longest, first: n ? ev[0].time - s.time : null };
  }

  function summaryText(s, st, end) {
    const parts = [`${DS.plural(st.n, 'event', 'events')} ${s.closed ? 'over' : 'over'} ${dur(end - s.time)}${s.closed ? '' : ' (open)'}`];
    if (st.n > 1) parts.push(`longest pause ${dur(st.longest)}`);
    if (st.first != null && st.first >= st.thr) parts.push(`first after ${dur(st.first)}`);
    return parts.join(' · ');
  }

  const gapLabel = (g) =>
    ({ first: `waiting ${dur(g.to - g.from)}`, silent: `silent ${dur(g.to - g.from)}`, empty: 'no events' })[g.kind] ?? dur(g.to - g.from);
  const gapTitle = (g, s) =>
    ({
      first: 'Waiting for the first event',
      silent: 'No events since the last one',
      empty: 'No events in the stream',
      tail: 'From the last event until the stream closed',
      pause: 'Pause between events',
    })[g.kind] + `: ${dur(g.to - g.from)} (${rel(g.from - s.time)} to ${rel(g.to - s.time)})`;

  // ---------- row layout ----------
  // Markers go in the first row with room. If all rows are full, the event is merged with the nearest marker (cluster).
  function layout(events, xPx) {
    const lanesEnd = new Array(MAX_LANES).fill(-Infinity);
    const marks = [];
    let last = null;
    events.forEach((e, i) => {
      const px = xPx(e.time);
      const lane = lanesEnd.findIndex((end) => px - end >= MARK_W + MARK_GAP);
      if (lane === -1 && last) {
        last.idxs.push(i);
        const w = clusterWidth(last.idxs.length);
        lanesEnd[last.lane] = Math.max(lanesEnd[last.lane], last.px - MARK_W / 2 + w - MARK_W / 2);
      } else {
        const l = lane === -1 ? 0 : lane;
        last = { px, lane: l, idxs: [i] };
        marks.push(last);
        lanesEnd[l] = px;
      }
    });
    const lanes = marks.reduce((m, k) => Math.max(m, k.lane + 1), 1);
    return { marks, lanes };
  }
  const clusterWidth = (n) => 10 + 6 * String(n).length;

  // ---------- tooltips and the list for clusters ----------
  const tip = h('div', { class: 'tl-tip', role: 'tooltip', hidden: true });
  const pop = h('div', { class: 'tl-pop', role: 'dialog', 'aria-label': 'Events in the cluster', hidden: true });
  document.body.append(tip, pop);
  let tipFor = null; // key of the element the tooltip belongs to (survives a redraw)

  function placeFloating(el, x, y, below = true) {
    el.hidden = false;
    const r = el.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    let left = Math.min(Math.max(4, x - r.width / 2), vw - r.width - 4);
    let top = below ? y + 14 : y - r.height - 10;
    if (top + r.height > vh - 4) top = y - r.height - 10;
    if (top < 4) top = Math.min(vh - r.height - 4, y + 14);
    el.style.left = `${Math.max(4, left)}px`;
    el.style.top = `${Math.max(4, top)}px`;
  }
  function hideTip() {
    tip.hidden = true;
    tipFor = null;
  }

  function typeChip(e) {
    return h('span', { class: `tl-type ${DS.typeClass(e.event)}` }, typeName(e));
  }

  function eventTip(s, idx) {
    const e = s.events[idx];
    if (!e) return null;
    const errs = warnErrors(s, e, idx);
    return [
      h('div', { class: 'tl-tip-head' }, typeChip(e), h('b', {}, rel(e.time - s.time)), h('span', { class: 'tl-muted' }, `${DS.clock(e.time)} · #${idx + 1}`)),
      h('div', { class: 'tl-tip-prev' }, preview(e).slice(0, 220)),
      errs ? h('div', { class: 'tl-tip-err' }, errs.slice(0, 2).map((w) => h('div', {}, `⚠ ${warnText(w)}`))) : null,
      h('div', { class: 'tl-muted tl-tip-hint' }, 'Click to open the event'),
    ];
  }
  function clusterTip(s, idxs) {
    const a = s.events[idxs[0]];
    const b = s.events[idxs[idxs.length - 1]];
    const shown = idxs.slice(0, 6);
    return [
      h('div', { class: 'tl-tip-head' }, h('b', {}, DS.plural(idxs.length, 'event', 'events')), h('span', { class: 'tl-muted' }, `${rel(a.time - s.time)} – ${rel(b.time - s.time)}`)),
      shown.map((i) => h('div', { class: 'tl-tip-line' }, typeChip(s.events[i]), h('span', { class: 'tl-muted' }, rel(s.events[i].time - s.time)), h('span', { class: 'tl-tip-prev1' }, preview(s.events[i]).slice(0, 80)))),
      idxs.length > shown.length ? h('div', { class: 'tl-muted' }, `… and ${idxs.length - shown.length} more`) : null,
      h('div', { class: 'tl-muted tl-tip-hint' }, 'Click to choose'),
    ];
  }

  let popState = null; // {key, idxs}
  function closePop() {
    if (pop.hidden) return;
    pop.hidden = true;
    popState = null;
    pop.replaceChildren();
  }
  function openPop(s, idxs, anchor) {
    hideTip();
    popState = { key: s.key, idxs };
    const items = idxs.map((i) => {
      const e = s.events[i];
      const bad = warnErrors(s, e, i);
      return h('button', {
        type: 'button',
        class: `tl-pop-item${bad ? ' bad' : ''}`,
        'data-i': i,
        onclick: () => {
          closePop();
          DS.revealEvent(s.key, i);
        },
      }, typeChip(e), h('span', { class: 'tl-muted' }, exactRel(e.time - s.time)), h('span', { class: 'tl-pop-prev' }, preview(e).slice(0, 160)));
    });
    pop.replaceChildren(
      h('div', { class: 'tl-pop-head' }, DS.plural(idxs.length, 'event', 'events'), h('span', { class: 'tl-muted' }, ` ${rel(s.events[idxs[0]].time - s.time)} – ${rel(s.events[idxs[idxs.length - 1]].time - s.time)}`)),
      h('div', { class: 'tl-pop-list' }, items),
    );
    const r = anchor.getBoundingClientRect();
    placeFloating(pop, r.left + r.width / 2, r.bottom - 6);
    items[0]?.focus();
  }
  pop.addEventListener('keydown', (e) => {
    const items = [...pop.querySelectorAll('.tl-pop-item')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      // Stop Esc, so DevTools does not open the console drawer too.
      e.preventDefault();
      e.stopPropagation();
      closePop();
      current.el?.querySelector('.tl-plot')?.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (!pop.hidden && !pop.contains(e.target) && !e.target.closest?.('.tl-cl')) closePop();
  }, true);
  window.addEventListener('blur', hideTip);

  // ---------- the card ----------
  const current = { key: null, sig: null, el: null, width: 0, marks: [], byIdx: new Map(), hl: null, focusKey: null };

  function plotWidth() {
    const el = current.el;
    if (el?.isConnected && el.clientWidth) return Math.max(40, el.clientWidth - 2 * 12 - 2 - 2 * INSET);
    const cw = DS.ui.detail.clientWidth || 800;
    return Math.max(40, Math.min(cw, 1200) - 2 * 24 - 2 - 2 * 12 - 2 - 2 * INSET);
  }

  function lifecycleLines(s) {
    const lc = DS.lifecycle?.timelineEntries?.(s) || [];
    const lines = lc.map((x) => ({ time: x.time, label: x.short, kind: x.kind, title: `${x.title}\n${x.label} ${rel(x.time - s.time)} (${DS.clock(x.time)})${x.guessed ? '\nLinked by time' : ''}` }));
    if (s.closed && !/^(completed|empty response)$/.test(s.closed.reason)) {
      // Deliberate aborts (Datastar itself or SSE Trace) are not errors.
      const err = DS.isErrorClose(s) && !/^(closed by the client|aborted from SSE Trace)$/.test(s.closed.reason);
      const reason = s.closed.reason.length > 26 ? `${s.closed.reason.slice(0, 25)}…` : s.closed.reason;
      lines.push({ time: s.closed.time, label: `${err ? '✕ ' : ''}${reason}`, kind: err ? 'error' : 'info', title: `The stream closed: ${s.closed.reason} (${rel(s.closed.time - s.time)})`, close: true });
    }
    return lines;
  }

  function paint(s) {
    const el = current.el;
    const end = s.closed ? s.closed.time : Math.max(Date.now(), s.events.at(-1)?.time ?? 0);
    const span = Math.max(end - s.time, 1);
    const W = plotWidth();
    current.width = W;
    const frac = (t) => Math.min(1, Math.max(0, (t - s.time) / span));
    const pct = (t) => `${(frac(t) * 100).toFixed(3)}%`;
    const st = stats(s, end);
    const { marks, lanes } = layout(s.events, (t) => frac(t) * W);
    const lines = lifecycleLines(s);
    const top = lines.length ? 16 : 4;
    const laneArea = Math.max(lanes, 2) * LANE_H;
    const height = top + laneArea + 4;

    // Labels on lifecycle lines: most important first, skip those that would overlap.
    const rank = { error: 0, warn: 1, info: 2 };
    const taken = [];
    const labelled = new Set();
    lines
      .map((l, i) => ({ l, i }))
      .sort((a, b) => (rank[a.l.kind] ?? 3) - (rank[b.l.kind] ?? 3) || a.l.time - b.l.time)
      .forEach(({ l, i }) => {
        const x = frac(l.time) * W;
        const w = l.label.length * 6.2 + 8;
        const right = x > W * 0.7;
        const a = right ? x - w : x;
        const b = right ? x : x + w;
        const hit = taken.find(([p, q]) => a < q + 4 && b > p - 4);
        if (hit) {
          // Important phases that would otherwise disappear are merged with the label they collide with.
          if (l.kind !== 'info') hit[2].push(l);
          return;
        }
        taken.push([a, b, [l]]);
        labelled.add(i);
        l.right = right;
        l.group = taken.at(-1)[2];
      });
    lines.forEach((l) => {
      if (l.group?.length > 1) l.text = l.group.slice().sort((x, y) => x.time - y.time).map((x) => x.label).join(' · ');
    });

    const grid = ticks(span, W);
    const gridEls = grid.list.filter((v) => v > 0).map((v) => h('div', { class: 'tl-grid', style: `left:${((v / span) * 100).toFixed(3)}%` }));
    const gapEls = st.gaps.map((g) => {
      const wpx = (frac(g.to) - frac(g.from)) * W;
      const label = gapLabel(g);
      return h('div', {
        class: `tl-gap ${g.kind}`,
        style: `left:${pct(g.from)};width:${((frac(g.to) - frac(g.from)) * 100).toFixed(3)}%;top:${top}px`,
        'data-tip': `g:${st.gaps.indexOf(g)}`,
      }, wpx >= label.length * 6 + 10 ? h('span', {}, label) : null);
    });
    const lineEls = lines.map((l, i) =>
      h('div', { class: `tl-lc ${l.kind}${l.close ? ' close' : ''}`, style: `left:${pct(l.time)}`, 'data-tip': `l:${i}` },
        labelled.has(i) ? h('span', { class: `tl-lc-lbl${l.right ? ' right' : ''}` }, l.text || l.label) : null),
    );

    current.byIdx = new Map();
    current.marks = marks;
    const markEls = marks.map((m, mi) => {
      const y = top + m.lane * LANE_H + (LANE_H - 12) / 2;
      if (m.idxs.length === 1) {
        const i = m.idxs[0];
        const e = s.events[i];
        const bad = warnErrors(s, e, i);
        const b = h('button', {
          type: 'button',
          tabindex: '-1',
          class: `tl-m ${DS.typeClass(e.event)}${bad ? ' bad' : ''}${DS.isEventOpen(s.key, i) ? ' open' : ''}`,
          style: `left:${pct(e.time)};top:${y}px`,
          'data-i': i,
          'data-tip': `i:${i}`,
          'aria-label': `${typeName(e)} ${rel(e.time - s.time)}${bad ? ', has errors' : ''}`,
        });
        current.byIdx.set(i, b);
        return b;
      }
      const types = new Set(m.idxs.map((i) => DS.typeClass(s.events[i].event)));
      const bad = m.idxs.some((i) => warnErrors(s, s.events[i], i));
      const open = m.idxs.some((i) => DS.isEventOpen(s.key, i));
      const b = h('button', {
        type: 'button',
        tabindex: '-1',
        class: `tl-m tl-cl ${types.size === 1 ? [...types][0] : 'mixed'}${bad ? ' bad' : ''}${open ? ' open' : ''}`,
        style: `left:calc(${pct(s.events[m.idxs[0]].time)} - ${MARK_W / 2}px);top:${y}px;width:${clusterWidth(m.idxs.length)}px`,
        'data-c': mi,
        'data-from': m.idxs[0], // clusters are always contiguous (the events arrive in time order)
        'data-to': m.idxs[m.idxs.length - 1],
        'data-tip': `c:${mi}`,
        'aria-label': `Cluster of ${m.idxs.length} events`,
      }, String(m.idxs.length));
      m.idxs.forEach((i) => current.byIdx.set(i, b));
      return b;
    });

    // Axis: ticks with labels, and the end time (or "now") at the far right.
    const endLabel = s.closed ? dur(span) : 'now';
    const endW = endLabel.length * 6.5 + 6;
    const tickEls = grid.list
      .filter((v) => v === 0 || (v / span) * W < W - endW - 12)
      .map((v) => h('span', { class: `tl-tick${v === 0 ? ' first' : ''}`, style: `left:${((v / span) * 100).toFixed(3)}%` }, tickLabel(v, grid.step, span)));
    tickEls.push(h('span', { class: `tl-tick end${s.closed ? '' : ' now'}`, title: s.closed ? `Lasted ${dur(span)}` : 'The stream is open' }, endLabel));

    const focused = el.contains(document.activeElement);
    el.replaceChildren(
      h('div', { class: 'tl-info' },
        h('span', { class: 'tl-sum' }, summaryText(s, st, end)),
        h('span', { class: 'tl-legend', 'aria-hidden': 'true' },
          h('i', { class: 'elements' }), 'elements', h('i', { class: 'signals' }), 'signals', h('i', { class: 'other' }), 'other',
          st.gaps.length ? [h('i', { class: 'gap' }), `pause ≥ ${dur(st.thr).replace(/,0+ s$/, ' s')}`] : null)),
      h('div', {
        class: `tl-plot${s.closed ? '' : ' live'}`,
        style: `height:${height}px`,
        tabindex: '0',
        role: 'group',
        'aria-label': `Timeline: ${DS.plural(st.n, 'event', 'events')}. Arrow keys move, Enter opens.`,
      }, h('div', { class: 'tl-in' }, gridEls, gapEls, lineEls, markEls)),
      h('div', { class: 'tl-axis' }, tickEls),
    );
    current.end = end;
    current.lines = lines;
    current.gaps = st.gaps;
    current.s = s;

    if (current.hl != null) current.byIdx.get(current.hl)?.classList.add('hl');
    if (focused) {
      const plot = el.querySelector('.tl-plot');
      const target = current.focusKey && el.querySelector(`[data-tip="${current.focusKey}"]`);
      (target || plot).focus({ preventScroll: true });
    }
    // The tooltip survives a redraw (the marker under the mouse was replaced).
    if (tipFor) {
      const node = el.querySelector(`[data-tip="${tipFor}"]`);
      if (node) showTipFor(node, null);
      else hideTip();
    }
  }

  function signature(s) {
    const lc = DS.lifecycle?.entries?.(s)?.length ?? 0;
    let open = '';
    let bad = 0;
    if (s.events.length < 3000) {
      for (let i = 0; i < s.events.length; i++) {
        if (DS.isEventOpen(s.key, i)) open += `${i},`;
        if (warnErrors(s, s.events[i], i)) bad++;
      }
    }
    return [s.key, s.events.length, s.closed?.time ?? 'open', lc, Math.round(plotWidth() / 8), open, bad, DS.filterQuery()].join('|');
  }

  const lastMouse = { x: 0, y: 0 };
  function showTipFor(node, ev) {
    const s = current.s;
    if (!s) return;
    const key = node.getAttribute('data-tip');
    const [kind, n] = [key[0], Number(key.slice(2))];
    let content = null;
    if (kind === 'i') content = eventTip(s, n);
    else if (kind === 'c') content = current.marks[n] && clusterTip(s, current.marks[n].idxs);
    else if (kind === 'l') {
      const l = current.lines?.[n];
      content = l && l.title.split('\n').map((t, i) => h('div', { class: i ? 'tl-muted' : null }, t));
    } else if (kind === 'g') {
      const g = current.gaps?.[n];
      content = g && h('div', {}, gapTitle(g, s));
    }
    if (!content) return hideTip();
    tip.replaceChildren(...[content].flat(3).filter(Boolean));
    tipFor = key;
    if (ev) {
      lastMouse.x = ev.clientX;
      lastMouse.y = ev.clientY;
    }
    const r = node.getBoundingClientRect();
    const x = ev || kind === 'g' || kind === 'l' ? lastMouse.x : r.left + r.width / 2;
    placeFloating(tip, kind === 'i' || kind === 'c' ? r.left + r.width / 2 : x, r.bottom);
  }

  function makeEl() {
    const el = h('div', { class: 'tl' });
    el.addEventListener('mouseover', (e) => {
      const node = e.target.closest('[data-tip]');
      if (node && el.contains(node)) showTipFor(node, e);
    });
    el.addEventListener('mousemove', (e) => {
      lastMouse.x = e.clientX;
      lastMouse.y = e.clientY;
      const node = e.target.closest('[data-tip]');
      if (node && (node.classList.contains('tl-gap') || node.classList.contains('tl-lc'))) showTipFor(node, e);
    });
    el.addEventListener('mouseout', (e) => {
      const to = e.relatedTarget?.closest?.('[data-tip]');
      if (!to || !el.contains(to)) hideTip();
    });
    el.addEventListener('click', (e) => {
      const s = current.s;
      const node = e.target.closest('.tl-m');
      if (!s || !node) return;
      e.stopPropagation();
      if (node.hasAttribute('data-i')) {
        hideTip();
        DS.revealEvent(s.key, Number(node.getAttribute('data-i')));
      } else {
        const m = current.marks[Number(node.getAttribute('data-c'))];
        if (m) popState?.key === s.key && popState.idxs[0] === m.idxs[0] ? closePop() : openPop(s, m.idxs, node);
      }
    });
    // Keyboard: arrow keys between markers, Enter/space opens, Home/End to the first/last.
    el.addEventListener('keydown', (e) => {
      const s = current.s;
      if (!s || !e.target.closest('.tl-plot')) return;
      const nodes = [...el.querySelectorAll('.tl-m')].sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      if (!nodes.length) return;
      const i = nodes.indexOf(document.activeElement);
      let next = null;
      if (e.key === 'ArrowRight') next = nodes[Math.min(nodes.length - 1, i + 1)];
      else if (e.key === 'ArrowLeft') next = nodes[Math.max(0, i === -1 ? 0 : i - 1)];
      else if (e.key === 'Home') next = nodes[0];
      else if (e.key === 'End') next = nodes[nodes.length - 1];
      else if ((e.key === 'Enter' || e.key === ' ') && i !== -1) {
        e.preventDefault();
        nodes[i].click();
        return;
      } else if (e.key === 'Escape') {
        hideTip();
        return;
      }
      if (next) {
        e.preventDefault();
        next.focus();
        current.focusKey = next.getAttribute('data-tip');
        showTipFor(next, null);
      }
    });
    el.addEventListener('focusout', (e) => {
      if (!el.contains(e.relatedTarget)) {
        if (!e.relatedTarget || !pop.contains(e.relatedTarget)) current.focusKey = null;
        if (tipFor && !el.matches(':hover')) hideTip();
      }
    });
    new ResizeObserver(() => {
      if (!el.isConnected || !el.clientWidth || !current.s) return;
      if (Math.abs(plotWidth() - current.width) > 6) {
        current.sig = signature(current.s);
        paint(current.s);
      }
    }).observe(el);
    return el;
  }

  function renderCard(s) {
    if (!s.events.length && !s.contentType.includes('text/event-stream')) return null;
    const end = s.closed ? s.closed.time : Date.now();
    const st = stats(s, end);
    if (current.key !== s.key || !current.el) {
      current.key = s.key;
      current.el ||= makeEl();
      current.sig = null;
      current.hl = null;
      current.focusKey = null;
      hideTip();
      closePop();
    }
    const sig = signature(s);
    if (sig !== current.sig) {
      current.sig = sig;
      current.s = s;
      paint(s);
    }
    return DS.card('timeline', 'Timeline', summaryText(s, st, end), null, current.el);
  }

  DS.hook('cards', { order: 25, render: renderCard });

  // Hovering over an event in the list highlights its marker in the timeline.
  DS.hook('eventHover', (s, e, idx, entering) => {
    if (s.key !== current.key) return;
    current.byIdx.get(current.hl)?.classList.remove('hl');
    current.hl = entering ? idx : null;
    if (entering) current.byIdx.get(idx)?.classList.add('hl');
  });

  // ---------- updating open streams ----------
  let timer = null;
  function wantTimer() {
    const s = DS.selectedStream;
    return !!(s && !s.closed && s.key === current.key && DS.activeView === 'requests' && current.el?.isConnected && !document.hidden);
  }
  function ensureTimer() {
    const want = wantTimer();
    if (want && !timer) timer = setInterval(tick, TICK_MS);
    else if (!want && timer) {
      clearInterval(timer);
      timer = null;
    }
  }
  function tick() {
    if (!wantTimer()) return ensureTimer();
    paint(current.s);
  }
  document.addEventListener('visibilitychange', ensureTimer);

  DS.hook('afterRender', () => {
    ensureTimer();
    if (tipFor && !current.el?.isConnected) hideTip();
    if (popState && (DS.selected !== popState.key || DS.activeView !== 'requests')) closePop();
    if (DS.activeView === 'timeline') ensureWfTimer();
  });
  DS.hook('clear', () => {
    hideTip();
    closePop();
    current.key = null;
    current.sig = null;
    current.s = null;
  });

  // ---------- global view: waterfall ----------
  const COMPRESS_MIN = 3000; // silent periods longer than this (with no open requests) are compressed
  let wfRoot = null;
  let wfTimer = null;
  let wfAxisW = 0;

  function wfStreams() {
    const q = DS.filterQuery();
    const onlyDs = DS.ui.onlyDs?.checked;
    return DS.rows.filter((r) => r.kind === 'page' || ((!onlyDs || r.s.datastar) && DS.matches(r.s, q)));
  }

  // A time axis where long silent periods are compressed into a narrow strip.
  function buildScale(list, now) {
    const iv = list.map((s) => [s.time, s.closed ? s.closed.time : now]).sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [a, b] of iv) {
      const last = merged.at(-1);
      if (last && a <= last[1] + COMPRESS_MIN) last[1] = Math.max(last[1], b);
      else merged.push([a, b]);
    }
    const activeTotal = merged.reduce((n, [a, b]) => n + Math.max(b - a, 1), 0);
    const breakLen = Math.max(activeTotal * 0.04, 50);
    const segs = [];
    let v = 0;
    merged.forEach(([a, b], i) => {
      if (i) {
        const prev = merged[i - 1][1];
        segs.push({ t0: prev, t1: a, v0: v, v1: v + breakLen, brk: true });
        v += breakLen;
      }
      const len = Math.max(b - a, 1);
      segs.push({ t0: a, t1: b, v0: v, v1: v + len, brk: false });
      v += len;
    });
    const total = Math.max(v, 1);
    const map = (t) => {
      if (!segs.length) return 0;
      if (t <= segs[0].t0) return 0;
      for (const sg of segs) {
        if (t <= sg.t1) return (sg.v0 + ((t - sg.t0) / Math.max(sg.t1 - sg.t0, 1)) * (sg.v1 - sg.v0)) / total;
      }
      return 1;
    };
    return { map, segs, total, start: merged[0]?.[0] ?? now };
  }

  // Lines for the events in a row. Events that land on (almost) the same pixel are merged into one group, and
  // the group is split vertically by type (elements on top, then signals, then other). That way both elements and signals are visible
  // when they arrive in the same millisecond, instead of the last one covering the first.
  const WF_TYPES = ['elements', 'signals', 'other'];
  const WF_NEAR = 2; // px
  function wfTicks(s, sc, width) {
    const groups = [];
    let g = null;
    s.events.forEach((e) => {
      const f = sc.map(e.time);
      const px = f * width;
      if (!g || px - g.px > WF_NEAR) {
        g = { px, f, types: new Map() };
        groups.push(g);
      }
      const type = DS.typeClass(e.event);
      g.types.set(type, (g.types.get(type) || 0) + 1);
    });
    const out = [];
    for (const gr of groups) {
      const types = [...gr.types.keys()].sort((a, b) => WF_TYPES.indexOf(a) - WF_TYPES.indexOf(b));
      const n = types.length;
      types.forEach((type, k) => {
        const style = `left:${(gr.f * 100).toFixed(3)}%${n > 1 ? `;top:${(4 + (14 * k) / n).toFixed(2)}px;height:${(14 / n).toFixed(2)}px` : ''}`;
        out.push(h('i', { class: `wf-ev ${type}${n > 1 ? ' split' : ''}`, style, 'data-n': gr.types.get(type) }));
      });
    }
    return out;
  }

  function wfRender(container) {
    const rows = wfStreams();
    const list = rows.filter((r) => r.kind === 'stream').map((r) => r.s);
    if (!wfRoot) {
      wfRoot = h('div', { class: 'wf' });
      new ResizeObserver(() => wfRoot.isConnected && DS.activeView === 'timeline' && measureWf(DS.ui.viewHost)).observe(wfRoot);
    }
    if (container.firstChild !== wfRoot || container.childNodes.length !== 1) container.replaceChildren(wfRoot);
    if (!list.length) {
      wfRoot.replaceChildren(h('div', { class: 'empty-state' }, h('h2', {}, 'No requests to show'), h('p', {}, 'The timeline shows all requests on a shared time axis. Trigger a Datastar request on the page.')));
      return;
    }
    const now = Date.now();
    const sc = buildScale(list, now);
    const pct = (t) => `${(sc.map(t) * 100).toFixed(3)}%`;
    const width = wfAxisW || Math.max(100, (wfRoot.clientWidth || DS.ui.viewHost.clientWidth || 900) * 0.68 - 16);

    // Ticks: relative time from the first request, only in active parts, and no closer than about 70 px.
    const realActive = sc.segs.filter((sg) => !sg.brk).reduce((n, sg) => n + (sg.t1 - sg.t0), 0);
    const step = niceStep(Math.max(realActive, 1) / Math.max(2, Math.floor(width / 90)));
    const tickEls = [];
    let lastPx = -Infinity;
    for (const sg of sc.segs) {
      if (sg.brk) {
        tickEls.push(h('span', { class: 'wf-brk-lbl', style: `left:${((sg.v0 + sg.v1) / 2 / sc.total * 100).toFixed(3)}%`, title: `Silent period of ${dur(sg.t1 - sg.t0)} (compressed)` }, `⋯ ${dur(sg.t1 - sg.t0)}`));
        lastPx = (sg.v1 / sc.total) * width;
        continue;
      }
      const first = Math.ceil((sg.t0 - sc.start) / step) * step;
      for (let v = first; sc.start + v <= sg.t1 && tickEls.length < 80; v += step) {
        const px = sc.map(sc.start + v) * width;
        if (px - lastPx < 70 || (v > 0 && px > width - 22)) continue;
        lastPx = px;
        tickEls.push(h('span', { class: `tl-tick${v === 0 ? ' first' : ''}`, style: `left:${pct(sc.start + v)}` }, v === 0 ? DS.clock(sc.start).slice(0, 8) : `+${tickLabel(v, step, realActive)}`));
      }
    }
    const brkEls = sc.segs.filter((sg) => sg.brk).map((sg) => h('div', { class: 'wf-brk', style: `left:${(sg.v0 / sc.total * 100).toFixed(3)}%;width:${((sg.v1 - sg.v0) / sc.total * 100).toFixed(3)}%` }));

    const rowEls = rows.map((r) => {
      if (r.kind === 'page') return h('div', { class: 'wf-nav', title: r.url }, h('span', {}, `↻ ${DS.displayPath(r.url)}`), h('span', { class: 'tl-muted' }, DS.clock(r.time)));
      const s = r.s;
      const end = s.closed ? s.closed.time : now;
      const state = !s.closed ? 'live' : DS.isErrorClose(s) || (s.status ?? 0) >= 400 ? 'error' : 'ok';
      const a = sc.map(s.time);
      const b = sc.map(end);
      const evEls = wfTicks(s, sc, width);
      const lc = (DS.lifecycle?.timelineEntries?.(s) || []).filter((x) => x.kind !== 'info');
      const lcEls = lc.map((x) => h('i', { class: `wf-lc ${x.kind}`, style: `left:${pct(x.time)}`, title: `${x.label} ${rel(x.time - s.time)}` }));
      const retry = s.meta.retry;
      return h('div', {
        class: `wf-row${DS.selected === s.key ? ' selected' : ''}`,
        'data-key': s.key,
        title: `${s.method} ${s.url}\n${s.status ?? '…'} · ${s.closed ? `${s.closed.reason} after ${dur(end - s.time)}` : `open for ${dur(end - s.time)}`} · ${DS.plural(s.events.length, 'event', 'events')}\nClick to show the details`,
        onclick: () => {
          DS.select(s.key);
          DS.showView('requests');
        },
      },
        h('span', { class: 'wf-label' },
          h('span', { class: `method ${s.method}` }, s.method),
          h('span', { class: 'wf-path' }, DS.displayPath(s.url)),
          retry ? h('span', { class: 'lc-badge' }, `↻ ${retry.attempt}`) : null),
        h('span', { class: 'wf-track' },
          h('span', { class: `wf-bar ${state}`, style: `left:${(a * 100).toFixed(3)}%;width:max(2px, ${((b - a) * 100).toFixed(3)}%)` }),
          evEls, lcEls),
        h('span', { class: 'wf-dur' }, s.closed ? dur(end - s.time) : 'open'),
      );
    });

    const live = list.filter((s) => !s.closed).length;
    const totalReal = (list.reduce((m, s) => Math.max(m, s.closed ? s.closed.time : now), 0)) - sc.start;
    wfRoot.replaceChildren(
      h('div', { class: 'wf-head' },
        h('span', {}, `${DS.plural(list.length, 'request', 'requests')} over ${dur(totalReal)}${live ? ` · ${live} open` : ''}`),
        sc.segs.some((sg) => sg.brk) ? h('span', { class: 'tl-muted' }, `silent periods over ${dur(COMPRESS_MIN)} are compressed (⋯)`) : null,
        h('span', { class: 'tl-legend' }, h('i', { class: 'elements' }), 'elements', h('i', { class: 'signals' }), 'signals', h('i', { class: 'other' }), 'other')),
      h('div', { class: 'wf-axis-row' }, h('span', { class: 'wf-label' }), h('span', { class: 'wf-axis' }, tickEls), h('span', { class: 'wf-dur' })),
      h('div', { class: 'wf-rows' },
        h('div', { class: 'wf-brks', 'aria-hidden': 'true' }, h('span', { class: 'wf-label' }), h('span', { class: 'wf-track' }, brkEls), h('span', { class: 'wf-dur' })),
        rowEls),
    );
  }

  // Measure the axis after rendering; redraw once if the estimate was wrong (the ticks depend on the width).
  function measureWf(container) {
    const w = wfRoot?.querySelector('.wf-axis')?.clientWidth;
    if (w && Math.abs(w - wfAxisW) > 8) {
      wfAxisW = w;
      wfRender(container);
    }
  }

  function ensureWfTimer() {
    const want = DS.activeView === 'timeline' && !document.hidden && [...DS.streams.values()].some((s) => !s.closed);
    if (want && !wfTimer) wfTimer = setInterval(() => (DS.activeView === 'timeline' && wfRoot?.isConnected ? wfRender(DS.ui.viewHost) : null, ensureWfTimer()), 500);
    else if (!want && wfTimer) {
      clearInterval(wfTimer);
      wfTimer = null;
    }
  }

  // The core renders the view on every message; with many requests about five times a second is enough.
  let wfLast = 0;
  let wfPending = null;
  function wfShow(c) {
    const now = performance.now();
    if (now - wfLast < 200) {
      wfPending ||= setTimeout(() => {
        wfPending = null;
        if (DS.activeView === 'timeline') wfShow(c);
      }, 200 - (now - wfLast));
      return;
    }
    wfLast = now;
    wfRender(c);
    measureWf(c);
    ensureWfTimer();
  }

  DS.addView({
    id: 'timeline',
    label: 'Timeline',
    render: wfShow,
    onShow: () => {
      hideTip();
      closePop();
      wfLast = 0;
    },
    onHide: () => setTimeout(ensureWfTimer, 0),
  });

  // For use in tests and by other features.
  DS.timeline = { stats, dur, summaryText: (s) => summaryText(s, stats(s, s.closed ? s.closed.time : Date.now()), s.closed ? s.closed.time : Date.now()) };
})();
