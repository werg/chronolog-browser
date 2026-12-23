// SPDX-License-Identifier: MIT
// The shared browser's topic, folded by every member: who hosts, who may act, which page is open,
// and every click and edit on it. The log keeps all of them, and where the contents of each page are;
// the state holds the open page's actions. Sharing that is not recorded runs through this too, in the
// hoster's tab.
export const BROWSER_REDUCER_SOURCE: string = `
const MAX_OPS = 4096, MAX_SEATS = 64, MAX_PAGES = 64, MAX_TEXT = 65536;
const KINDS = ['click', 'text', 'check', 'select', 'key', 'drag', 'wheel', 'back'];
const EMPTY = { version: 2, host: null, hostSession: null, since: 0, newcomers: 'controller', seats: {}, page: null, pages: [], ops: [], opSeq: 0 };

const base = s => (s && typeof s === 'object' && s.version === 2 ? s : EMPTY);
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const role = v => (v === 'viewer' ? 'viewer' : 'controller');
const badKey = k => typeof k !== 'string' || !k || k.length > 8192 || k === '__proto__';
const no = code => ({ ok: false, code: 'browser:' + code });
const mayAct = (s, who) => who === s.host || (has(s.seats, who) && s.seats[who].role === 'controller');

export default {
  reduce(prev, tx, ctx) {
    const s = base(prev);
    const input = (tx && tx.payload) || {};
    const cmd = input.cmd || (tx && tx.intent);
    const author = (tx && tx.author) || 'unknown';
    const atMs = Number((tx && tx.authorTimestampMs) || 0);
    const ok = patch => ({ ok: true, state: { ...s, ...patch } });

    if (cmd === 'host') {
      if (s.host && s.host !== author && input.takeOver !== true) return no('host_taken');
      const seats = s.host === author ? s.seats : {};
      return ok({
        host: author, hostSession: text(input.session, 200) || null, newcomers: role(input.newcomers), since: Math.max(atMs, Number(input.since) || 0), page: null, ops: [],
        seats: { ...seats, [author]: { role: 'controller', label: text(input.label, 80), atMs } },
      });
    }
    if (cmd === 'join') {
      if (has(s.seats, author)) return ok({});
      if (badKey(author)) return no('invalid_member');
      if (Object.keys(s.seats).length >= MAX_SEATS) return no('room_full');
      return ok({ seats: { ...s.seats, [author]: { role: s.newcomers, label: text(input.label, 80), atMs } } });
    }
    if (cmd === 'op') {
      if (!mayAct(s, author)) return no('seat_required');
      if (!s.page || input.pageId !== s.page.id) return no('stale_page');
      if (typeof input.opId !== 'string' || !input.opId || input.opId.length > 80) return no('invalid_op');
      if (!KINDS.includes(input.kind)) return no('invalid_op');
      if (JSON.stringify(input).length > MAX_TEXT) return no('too_large');
      const twin = s.ops.find(o => o.opId === input.opId);
      if (twin) return twin.author === author ? ok({}) : no('op_id_taken');
      const { cmd: _cmd, ...op } = input;
      const ops = [...s.ops, { ...op, seq: s.opSeq + 1, author, atMs }];
      return ok({ opSeq: s.opSeq + 1, ops: ops.length > MAX_OPS ? ops.slice(-MAX_OPS) : ops });
    }

    // The end of a recording may arrive after its hoster stopped or someone else took over.
    if (cmd === 'keep') {
      const i = s.pages.map(p => p.id === input.pageId && p.host === author).lastIndexOf(true);
      if (i === -1) return no('unknown_page');
      if (!input.ref || typeof input.ref !== 'object' || JSON.stringify(input.ref).length > 2000) return no('invalid_content');
      return ok({ pages: s.pages.map((p, j) => (j === i ? { ...p, kept: (p.kept || 0) + 1 } : p)) });
    }

    if (author !== s.host) return no('host_only');
    if (cmd === 'unhost') return ok({ host: null, hostSession: null, page: null, ops: [] });
    if (cmd === 'page') {
      if (typeof input.id !== 'string' || !input.id || input.id.length > 80) return no('invalid_page');
      const page = { id: input.id, url: text(input.url, 8192), title: text(input.title, 300), author: text(input.by, 8192) || author, atMs, host: author };
      return ok({ page, ops: [], pages: [...s.pages, page].slice(-MAX_PAGES) });
    }
    if (cmd === 'seat') {
      if (badKey(input.member) || !has(s.seats, input.member)) return no('unknown_member');
      return ok({ seats: { ...s.seats, [input.member]: { ...s.seats[input.member], role: role(input.role) } } });
    }
    return no('unknown_command');
  },

  query(raw, req) {
    const s = base(raw);
    const args = (req && req.arguments) || {};
    if (req && req.query === 'ops') return s.ops.filter(o => o.pageId === args.pageId && o.seq > Number(args.after || 0));
    if (req && req.query === 'pages') return s.pages;
    return { host: s.host, hostSession: s.hostSession, since: s.since || 0, newcomers: s.newcomers, page: s.page, seats: s.seats, opSeq: s.opSeq };
  },
};
`
