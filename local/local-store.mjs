// Armazenamento local com a interface mínima do R2 usada pelo Worker:
// get(chave) -> {etag, json(), text()} | null
// put(chave, texto, {onlyIf}) -> {etag} | null  (null = condição falhou)
// Memória por padrão; com `dir`, grava arquivos 0600 em diretório 0700.
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync} from 'node:fs';
import {join} from 'node:path';

const etagOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 32);

export function createLocalBucket({ dir = null, mode = null } = {}) {
  const memory = new Map();
  if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fileFor = (key) => join(dir, encodeURIComponent(key) + '.json');
  // Um diretório pertence a um único modo ("real"); nunca se mistura com outro conteúdo.
  if (dir && mode) {
    const marker = join(dir, '_mode');
    if (existsSync(marker)) {
      if (readFileSync(marker, 'utf8') !== mode) throw new Error('store_mode_mismatch');
    } else if (readdirSync(dir).length > 0) {
      throw new Error('store_not_empty');
    } else {
      writeFileSync(marker, mode, { mode: 0o600 });
    }
  }

  function read(key) {
    if (!dir) return memory.get(key) ?? null;
    return existsSync(fileFor(key)) ? readFileSync(fileFor(key), 'utf8') : null;
  }
  function write(key, text) {
    if (!dir) { memory.set(key, text); return; }
    const target = fileFor(key);
    writeFileSync(target + '.tmp', text, { mode: 0o600 });
    renameSync(target + '.tmp', target);
  }

  return {
    async get(key) {
      const text = read(key);
      if (text === null) return null;
      return { etag: etagOf(text), text: async () => text, json: async () => JSON.parse(text) };
    },
    async put(key, value, options = {}) {
      const text = String(value);
      const current = read(key);
      const condition = options.onlyIf ?? {};
      if (condition.etagDoesNotMatch === '*' && current !== null) return null;
      if (condition.etagMatches !== undefined && (current === null || etagOf(current) !== condition.etagMatches)) return null;
      write(key, text);
      return { etag: etagOf(text) };
    },
  };
}
