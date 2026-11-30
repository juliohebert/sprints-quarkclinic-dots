// Provisionamento OFFLINE de contas para o Neon (sem Shell e sem domínio de e-mail). Gera SQL para o dono aplicar no SQL Editor do Neon.
// Não conecta a nada, não precisa de senha nem de pimenta: cada pessoa recebe um link de uso único e ELA escolhe a senha (o hash
// scrypt+sal+pimenta é feito pelo servidor, na hora). O SQL só contém o HASH do código do link, nunca o código.
//
// Estrutura gravada (a mesma que o servidor grava): tabela armazenamento_objetos, ambiente 'real',
//   chave 'auth/v1/user/<hash do e-mail>'  -> JSON da conta (status 'pending', senha vazia, token = hash do código + validade)
//   chave 'auth/v1/index'                  -> {"v":1,"users":[<hash do e-mail>, ...]}
// etag = primeiros 32 caracteres hexadecimais do sha256 do texto gravado (igual ao adaptador do servidor).
// Segurança do SQL: nunca altera conta que já esteja ativa/desativada (só renova convite de conta ainda pendente) e recusa terminar
// sem pelo menos um administrador ativo ou pendente.
import {createHash, randomBytes} from 'node:crypto';
import {GROUPS, cleanName, keyIdOf, normalizeEmail, validEmail} from './accounts.mjs';

export const MAX_USERS = 50;
export const DEFAULT_VALID_HOURS = 72;
export const MAX_VALID_HOURS = 168;

/** "email|Nome|admin,facilitator" -> {email, name, groups} ou {error}. */
export function parseUserSpec(spec) {
  const [rawEmail, rawName, rawGroups = 'member', ...extra] = String(spec ?? '').split('|');
  if (extra.length) return {error: 'formato_invalido'};
  const email = normalizeEmail(rawEmail);
  if (!validEmail(email)) return {error: 'invalid_email'};
  const name = cleanName(rawName);
  if (!name) return {error: 'invalid_name'};
  const groups = [...new Set(String(rawGroups).split(',').map((item) => item.trim()).filter(Boolean))];
  if (!groups.length || !groups.every((group) => GROUPS.includes(group))) return {error: 'invalid_groups'};
  return {email, name, groups};
}

/** Documento de conta PENDENTE (sem senha), idêntico ao que o servidor grava ao criar um convite. */
export function pendingAccount({email, name, groups}, {now = Date.now(), validHours = DEFAULT_VALID_HOURS} = {}) {
  const keyId = keyIdOf(email);
  const secret = randomBytes(32).toString('base64url');
  const doc = {v: 1, id: randomBytes(12).toString('hex'), email, name, groups, status: 'pending', hash: null, sv: 1, failed: 0, lockedUntil: null, lastLoginAt: null,
    token: {h: createHash('sha256').update(secret).digest('hex'), exp: now + validHours * 3_600_000, purpose: 'invite'}, createdAt: now, updatedAt: now};
  return {keyId, doc, token: keyId + '.' + secret};
}

const ETAG_SQL = (expression) => "left(encode(sha256(convert_to(" + expression + ", 'UTF8')), 'hex'), 32)";

/**
 * @param specs lista de "email|Nome|grupos"
 * @returns {ok:true, sql, links:[{email,name,groups,link}]} | {ok:false, error, detail}
 */
export function buildProvisioning(specs, {url, now = Date.now(), validHours = DEFAULT_VALID_HOURS, allowNoAdmin = false} = {}) {
  let base;
  try { base = new URL(url ?? ''); } catch { base = null; }
  if (!base || base.protocol !== 'https:' || base.pathname !== '/' || base.username || base.search) return {ok: false, error: 'invalid_url'};
  if (!Number.isInteger(validHours) || validHours < 1 || validHours > MAX_VALID_HOURS) return {ok: false, error: 'invalid_valid_hours'};
  if (!Array.isArray(specs) || !specs.length) return {ok: false, error: 'no_users'};
  if (specs.length > MAX_USERS) return {ok: false, error: 'too_many_users'};
  const accounts = [];
  for (const spec of specs) {
    const parsed = parseUserSpec(spec);
    if (parsed.error) return {ok: false, error: parsed.error, detail: String(spec).split('|')[0].slice(0, 80)};
    if (accounts.some((item) => item.email === parsed.email)) return {ok: false, error: 'duplicate_email', detail: parsed.email};
    accounts.push(parsed);
  }
  if (!allowNoAdmin && !accounts.some((item) => item.groups.includes('admin'))) return {ok: false, error: 'no_admin'};

  const tag = '$j' + randomBytes(8).toString('hex') + '$'; // delimitador aleatório: o conteúdo (já validado) não consegue fechá-lo
  const built = accounts.map((account) => ({account, ...pendingAccount(account, {now, validHours})}));
  const statements = ['BEGIN;'];
  for (const {doc, keyId} of built) {
    const text = JSON.stringify(doc);
    statements.push(
      "-- conta pendente de " + doc.email + " (grupos: " + doc.groups.join('+') + "). Conta já ATIVA ou DESATIVADA nunca é alterada; só convite pendente é renovado.\n"
      + "WITH novo(t) AS (VALUES (" + tag + text + tag + "::text))\n"
      + "INSERT INTO armazenamento_objetos (ambiente, chave, conteudo, etag)\n"
      + "SELECT 'real', 'auth/v1/user/" + keyId + "', t, " + ETAG_SQL('t') + " FROM novo\n"
      + "ON CONFLICT (ambiente, chave) DO UPDATE SET conteudo = EXCLUDED.conteudo, etag = EXCLUDED.etag, versao = armazenamento_objetos.versao + 1, atualizado_em = now()\n"
      + "  WHERE (armazenamento_objetos.conteudo::jsonb ->> 'status') = 'pending';");
  }
  const keyList = JSON.stringify(built.map((item) => item.keyId));
  statements.push(
    "-- índice de contas (união com o que já existe, sem repetições)\n"
    + "WITH novo(t) AS (SELECT jsonb_build_object('v', 1, 'users', (SELECT COALESCE(jsonb_agg(DISTINCT u ORDER BY u), '[]'::jsonb) FROM jsonb_array_elements_text(\n"
    + "  COALESCE((SELECT conteudo::jsonb -> 'users' FROM armazenamento_objetos WHERE ambiente = 'real' AND chave = 'auth/v1/index'), '[]'::jsonb) || '" + keyList + "'::jsonb) AS u))::text)\n"
    + "INSERT INTO armazenamento_objetos (ambiente, chave, conteudo, etag)\n"
    + "SELECT 'real', 'auth/v1/index', t, " + ETAG_SQL('t') + " FROM novo\n"
    + "ON CONFLICT (ambiente, chave) DO UPDATE SET conteudo = EXCLUDED.conteudo, etag = EXCLUDED.etag, versao = armazenamento_objetos.versao + 1, atualizado_em = now();");
  statements.push(
    "-- trava: sem pelo menos um administrador (ativo ou com convite pendente) a operação inteira é desfeita\n"
    + "DO $guarda$ BEGIN\n"
    + "  IF NOT EXISTS (SELECT 1 FROM armazenamento_objetos WHERE ambiente = 'real' AND chave LIKE 'auth/v1/user/%'\n"
    + "                 AND conteudo::jsonb -> 'groups' @> '[\"admin\"]'::jsonb AND conteudo::jsonb ->> 'status' IN ('active', 'pending')) THEN\n"
    + "    RAISE EXCEPTION 'nenhum administrador ativo ou pendente: operacao desfeita';\n"
    + "  END IF;\n"
    + "END $guarda$;");
  statements.push('COMMIT;');
  statements.push(
    "-- conferência (só leitura): contas, estado e grupos\n"
    + "SELECT conteudo::jsonb ->> 'email' AS email, conteudo::jsonb ->> 'status' AS estado, conteudo::jsonb -> 'groups' AS grupos\n"
    + "FROM armazenamento_objetos WHERE ambiente = 'real' AND chave LIKE 'auth/v1/user/%' ORDER BY 1;");

  const header = '-- Provisionamento de contas do quadro de retrospectiva (gerado offline; contém só HASHES de códigos, nenhum segredo utilizável).\n'
    + '-- Rode no SQL Editor do Neon, no banco DEDICADO do quadro. Requer a tabela armazenamento_objetos (hosting/sql/001_armazenamento_objetos.sql).\n';
  return {
    ok: true,
    sql: header + statements.join('\n\n') + '\n',
    links: built.map(({account, token}) => ({email: account.email, name: account.name, groups: account.groups, link: base.origin + '/auth/set-password#t=' + token})),
    expiresAt: new Date(now + validHours * 3_600_000).toISOString()
  };
}
