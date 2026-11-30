// Contas de acesso ao quadro: criação por convite, senha, bloqueio por tentativas, sessão revogável e grupos.
// Persistência pelo contrato "bucket" (get/put com compare-and-swap) já usado pelo projeto: NÃO exige tabela nova nem migration.
// Guarda o mínimo: e-mail (identifica a pessoa), nome de exibição, grupos, estado, HASH da senha (nunca a senha), contadores de
// tentativa e o hash de um token de uso único. Chaves não contêm o e-mail em claro (hash do e-mail).
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {checkPasswordPolicy, hashPassword, PASSWORD_PARAMS, verifyPassword} from './passwords.mjs';

export const GROUPS = ['admin', 'facilitator', 'member'];
export const LOCKOUT = {threshold: 5, baseMs: 15 * 60_000, maxMs: 4 * 3_600_000};
export const TOKEN_TTL_MS = 24 * 3_600_000;
const USER_PREFIX = 'auth/v1/user/';
const INDEX_KEY = 'auth/v1/index';
const emailPattern = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const tokenPattern = /^([0-9a-f]{32})\.([A-Za-z0-9_-]{43})$/;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const normalizeEmail = (value) => String(value ?? '').trim().toLowerCase();
export const validEmail = (value) => value.length <= 254 && emailPattern.test(value);
export const keyIdOf = (email) => createHash('sha256').update('retro-user|' + normalizeEmail(email)).digest('hex').slice(0, 32);
/** Código do primeiro administrador, gerado FORA do servidor: `token` fica com o dono; só `secretHash` vai para a configuração. */
export function generateBootstrapCode(email) {
  const secret = randomBytes(32).toString('base64url');
  return {token: keyIdOf(email) + '.' + secret, secretHash: sha256(secret)};
}
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
export const cleanName = (value) => {
  const text = String(value ?? '').normalize('NFC').replace(/[^\p{L}\p{N} .'-]/gu, '').replace(/\s+/g, ' ').trim();
  return text.length >= 1 && text.length <= 80 ? text : null;
};

/** Limita quantos hashes de senha rodam juntos (o scrypt usa memória e CPU): o resto espera um pouco ou é recusado. */
export function createGate(max = 2, maxQueue = 20) {
  let running = 0;
  const waiting = [];
  return async function gate(task) {
    if (running >= max) {
      if (waiting.length >= maxQueue) throw Object.assign(new Error('busy'), {code: 'busy'});
      await new Promise((resolve) => waiting.push(resolve));
    }
    running += 1;
    try { return await task(); } finally { running -= 1; waiting.shift()?.(); }
  };
}

export function createAccountStore({bucket, pepper, now = () => Date.now(), params = PASSWORD_PARAMS, gate = createGate(), retries = 8}) {
  if (typeof pepper !== 'string' || pepper.length < 32) throw new Error('pepper_required');
  let dummy = null;
  const hash = (password) => gate(() => hashPassword(password, pepper, params));
  const verify = (password, stored) => gate(() => verifyPassword(password, stored, pepper));
  async function dummyVerify() {
    dummy ??= await hash(randomBytes(12).toString('hex'));
    await verify('senha-que-nao-confere', dummy);
  }

  async function load(keyId) {
    const object = await bucket.get(USER_PREFIX + keyId);
    return object ? {user: await object.json(), etag: object.etag} : null;
  }
  async function mutate(keyId, change) {
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const current = await load(keyId);
      if (!current) return {error: 'not_found'};
      const result = change(structuredClone(current.user));
      if (result.error) return result;
      const saved = await bucket.put(USER_PREFIX + keyId, JSON.stringify(result.user), {onlyIf: {etagMatches: current.etag}});
      if (saved) return {user: result.user, value: result.value};
      await pause(Math.random() * 10);
    }
    return {error: 'write_conflict'};
  }
  async function addToIndex(keyId) {
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const object = await bucket.get(INDEX_KEY);
      const index = object ? await object.json() : {v: 1, users: []};
      if (index.users.includes(keyId)) return true;
      const saved = await bucket.put(INDEX_KEY, JSON.stringify({v: 1, users: [...index.users, keyId]}), {onlyIf: object ? {etagMatches: object.etag} : {etagDoesNotMatch: '*'}});
      if (saved) return true;
      await pause(Math.random() * 10);
    }
    return false;
  }

  const view = (user, keyId) => ({keyId, id: user.id, email: user.email, name: user.name, groups: user.groups, status: user.status, sv: user.sv});
  const adminView = (user, keyId) => ({...view(user, keyId), failed: user.failed, lockedUntil: user.lockedUntil, lastLoginAt: user.lastLoginAt, createdAt: user.createdAt, pendingToken: Boolean(user.token && user.token.exp > now()), tokenPurpose: user.token?.purpose ?? null});

  function newToken(keyId, purpose) {
    const secret = randomBytes(32).toString('base64url');
    return {token: keyId + '.' + secret, record: {h: sha256(secret), exp: now() + TOKEN_TTL_MS, purpose}};
  }

  async function listUsers() {
    const object = await bucket.get(INDEX_KEY);
    const index = object ? await object.json() : {users: []};
    const rows = [];
    for (const keyId of index.users) {
      const current = await load(keyId);
      if (current) rows.push(adminView(current.user, keyId));
    }
    return rows.sort((a, b) => a.email.localeCompare(b.email));
  }
  const activeAdmins = (rows) => rows.filter((row) => row.status === 'active' && row.groups.includes('admin'));

  function checkAccount({email, name, groups, allowedDomains = []}) {
    const normalized = normalizeEmail(email);
    if (!validEmail(normalized)) return {error: 'invalid_email'};
    if (allowedDomains.length && !allowedDomains.includes(normalized.slice(normalized.lastIndexOf('@') + 1))) return {error: 'domain_not_allowed'};
    const display = cleanName(name);
    if (!display) return {error: 'invalid_name'};
    const list = [...new Set(groups ?? ['member'])];
    if (!list.length || !list.every((group) => GROUPS.includes(group))) return {error: 'invalid_groups'};
    return {email: normalized, name: display, groups: list};
  }

  async function writeNew(account, extra) {
    const keyId = keyIdOf(account.email);
    if (!(await addToIndex(keyId))) return {error: 'write_conflict'};
    const stamp = now();
    const user = {v: 1, id: randomBytes(12).toString('hex'), email: account.email, name: account.name, groups: account.groups, status: 'pending', hash: null, sv: 1,
      failed: 0, lockedUntil: null, lastLoginAt: null, token: null, createdAt: stamp, updatedAt: stamp, ...extra};
    const saved = await bucket.put(USER_PREFIX + keyId, JSON.stringify(user), {onlyIf: {etagDoesNotMatch: '*'}});
    return saved ? {user, keyId} : {error: 'user_exists'};
  }

  /** Cria a conta em estado "pendente" e devolve o token de convite UMA vez (só o hash dele fica guardado). */
  async function createUser(input) {
    const account = checkAccount(input);
    if (account.error) return account;
    const keyId = keyIdOf(account.email);
    const {token, record} = newToken(keyId, 'invite');
    const created = await writeNew(account, {token: record});
    if (created.error) return created;
    return {user: adminView(created.user, keyId), token};
  }

  /** Primeira conta administradora: só se NÃO existir nenhum administrador. Chamado pela linha de comando do operador. */
  async function createInitialAdmin({email, name, password, allowedDomains = []}) {
    const account = checkAccount({email, name, groups: ['admin'], allowedDomains});
    if (account.error) return account;
    if ((await listUsers()).some((row) => row.groups.includes('admin'))) return {error: 'admin_exists'};
    const policy = checkPasswordPolicy(password, account);
    if (!policy.ok) return {error: 'policy', reason: policy.reason};
    const passwordHash = await hash(password);
    const created = await writeNew(account, {status: 'active', hash: passwordHash});
    return created.error ? created : {user: adminView(created.user, created.keyId)};
  }

  /**
   * Primeiro administrador SEM Shell (hospedagem gratuita): o dono gera o código offline (`generateBootstrapCode`) e coloca só o HASH
   * dele em BOOTSTRAP_ADMIN_CODE_HASH. Na subida, se não houver administrador ATIVO, cria (ou rearma) uma conta admin PENDENTE cujo
   * token de uso único tem esse hash. Só quem tem o código (256 bits, que nunca esteve no servidor) define a senha, pela página
   * /auth/set-password. Com um administrador ativo, não faz nada. Não existe endpoint, senha ou conta padrão.
   */
  async function ensureBootstrapAdmin({email, name = 'Administrador', secretHash, allowedDomains = []}) {
    if (!/^[0-9a-f]{64}$/.test(String(secretHash ?? ''))) return {error: 'invalid_hash'};
    const account = checkAccount({email, name, groups: ['admin'], allowedDomains});
    if (account.error) return account;
    const rows = await listUsers();
    if (activeAdmins(rows).length) return {status: 'ignored_admin_exists'};
    const keyId = keyIdOf(account.email);
    const record = {h: secretHash, exp: now() + TOKEN_TTL_MS, purpose: 'invite'};
    const existing = rows.find((row) => row.keyId === keyId);
    if (!existing) {
      const created = await writeNew(account, {token: record});
      if (created.error === 'user_exists' || created.error === 'write_conflict') return {status: 'pending_exists'}; // outra instância criou
      return created.error ? created : {status: 'created'};
    }
    if (!existing.groups.includes('admin') || existing.status !== 'pending') return {status: 'ignored_account_in_use'}; // nunca reaproveita conta de outra pessoa/estado
    const result = await mutate(keyId, (user) => {
      if (user.status !== 'pending') return {error: 'ignored'};
      user.token = record;
      user.updatedAt = now();
      return {user};
    });
    return result.error ? {status: 'ignored_account_in_use'} : {status: 'rearmed'};
  }

  /** Novo convite ou redefinição de senha: gera token de uso único (24 h). Não altera a senha atual até o token ser usado. */
  async function issueToken(email, purpose = 'reset') {
    const keyId = keyIdOf(email);
    const {token, record} = newToken(keyId, purpose);
    const result = await mutate(keyId, (user) => {
      if (user.status === 'disabled') return {error: 'disabled'};
      user.token = record;
      user.updatedAt = now();
      return {user};
    });
    return result.error ? result : {user: adminView(result.user, keyId), token};
  }

  /** Usa o token de convite/redefinição para a PESSOA escolher a senha. Uso único (apagado na mesma gravação), sessões anteriores caem. */
  async function setPasswordWithToken(token, password) {
    const match = tokenPattern.exec(String(token ?? ''));
    if (!match) return {error: 'invalid_token'};
    const [, keyId, secret] = match;
    const current = await load(keyId);
    const record = current?.user.token;
    const given = Buffer.from(sha256(secret));
    const valid = Boolean(record) && given.length === Buffer.byteLength(record.h) && timingSafeEqual(given, Buffer.from(record.h)) && record.exp > now() && current.user.status !== 'disabled';
    if (!valid) { await dummyVerify(); return {error: 'invalid_token'}; }
    const policy = checkPasswordPolicy(password, current.user);
    if (!policy.ok) return {error: 'policy', reason: policy.reason};
    const passwordHash = await hash(password);
    const result = await mutate(keyId, (user) => {
      if (!user.token || user.token.h !== record.h) return {error: 'invalid_token'}; // outro pedido já usou o token
      Object.assign(user, {hash: passwordHash, status: 'active', token: null, sv: user.sv + 1, failed: 0, lockedUntil: null, updatedAt: now()});
      return {user};
    });
    return result.error ? result : {user: view(result.user, keyId)};
  }

  /** Confere e-mail e senha. Resposta idêntica e custo parecido para conta inexistente, desativada, pendente ou senha errada. */
  async function authenticate(email, password) {
    const keyId = keyIdOf(email);
    const current = validEmail(normalizeEmail(email)) ? await load(keyId) : null;
    if (!current || current.user.status !== 'active' || !current.user.hash) { await dummyVerify(); return {ok: false, code: 'invalid'}; }
    if (current.user.lockedUntil && current.user.lockedUntil > now()) { await dummyVerify(); return {ok: false, code: 'locked', until: current.user.lockedUntil}; }
    const checked = await verify(password, current.user.hash);
    if (!checked.ok) {
      await mutate(keyId, (user) => {
        user.failed += 1;
        if (user.failed % LOCKOUT.threshold === 0) user.lockedUntil = now() + Math.min(LOCKOUT.baseMs * 2 ** (user.failed / LOCKOUT.threshold - 1), LOCKOUT.maxMs);
        user.updatedAt = now();
        return {user};
      });
      return {ok: false, code: 'invalid'};
    }
    const upgraded = checked.needsRehash ? await hash(password) : null;
    const done = await mutate(keyId, (user) => {
      Object.assign(user, {failed: 0, lockedUntil: null, lastLoginAt: now()});
      if (upgraded) user.hash = upgraded;
      return {user};
    });
    return done.error ? {ok: false, code: 'invalid'} : {ok: true, user: view(done.user, keyId)};
  }

  async function changePassword({email, current, next}) {
    const checked = await authenticate(email, current);
    if (!checked.ok) return {error: 'invalid_current'};
    const policy = checkPasswordPolicy(next, checked.user);
    if (!policy.ok) return {error: 'policy', reason: policy.reason};
    if (next === current) return {error: 'policy', reason: 'same_password'};
    const passwordHash = await hash(next);
    const result = await mutate(checked.user.keyId, (user) => { Object.assign(user, {hash: passwordHash, sv: user.sv + 1, updatedAt: now()}); return {user}; });
    return result.error ? result : {user: view(result.user, checked.user.keyId)};
  }

  /** Sessão válida só se a conta continua ativa e a versão da sessão não mudou (troca de senha, desativação e redefinição derrubam). */
  async function activeUser(keyId, sv) {
    if (!/^[0-9a-f]{32}$/.test(String(keyId))) return null;
    const current = await load(keyId);
    return current && current.user.status === 'active' && current.user.sv === sv ? view(current.user, keyId) : null;
  }

  async function guardLastAdmin(email, change) {
    const rows = await listUsers();
    const target = rows.find((row) => row.email === normalizeEmail(email));
    if (!target) return {error: 'not_found'};
    const remaining = activeAdmins(rows).filter((row) => row.keyId !== target.keyId);
    return change(target) && !remaining.length ? {error: 'last_admin'} : {target};
  }
  async function setStatus(email, status) {
    if (!['active', 'disabled'].includes(status)) return {error: 'invalid_status'};
    const guard = await guardLastAdmin(email, (target) => status === 'disabled' && target.groups.includes('admin'));
    if (guard.error) return guard;
    const result = await mutate(guard.target.keyId, (user) => {
      if (status === 'active' && !user.hash) return {error: 'no_password'}; // conta pendente não é "reativada": precisa de convite
      user.status = status;
      if (status === 'disabled') { user.sv += 1; user.token = null; }
      user.updatedAt = now();
      return {user};
    });
    return result.error ? result : {user: adminView(result.user, guard.target.keyId)};
  }
  async function setGroups(email, groups) {
    const account = checkAccount({email, name: 'x', groups});
    if (account.error === 'invalid_groups' || account.error === 'invalid_email') return account;
    const guard = await guardLastAdmin(email, (target) => target.groups.includes('admin') && !account.groups.includes('admin'));
    if (guard.error) return guard;
    const result = await mutate(guard.target.keyId, (user) => { user.groups = account.groups; user.sv += 1; user.updatedAt = now(); return {user}; });
    return result.error ? result : {user: adminView(result.user, guard.target.keyId)};
  }
  async function unlock(email) {
    const result = await mutate(keyIdOf(email), (user) => { user.failed = 0; user.lockedUntil = null; user.updatedAt = now(); return {user}; });
    return result.error ? result : {user: adminView(result.user, keyIdOf(email))};
  }

  return {createUser, createInitialAdmin, ensureBootstrapAdmin, issueToken, setPasswordWithToken, authenticate, changePassword, activeUser, setStatus, setGroups, unlock, listUsers, gate};
}
