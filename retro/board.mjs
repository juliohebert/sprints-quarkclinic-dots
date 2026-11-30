// Quadro da retrospectiva (modelo puro): sem rede, sem armazenamento, sem relógio global.
// Um quadro por sprint, no mesmo endereço antes e depois de encerrado (o resumo final é o próprio quadro encerrado).
//
// Privacidade: o quadro guarda só o necessário. A identidade do autor é uma chave derivada (HMAC) calculada fora
// deste módulo; o nome de exibição só é mostrado aos participantes quando `showAuthors` está ligado.

export const BOARD_VERSION = 1;
export const COLUMNS = [
  {id: 'good', title: 'O que foi bom'},
  {id: 'improve', title: 'O que pode melhorar'},
  {id: 'actions', title: 'Como melhorar'}
];
export const LIMITS = {text: 280, cards: 200, votesPerPerson: 5, boardName: 120, displayName: 80};

const columnIds = new Set(COLUMNS.map((column) => column.id));
const sprintIdPattern = /^\d{1,9}$/;
const keyPattern = /^[0-9a-f]{24}$/;

export const isSprintId = (value) => sprintIdPattern.test(String(value ?? ''));

// controles C0/C1, separadores de linha/parágrafo, caracteres de largura zero e de direção (evitam texto que se disfarça)
const UNSAFE = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069]', 'g');
/** Texto de cartão/nome: sem caracteres de controle, espaços normalizados, no comprimento permitido. */
export function cleanText(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.normalize('NFC').replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  return text.length >= 1 && text.length <= max ? text : null;
}

const fail = (code, status = 400) => ({error: code, status});

export function createBoard({sprintId, name, actor, now}) {
  if (!isSprintId(sprintId)) return fail('invalid_sprint');
  const title = cleanText(name, LIMITS.boardName);
  if (!title) return fail('invalid_name');
  if (!actor?.facilitator) return fail('forbidden', 403);
  return {board: {
    version: BOARD_VERSION, sprintId: String(sprintId), name: title, state: 'open', showAuthors: true,
    createdAt: now, createdByKey: actor.key, closedAt: null, nextCard: 1, cards: []
  }};
}

export function isBoard(value) {
  return Boolean(value) && value.version === BOARD_VERSION && isSprintId(value.sprintId) && typeof value.name === 'string'
    && ['open', 'closed'].includes(value.state) && typeof value.showAuthors === 'boolean' && Array.isArray(value.cards)
    && value.cards.every((card) => /^c\d{1,6}$/.test(card.id) && columnIds.has(card.col) && typeof card.text === 'string'
      && keyPattern.test(card.authorKey) && Array.isArray(card.votes) && card.votes.every((key) => keyPattern.test(key)));
}

/**
 * Aplica uma ação ao quadro e devolve {board} (novo objeto) ou {error, status}.
 * actor = {key, name, facilitator}. Nada é alterado no objeto recebido.
 */
export function applyAction(board, action, actor, now) {
  if (!isBoard(board)) return fail('invalid_board', 500);
  if (!actor || !keyPattern.test(actor.key ?? '')) return fail('forbidden', 403);
  const next = structuredClone(board);
  const open = next.state === 'open';
  const findCard = (id) => next.cards.find((card) => card.id === id);
  const canTouch = (card) => card.authorKey === actor.key || actor.facilitator === true;

  switch (action?.type) {
    case 'add': {
      if (!open) return fail('board_closed', 409);
      if (!columnIds.has(action.col)) return fail('invalid_column');
      const text = cleanText(action.text, LIMITS.text);
      if (!text) return fail('invalid_text');
      if (next.cards.length >= LIMITS.cards) return fail('board_full', 409);
      next.cards.push({
        id: 'c' + next.nextCard++, col: action.col, text, authorKey: actor.key,
        authorName: cleanText(actor.name ?? '', LIMITS.displayName) ?? 'Participante', createdAt: now, votes: []
      });
      return {board: next};
    }
    case 'edit': {
      if (!open) return fail('board_closed', 409);
      const card = findCard(action.id);
      if (!card) return fail('card_not_found', 404);
      if (!canTouch(card)) return fail('forbidden', 403);
      const text = cleanText(action.text, LIMITS.text);
      if (!text) return fail('invalid_text');
      card.text = text;
      return {board: next};
    }
    case 'delete': {
      if (!open) return fail('board_closed', 409);
      const card = findCard(action.id);
      if (!card) return fail('card_not_found', 404);
      if (!canTouch(card)) return fail('forbidden', 403);
      next.cards = next.cards.filter((item) => item !== card);
      return {board: next};
    }
    case 'vote': {
      if (!open) return fail('board_closed', 409);
      const card = findCard(action.id);
      if (!card) return fail('card_not_found', 404);
      if (card.votes.includes(actor.key)) {
        card.votes = card.votes.filter((key) => key !== actor.key);
        return {board: next};
      }
      const used = next.cards.filter((item) => item.votes.includes(actor.key)).length;
      if (used >= LIMITS.votesPerPerson) return fail('vote_limit', 409);
      card.votes.push(actor.key);
      return {board: next};
    }
    case 'close':
    case 'reopen': {
      if (!actor.facilitator) return fail('forbidden', 403);
      if (action.type === 'close') {
        if (!open) return fail('board_closed', 409);
        next.state = 'closed';
        next.closedAt = now;
      } else {
        if (open) return fail('board_open', 409);
        next.state = 'open';
        next.closedAt = null;
      }
      return {board: next};
    }
    case 'settings': {
      if (!actor.facilitator) return fail('forbidden', 403);
      if (typeof action.showAuthors !== 'boolean') return fail('invalid_settings');
      next.showAuthors = action.showAuthors;
      return {board: next};
    }
    default:
      return fail('invalid_action');
  }
}

/** Visão para um participante: só o necessário; autor só quando o quadro mostra autores. */
export function viewFor(board, actor) {
  const byVotes = (a, b) => b.votes - a.votes || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id, 'pt-BR', {numeric: true});
  const cards = board.cards.map((card) => ({
    id: card.id, col: card.col, text: card.text, votes: card.votes.length, createdAt: card.createdAt,
    mine: card.authorKey === actor.key, voted: card.votes.includes(actor.key),
    author: board.showAuthors ? card.authorName : null
  }));
  const columns = COLUMNS.map((column) => ({id: column.id, title: column.title, cards: cards.filter((card) => card.col === column.id).sort(byVotes)}));
  const used = board.cards.filter((card) => card.votes.includes(actor.key)).length;
  return {
    sprintId: board.sprintId, name: board.name, state: board.state, showAuthors: board.showAuthors,
    createdAt: board.createdAt, closedAt: board.closedAt, totalCards: cards.length,
    votesLeft: Math.max(0, LIMITS.votesPerPerson - used), limits: LIMITS, columns,
    summary: board.state === 'closed' ? {
      top: columns.map((column) => ({id: column.id, title: column.title, cards: column.cards.filter((card) => card.votes > 0).slice(0, 3)})),
      actions: columns.find((column) => column.id === 'actions').cards
    } : null
  };
}
