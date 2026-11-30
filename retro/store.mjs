// Armazenamento do quadro sobre o contrato "bucket" já usado pelo projeto (get/put com compare-and-swap):
// arquivo local (local/local-store.mjs) em desenvolvimento e PostgreSQL (local/postgres-store.mjs) na hospedagem.
// Cada quadro é UM documento (`retro/v1/<sprint>`); concorrência por etag, com novas tentativas.
import {isBoard, isSprintId} from './board.mjs';

export const boardKey = (sprintId) => 'retro/v1/' + sprintId;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createRetroStore(bucket, {retries = 12} = {}) {
  async function read(sprintId) {
    if (!isSprintId(sprintId)) return null;
    const object = await bucket.get(boardKey(sprintId));
    if (!object) return null;
    const board = await object.json();
    return isBoard(board) && board.sprintId === String(sprintId) ? {board, etag: object.etag} : null;
  }

  /** Cria uma única vez; devolve false se já existe. */
  async function create(board) {
    const saved = await bucket.put(boardKey(board.sprintId), JSON.stringify(board), {onlyIf: {etagDoesNotMatch: '*'}});
    return Boolean(saved);
  }

  /** mutate(board) => {board} | {error,status}. Repete em caso de conflito de gravação. */
  async function update(sprintId, mutate) {
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const current = await read(sprintId);
      if (!current) return {error: 'board_not_found', status: 404};
      const result = mutate(current.board);
      if (result.error) return result;
      const saved = await bucket.put(boardKey(sprintId), JSON.stringify(result.board), {onlyIf: {etagMatches: current.etag}});
      if (saved) return {board: result.board};
      await pause(Math.random() * 15); // desempata quem escreveu junto
    }
    return {error: 'write_conflict', status: 409};
  }

  return {read, create, update};
}
