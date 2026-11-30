// SQC-062 — Render gratuito + Neon: primeiro administrador sem Shell (hash do código em variável de ambiente), TLS do Neon,
// reinício a frio (sessão e bloqueio sobrevivem), blueprint sem Render Postgres. Só fixtures fictícias; nenhuma rede, nenhum banco.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {createLocalBucket} from '../local/local-store.mjs';
import {createAccountStore, generateBootstrapCode, keyIdOf, TOKEN_TTL_MS} from '../hosting/accounts.mjs';
import {buildHostedApp, runBootstrapAdmin} from '../hosting/bootstrap.mjs';
import {loadHostedConfig} from '../hosting/config.mjs';
import {bootstrapCodeCommand} from '../hosting/admin.mjs';
import {createPostgresPool, loadPostgresConfig, secureConnectionString} from '../local/postgres-store.mjs';

const PEPPER = 'pimenta-ficticia-com-mais-de-32-caracteres-xx';
const SECRET = 'segredo-de-sessao-ficticio-com-mais-de-32-caracteres';
const FAST = {N: 1024, r: 8, p: 1};
const BASE = 'https://retro-ficticio.onrender.com';
const GOOD = 'uma frase longa e boa para o quadro 2026';
const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const NEON = 'postgresql://' + 'usuario' + ':' + 'ficticio' + '@ep-exemplo-123-pooler.us-east-2.aws.neon.tech/retro?sslmode=require';

function envWith(code, extra = {}) {
  return {AUTH_MODE: 'password', PUBLIC_BASE_URL: BASE, SESSION_SECRET: SECRET, PASSWORD_PEPPER: PEPPER, HOSTED_STORE: 'memory_for_test', ALLOWED_EMAIL_DOMAINS: 'time.example',
    BOOTSTRAP_ADMIN_EMAIL: 'ana@time.example', BOOTSTRAP_ADMIN_CODE_HASH: code.secretHash, DATABASE_URL: NEON, ...extra};
}
const silent = () => {};
const LEAK_URL = 'postgresql://u' + ':' + 'senha-que-nao-pode-vazar' + '@host/db';

test('código do primeiro admin: gerado offline, 256 bits, só o hash vai para a configuração', () => {
  const a = generateBootstrapCode('Ana@Time.example'), b = generateBootstrapCode('ana@time.example');
  assert.match(a.token, /^[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);
  assert.equal(a.token.split('.')[0], keyIdOf('ana@time.example'));
  assert.notEqual(a.token, b.token);
  assert.match(a.secretHash, /^[0-9a-f]{64}$/);
  assert.equal(a.token.includes(a.secretHash), false);
  const out = [], err = [];
  assert.equal(bootstrapCodeCommand(['--email', 'ana@time.example', '--url', BASE], {out: (t) => out.push(t), err: (t) => err.push(t)}), 0);
  const text = out.join('\n');
  assert.match(text, /BOOTSTRAP_ADMIN_EMAIL=ana@time\.example/);
  assert.match(text, /BOOTSTRAP_ADMIN_CODE_HASH=[0-9a-f]{64}/);
  assert.match(text, /https:\/\/retro-ficticio\.onrender\.com\/auth\/set-password#t=[0-9a-f]{32}\.[A-Za-z0-9_-]{43}/);
  assert.equal(bootstrapCodeCommand(['--email', 'ana@time.example', '--url', 'http://inseguro.example'], {err: (t) => err.push(t)}), 2, 'só https');
  assert.equal(bootstrapCodeCommand(['--email', 'sem-arroba', '--url', BASE], {err: (t) => err.push(t)}), 2);
  assert.equal(bootstrapCodeCommand(['--email', 'ana@time.example', '--url', BASE + '/caminho'], {err: (t) => err.push(t)}), 2);
});

test('ensureBootstrapAdmin: cria conta PENDENTE sem senha; só o hash é gravado; sem admin ativo ninguém entra', async () => {
  const bucket = createLocalBucket();
  const accounts = createAccountStore({bucket, pepper: PEPPER, params: FAST});
  const code = generateBootstrapCode('ana@time.example');
  assert.equal((await accounts.ensureBootstrapAdmin({email: 'ana@time.example', secretHash: 'nao-e-hash'})).error, 'invalid_hash');
  assert.equal((await accounts.ensureBootstrapAdmin({email: 'ana@fora.example', secretHash: code.secretHash, allowedDomains: ['time.example']})).error, 'domain_not_allowed');
  assert.equal((await accounts.ensureBootstrapAdmin({email: 'ana@time.example', secretHash: code.secretHash})).status, 'created');
  const dump = await (await bucket.get('auth/v1/user/' + keyIdOf('ana@time.example'))).text();
  assert.equal(dump.includes(code.token.split('.')[1]), false, 'o código nunca é gravado');
  assert.equal(JSON.parse(dump).status, 'pending');
  assert.equal(JSON.parse(dump).hash, null);
  assert.equal((await accounts.authenticate('ana@time.example', GOOD)).ok, false, 'pendente não entra, nem com senha qualquer');
  assert.equal((await accounts.ensureBootstrapAdmin({email: 'ana@time.example', secretHash: code.secretHash})).status, 'rearmed', 'reinício a frio rearma o mesmo convite');
  assert.equal((await accounts.listUsers()).length, 1);
  // código errado/forjado não ativa
  const other = generateBootstrapCode('ana@time.example');
  assert.equal((await accounts.setPasswordWithToken(other.token, GOOD)).error, 'invalid_token');
  assert.equal((await accounts.setPasswordWithToken(keyIdOf('ana@time.example') + '.' + 'A'.repeat(43), GOOD)).error, 'invalid_token');
  // o dono ativa; depois o código não vale mais e o bootstrap é ignorado
  assert.equal((await accounts.setPasswordWithToken(code.token, GOOD)).user.status, 'active');
  assert.equal((await accounts.setPasswordWithToken(code.token, GOOD)).error, 'invalid_token', 'uso único');
  assert.equal((await accounts.authenticate('ana@time.example', GOOD)).ok, true);
  assert.equal((await accounts.ensureBootstrapAdmin({email: 'ana@time.example', secretHash: other.secretHash})).status, 'ignored_admin_exists', 'com admin ativo, variável esquecida no painel não reabre nada');
  assert.equal((await accounts.ensureBootstrapAdmin({email: 'intruso@time.example', secretHash: other.secretHash})).status, 'ignored_admin_exists');
  assert.equal((await accounts.listUsers()).length, 1);
  assert.equal((await accounts.listUsers())[0].groups.join(), 'admin');
});

test('convite do primeiro admin vence em 24 h, mas é rearmado no próximo início enquanto não houver admin ativo; conta alheia não é reaproveitada', async () => {
  const clock = {ms: Date.parse('2026-01-08T15:00:00Z')};
  const bucket = createLocalBucket();
  const accounts = createAccountStore({bucket, pepper: PEPPER, params: FAST, now: () => clock.ms});
  const code = generateBootstrapCode('ana@time.example');
  await accounts.ensureBootstrapAdmin({email: 'ana@time.example', secretHash: code.secretHash});
  clock.ms += TOKEN_TTL_MS + 1000;
  assert.equal((await accounts.setPasswordWithToken(code.token, GOOD)).error, 'invalid_token', 'vencido');
  assert.equal((await accounts.ensureBootstrapAdmin({email: 'ana@time.example', secretHash: code.secretHash})).status, 'rearmed');
  assert.equal((await accounts.setPasswordWithToken(code.token, GOOD)).user.status, 'active');
  // e-mail já usado por um membro comum ativo: não vira admin
  const b2 = createLocalBucket();
  const second = createAccountStore({bucket: b2, pepper: PEPPER, params: FAST});
  const member = await second.createUser({email: 'bia@time.example', name: 'Bia Exemplo', groups: ['member']});
  await second.setPasswordWithToken(member.token, GOOD);
  const c2 = generateBootstrapCode('bia@time.example');
  assert.equal((await second.ensureBootstrapAdmin({email: 'bia@time.example', secretHash: c2.secretHash})).status, 'ignored_account_in_use');
  assert.equal((await second.setPasswordWithToken(c2.token, GOOD + ' x')).error, 'invalid_token');
  assert.deepEqual((await second.listUsers())[0].groups, ['member']);
});

test('configuração: BOOTSTRAP_ADMIN_* em pares, só no modo senha, hash e não código, domínio permitido', () => {
  const code = generateBootstrapCode('ana@time.example');
  const ok = loadHostedConfig(envWith(code, {HOSTED_STORE: 'postgres'}));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.config.bootstrap, {email: 'ana@time.example', secretHash: code.secretHash, name: 'Administrador'});
  assert.equal(JSON.stringify(ok.config).includes(PEPPER), false);
  const bad = (patch) => loadHostedConfig(envWith(code, {HOSTED_STORE: 'postgres', ...patch}));
  assert.ok(bad({BOOTSTRAP_ADMIN_CODE_HASH: code.token}).problems[0].startsWith('BOOTSTRAP_ADMIN_CODE_HASH'), 'o código em si é recusado');
  assert.equal(JSON.stringify(bad({BOOTSTRAP_ADMIN_CODE_HASH: code.token})).includes(code.token), false, 'e não é repetido no erro');
  assert.ok(bad({BOOTSTRAP_ADMIN_CODE_HASH: ''}).problems[0].startsWith('BOOTSTRAP_ADMIN_CODE_HASH'));
  assert.ok(bad({BOOTSTRAP_ADMIN_EMAIL: 'sem-arroba'}).problems[0].startsWith('BOOTSTRAP_ADMIN_EMAIL'));
  assert.ok(bad({BOOTSTRAP_ADMIN_EMAIL: 'ana@fora.example'}).problems[0].includes('ALLOWED_EMAIL_DOMAINS'));
  assert.ok(bad({AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://idp.example', OIDC_CLIENT_ID: 'x'.repeat(8), OIDC_CLIENT_SECRET: 'y'.repeat(8)}).problems.some((p) => p.includes('só vale com AUTH_MODE=password')));
  const none = loadHostedConfig(envWith(code, {HOSTED_STORE: 'postgres', BOOTSTRAP_ADMIN_EMAIL: '', BOOTSTRAP_ADMIN_CODE_HASH: ''}));
  assert.equal(none.ok, true);
  assert.equal(none.config.bootstrap, null);
});

test('subida completa como no Render: sem Shell, o dono usa o link local e entra; 2ª subida (reinício a frio) mantém tudo', async () => {
  const bucket = createLocalBucket();
  const code = generateBootstrapCode('ana@time.example');
  const log = [];
  const env = envWith(code);
  const loaded = loadHostedConfig({...env, HOSTED_STORE: 'postgres'});
  assert.equal(loaded.ok, true);
  // memory_for_test não existe: usa bucket injetado com configuração de armazenamento válida
  const built = await buildHostedApp({...env, HOSTED_STORE: 'postgres'}, {bucket, accountParams: FAST, bootstrapLog: (m) => log.push(m)});
  assert.equal(built.ok, true);
  assert.equal((await built.bootstrapAdmin).status, 'created');
  assert.match(log[0], /conta pendente criada/);
  assert.equal(log.join('\n').includes(code.token), false);
  assert.equal(log.join('\n').includes(code.secretHash), false);
  // antes de ativar: login recusado; página de definir senha é aberta mas só o código ativa
  const post = (path, body) => built.app(new Request(BASE + path, {method: 'POST', headers: {origin: BASE, 'x-retro': '1', 'content-type': 'application/json'}, body: JSON.stringify(body)}));
  assert.equal((await post('/auth/set-password', {token: keyIdOf('ana@time.example') + '.' + 'B'.repeat(43), password: GOOD})).status, 400);
  assert.equal((await post('/auth/set-password', {token: code.token, password: GOOD})).status, 200);
  // reinício a frio: novo processo, mesmo banco
  const again = await buildHostedApp({...env, HOSTED_STORE: 'postgres'}, {bucket, accountParams: FAST, bootstrapLog: (m) => log.push(m)});
  assert.equal((await again.bootstrapAdmin).status, 'ignored_admin_exists');
  assert.match(log.at(-1), /remova BOOTSTRAP_ADMIN_/);
  // login na instância nova, cookie da primeira instância continua válido (sessão selada, sem estado no servidor)
  const page = await again.app(new Request(BASE + '/auth/login'));
  const html = await page.text();
  const csrf = html.match(/name="csrf" value="([^"]+)"/)[1];
  const csrfCookie = page.headers.getSetCookie().map((l) => l.split(';')[0]).find((l) => l.includes('csrf'));
  const login = await again.app(new Request(BASE + '/auth/login', {method: 'POST', headers: {origin: BASE, cookie: csrfCookie, 'content-type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams({email: 'ana@time.example', password: GOOD, csrf, return_to: '/'}).toString()}));
  assert.equal(login.status, 302);
  const session = login.headers.getSetCookie().map((l) => l.split(';')[0]).find((l) => l.includes('session'));
  assert.ok(session.startsWith('__Host-'), 'em https o cookie usa o prefixo __Host-');
  const third = await buildHostedApp({...env, HOSTED_STORE: 'postgres'}, {bucket, accountParams: FAST, bootstrapLog: silent});
  assert.equal((await third.app(new Request(BASE + '/retro/admin', {headers: {cookie: session}}))).status, 200, 'sessão sobrevive a novo início do processo');
});

test('reinício a frio: o bloqueio por tentativas fica no banco (não some com o processo)', async () => {
  const bucket = createLocalBucket();
  const first = createAccountStore({bucket, pepper: PEPPER, params: FAST});
  const code = generateBootstrapCode('ana@time.example');
  await first.ensureBootstrapAdmin({email: 'ana@time.example', secretHash: code.secretHash});
  await first.setPasswordWithToken(code.token, GOOD);
  for (let i = 0; i < 5; i += 1) await first.authenticate('ana@time.example', 'errada ' + i + ' xxxxxxxxxx');
  const restarted = createAccountStore({bucket, pepper: PEPPER, params: FAST});
  assert.equal((await restarted.authenticate('ana@time.example', GOOD)).code, 'locked');
});

test('banco indisponível/acordando: tenta de novo com espera e só escreve mensagem fixa; nunca derruba o servidor', async () => {
  let calls = 0;
  const accounts = {ensureBootstrapAdmin: async () => { calls += 1; if (calls < 3) throw new Error(LEAK_URL); return {status: 'created'}; }};
  const log = [];
  const result = await runBootstrapAdmin(accounts, {email: 'ana@time.example', secretHash: 'a'.repeat(64)}, {log: (m) => log.push(m), delays: [1, 1, 1]});
  assert.equal(result.status, 'created');
  assert.equal(calls, 3);
  const dead = {ensureBootstrapAdmin: async () => { throw new Error(LEAK_URL); }};
  const failed = await runBootstrapAdmin(dead, {email: 'ana@time.example', secretHash: 'a'.repeat(64)}, {log: (m) => log.push(m), delays: [1, 1]});
  assert.equal(failed.error, 'database_unavailable');
  assert.equal(log.join('\n').includes('senha-que-nao-pode-vazar'), false);
  assert.match(log.at(-1), /banco indisponível/);
});

test('Neon: exige TLS, verifica o certificado (verify-full), aceita o host "pooled" e não vaza a URL', () => {
  const ok = loadPostgresConfig({DATABASE_URL: NEON});
  assert.equal(ok.ok, true);
  assert.equal(new URL(secureConnectionString(ok.config)).searchParams.get('sslmode'), 'verify-full');
  assert.equal(JSON.stringify(ok.config).includes(':pw@'), false);
  assert.equal(loadPostgresConfig({DATABASE_URL: NEON.replace('?sslmode=require', '')}).code, 'tls_obrigatorio');
  assert.equal(loadPostgresConfig({DATABASE_URL: NEON.replace('require', 'disable')}).code, 'tls_obrigatorio');
  assert.equal(loadPostgresConfig({DATABASE_URL: NEON, DATABASE_PRIVATE_NETWORK: '1'}).config.privateNetwork, false, 'host com ponto nunca dispensa TLS, nem com a opção ligada');
  assert.equal(loadPostgresConfig({DATABASE_URL: NEON, DATABASE_CONNECT_TIMEOUT_MS: '30000'}).config.connectTimeoutMs, 30000, 'tolera o banco acordando');
  const pool = createPostgresPool(ok.config);
  assert.equal(pool.options.max, 5);
  pool.end();
});

test('blueprint e guia: Render gratuito, sem Render Postgres, sem rede privada, banco = Neon, bootstrap sem Shell', () => {
  const render = read('render.yaml');
  const code = render.replace(/#.*$/gm, '');
  assert.match(code, /plan: free/);
  assert.equal(/^databases:/m.test(code), false, 'sem banco do Render');
  assert.equal(/fromDatabase|ipAllowList|DATABASE_PRIVATE_NETWORK|plan: (starter|standard)/.test(code), false);
  assert.match(code, /\{key: DATABASE_URL, sync: false\}/);
  assert.match(code, /\{key: DATABASE_CONNECT_TIMEOUT_MS, value: "20000"\}/);
  assert.match(code, /\{key: AUTH_MODE, value: password\}/);
  assert.match(code, /autoDeploy: false/);
  assert.equal(/BOOTSTRAP_ADMIN_CODE_HASH=\S|[0-9a-f]{64}/.test(code), false, 'nenhum valor no blueprint');
  const regions = [...code.matchAll(/^\s*region:\s*(\S+)/gm)];
  assert.equal(regions.length, 1);
  const guide = existsSync(new URL('LEIA-ME-RENDER.md', root)) ? read('LEIA-ME-RENDER.md') : read('hosting/LEIA-ME-RENDER.md');
  for (const fragment of ['Render gratuito', 'Neon', 'bootstrap-code', 'BOOTSTRAP_ADMIN_CODE_HASH', 'sslmode=require', 'dorme', 'sem Shell', '001_armazenamento_objetos.sql', 'dedicado', 'Cold start']) assert.ok(guide.includes(fragment), fragment);
  assert.equal(/node hosting\/admin\.mjs create-admin/.test(guide.split('## 4A')[1]?.split('## 5')[0] ?? ''), false, 'o passo principal não depende de Shell');
  assert.equal(/BOOTSTRAP_ADMIN_CODE_HASH=[0-9a-f]{20,}/.test(guide), false);
});
