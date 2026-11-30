// Adaptador PostgreSQL do armazenamento ("bucket") exigido pelo Worker.
//
//   get(chave)                        -> {etag, text(), json()} | null
//   put(chave, texto, {onlyIf?})      -> {etag} | null          (null = condição não satisfeita; nada gravado)
//
// Mesmo contrato de local/local-store.mjs (suíte test-support/storage-contract.mjs). O Worker não conhece PostgreSQL.
// Cada operação é UMA instrução SQL atômica (compare-and-swap no banco); não há transação de várias instruções
// nem lock de sessão, portanto funciona com PgBouncer em modo transação (endpoint "pooled" do Neon).
//
// Segurança: a connection string só existe aqui e em `loadPostgresConfig`; nenhum erro, log ou mensagem a inclui.
import {createHash} from 'node:crypto';
import pg from 'pg';

const {Pool} = pg;
const maxValueBytes = 32 * 1024 * 1024;
const ambientes = new Set(['real', 'demo']);
const schemaPattern = /^[a-z_][a-z0-9_]{0,40}$/;
/** Nome da tabela, com schema opcional (identificador validado e entre aspas). Sem schema, vale o search_path do servidor. */
export function tableName(schema) {
  if (schema === undefined || schema === null) return 'armazenamento_objetos';
  if (typeof schema !== 'string' || !schemaPattern.test(schema)) throw new PostgresStoreError('schema_invalido');
  return '"' + schema + '".armazenamento_objetos';
}
const keyPattern = /^[!-~]{1,200}$/;
const etagOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 32);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Erro sanitizado: só um código fixo (e, quando houver, o SQLSTATE); nunca a mensagem original do driver. */
export class PostgresStoreError extends Error {
  constructor(code, sqlState = null) {
    super(code);
    this.name = 'PostgresStoreError';
    this.code = code;
    if (sqlState) this.sqlState = sqlState;
  }
}

const safeState = (error) => (typeof error?.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : null);
// SQLSTATE de classe 08 (conexão), 57P (desligamento), 53 (recursos) e erros de rede do Node: resultado possivelmente ambíguo.
const transientNode = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN']);
function isConnectionFailure(error) {
  const state = safeState(error);
  if (state) return state.startsWith('08') || state.startsWith('57P') || state === '53300';
  return transientNode.has(error?.code) || /timeout|terminated|Connection/i.test(String(error?.message ?? ''));
}

/**
 * Lê só variáveis não secretas do ambiente além de DATABASE_URL. Devolve {ok:false, code} sem revelar valores.
 * TLS: hosts que não sejam loopback exigem sslmode=require|verify-ca|verify-full na própria URL.
 */
export function loadPostgresConfig(env = process.env) {
  const raw = String(env.DATABASE_URL ?? '').trim();
  if (!raw || /[<>]/.test(raw)) return {ok: false, code: 'database_url_ausente'};
  let url;
  try { url = new URL(raw); } catch { return {ok: false, code: 'database_url_invalida'}; }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname) return {ok: false, code: 'database_url_invalida'};
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname);
  const sslmode = url.searchParams.get('sslmode');
  // Exceção explícita e estreita (hospedagem): rede PRIVADA do provedor, por exemplo o endereço interno do Postgres do Render
  // (nome de um só rótulo, sem ponto). Só vale com DATABASE_PRIVATE_NETWORK=1; qualquer nome com ponto continua exigindo TLS.
  const privateNetwork = !loopback && String(env.DATABASE_PRIVATE_NETWORK ?? '').trim() === '1' && !url.hostname.includes('.') && !url.hostname.includes(':');
  if (!loopback && !privateNetwork && !['require', 'verify-ca', 'verify-full'].includes(sslmode ?? '')) return {ok: false, code: 'tls_obrigatorio'};
  const integer = (name, fallback, min, max) => {
    const value = String(env[name] ?? '').trim();
    if (!value) return fallback;
    const number = Number(value);
    return Number.isInteger(number) && number >= min && number <= max ? number : null;
  };
  const poolMax = integer('DATABASE_POOL_MAX', 5, 1, 20);
  const queryTimeoutMs = integer('DATABASE_QUERY_TIMEOUT_MS', 15000, 1000, 120000);
  const connectTimeoutMs = integer('DATABASE_CONNECT_TIMEOUT_MS', 10000, 1000, 60000);
  if ([poolMax, queryTimeoutMs, connectTimeoutMs].includes(null)) return {ok: false, code: 'parametro_de_pool_invalido'};
  const schema = String(env.DATABASE_SCHEMA ?? '').trim();
  if (schema && !schemaPattern.test(schema)) return {ok: false, code: 'schema_invalido'};
  const config = {loopback, privateNetwork, poolMax, queryTimeoutMs, connectTimeoutMs, schema: schema || null};
  // Não enumerável: JSON.stringify, spread e console.log não mostram a connection string.
  Object.defineProperty(config, 'connectionString', {value: raw, enumerable: false});
  return {ok: true, config};
}

/** Resumo seguro para mensagens (sem host, usuário, senha ou banco). */
export const describePostgresConfig = (config) =>
  'pool máximo ' + config.poolMax + ', timeout de consulta ' + config.queryTimeoutMs + ' ms, TLS ' + (config.loopback ? 'dispensado (loopback)' : config.privateNetwork ? 'dispensado (rede privada do provedor)' : 'exigido com verificação do certificado')
  + ', schema ' + (config.schema ? 'dedicado' : 'padrão');

/**
 * Fora do loopback o `sslmode` é sempre reescrito para verify-full (certificado e nome do servidor verificados).
 * Isso fixa o comportamento seguro mesmo que a URL traga `require`/`verify-ca` (o `pg` 8 já os trata assim, mas a
 * versão 9 passará à semântica mais fraca do libpq) e evita o aviso de depreciação do driver.
 */
export function secureConnectionString(config) {
  if (config.loopback || config.privateNetwork) return config.connectionString;
  const url = new URL(config.connectionString);
  url.searchParams.set('sslmode', 'verify-full');
  url.searchParams.delete('uselibpqcompat');
  return url.href;
}

/** Pool limitado. A string de conexão traz o sslmode; erros do pool são engolidos (não registram parâmetros). */
export function createPostgresPool(config) {
  const pool = new Pool({
    connectionString: secureConnectionString(config),
    max: config.poolMax,
    connectionTimeoutMillis: config.connectTimeoutMs,
    query_timeout: config.queryTimeoutMs,
    idleTimeoutMillis: 10_000,
    allowExitOnIdle: true,
    application_name: 'sprints-quarkclinic',
  });
  pool.on('error', () => {}); // conexão ociosa derrubada: o próximo uso abre outra; nada é impresso
  return pool;
}

/**
 * Armazenamento sobre um Pool do `pg`. `ambiente` ('real' | 'demo') isola os dados na mesma tabela.
 * `retries`: tentativas adicionais após falha de conexão (leituras e escritas condicionais são seguras de repetir).
 */
export function createPostgresBucket({pool, ambiente, schema, retries = 2, retryDelayMs = 150}) {
  if (!ambientes.has(ambiente)) throw new PostgresStoreError('ambiente_invalido');
  const table = tableName(schema);

  const checkKey = (key) => { if (typeof key !== 'string' || !keyPattern.test(key)) throw new PostgresStoreError('chave_invalida'); };

  async function query(text, values) {
    try {
      return await pool.query(text, values);
    } catch (error) {
      if (isConnectionFailure(error)) throw Object.assign(new PostgresStoreError('postgres_indisponivel', safeState(error)), {ambiguous: true});
      throw new PostgresStoreError('postgres_erro', safeState(error));
    }
  }

  async function read(key) {
    const result = await query('SELECT conteudo, etag FROM ' + table + ' WHERE ambiente = $1 AND chave = $2', [ambiente, key]);
    return result.rows[0] ?? null;
  }

  async function withRetries(operation) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try { return await operation(attempt); } catch (error) {
        if (!error?.ambiguous) throw error;
        lastError = error;
        if (attempt < retries) await sleep(retryDelayMs * 2 ** attempt);
      }
    }
    throw new PostgresStoreError('postgres_indisponivel', lastError?.sqlState ?? null);
  }

  return {
    async get(key) {
      checkKey(key);
      const row = await withRetries(() => read(key));
      if (!row) return null;
      const text = row.conteudo;
      return {etag: row.etag, text: async () => text, json: async () => JSON.parse(text)};
    },

    async put(key, value, options = {}) {
      checkKey(key);
      const text = String(value);
      if (text.includes('\u0000')) throw new PostgresStoreError('valor_invalido'); // PostgreSQL não aceita NUL em text
      if (Buffer.byteLength(text) > maxValueBytes) throw new PostgresStoreError('valor_grande_demais');
      const condition = options?.onlyIf ?? {};
      const absent = condition.etagDoesNotMatch;
      const expected = condition.etagMatches;
      // O local ignora outros valores; aqui um valor não suportado é recusado para nunca perder uma condição.
      if (absent !== undefined && absent !== '*') throw new PostgresStoreError('condicao_nao_suportada');
      if (expected !== undefined && typeof expected !== 'string') throw new PostgresStoreError('condicao_nao_suportada');
      if (absent === '*' && expected !== undefined) return null; // "não existe" e "existe com este etag" são incompatíveis
      const etag = etagOf(text);

      const attempt = async () => {
        if (expected !== undefined) {
          return (await query(
            `UPDATE ${table} SET conteudo = $3, etag = $4, versao = versao + 1, atualizado_em = now()
              WHERE ambiente = $1 AND chave = $2 AND etag = $5 RETURNING etag`,
            [ambiente, key, text, etag, expected])).rows[0] ?? null;
        }
        if (absent === '*') {
          return (await query(
            `INSERT INTO ${table} (ambiente, chave, conteudo, etag) VALUES ($1, $2, $3, $4)
             ON CONFLICT (ambiente, chave) DO NOTHING RETURNING etag`,
            [ambiente, key, text, etag])).rows[0] ?? null;
        }
        return (await query(
          `INSERT INTO ${table} (ambiente, chave, conteudo, etag) VALUES ($1, $2, $3, $4)
           ON CONFLICT (ambiente, chave) DO UPDATE
             SET conteudo = EXCLUDED.conteudo, etag = EXCLUDED.etag, versao = ${table}.versao + 1, atualizado_em = now()
           RETURNING etag`,
          [ambiente, key, text, etag])).rows[0] ?? null;
      };

      // Falha de conexão pode ter acontecido DEPOIS do commit. Nunca se reenvia às cegas: após uma falha ambígua,
      // lê-se a chave; se o etag atual é o do conteúdo pretendido, a gravação aconteceu (o etag é o hash do texto).
      let ambiguous = false;
      for (let tries = 0; tries <= retries; tries++) {
        try {
          const row = await attempt();
          if (row) return {etag: row.etag};
          if (ambiguous) {
            const current = await withRetries(() => read(key));
            if (current?.etag === etag) return {etag};
          }
          return null;
        } catch (error) {
          if (!error?.ambiguous) throw error;
          ambiguous = true;
          if (tries === retries) break;
          await sleep(retryDelayMs * 2 ** tries);
          try {
            const current = await read(key);
            if (current?.etag === etag && (expected === undefined || current.etag !== expected)) return {etag};
          } catch { /* ainda indisponível: a próxima tentativa decide */ }
        }
      }
      throw new PostgresStoreError('postgres_indisponivel');
    },
  };
}
