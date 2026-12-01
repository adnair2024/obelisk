// Boards: named pages of cards, each with its own accent colour. One board is active
// for every screen at once (so voice and chat can switch what all screens show).
// Cards carry `board` (a board id); a card without one belongs to "main".
//
//   board  { id, name, accent, mode }  accent: '#rrggbb'; mode: ring (cards around the orb, the default) | flat
//   event  boards { boards: [board], active: id }
export const slugify = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);

export const ACCENTS = {
  amber: '#c9973f', gold: '#d8b25a', orange: '#d4794a', red: '#c4614b', rose: '#cf7896', violet: '#9b86d6',
  blue: '#6f9bd8', cyan: '#4fb3c9', teal: '#4fa99a', green: '#8fa86a', lime: '#a9c25a', ice: '#a9bed6',
};
export const MAIN = 'main';
export const MODES = ['ring', 'flat'];
const MAX_BOARDS = 24;

const bad = (msg, code = 400) => Object.assign(new Error(msg), { code });
const parseMode = (m) => { if (!MODES.includes(m)) throw bad(`mode must be ${MODES.join(' or ')}`); return m; };

// A preset name or a hex colour -> '#rrggbb'. Anything else is refused.
export function parseAccent(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (ACCENTS[s]) return ACCENTS[s];
  const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/.exec(s);
  if (!m) throw bad(`accent must be a hex colour like #4fb3c9 or one of: ${Object.keys(ACCENTS).join(', ')}`);
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
  return `#${h}`;
}

// Did the user's message name this board? Models fill optional arguments with guesses ("main",
// a made-up name), so a board a model picks is only honoured when the user said it. Matches any
// distinctive word of the name ("my workout board" names "Workout Plan").
const FILLER = new Set(['board', 'boards', 'the', 'my', 'a', 'an', 'on', 'to', 'of', 'and', 'page', 'tab']);
const words = (s) => String(s ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
export function namedIn(said, name) {
  const heard = new Set(words(said));
  const keys = words(name).filter((w) => !FILLER.has(w));
  return keys.length > 0 && keys.some((w) => heard.has(w));
}

const cleanName = (v) => String(v ?? '').replace(/[\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);

export function createBoards({ state, emit, store }) {
  const saved = store.getKV('boards');
  state.boards = Array.isArray(saved) && saved.length ? saved : [{ id: MAIN, name: 'Main', accent: ACCENTS.amber }];
  if (!state.boards.some((b) => b.id === MAIN)) state.boards.unshift({ id: MAIN, name: 'Main', accent: ACCENTS.amber });
  const act = store.getKV('activeBoard');
  state.activeBoard = state.boards.some((b) => b.id === act) ? act : MAIN;

  const announce = (boards = state.boards, active = state.activeBoard) => emit({ type: 'boards', boards, active });
  const boardOf = (card) => card.board || MAIN;

  // By id, by name (any case), or by slug; "kitchen board" and "the kitchen" also match.
  function find(ref) {
    const r = String(ref ?? '').trim().toLowerCase().replace(/^the\s+/, '').replace(/\s+board$/, '');
    if (!r) return null;
    return state.boards.find((b) => b.id === r) || state.boards.find((b) => b.name.toLowerCase() === r) || state.boards.find((b) => b.id === slugify(r)) || null;
  }
  function need(ref) { const b = find(ref); if (!b) throw bad(`no board "${ref}". Boards: ${state.boards.map((x) => x.name).join(', ')}`, 404); return b; }

  const api = {
    find, boardOf,
    list: () => state.boards.map((b) => ({ ...b, active: b.id === state.activeBoard, cards: Object.values(state.cards).filter((c) => boardOf(c) === b.id).length })),
    switchTo(ref) { const b = need(ref); if (b.id !== state.activeBoard) announce(state.boards, b.id); return b; },
    step(dir) {
      const i = state.boards.findIndex((b) => b.id === state.activeBoard);
      const b = state.boards[(i + dir + state.boards.length) % state.boards.length];
      announce(state.boards, b.id); return b;
    },
    create({ name, accent, mode = 'ring', activate = true }) {
      const n = cleanName(name); if (!n) throw bad('board name required');
      if (find(n)) throw bad(`a board called "${n}" already exists`, 409);
      if (state.boards.length >= MAX_BOARDS) throw bad(`at most ${MAX_BOARDS} boards`);
      let id = slugify(n) || 'board', k = 2;
      while (state.boards.some((b) => b.id === id)) id = `${slugify(n) || 'board'}-${k++}`;
      const b = { id, name: n, accent: accent ? parseAccent(accent) : ACCENTS.amber, mode: parseMode(mode) };
      announce([...state.boards, b], activate ? id : state.activeBoard);
      return b;
    },
    update(ref, { name, accent, mode }) {
      const b = need(ref), next = { ...b };
      if (name != null) {
        const n = cleanName(name); if (!n) throw bad('board name required');
        const other = find(n); if (other && other.id !== b.id) throw bad(`a board called "${n}" already exists`, 409);
        next.name = n;
      }
      if (accent != null) next.accent = parseAccent(accent);
      if (mode != null) next.mode = parseMode(mode);
      announce(state.boards.map((x) => (x.id === b.id ? next : x)));
      return next;
    },
    // Removes the board and the cards on it. "main" always stays.
    remove(ref) {
      const b = need(ref); if (b.id === MAIN) throw bad('the main board cannot be deleted');
      for (const c of Object.values(state.cards)) if (boardOf(c) === b.id) emit({ type: 'card.remove', id: c.id });
      announce(state.boards.filter((x) => x.id !== b.id), state.activeBoard === b.id ? MAIN : state.activeBoard);
      return b;
    },
    moveCard(cardId, ref) {
      const c = state.cards[cardId]; if (!c) throw bad('no such card', 404);
      const b = need(ref);
      emit({ type: 'card', card: { ...c, board: b.id } });
      return b;
    },
    // Board for a card being shown.
    // From a turn (said = the user's message): the board on screen, unless the user named another
    // board (created if missing). A board the model chose that the user never mentioned is ignored,
    // and a re-used card id comes to the board on screen rather than changing out of sight.
    // Elsewhere (said undefined: uploads, API): explicit, else where the card is, else on screen.
    target(ref, cardId, said) {
      const r = ref != null ? String(ref).trim() : '';
      if (said === undefined) {
        if (r) return (find(r) || api.create({ name: r, activate: false })).id;
        return state.cards[cardId]?.board || state.activeBoard;
      }
      const b = r ? find(r) : null;
      if (r && namedIn(said, b ? b.name : r)) return (b || api.create({ name: r, activate: false })).id;
      return state.activeBoard;
    },
    // A board argument a model passed to a job tool (research, videos, analysis): kept only if the
    // user named that board, or asked for a new one; otherwise dropped (= the board on screen).
    pick(ref, said) {
      const r = ref != null ? String(ref).trim() : '';
      if (!r || said === undefined) return r || undefined;
      if (/^(new|new board)$/i.test(r)) return /\bnew\b/i.test(said) ? r : undefined;
      const b = find(r);
      return namedIn(said, b ? b.name : r) ? r : undefined;
    },
    // One line for the model: which board is on screen.
    onScreen() {
      const b = state.boards.find((x) => x.id === state.activeBoard) || state.boards[0];
      const n = Object.values(state.cards).filter((c) => (c.board || MAIN) === b.id).length;
      return `[Board on screen: "${b.name}", ${n} card${n === 1 ? '' : 's'}. New cards go there unless I name another board.]`;
    },
  };
  return api;
}
