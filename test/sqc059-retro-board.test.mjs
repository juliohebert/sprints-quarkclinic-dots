// SQC-059 — Quadro de retrospectiva: modelo e armazenamento. Só dados fictícios.
import test from 'node:test';
import assert from 'node:assert/strict';
import {COLUMNS, LIMITS, applyAction, cleanText, createBoard, isBoard, isSprintId, viewFor} from '../retro/board.mjs';
import {createRetroStore, boardKey} from '../retro/store.mjs';
import {createLocalBucket} from '../local/local-store.mjs';

const key = (n) => String(n).padStart(24, '0').replace(/\d/g, (d) => 'abcdef0123'[Number(d) % 10]);
const ana = {key: 'a'.repeat(24), name: 'Ana Exemplo', facilitator: true};
const bia = {key: 'b'.repeat(24), name: 'Bia Exemplo', facilitator: false};
const caio = {key: 'c'.repeat(24), name: 'Caio Exemplo', facilitator: false};
const NOW = '2026-01-08T15:00:00.000Z';
const fresh = () => createBoard({sprintId: '102', name: 'Retrospectiva da sprint 102', actor: ana, now: NOW}).board;
const run = (board, action, actor, now = NOW) => applyAction(board, action, actor, now);

test('criar quadro: só facilitador, ID numérico da sprint e nome válido', () => {
  const board = fresh();
  assert.equal(isBoard(board), true);
  assert.deepEqual([board.sprintId, board.state, board.showAuthors, board.cards.length], ['102', 'open', true, 0]);
  assert.equal(createBoard({sprintId: '102', name: 'x', actor: bia, now: NOW}).status, 403);
  for (const sprintId of ['', 'abc', '1/../2', '1234567890', null, 12.5]) assert.equal(createBoard({sprintId, name: 'x', actor: ana, now: NOW}).error, 'invalid_sprint', String(sprintId));
  for (const name of ['', '   ', 'x'.repeat(LIMITS.boardName + 1), 42, null]) assert.equal(createBoard({sprintId: '102', name, actor: ana, now: NOW}).error, 'invalid_name');
  assert.equal(isSprintId('102'), true);
  assert.deepEqual(COLUMNS.map((c) => c.id), ['good', 'improve', 'actions']);
});

test('texto: controles, direção invertida e espaços são neutralizados; limites respeitados', () => {
  assert.equal(cleanText('  oi ‮  mundo\n\u0000x ', 50), 'oi mundo x');
  assert.equal(cleanText('a'.repeat(280), 280)?.length, 280);
  assert.equal(cleanText('a'.repeat(281), 280), null);
  for (const bad of ['', '   \n ', '\u0000‮', 5, null, undefined, {}]) assert.equal(cleanText(bad, 280), null);
  assert.equal(cleanText('<img src=x onerror=alert(1)>', 280), '<img src=x onerror=alert(1)>', 'HTML é guardado como texto puro (a tela usa textContent)');
});

test('cartões: adicionar, editar, excluir — autor ou facilitador; validações', () => {
  let board = run(fresh(), {type: 'add', col: 'good', text: 'Entrega no prazo'}, bia).board;
  assert.equal(board.cards[0].id, 'c1');
  assert.equal(board.cards[0].authorName, 'Bia Exemplo');
  assert.equal(run(board, {type: 'add', col: 'nope', text: 'x'}, bia).error, 'invalid_column');
  assert.equal(run(board, {type: 'add', col: 'good', text: ''}, bia).error, 'invalid_text');
  assert.equal(run(board, {type: 'edit', id: 'c1', text: 'Outro'}, caio).status, 403, 'outra pessoa não edita');
  assert.equal(run(board, {type: 'delete', id: 'c1'}, caio).status, 403);
  assert.equal(run(board, {type: 'edit', id: 'c9', text: 'x'}, bia).status, 404);
  board = run(board, {type: 'edit', id: 'c1', text: 'Entrega no prazo, com testes'}, bia).board;
  assert.equal(board.cards[0].text, 'Entrega no prazo, com testes');
  const byFacilitator = run(board, {type: 'edit', id: 'c1', text: 'Moderado'}, ana);
  assert.equal(byFacilitator.board.cards[0].text, 'Moderado');
  assert.equal(run(board, {type: 'delete', id: 'c1'}, ana).board.cards.length, 0);
  assert.equal(run(board, {type: 'delete', id: 'c1'}, bia).board.cards.length, 0);
  assert.equal(run(board, {type: 'explodir'}, ana).error, 'invalid_action');
  assert.equal(run(board, null, ana).error, 'invalid_action');
});

test('ações não alteram o objeto de entrada e o ator precisa ter chave válida', () => {
  const board = fresh();
  const before = JSON.stringify(board);
  run(board, {type: 'add', col: 'good', text: 'x'}, bia);
  assert.equal(JSON.stringify(board), before);
  assert.equal(run(board, {type: 'add', col: 'good', text: 'x'}, {key: 'zz', name: 'x'}).status, 403);
  assert.equal(run(board, {type: 'add', col: 'good', text: 'x'}, null).status, 403);
  assert.equal(run({version: 9}, {type: 'add', col: 'good', text: 'x'}, bia).error, 'invalid_board');
});

test('limites: 200 cartões e 5 votos por pessoa; voto alterna', () => {
  let board = fresh();
  for (let i = 0; i < LIMITS.cards; i += 1) board = run(board, {type: 'add', col: 'good', text: 'Cartão ' + i}, bia).board;
  assert.equal(run(board, {type: 'add', col: 'good', text: 'a mais'}, bia).error, 'board_full');
  for (let i = 1; i <= 5; i += 1) board = run(board, {type: 'vote', id: 'c' + i}, caio).board;
  assert.equal(run(board, {type: 'vote', id: 'c6'}, caio).error, 'vote_limit');
  assert.equal(viewFor(board, caio).votesLeft, 0);
  board = run(board, {type: 'vote', id: 'c1'}, caio).board; // remover voto
  assert.equal(viewFor(board, caio).votesLeft, 1);
  assert.equal(run(board, {type: 'vote', id: 'c6'}, caio).board.cards[5].votes.length, 1);
  assert.equal(run(board, {type: 'vote', id: 'c6'}, bia).board.cards[5].votes.length, 1, 'votos de pessoas diferentes somam');
});

test('encerrar/reabrir: só facilitador; encerrado não aceita cartões, edição, exclusão nem votos', () => {
  let board = run(fresh(), {type: 'add', col: 'actions', text: 'Revisar a definição de pronto'}, bia).board;
  board = run(board, {type: 'vote', id: 'c1'}, caio).board;
  assert.equal(run(board, {type: 'close'}, bia).status, 403);
  board = run(board, {type: 'close'}, ana, '2026-01-09T10:00:00.000Z').board;
  assert.deepEqual([board.state, board.closedAt], ['closed', '2026-01-09T10:00:00.000Z']);
  for (const action of [{type: 'add', col: 'good', text: 'x'}, {type: 'edit', id: 'c1', text: 'x'}, {type: 'delete', id: 'c1'}, {type: 'vote', id: 'c1'}]) assert.equal(run(board, action, ana).error, 'board_closed');
  assert.equal(run(board, {type: 'close'}, ana).error, 'board_closed');
  assert.equal(run(board, {type: 'reopen'}, bia).status, 403);
  const reopened = run(board, {type: 'reopen'}, ana).board;
  assert.deepEqual([reopened.state, reopened.closedAt], ['open', null]);
  assert.equal(run(reopened, {type: 'reopen'}, ana).error, 'board_open');
});

test('visão: autores só quando permitido; resumo final no mesmo quadro; ordenação por votos', () => {
  let board = fresh();
  for (const [col, text, actor] of [['good', 'A', bia], ['good', 'B', caio], ['improve', 'C', bia], ['actions', 'D', caio], ['actions', 'E', bia]]) board = run(board, {type: 'add', col, text}, actor).board;
  board = run(board, {type: 'vote', id: 'c2'}, bia).board;
  board = run(board, {type: 'vote', id: 'c2'}, caio).board;
  board = run(board, {type: 'vote', id: 'c4'}, ana).board;
  const open = viewFor(board, bia);
  assert.equal(open.summary, null);
  assert.deepEqual(open.columns[0].cards.map((c) => c.text), ['B', 'A'], 'mais votado primeiro');
  assert.equal(open.columns[0].cards[0].author, 'Caio Exemplo');
  assert.equal(open.columns[0].cards[1].mine, true);
  assert.equal(open.columns[0].cards[0].voted, true);
  assert.equal(run(board, {type: 'settings', showAuthors: false}, bia).status, 403);
  const hidden = run(board, {type: 'settings', showAuthors: false}, ana).board;
  assert.equal(JSON.stringify(viewFor(hidden, bia)).includes('Caio Exemplo'), false, 'nenhum nome na visão');
  assert.equal(viewFor(hidden, bia).columns[0].cards[1].mine, true, 'a pessoa ainda reconhece os próprios cartões');
  assert.equal(run(board, {type: 'settings', showAuthors: 'sim'}, ana).error, 'invalid_settings');
  const closed = viewFor(run(board, {type: 'close'}, ana).board, bia);
  assert.deepEqual(closed.summary.top[0].cards.map((c) => c.text), ['B']);
  assert.deepEqual(closed.summary.actions.map((c) => c.text), ['D', 'E']);
  assert.equal(closed.sprintId, '102');
  // a visão nunca expõe chaves de pessoa
  assert.equal(/[0-9a-f]{24}/.test(JSON.stringify(closed).replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '')), false);
});

test('armazenamento: criação única, atualização com compare-and-swap e novas tentativas', async () => {
  const bucket = createLocalBucket();
  const store = createRetroStore(bucket);
  assert.equal(await store.read('102'), null);
  assert.equal(await store.create(fresh()), true);
  assert.equal(await store.create(fresh()), false, 'não recria');
  assert.equal((await store.read('102')).board.name, 'Retrospectiva da sprint 102');
  assert.equal(await store.read('abc'), null);
  assert.equal((await store.update('999', () => ({board: fresh()}))).status, 404);
  const added = await store.update('102', (board) => run(board, {type: 'add', col: 'good', text: 'Um'}, bia));
  assert.equal(added.board.cards.length, 1);
  assert.equal((await store.update('102', (board) => run(board, {type: 'add', col: 'x', text: 'Um'}, bia))).error, 'invalid_column');
  // escritas simultâneas não se perdem
  await Promise.all(Array.from({length: 8}, (_, i) => store.update('102', (board) => run(board, {type: 'add', col: 'improve', text: 'Paralelo ' + i}, bia))));
  assert.equal((await store.read('102')).board.cards.length, 9);
  // conflito persistente vira erro explícito (sem perda silenciosa)
  const stubborn = {get: (k) => bucket.get(k), put: async () => null};
  assert.equal((await createRetroStore(stubborn, {retries: 2}).update('102', (board) => ({board}))).error, 'write_conflict');
  // documento corrompido ou de outra sprint não é aceito
  await bucket.put(boardKey('7'), JSON.stringify({...fresh(), sprintId: '8'}));
  assert.equal(await store.read('7'), null);
  await bucket.put(boardKey('9'), '{"version":1}');
  assert.equal(await store.read('9'), null);
});
