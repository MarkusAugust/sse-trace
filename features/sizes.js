// Feature: sizes. Sizes of events, responses and sent signals. See ARCHITECTURE.md.
//
// All numbers are uncompressed UTF-8 bytes as they appear in the stream (gzip/brotli on the network is not included).
// An event is counted as the raw text plus the terminating blank line ("\n\n"), so the sum for a stream
// matches what the server wrote (except comment lines such as ": keepalive", which are not events).
// The numbers are cached in meta, so rendering costs next to nothing even with thousands of events.
(() => {
  const DS = window.DSPanel;
  const { h } = DS;

  // Shared threshold for "large signals" (also used by warnings).
  const LIMIT = 10 * 1024;
  const BODY_LIMIT = 200_000; // inject.js cuts the body at this length

  // Fast UTF-8 length without allocating (TextEncoder makes a copy of each string).
  function utf8Len(str) {
    if (!str) return 0;
    let n = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length && (str.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
        n += 4;
        i++;
      } else n += 3;
    }
    return n;
  }

  const fmt = (n) => DS.formatBytes(n);

  function eventBytes(e) {
    if (e.meta.bytes == null) e.meta.bytes = utf8Len(e.raw) + 2;
    return e.meta.bytes;
  }

  // Received: the sum of the events (SSE) or the response text. Updated incrementally.
  function received(s) {
    const m = (s.meta.sizes ||= {});
    if (s.events.length) {
      if (m.evCount == null || m.evCount > s.events.length) {
        m.evCount = 0;
        m.evBytes = 0;
      }
      for (let i = m.evCount; i < s.events.length; i++) m.evBytes += eventBytes(s.events[i]);
      m.evCount = s.events.length;
      return { bytes: m.evBytes, events: s.events.length, kind: 'sse', truncated: false };
    }
    if (s.text != null) {
      if (m.textRef !== s.text) {
        m.textRef = s.text;
        m.textBytes = utf8Len(s.text);
      }
      return { bytes: m.textBytes, events: 0, kind: 'body', truncated: !!s.truncated };
    }
    return null;
  }

  // The signals sent: the `datastar` query parameter (GET/DELETE) or the body (POST/PUT/PATCH).
  // Returns { bytes, where: 'query'|'body', encodedBytes?, truncated } or null. URL and body do not change, so it is cached.
  function sent(s) {
    const m = (s.meta.sizes ||= {});
    if (m.sent !== undefined) return m.sent;
    let out = null;
    const url = DS.parseUrl(s.url);
    const q = url?.searchParams.get('datastar');
    if (q != null) {
      const enc = (s.url.match(/[?&]datastar=([^&#]*)/) || [])[1] || '';
      out = { bytes: utf8Len(q), where: 'query', encodedBytes: enc.length, truncated: false };
    } else if (s.datastar && s.bodyKind === 'text' && s.body != null) {
      out = { bytes: utf8Len(s.body), where: 'body', truncated: s.body.length >= BODY_LIMIT };
    }
    m.sent = out;
    return out;
  }

  const isLarge = (s) => (sent(s)?.bytes ?? 0) > LIMIT;

  DS.sizes = { LIMIT, utf8Len, eventBytes, received, sent, isLarge, format: fmt };

  // ---------- the event line: size on the right ----------
  DS.hook('eventBadge', (s, e) => {
    const n = eventBytes(e);
    return h('span', { class: 'sz-ev', title: `${n} bytes uncompressed (UTF-8, including the terminating blank line)` }, fmt(n));
  });

  // ---------- the list ----------
  DS.hook('streamSub', (s) => {
    const parts = [];
    const r = received(s);
    if (r && r.bytes) parts.push(`↓${r.truncated ? '≥' : ''}${fmt(r.bytes)}`);
    const sn = sent(s);
    if (sn && !isLarge(s)) parts.push(`↑${fmt(sn.bytes)}`);
    return parts.length ? parts.join(' · ') : null;
  });

  // Large sent signals are shown as a coloured badge by the path instead of in the subtext.
  DS.hook('streamBadge', (s) => {
    if (!isLarge(s)) return null;
    const sn = sent(s);
    return h('span', { class: 'sz-up-big', title: `Sent ${fmt(sn.bytes)} of signals (over ${fmt(LIMIT)}), uncompressed` }, `↑${fmt(sn.bytes)}`);
  });

  // ---------- Request ----------
  DS.hook('requestRows', (s) => {
    const sn = sent(s);
    if (!sn) return null;
    const big = sn.bytes > LIMIT;
    const where = sn.where === 'query' ? `in the datastar query parameter (URL-encoded ${fmt(sn.encodedBytes)})` : 'in the body';
    return DS.kv(
      'Signals sent',
      'uncompressed',
      h('span', { class: `sz-sent${big ? ' big' : ''}` },
        h('b', {}, `${sn.truncated ? '≥' : ''}${fmt(sn.bytes)}`),
        ` ${where}`,
        big ? h('span', { class: 'sz-over' }, ` · over the limit of ${fmt(LIMIT)}`) : null),
    );
  });

  // ---------- Response ----------
  DS.hook('responseRows', (s) => {
    const r = received(s);
    if (!r) return null;
    const text = r.kind === 'sse'
      ? `${fmt(r.bytes)} in ${DS.plural(r.events, 'event', 'events')}${s.closed ? '' : ' so far'}`
      : `${r.truncated ? 'at least ' : ''}${fmt(r.bytes)} of response text${r.truncated ? ' (truncated)' : ''}`;
    return DS.kv('Received', 'uncompressed', h('span', { class: 'sz-recv', title: `${r.bytes} bytes` }, text));
  });
})();
