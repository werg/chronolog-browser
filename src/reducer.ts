// SPDX-License-Identifier: MIT
// The shared browser's topic, folded by every member: who hosts, who may act, which page is open,
// and every click and edit on it. The log keeps all of them, and where the contents of each page are;
// the state holds the open page's actions. Sharing that is not recorded runs through this too, in the
// hoster's tab.
export const BROWSER_REDUCER_SOURCE: string = `
const MAX_OPS = 4096, MAX_SEATS = 64, MAX_PAGES = 64, MAX_TEXT = 65536, MAX_PINS = 64, MAX_MARKS = 128, MAX_LENSES = 16, MAX_BOARD = 64;
const KINDS = ['click', 'text', 'check', 'select', 'key', 'drag', 'wheel', 'back', 'media', 'dnd'];
const EMPTY = { version: 2, host: null, hostSession: null, since: 0, newcomers: 'controller', seats: {}, page: null, pages: [], ops: [], opSeq: 0, pins: [], marks: [], lenses: [], board: [] };

const base = s => (s && typeof s === 'object' && s.version === 2 ? { pins: [], marks: [], lenses: [], board: [], ...s } : EMPTY);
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
      const seats = (s.host === author || input.keepRoom === true) ? s.seats : {};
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

    // Shared shortlist pins & votes: anyone in the room may pin, vote, or remove their own pin.
    if (cmd === 'pin') {
      if (!has(s.seats, author) && author !== s.host) return no('seat_required');
      const url = text(input.url, 4096);
      if (!url) return no('invalid_pin');
      const id = text(input.id, 80) || (author.slice(0, 8) + '-' + atMs);
      const title = text(input.title, 160) || url;
      const note = text(input.note, 240);
      const existing = s.pins.find(p => p.url === url);
      if (existing) {
        const pins = s.pins.map(p => (p.id === existing.id ? { ...p, title, ...(note ? { note } : {}) } : p));
        return ok({ pins });
      }
      const pin = { id, url, title, ...(note ? { note } : {}), by: author, atMs, votes: [author] };
      return ok({ pins: [...s.pins, pin].slice(-MAX_PINS) });
    }
    if (cmd === 'unpin') {
      const target = s.pins.find(p => p.id === input.id);
      if (!target) return ok({});
      if (target.by !== author && author !== s.host) return no('host_only');
      return ok({ pins: s.pins.filter(p => p.id !== input.id) });
    }
    if (cmd === 'vote') {
      if (!has(s.seats, author) && author !== s.host) return no('seat_required');
      const pins = s.pins.map(p => {
        if (p.id !== input.id) return p;
        const hasVote = p.votes.includes(author);
        return { ...p, votes: hasVote ? p.votes.filter(v => v !== author) : [...p.votes, author] };
      });
      return ok({ pins });
    }
    if (cmd === 'mark') {
      if (!has(s.seats, author) && author !== s.host) return no('seat_required');
      if (!s.page) return no('not_sharing');
      const label = text(input.label, 120) || 'Bookmarked moment';
      const id = text(input.id, 80) || (author.slice(0, 8) + '-' + s.opSeq);
      const mark = { id, pageId: s.page.id, opSeq: s.opSeq, label, by: author, atMs };
      return ok({ marks: [...s.marks, mark].slice(-MAX_MARKS) });
    }

    // Shared multiplayer Web Lenses: controllers/host may apply, toggle, or remove adaptations for everyone.
    if (cmd === 'lens') {
      if (!mayAct(s, author)) return no('seat_required');
      const action = text(input.action, 20) || 'upsert';
      const id = text(input.id || (input.lens && input.lens.id), 80);
      if (!id) return no('invalid_lens');
      if (action === 'remove') {
        const target = s.lenses.find(l => l.id === id);
        if (!target) return ok({});
        if (target.author !== author && !mayAct(s, author)) return no('seat_required');
        return ok({ lenses: s.lenses.filter(l => l.id !== id) });
      }
      if (action === 'toggle') {
        if (!s.lenses.some(l => l.id === id)) return ok({});
        return ok({ lenses: s.lenses.map(l => (l.id === id ? { ...l, enabled: Boolean(input.enabled) } : l)) });
      }
      const raw = input.lens && typeof input.lens === 'object' ? input.lens : null;
      if (!raw || JSON.stringify(raw).length > 32768) return no('too_large');
      const lens = {
        id,
        name: text(raw.name, 80) || id,
        description: text(raw.description, 240),
        policy: raw.policy === 'autonomous' ? 'autonomous' : 'readonly',
        ...(typeof raw.css === 'string' ? { css: raw.css.slice(0, 16384) } : {}),
        ...(Array.isArray(raw.hides) ? { hides: raw.hides.slice(0, 32).map(x => text(x, 200)).filter(Boolean) } : {}),
        ...(Array.isArray(raw.blurs) ? { blurs: raw.blurs.slice(0, 32).map(x => text(x, 200)).filter(Boolean) } : {}),
        ...(Array.isArray(raw.actionGuards) ? {
          actionGuards: raw.actionGuards.slice(0, 16).map(g => ({
            id: text(g && g.id, 60) || 'guard',
            selector: text(g && g.selector, 200),
            ...(g && g.label ? { label: text(g.label, 80) } : {}),
            message: text(g && g.message, 200) || 'Confirm this action?',
          })).filter(g => g.selector),
        } : {}),
        enabled: raw.enabled !== false,
        author,
        ...(raw.signature && typeof raw.signature === 'object' ? { signature: raw.signature } : {}),
      };
      const exists = s.lenses.some(l => l.id === id);
      const lenses = exists ? s.lenses.map(l => (l.id === id ? lens : l)) : [...s.lenses, lens].slice(-MAX_LENSES);
      return ok({ lenses });
    }

    // Multi-tab Synthesis Canvas / comparison board: clip, vote, annotate, and remove cards across sites.
    if (cmd === 'board-add') {
      if (!has(s.seats, author) && author !== s.host) return no('seat_required');
      const raw = input.card && typeof input.card === 'object' ? input.card : input;
      const url = text(raw.url, 4096);
      const title = text(raw.title, 160);
      if (!url || !title) return no('invalid_card');
      if (JSON.stringify(raw).length > 16384) return no('too_large');
      const id = text(raw.id, 80) || (author.slice(0, 8) + '-' + atMs);
      const card = {
        id,
        tabId: text(raw.tabId, 80),
        url,
        site: text(raw.site, 120),
        title,
        ...(raw.subtitle ? { subtitle: text(raw.subtitle, 160) } : {}),
        ...(raw.price ? { price: text(raw.price, 40) } : {}),
        ...(typeof raw.priceValue === 'number' && Number.isFinite(raw.priceValue) ? { priceValue: raw.priceValue } : {}),
        ...(typeof raw.rating === 'number' && Number.isFinite(raw.rating) ? { rating: raw.rating } : {}),
        ...(raw.image ? { image: text(raw.image, 2048) } : {}),
        ...(raw.snippet ? { snippet: text(raw.snippet, 300) } : {}),
        ...(raw.anchor && typeof raw.anchor === 'object' ? { anchor: raw.anchor } : {}),
        ...(raw.attributes && typeof raw.attributes === 'object' ? {
          attributes: Object.fromEntries(Object.entries(raw.attributes).slice(0, 12).map(([k, v]) => [text(k, 40), text(String(v ?? ''), 100)]).filter(([k, v]) => k && v)),
        } : {}),
        tags: Array.isArray(raw.tags) ? raw.tags.slice(0, 8).map(t => text(t, 40)).filter(Boolean) : [],
        notes: text(raw.notes, 300),
        votes: { [author]: 1 },
        addedBy: author,
        addedAt: atMs,
      };
      return ok({ board: [...s.board.filter(c => c.id !== id), card].slice(-MAX_BOARD) });
    }
    if (cmd === 'board-vote') {
      if (!has(s.seats, author) && author !== s.host) return no('seat_required');
      const delta = input.delta === -1 ? -1 : 1;
      const board = s.board.map(c => {
        if (c.id !== input.id) return c;
        const nextVotes = { ...(c.votes || {}) };
        if (nextVotes[author] === delta) delete nextVotes[author];
        else nextVotes[author] = delta;
        return { ...c, votes: nextVotes };
      });
      return ok({ board });
    }
    if (cmd === 'board-note') {
      if (!has(s.seats, author) && author !== s.host) return no('seat_required');
      const board = s.board.map(c => (c.id === input.id ? {
        ...c,
        ...(input.notes !== undefined ? { notes: text(input.notes, 300) } : {}),
        ...(Array.isArray(input.tags) ? { tags: input.tags.slice(0, 8).map(t => text(t, 40)).filter(Boolean) } : {}),
      } : c));
      return ok({ board });
    }
    if (cmd === 'board-remove') {
      const target = s.board.find(c => c.id === input.id);
      if (!target) return ok({});
      if (target.addedBy !== author && author !== s.host) return no('host_only');
      return ok({ board: s.board.filter(c => c.id !== input.id) });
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
    if (req && req.query === 'marks') return args.pageId ? s.marks.filter(m => m.pageId === args.pageId) : s.marks;
    return { host: s.host, hostSession: s.hostSession, since: s.since || 0, newcomers: s.newcomers, page: s.page, seats: s.seats, opSeq: s.opSeq, pins: s.pins, marks: s.marks, lenses: s.lenses, board: s.board };
  },
};
`
