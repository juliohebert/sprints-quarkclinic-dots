// Quadro da retrospectiva (navegador). Todo texto de usuário entra por textContent; nenhum HTML é montado a partir de dados.
const match = location.pathname.match(/^\/retro\/(\d{1,9})$/);
const sprintId = match ? match[1] : null;
const app = document.getElementById('app');
const statusLine = document.getElementById('status');
const whoLine = document.getElementById('who');
const logout = document.getElementById('logout');
const messages = {
  board_closed: 'O quadro está encerrado.', board_full: 'O quadro chegou ao limite de cartões.', vote_limit: 'Você usou todos os seus votos. Remova um voto para votar em outro cartão.',
  invalid_text: 'Escreva de 1 a 280 caracteres.', forbidden: 'Você não tem permissão para isso.', card_not_found: 'Esse cartão não existe mais.',
  rate_limited: 'Muitas ações em pouco tempo. Aguarde um instante.', write_conflict: 'Muita gente editando ao mesmo tempo. Tente de novo.',
  invalid_name: 'Informe um nome de 1 a 120 caracteres.', board_exists: 'O quadro desta sprint já existe.', request_not_allowed: 'Pedido recusado. Recarregue a página.'
};
let state = {board: null, me: null, canCreate: false, missing: false};
let busy = false;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function call(method, body) {
  const response = await fetch('/api/retro/' + sprintId, {
    method, credentials: 'same-origin', cache: 'no-store',
    headers: method === 'POST' ? {'x-retro': '1', 'Content-Type': 'application/json'} : {},
    body: method === 'POST' ? JSON.stringify(body) : undefined
  });
  if (response.status === 401) { location.assign('/auth/login?return_to=' + encodeURIComponent('/retro/' + sprintId)); return null; }
  const data = await response.json().catch(() => ({}));
  return {status: response.status, data};
}

function accept(result) {
  if (!result) return false;
  const {status, data} = result;
  if (data.me) state.me = data.me;
  if (status === 404 && data.error === 'board_not_found') { state = {...state, board: null, missing: true, canCreate: Boolean(data.canCreate)}; return true; }
  if (data.board) { state = {...state, board: data.board, missing: false}; }
  if (status >= 400) { statusLine.textContent = messages[data.error] ?? 'Não foi possível concluir a ação.'; return Boolean(data.board); }
  statusLine.textContent = '';
  return true;
}

async function act(body) {
  if (busy) return;
  busy = true;
  try { if (accept(await call('POST', body))) render(); } finally { busy = false; }
}

function draftsPending() {
  return [...document.querySelectorAll('textarea, input[type=text]')].some((field) => field.value.trim() !== '' && !field.dataset.keep);
}

function cardNode(card, board) {
  const item = el('li', null, 'card');
  const text = el('p', card.text, 'card-text');
  const meta = el('div', null, 'card-meta');
  if (card.author) meta.append(el('span', card.author, 'author'));
  const open = board.state === 'open';
  const vote = el('button', 'Votar · ' + card.votes, card.voted ? 'vote on' : 'vote');
  vote.type = 'button';
  vote.setAttribute('aria-pressed', String(card.voted));
  vote.disabled = !open;
  vote.addEventListener('click', () => act({type: 'vote', id: card.id}));
  meta.append(vote);
  item.append(text, meta);
  if (open && (card.mine || state.me?.facilitator)) {
    const tools = el('div', null, 'card-tools');
    const edit = el('button', 'Editar', 'ghost');
    edit.type = 'button';
    edit.addEventListener('click', () => {
      const area = el('textarea');
      area.value = card.text;
      area.maxLength = board.limits.text;
      area.setAttribute('aria-label', 'Editar cartão');
      area.dataset.keep = '1';
      const save = el('button', 'Salvar');
      save.type = 'button';
      save.addEventListener('click', () => act({type: 'edit', id: card.id, text: area.value}));
      const cancel = el('button', 'Cancelar', 'ghost');
      cancel.type = 'button';
      cancel.addEventListener('click', render);
      item.replaceChildren(area, el('div', null, 'card-tools'));
      item.lastChild.append(save, cancel);
      area.focus();
    });
    const remove = el('button', 'Excluir', 'ghost danger');
    remove.type = 'button';
    remove.addEventListener('click', () => { if (confirm('Excluir este cartão?')) act({type: 'delete', id: card.id}); });
    tools.append(edit, remove);
    item.append(tools);
  }
  return item;
}

function columnNode(column, board) {
  const section = el('section', null, 'column');
  section.dataset.column = column.id;
  section.append(el('h2', column.title + ' (' + column.cards.length + ')'));
  if (board.state === 'open') {
    const form = el('form', null, 'add');
    const area = el('textarea');
    area.maxLength = board.limits.text;
    area.rows = 2;
    area.placeholder = 'Escreva um cartão';
    area.setAttribute('aria-label', 'Novo cartão em ' + column.title);
    const submit = el('button', 'Adicionar');
    submit.type = 'submit';
    form.append(area, submit);
    form.addEventListener('submit', (event) => { event.preventDefault(); if (area.value.trim()) act({type: 'add', col: column.id, text: area.value}); });
    section.append(form);
  }
  const list = el('ul', null, 'cards');
  if (!column.cards.length) list.append(el('li', 'Nenhum cartão ainda.', 'empty'));
  for (const card of column.cards) list.append(cardNode(card, board));
  section.append(list);
  return section;
}

function summaryNode(board) {
  const box = el('section', null, 'summary');
  box.append(el('h2', 'Resumo final'));
  box.append(el('p', 'Quadro encerrado' + (board.closedAt ? ' em ' + new Date(board.closedAt).toLocaleString('pt-BR') : '') + '. O resumo fica neste mesmo endereço.', 'muted'));
  for (const group of board.summary.top) {
    box.append(el('h3', group.title));
    const list = el('ul');
    if (!group.cards.length) list.append(el('li', 'Sem cartões votados.', 'empty'));
    for (const card of group.cards) list.append(el('li', card.text + ' (' + card.votes + (card.votes === 1 ? ' voto' : ' votos') + ')'));
    box.append(list);
  }
  const actions = board.summary.actions;
  box.append(el('h3', 'Todas as ações combinadas (' + actions.length + ')'));
  const list = el('ul');
  if (!actions.length) list.append(el('li', 'Nenhuma ação registrada.', 'empty'));
  for (const card of actions) list.append(el('li', card.text));
  box.append(list);
  return box;
}

function boardNode(board) {
  const wrap = el('div', null, 'board');
  const head = el('div', null, 'head');
  head.append(el('h1', board.name), el('span', board.state === 'open' ? 'Aberto' : 'Encerrado', 'pill ' + board.state));
  const info = el('p', board.totalCards + (board.totalCards === 1 ? ' cartão' : ' cartões') + ' · ' + (board.state === 'open' ? 'Você ainda tem ' + board.votesLeft + (board.votesLeft === 1 ? ' voto' : ' votos') + '. ' : '')
    + (board.showAuthors ? 'Os nomes dos autores aparecem nos cartões.' : 'Os cartões não mostram o autor.'), 'muted');
  wrap.append(head, info);
  if (state.me?.facilitator) {
    const tools = el('div', null, 'facilitator');
    const toggle = el('button', board.state === 'open' ? 'Encerrar quadro' : 'Reabrir quadro');
    toggle.type = 'button';
    toggle.addEventListener('click', () => {
      if (board.state !== 'open' || confirm('Encerrar o quadro? Ninguém poderá adicionar nem votar até reabrir.')) act({type: board.state === 'open' ? 'close' : 'reopen'});
    });
    const label = el('label', null, 'switch');
    const box = el('input');
    box.type = 'checkbox';
    box.checked = board.showAuthors;
    box.addEventListener('change', () => act({type: 'settings', showAuthors: box.checked}));
    label.append(box, el('span', ' Mostrar o nome dos autores'));
    tools.append(toggle, label);
    wrap.append(tools);
  }
  const columns = el('div', null, 'columns');
  for (const column of board.columns) columns.append(columnNode(column, board));
  wrap.append(columns);
  if (board.summary) wrap.append(summaryNode(board));
  return wrap;
}

function missingNode() {
  const wrap = el('div', null, 'board');
  wrap.append(el('h1', 'Quadro da sprint ' + sprintId));
  if (!state.canCreate) {
    wrap.append(el('p', 'O quadro desta sprint ainda não foi criado. Peça a um facilitador para criá-lo.', 'muted'));
    return wrap;
  }
  const form = el('form', null, 'create');
  const input = el('input');
  input.type = 'text';
  input.maxLength = 120;
  input.value = 'Retrospectiva da sprint ' + sprintId;
  input.dataset.keep = '1';
  input.setAttribute('aria-label', 'Nome do quadro');
  const submit = el('button', 'Criar quadro');
  submit.type = 'submit';
  form.append(input, submit);
  form.addEventListener('submit', (event) => { event.preventDefault(); act({type: 'create', name: input.value}); });
  wrap.append(el('p', 'Este quadro ainda não existe. Como facilitador, você pode criá-lo.', 'muted'), form);
  return wrap;
}

function render() {
  whoLine.textContent = state.me ? state.me.name : '';
  logout.hidden = !state.me;
  app.replaceChildren(state.board ? boardNode(state.board) : state.missing ? missingNode() : el('p', 'Carregando o quadro…', 'muted'));
}

async function refresh() {
  try { if (accept(await call('GET'))) render(); } catch { statusLine.textContent = 'Sem conexão. Tentando de novo…'; }
}

logout.addEventListener('click', async () => {
  await fetch('/auth/logout', {method: 'POST', credentials: 'same-origin', headers: {'x-retro': '1'}});
  location.assign('/');
});

if (!sprintId) {
  app.replaceChildren(el('p', 'Endereço de quadro inválido.', 'muted'));
} else {
  await refresh();
  setInterval(() => { if (document.visibilityState === 'visible' && !busy && !draftsPending()) refresh(); }, 10000);
}
