// SQC-061 — Contas com senha para o quadro de retrospectiva (hash, política, contas, bloqueio, sessão, convite, administração).
// Só fixtures fictícias, armazenamento em memória, custo de hash reduzido nos testes (exceto onde o padrão é verificado). Sem rede.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createLocalBucket} from '../local/local-store.mjs';
import {createRetroStore} from '../retro/store.mjs';
import {PASSWORD_PARAMS, checkPasswordPolicy, hashPassword, parseStoredHash, verifyPassword} from '../hosting/passwords.mjs';
import {GROUPS, LOCKOUT, TOKEN_TTL_MS, createAccountStore, createGate, keyIdOf} from '../hosting/accounts.mjs';
import {createPasswordAuth} from '../hosting/password-auth.mjs';
import {createHostedApp} from '../hosting/app.mjs';
import {buildHostedApp} from '../hosting/bootstrap.mjs';
import {loadHostedConfig} from '../hosting/config.mjs';
import {promptHidden, runAdmin} from '../hosting/admin.mjs';
import {createHash} from 'node:crypto';

const PEPPER = 'pimenta-ficticia-com-mais-de-32-caracteres-xx';
const SECRET = 'segredo-de-sessao-ficticio-com-mais-de-32-caracteres';
const FAST = {N: 1024, r: 8, p: 1};
const BASE = 'http://127.0.0.1:8787';
const GOOD = 'uma frase longa e boa para o quadro 2026';
const GOOD2 = 'outra frase longa e diferente para o quadro';
const clockOf = () => ({ms: Date.parse('2026-01-08T15:00:00Z')});

function accountsFixture({clock = clockOf(), params = FAST, gate} = {}) {
  const bucket = createLocalBucket();
  return {bucket, clock, accounts: createAccountStore({bucket, pepper: PEPPER, now: () => clock.ms, params, gate})};
}
async function activeUser(accounts, email, name, password, groups = ['member']) {
  const created = await accounts.createUser({email, name, groups});
  const done = await accounts.setPasswordWithToken(created.token, password);
  assert.equal(done.error, undefined, JSON.stringify(done));
  return {keyId: keyIdOf(email), token: created.token};
}

test('hash: scrypt com sal único, pimenta e parâmetros embutidos; senha nunca aparece; verificação em tempo constante', async () => {
  assert.deepEqual(PASSWORD_PARAMS, {N: 32768, r: 8, p: 3}, 'custo padrão (OWASP: scrypt N=2^15, r=8, p=3)');
  const a = await hashPassword(GOOD, PEPPER, FAST), b = await hashPassword(GOOD, PEPPER, FAST);
  assert.match(a, /^scrypt\$v1\$1024\$8\$1\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, b, 'sal diferente a cada senha');
  assert.equal(a.includes('frase'), false);
  assert.deepEqual(await verifyPassword(GOOD, a, PEPPER), {ok: true, needsRehash: true}, 'custo menor que o padrão pede atualização');
  assert.equal((await verifyPassword(GOOD + 'x', a, PEPPER)).ok, false);
  assert.equal((await verifyPassword(GOOD, a, 'q'.repeat(40))).ok, false, 'sem a pimenta correta o banco sozinho não serve');
  assert.equal((await verifyPassword('x'.repeat(2000), a, PEPPER)).ok, false);
  assert.equal((await verifyPassword(GOOD, null, PEPPER)).ok, false);
  // o padrão de produção funciona e não pede atualização
  const strong = await hashPassword(GOOD, PEPPER);
  assert.match(strong, /^scrypt\$v1\$32768\$8\$3\$/);
  assert.deepEqual(await verifyPassword(GOOD, strong, PEPPER), {ok: true, needsRehash: false});
  // NFKC: a mesma senha em formas Unicode equivalentes confere
  const composed = await hashPassword('ação-longa-para-o-time-2026', PEPPER, FAST);
  assert.equal((await verifyPassword('ação-longa-para-o-time-2026'.normalize('NFC'), composed, PEPPER)).ok, true);
  await assert.rejects(hashPassword(GOOD, 'curta'), /pepper_required/);
  await assert.rejects(hashPassword(GOOD, PEPPER, {N: 1000, r: 8, p: 1}), /bad_params/);
});

test('valor guardado adulterado não força custo absurdo nem formato estranho', () => {
  assert.notEqual(parseStoredHash('scrypt$v1$1024$8$1$' + 'A'.repeat(22) + '$' + 'A'.repeat(43)), null);
  for (const bad of ['', 'x', 'bcrypt$v1$1024$8$1$a$b', 'scrypt$v1$1048576000$8$1$' + 'A'.repeat(22) + '$' + 'A'.repeat(43), 'scrypt$v1$1024$99$1$' + 'A'.repeat(22) + '$' + 'A'.repeat(43),
    'scrypt$v1$1024$8$99$' + 'A'.repeat(22) + '$' + 'A'.repeat(43), 'scrypt$v1$1000$8$1$' + 'A'.repeat(22) + '$' + 'A'.repeat(43), 'scrypt$v1$1024$8$1$curto$' + 'A'.repeat(43), 'scrypt$v1$1024$8$1$' + 'A'.repeat(22) + '$curto', 'a'.repeat(400), null, 42]) {
    assert.equal(parseStoredHash(bad), null, String(bad).slice(0, 30));
  }
});

test('política de senha: comprimento manda; recusa óbvias, comuns e as que contêm nome/e-mail', () => {
  assert.deepEqual(checkPasswordPolicy(GOOD, {email: 'ana@time.example', name: 'Ana Exemplo'}), {ok: true});
  assert.deepEqual(checkPasswordPolicy('espaços e acentuação funcionam bem 😀 ok'), {ok: true});
  const reason = (password, who) => checkPasswordPolicy(password, who).reason;
  assert.equal(reason('curta'), 'too_short');
  assert.equal(reason('a'.repeat(129)), 'too_long');
  assert.equal(reason('password1234'), 'too_common');
  assert.equal(reason('QuarkClinic2026'), 'too_common');
  assert.equal(reason('aaaaaaaaaaaaaaaa'), 'too_common');
  assert.equal(reason('abababababababab'), 'too_common');
  assert.equal(reason('minha senha é ana.exemplo mesmo', {email: 'ana.exemplo@time.example'}), 'contains_identity');
  assert.equal(reason('Exemplo-de-senha-grande-2026', {name: 'Ana Exemplo'}), 'contains_identity');
  assert.equal(reason('ana@time.example', {email: 'ana@time.example'}), 'too_common' === reason('ana@time.example', {email: 'ana@time.example'}) ? 'too_common' : 'contains_identity');
  assert.equal(reason('com\u0001controle e mais algo'), 'invalid');
  assert.equal(reason(null), 'invalid');
  assert.equal(reason(123456789012), 'invalid');
});

test('conta nova: convite de uso único, só o hash do token fica guardado, a pessoa escolhe a senha', async () => {
  const {accounts, bucket, clock} = accountsFixture();
  assert.equal((await accounts.createUser({email: 'sem-arroba', name: 'X'})).error, 'invalid_email');
  assert.equal((await accounts.createUser({email: 'x@fora.example', name: 'X', allowedDomains: ['time.example']})).error, 'domain_not_allowed');
  assert.equal((await accounts.createUser({email: 'x@time.example', name: '   '})).error, 'invalid_name');
  assert.equal((await accounts.createUser({email: 'x@time.example', name: 'X', groups: ['root']})).error, 'invalid_groups');
  const created = await accounts.createUser({email: 'Ana@Time.Example ', name: 'Ana Exemplo', groups: ['facilitator']});
  assert.equal(created.user.status, 'pending');
  assert.equal(created.user.email, 'ana@time.example');
  assert.match(created.token, /^[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);
  assert.equal((await accounts.createUser({email: 'ana@time.example', name: 'Outra'})).error, 'user_exists');
  assert.deepEqual((await accounts.authenticate('ana@time.example', GOOD)), {ok: false, code: 'invalid'}, 'pendente não entra');
  assert.equal((await accounts.setPasswordWithToken('lixo', GOOD)).error, 'invalid_token');
  assert.equal((await accounts.setPasswordWithToken(created.token.slice(0, -1) + 'x', GOOD)).error, 'invalid_token');
  assert.equal((await accounts.setPasswordWithToken(created.token, 'curta')).reason, 'too_short');
  assert.equal((await accounts.setPasswordWithToken(created.token, 'ana.exemplo-quadro-2026')).reason, 'contains_identity');
  const done = await accounts.setPasswordWithToken(created.token, GOOD);
  assert.equal(done.user.status, 'active');
  assert.equal(done.user.sv, 2);
  assert.equal((await accounts.setPasswordWithToken(created.token, GOOD2)).error, 'invalid_token', 'token só vale uma vez');
  assert.equal((await accounts.authenticate('ana@time.example', GOOD)).ok, true);
  // convite vencido
  const late = await accounts.createUser({email: 'bia@time.example', name: 'Bia Exemplo'});
  clock.ms += TOKEN_TTL_MS + 1000;
  assert.equal((await accounts.setPasswordWithToken(late.token, GOOD)).error, 'invalid_token');
  assert.equal((await accounts.issueToken('bia@time.example', 'invite')).error, undefined, 'novo convite pode ser emitido');
  // nada de senha, token ou e-mail em claro no armazenamento
  const dump = [];
  for (const key of ['auth/v1/index', 'auth/v1/user/' + keyIdOf('ana@time.example'), 'auth/v1/user/' + keyIdOf('bia@time.example')]) dump.push(await (await bucket.get(key)).text());
  const text = dump.join('\n');
  for (const secret of [GOOD, GOOD2, created.token, created.token.split('.')[1], late.token.split('.')[1]]) assert.equal(text.includes(secret), false);
  assert.match(text, /scrypt\$v1\$1024\$8\$1\$/);
  assert.equal(JSON.parse(dump[0]).users.every((id) => /^[0-9a-f]{32}$/.test(id)), true, 'o índice só tem identificadores derivados');
});

test('login: resposta igual para conta inexistente, pendente, desativada e senha errada; bloqueio progressivo; sucesso zera', async () => {
  let calls = 0;
  const inner = createGate();
  const gate = (task) => { calls += 1; return inner(task); };
  const {accounts, clock} = accountsFixture({gate});
  await activeUser(accounts, 'ana@time.example', 'Ana Exemplo', GOOD, ['admin']);
  await activeUser(accounts, 'bia@time.example', 'Bia Exemplo', GOOD);
  const outcomes = [await accounts.authenticate('ninguem@time.example', GOOD), await accounts.authenticate('bia@time.example', 'senha errada de teste'), await accounts.authenticate('sem-formato', GOOD)];
  assert.deepEqual(outcomes, [{ok: false, code: 'invalid'}, {ok: false, code: 'invalid'}, {ok: false, code: 'invalid'}]);
  const before = calls;
  await accounts.authenticate('ninguem@time.example', GOOD);
  assert.equal(calls - before, 1, 'conta inexistente também gasta um hash (tempo parecido; sem enumeração)');
  // bloqueio: 5 falhas → 15 min; mesmo a senha certa é recusada durante o bloqueio
  for (let i = 0; i < 4; i += 1) await accounts.authenticate('ana@time.example', 'errada ' + i + ' xxxxxxxxxx');
  assert.equal((await accounts.authenticate('ana@time.example', GOOD)).ok, true, '4 falhas ainda não bloqueiam e o sucesso zera o contador');
  for (let i = 0; i < 5; i += 1) await accounts.authenticate('ana@time.example', 'errada ' + i + ' yyyyyyyyyy');
  const locked = await accounts.authenticate('ana@time.example', GOOD);
  assert.equal(locked.ok, false);
  assert.equal(locked.code, 'locked');
  assert.equal(locked.until, clock.ms + LOCKOUT.baseMs);
  clock.ms += LOCKOUT.baseMs + 1;
  assert.equal((await accounts.authenticate('ana@time.example', 'errada de novo zzzzzzzz')).ok, false);
  assert.equal((await accounts.listUsers()).find((u) => u.email === 'ana@time.example').failed, 6);
  for (let i = 0; i < 4; i += 1) await accounts.authenticate('ana@time.example', 'errada ' + i + ' wwwwwwwwww');
  const second = await accounts.authenticate('ana@time.example', GOOD);
  assert.equal(second.until, clock.ms + LOCKOUT.baseMs * 2, 'o segundo bloqueio dura o dobro');
  clock.ms += LOCKOUT.baseMs * 2 + 1;
  assert.equal((await accounts.authenticate('ana@time.example', GOOD)).ok, true);
  assert.equal((await accounts.listUsers()).find((u) => u.email === 'ana@time.example').failed, 0);
  assert.equal((await accounts.unlock('ana@time.example')).user.failed, 0);
});

test('troca de senha: exige a atual, aplica a política e derruba as outras sessões', async () => {
  const {accounts} = accountsFixture();
  const {keyId} = await activeUser(accounts, 'ana@time.example', 'Ana Exemplo', GOOD);
  const first = await accounts.authenticate('ana@time.example', GOOD);
  assert.deepEqual(await accounts.activeUser(keyId, first.user.sv) !== null, true);
  assert.equal((await accounts.changePassword({email: 'ana@time.example', current: 'errada errada errada', next: GOOD2})).error, 'invalid_current');
  assert.equal((await accounts.changePassword({email: 'ana@time.example', current: GOOD, next: 'curta'})).reason, 'too_short');
  assert.equal((await accounts.changePassword({email: 'ana@time.example', current: GOOD, next: GOOD})).reason, 'same_password');
  const changed = await accounts.changePassword({email: 'ana@time.example', current: GOOD, next: GOOD2});
  assert.equal(changed.user.sv, first.user.sv + 1);
  assert.equal(await accounts.activeUser(keyId, first.user.sv), null, 'a sessão antiga cai');
  assert.notEqual(await accounts.activeUser(keyId, changed.user.sv), null);
  assert.equal((await accounts.authenticate('ana@time.example', GOOD)).ok, false);
  assert.equal((await accounts.authenticate('ana@time.example', GOOD2)).ok, true);
});

test('administração: primeiro admin só uma vez, nunca o último admin some, desativar derruba a sessão, redefinição por link', async () => {
  const {accounts} = accountsFixture();
  assert.equal((await accounts.createInitialAdmin({email: 'ana@time.example', name: 'Ana Exemplo', password: 'curta'})).reason, 'too_short');
  assert.equal((await accounts.createInitialAdmin({email: 'ana@time.example', name: 'Ana Exemplo', password: GOOD, allowedDomains: ['outra.example']})).error, 'domain_not_allowed');
  const admin = await accounts.createInitialAdmin({email: 'ana@time.example', name: 'Ana Exemplo', password: GOOD, allowedDomains: ['time.example']});
  assert.deepEqual([admin.user.status, admin.user.groups], ['active', ['admin']]);
  assert.equal((await accounts.createInitialAdmin({email: 'outra@time.example', name: 'Outra', password: GOOD2})).error, 'admin_exists', 'não vira porta dos fundos');
  assert.equal((await accounts.setStatus('ana@time.example', 'disabled')).error, 'last_admin');
  assert.equal((await accounts.setGroups('ana@time.example', ['member'])).error, 'last_admin');
  const bia = await activeUser(accounts, 'bia@time.example', 'Bia Exemplo', GOOD2);
  const live = await accounts.authenticate('bia@time.example', GOOD2);
  assert.equal((await accounts.setGroups('bia@time.example', ['facilitator', 'bogus'])).error, 'invalid_groups');
  assert.deepEqual((await accounts.setGroups('bia@time.example', ['facilitator'])).user.groups, ['facilitator']);
  assert.equal(await accounts.activeUser(bia.keyId, live.user.sv), null, 'mudar o grupo reemite a sessão');
  const again = await accounts.authenticate('bia@time.example', GOOD2);
  assert.equal((await accounts.setStatus('bia@time.example', 'disabled')).user.status, 'disabled');
  assert.equal(await accounts.activeUser(bia.keyId, again.user.sv), null, 'desativada: a sessão cai na hora');
  assert.equal((await accounts.authenticate('bia@time.example', GOOD2)).ok, false);
  assert.equal((await accounts.issueToken('bia@time.example', 'reset')).error, 'disabled');
  assert.equal((await accounts.setStatus('bia@time.example', 'active')).user.status, 'active');
  // redefinição: a senha atual segue valendo até a pessoa usar o link
  const reset = await accounts.issueToken('bia@time.example', 'reset');
  assert.equal((await accounts.authenticate('bia@time.example', GOOD2)).ok, true);
  assert.equal((await accounts.setPasswordWithToken(reset.token, GOOD)).user.status, 'active');
  assert.equal((await accounts.authenticate('bia@time.example', GOOD2)).ok, false);
  assert.equal((await accounts.authenticate('bia@time.example', GOOD)).ok, true);
  const pendingOnly = await accounts.createUser({email: 'caio@time.example', name: 'Caio Exemplo'});
  assert.equal((await accounts.setStatus('caio@time.example', 'active')).error, 'no_password');
  assert.ok(pendingOnly.token);
  assert.deepEqual([...GROUPS].sort(), ['admin', 'facilitator', 'member']);
  assert.equal((await accounts.listUsers()).some((row) => 'hash' in row || 'token' in row), false, 'a listagem não expõe hash nem token');
});

test('atualização de custo: no login o hash antigo (mais fraco) é regravado com o custo atual', async () => {
  const bucket = createLocalBucket();
  const weak = createAccountStore({bucket, pepper: PEPPER, params: FAST});
  await activeUser(weak, 'ana@time.example', 'Ana Exemplo', GOOD);
  const stronger = createAccountStore({bucket, pepper: PEPPER});
  const read = async () => JSON.parse(await (await bucket.get('auth/v1/user/' + keyIdOf('ana@time.example'))).text()).hash;
  assert.match(await read(), /^scrypt\$v1\$1024\$/);
  assert.equal((await stronger.authenticate('ana@time.example', GOOD)).ok, true);
  assert.match(await read(), /^scrypt\$v1\$32768\$8\$3\$/, 'a verificação padrão do módulo pede regravação com o custo atual');
});

test('limitador de hashes: poucos ao mesmo tempo e fila curta; excedente é recusado', async () => {
  const gate = createGate(2, 3);
  let running = 0, peak = 0;
  const job = () => gate(async () => { running += 1; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 20)); running -= 1; return 'ok'; });
  const results = await Promise.allSettled(Array.from({length: 8}, job));
  assert.equal(peak, 2);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5, '2 rodando + 3 na fila');
  assert.equal(results.filter((r) => r.status === 'rejected' && r.reason.code === 'busy').length, 3);
});

// ---- HTTP: login, convite, administração, sessão ----
async function appFixture({loginLimit} = {}) {
  const clock = clockOf();
  const bucket = createLocalBucket();
  const accounts = createAccountStore({bucket, pepper: PEPPER, now: () => clock.ms, params: FAST});
  const auth = createPasswordAuth({accounts, baseUrl: BASE, sessionSecret: SECRET, now: () => clock.ms, ...(loginLimit ? {loginLimit} : {})});
  const app = createHostedApp({store: createRetroStore(bucket), auth, baseUrl: BASE, allowedDomains: ['time.example'], sessionSecret: SECRET, now: () => new Date(clock.ms)});
  await accounts.createInitialAdmin({email: 'ana@time.example', name: 'Ana Exemplo', password: GOOD});
  const cookieOf = (response, name) => response.headers.getSetCookie().map((line) => line.split(';')[0]).find((pair) => pair.startsWith(name + '=')) ?? null;
  async function loginPageWith() {
    const page = await app(new Request(BASE + '/auth/login?return_to=/retro/102'));
    const html = await page.text();
    return {csrf: html.match(/name="csrf" value="([^"]+)"/)[1], cookie: cookieOf(page, auth.cookieNames.csrf), html, page};
  }
  async function signIn(email, password, extra = {}) {
    const {csrf, cookie} = await loginPageWith();
    const body = new URLSearchParams({email, password, csrf, return_to: extra.returnTo ?? '/retro/102'}).toString();
    const response = await app(new Request(BASE + '/auth/login', {method: 'POST', headers: {origin: BASE, cookie, 'content-type': 'application/x-www-form-urlencoded', ...(extra.headers ?? {})}, body}));
    return {response, session: cookieOf(response, auth.cookieNames.session)};
  }
  const write = (cookie, path, body, headers = {}) => new Request(BASE + path, {method: 'POST', headers: {cookie, origin: BASE, 'x-retro': '1', 'content-type': 'application/json', ...headers}, body: JSON.stringify(body)});
  const get = (cookie, path) => new Request(BASE + path, {headers: {cookie}});
  return {app, accounts, auth, clock, bucket, signIn, loginPageWith, write, get, cookieOf};
}

test('HTTP: página de login com CSRF; senha só por POST; sessão HttpOnly/SameSite; destino de retorno validado', async () => {
  const t = await appFixture();
  const {html, page, csrf} = await t.loginPageWith();
  assert.equal(page.status, 200);
  assert.match(html, /<form method="post" action="\/auth\/login"/);
  assert.match(html, /type="password" name="password" autocomplete="current-password"/);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(page.headers.get('cache-control'), 'private, no-store');
  assert.equal(html.includes('<script'), false);
  assert.ok(csrf.length >= 30);
  const ok = await t.signIn('ana@time.example', GOOD);
  assert.equal(ok.response.status, 302);
  assert.equal(ok.response.headers.get('location'), '/retro/102');
  assert.match(ok.response.headers.getSetCookie().find((line) => line.startsWith('retro_session=')), /HttpOnly; SameSite=Lax; Max-Age=28800/);
  assert.equal(ok.session.includes('ana@time.example'), false);
  for (const evil of ['https://evil.example/', '//evil.example', '/retro/1/../2', '/auth/login', 'javascript:alert(1)']) {
    assert.equal((await t.signIn('ana@time.example', GOOD, {returnTo: evil})).response.headers.get('location'), '/', evil);
  }
  const page2 = await t.app(t.get(ok.session, '/retro/102'));
  assert.equal(page2.status, 200);
  const board = await t.app(t.write(ok.session, '/api/retro/102', {type: 'create', name: 'Quadro'}));
  assert.equal(board.status, 201, 'administradora também é facilitadora');
});

test('HTTP: mensagem única para senha errada, conta inexistente e conta bloqueada; CSRF, origem e limite por rede', async () => {
  const t = await appFixture({loginLimit: {max: 12, windowMs: 600000}});
  const message = async (email, password) => {
    const {response} = await t.signIn(email, password);
    return [response.status, (await response.text()).match(/class="error"[^>]*>([^<]+)</)?.[1]];
  };
  const wrong = await message('ana@time.example', 'senha errada de teste');
  const unknown = await message('ninguem@time.example', 'senha errada de teste');
  assert.deepEqual(wrong, unknown);
  assert.equal(wrong[0], 401);
  assert.match(wrong[1], /incorretos, ou a conta está temporariamente bloqueada/);
  for (let i = 0; i < 5; i += 1) await t.signIn('ana@time.example', 'errada ' + i + ' qqqqqqqqqq');
  assert.deepEqual(await message('ana@time.example', GOOD), wrong, 'bloqueada: mesma mensagem, mesmo status');
  // CSRF e origem
  const {csrf, cookie} = await t.loginPageWith();
  const form = (extra) => new URLSearchParams({email: 'x@time.example', password: 'qualquer coisa', csrf, return_to: '/', ...extra}).toString();
  const post = (headers, body) => t.app(new Request(BASE + '/auth/login', {method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded', ...headers}, body}));
  assert.equal((await post({cookie}, form({}))).status, 403, 'sem Origin');
  assert.equal((await post({cookie, origin: 'http://evil.example'}, form({}))).status, 403, 'Origin de outro site');
  assert.equal((await post({origin: BASE}, form({}))).status, 403, 'sem cookie de CSRF');
  assert.equal((await post({origin: BASE, cookie}, form({csrf: 'forjado'}))).status, 403, 'token CSRF errado');
  assert.equal((await post({origin: BASE, cookie}, 'x'.repeat(9000))).status, 413);
  // limite por rede (12 por 10 min nesta fixture): as chamadas acima e estas contam
  let limited = 0;
  for (let i = 0; i < 20; i += 1) { const r = await t.signIn('ninguem@time.example', 'senha errada de teste', {headers: {'x-forwarded-for': '203.0.113.9'}}); if (r.response.status === 429) limited += 1; }
  assert.ok(limited >= 8, 'após o limite vem 429 (limitadas: ' + limited + ')');
  const other = await t.signIn('ninguem@time.example', 'senha errada de teste', {headers: {'x-forwarded-for': '198.51.100.7'}});
  assert.equal(other.response.status, 401, 'outra origem de rede não é afetada');
  t.clock.ms += 11 * 60_000;
  assert.equal((await t.signIn('ninguem@time.example', 'senha errada de teste', {headers: {'x-forwarded-for': '203.0.113.9'}})).response.status, 401, 'a janela renova');
});

test('HTTP: convite pelo administrador, pessoa define a senha pelo link, grupos e permissões', async () => {
  const t = await appFixture();
  const admin = (await t.signIn('ana@time.example', GOOD)).session;
  // sem sessão ou sem ser administrador: nada
  assert.equal((await t.app(t.get('', '/api/admin/users'))).status, 401);
  assert.equal((await t.app(t.write('', '/api/admin/users', {email: 'x@time.example', name: 'X'}))).status, 401);
  assert.equal((await t.app(t.get('', '/retro/admin'))).status, 302);
  assert.equal((await t.app(t.get(admin, '/retro/admin'))).status, 200);
  const created = await t.app(t.write(admin, '/api/admin/users', {email: 'bia@time.example', name: 'Bia Exemplo', groups: ['member']}));
  assert.equal(created.status, 201);
  const body = await created.json();
  assert.match(body.inviteLink, /^http:\/\/127\.0\.0\.1:8787\/auth\/set-password#t=[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);
  assert.equal(JSON.stringify(body.user).includes('hash'), false);
  assert.equal((await t.app(t.write(admin, '/api/admin/users', {email: 'bia@time.example', name: 'Bia'}))).status, 409);
  assert.equal((await t.app(t.write(admin, '/api/admin/users', {email: 'x@fora.example', name: 'X'}))).status, 400, 'domínio fora da lista da empresa');
  assert.equal((await t.app(t.write(admin, '/api/admin/users', {email: 'x@time.example', name: 'X'}, {origin: 'http://evil.example'}))).status, 403);
  const token = body.inviteLink.split('#t=')[1];
  const set = (password, headers) => t.app(t.write('', '/auth/set-password', {token, password}, headers));
  assert.equal((await set('curta')).status, 400);
  assert.equal((await set(GOOD2, {origin: 'http://evil.example'})).status, 403);
  assert.equal((await set(GOOD2)).status, 200);
  assert.equal((await set(GOOD)).status, 400, 'o link só vale uma vez');
  const bia = (await t.signIn('bia@time.example', GOOD2)).session;
  assert.ok(bia);
  assert.equal((await t.app(t.get(bia, '/api/admin/users'))).status, 403, 'participante não administra');
  assert.equal((await t.app(t.get(bia, '/retro/admin'))).status, 403);
  assert.equal((await t.app(t.write(bia, '/api/retro/102', {type: 'create', name: 'x'}))).status, 403, 'participante não cria quadro');
  await t.app(t.write(admin, '/api/retro/102', {type: 'create', name: 'Quadro'}));
  assert.equal((await t.app(t.write(bia, '/api/retro/102', {type: 'add', col: 'good', text: 'Bom trabalho'}))).status, 200);
  // virar facilitador: a sessão antiga cai, o novo login vale
  const users = await (await t.app(t.get(admin, '/api/admin/users'))).json();
  const biaKey = users.users.find((u) => u.email === 'bia@time.example').keyId;
  assert.equal((await t.app(t.write(admin, '/api/admin/users/' + biaKey + '/groups', {groups: ['facilitator']}))).status, 200);
  assert.equal((await t.app(t.get(bia, '/api/retro/102'))).status, 401, 'sessão antiga cai ao mudar o grupo');
  const biaNew = (await t.signIn('bia@time.example', GOOD2)).session;
  assert.equal((await t.app(t.write(biaNew, '/api/retro/102', {type: 'close'}))).status, 200, 'facilitador encerra');
  // desativar derruba na hora; redefinir gera novo link; desbloquear
  assert.equal((await t.app(t.write(admin, '/api/admin/users/' + biaKey + '/disable', {}))).status, 200);
  assert.equal((await t.app(t.get(biaNew, '/api/retro/102'))).status, 401);
  assert.equal((await t.signIn('bia@time.example', GOOD2)).session, null);
  assert.equal((await t.app(t.write(admin, '/api/admin/users/' + biaKey + '/enable', {}))).status, 200);
  const reset = await (await t.app(t.write(admin, '/api/admin/users/' + biaKey + '/reset', {}))).json();
  assert.match(reset.inviteLink, /#t=/);
  const adminKey = users.users.find((u) => u.email === 'ana@time.example').keyId;
  assert.equal((await t.app(t.write(admin, '/api/admin/users/' + adminKey + '/disable', {}))).status, 409, 'não desativa o último administrador');
  assert.equal((await t.app(t.write(admin, '/api/admin/users/zzzz/reset', {}))).status, 404);
  assert.equal((await t.app(t.write(admin, '/api/admin/users/' + biaKey + '/unlock', {}))).status, 200);
});

test('HTTP: trocar a própria senha derruba as outras sessões e emite a nova; páginas protegidas', async () => {
  const t = await appFixture();
  const one = (await t.signIn('ana@time.example', GOOD)).session, two = (await t.signIn('ana@time.example', GOOD)).session;
  assert.equal((await t.app(t.get('', '/auth/account'))).status, 302);
  assert.equal((await t.app(t.get(one, '/auth/account'))).status, 200);
  assert.equal((await t.app(t.write('', '/auth/change-password', {current: GOOD, next: GOOD2}))).status, 401);
  assert.equal((await t.app(t.write(one, '/auth/change-password', {current: 'errada demais para entrar', next: GOOD2}))).status, 403);
  assert.equal((await t.app(t.write(one, '/auth/change-password', {current: GOOD, next: 'curta'}))).status, 400);
  assert.equal((await t.app(t.write(one, '/auth/change-password', {current: GOOD, next: GOOD2}, {origin: 'http://evil.example'}))).status, 403);
  const changed = await t.app(t.write(one, '/auth/change-password', {current: GOOD, next: GOOD2}));
  assert.equal(changed.status, 200);
  const fresh = t.cookieOf(changed, t.auth.cookieNames.session);
  assert.equal((await t.app(t.get(two, '/api/retro/102'))).status, 401, 'a outra sessão cai');
  assert.equal((await t.app(t.get(one, '/api/retro/102'))).status, 401, 'a sessão que trocou recebe cookie novo');
  assert.equal((await t.app(t.get(fresh, '/api/retro/102'))).status, 404, 'cookie novo vale (quadro ainda não existe)');
  assert.equal((await t.signIn('ana@time.example', GOOD)).session, null);
  assert.equal((await t.signIn('ana@time.example', GOOD2)).session !== null, true);
  const out = await t.app(new Request(BASE + '/auth/logout', {method: 'POST', headers: {cookie: fresh, origin: BASE, 'x-retro': '1'}}));
  assert.equal(out.status, 204);
  assert.equal((await t.app(t.get('', '/auth/set-password'))).status, 200, 'a página de definir senha é aberta e não traz dado');
  assert.equal((await (await t.app(t.get('', '/auth/set-password'))).text()).includes('scrypt'), false);
  t.clock.ms += 9 * 3600_000;
  assert.equal((await t.app(t.get(fresh, '/api/retro/102'))).status, 401, 'sessão de 8 h vence');
});

test('configuração: modo senha exige pimenta forte e diferente da chave de sessão; não exige provedor de login', () => {
  const base = {AUTH_MODE: 'password', PUBLIC_BASE_URL: 'https://retro.empresa.example', SESSION_SECRET: SECRET, PASSWORD_PEPPER: PEPPER, DATABASE_URL: 'postgresql://' + 'u' + ':' + 'p' + '@' + 'dpg-abc-a/db', DATABASE_PRIVATE_NETWORK: '1'};
  const ok = loadHostedConfig(base);
  assert.equal(ok.ok, true);
  assert.equal(ok.config.authMode, 'password');
  assert.equal(JSON.stringify(ok.config).includes(PEPPER), false, 'a pimenta não vai para a configuração pública');
  assert.equal(ok.secrets.pepper, PEPPER);
  const bad = (patch) => loadHostedConfig({...base, ...patch});
  assert.ok(bad({PASSWORD_PEPPER: ''}).problems[0].startsWith('PASSWORD_PEPPER'));
  assert.ok(bad({PASSWORD_PEPPER: 'curta'}).problems[0].startsWith('PASSWORD_PEPPER'));
  assert.ok(bad({PASSWORD_PEPPER: SECRET}).problems[0].includes('diferente de SESSION_SECRET'));
  assert.equal(bad({AUTH_MODE: 'magia'}).ok, false);
  assert.equal(bad({ALLOWED_EMAIL_DOMAINS: 'time.example'}).config.allowedDomains[0], 'time.example');
  assert.equal(JSON.stringify(bad({PASSWORD_PEPPER: 'curta'})).includes('curta'), false);
  assert.equal(loadHostedConfig({...base, AUTH_MODE: undefined}).ok, false, 'sem AUTH_MODE vale o padrão "oidc", que exige o provedor');
});

test('montagem completa em modo senha (bootstrap) e linha de comando do operador', async () => {
  const bucket = createLocalBucket();
  const env = {AUTH_MODE: 'password', PUBLIC_BASE_URL: BASE, SESSION_SECRET: SECRET, PASSWORD_PEPPER: PEPPER, HOSTED_STORE: 'memory', ALLOWED_EMAIL_DOMAINS: 'time.example'};
  const built = await buildHostedApp(env, {bucket, accountParams: FAST});
  assert.equal(built.ok, true);
  assert.equal(built.auth.mode, 'password');
  const accounts = createAccountStore({bucket, pepper: PEPPER, params: FAST});
  const out = [], err = [];
  const run = (argv, answers) => { const queue = [...answers]; return runAdmin(argv, {accounts, baseUrl: BASE, allowedDomains: ['time.example'], prompt: async () => queue.shift(), out: (t) => out.push(t), err: (t) => err.push(t)}); };
  assert.equal(await run(['create-admin', '--email', 'ana@time.example'], []), 2, 'faltou o nome');
  assert.equal(await run(['create-admin', '--email', 'ana@time.example', '--name', 'Ana Exemplo'], [GOOD, GOOD2]), 1, 'senhas diferentes');
  assert.equal(await run(['create-admin', '--email', 'ana@time.example', '--name', 'Ana Exemplo'], ['curta', 'curta']), 1);
  assert.match(err.join('\n'), /mínimo de 12 caracteres/);
  assert.equal(await run(['create-admin', '--email', 'ana@fora.example', '--name', 'Ana Exemplo'], [GOOD, GOOD]), 1);
  assert.match(err.join('\n'), /domínio de e-mail não permitido/);
  assert.equal(await run(['create-admin', '--email', 'ana@time.example', '--name', 'Ana Exemplo'], [GOOD, GOOD]), 0);
  assert.equal(await run(['create-admin', '--email', 'outra@time.example', '--name', 'Outra'], [GOOD2, GOOD2]), 1);
  assert.match(err.join('\n'), /já existe um administrador/);
  assert.equal((await accounts.authenticate('ana@time.example', GOOD)).ok, true, 'o admin criado pela linha de comando entra');
  await accounts.createUser({email: 'bia@time.example', name: 'Bia Exemplo'});
  assert.equal(await run(['issue-link', '--email', 'bia@time.example'], []), 0);
  assert.match(out.join('\n'), /http:\/\/127\.0\.0\.1:8787\/auth\/set-password#t=[0-9a-f]{32}\./);
  assert.equal(await run(['issue-link', '--email', 'nao@time.example'], []), 1);
  assert.equal(await run(['list-users'], []), 0);
  assert.equal(await run(['disable', '--email', 'ana@time.example'], []), 1, 'último admin');
  assert.equal(await run(['explodir'], []), 2);
  const everything = out.join('\n') + err.join('\n');
  for (const secret of [GOOD, GOOD2, 'scrypt$']) assert.equal(everything.includes(secret), false, 'a saída nunca mostra senha nem hash');
  await assert.rejects(promptHidden('x'), /sem_terminal/, 'sem terminal interativo a senha não é aceita (nem por pipe)');
});

test('não existe conta padrão: banco novo = ninguém entra; e nada registra senha', async () => {
  const t = await appFixture();
  const empty = createLocalBucket();
  const accounts = createAccountStore({bucket: empty, pepper: PEPPER, params: FAST});
  assert.deepEqual(await accounts.listUsers(), []);
  for (const email of ['admin@time.example', 'admin', 'root@time.example', 'ana@time.example']) assert.equal((await accounts.authenticate(email, 'admin')).ok, false);
  assert.equal((await accounts.authenticate('ana@time.example', GOOD)).ok, false);
  const fs = await import('node:fs');
  for (const file of ['passwords', 'accounts', 'password-auth', 'admin']) {
    const code = fs.readFileSync(new URL('../hosting/' + file + '.mjs', import.meta.url), 'utf8');
    assert.equal(/console\.(log|error|warn|info)\([^)]*(password|senha|hash)/i.test(code.replace(/(\/\/.*$)/gm, '').replace(/'[^']*'/g, "''")), false, file + ' não registra senha');
    if (file !== 'passwords') assert.equal(/admin@|admin123|changeme|senha123/i.test(code), false, file + ' não tem credencial padrão'); // passwords.mjs só os lista como senhas proibidas
  }
  assert.ok(t.app);
});
