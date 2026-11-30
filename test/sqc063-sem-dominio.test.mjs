// SQC-063 — Acesso só por contas ativas no banco, SEM lista de domínio de e-mail e sem cadastro público;
// provisionamento OFFLINE por SQL (hash do código do link, nunca senha). Fixtures fictícias; nenhuma rede, nenhum banco real.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {createLocalBucket} from '../local/local-store.mjs';
import {createPostgresBucket} from '../local/postgres-store.mjs';
import {createAccountStore, keyIdOf} from '../hosting/accounts.mjs';
import {buildHostedApp} from '../hosting/bootstrap.mjs';
import {loadHostedConfig} from '../hosting/config.mjs';
import {provisionSqlCommand} from '../hosting/admin.mjs';
import {buildProvisioning, parseUserSpec, MAX_USERS} from '../hosting/provision.mjs';

const PEPPER = 'pimenta-ficticia-com-mais-de-32-caracteres-xx';
const SECRET = 'segredo-de-sessao-ficticio-com-mais-de-32-caracteres';
const FAST = {N: 1024, r: 8, p: 1};
const BASE = 'https://retro-ficticio.onrender.com';
const GOOD = 'uma frase longa e boa para o quadro 2026';
const GOOD2 = 'outra frase longa e diferente para o quadro';
const NEON = 'postgresql://' + 'usuario' + ':' + 'pw' + '@ep-exemplo-123-pooler.sa-east-1.aws.neon.tech/retro?sslmode=require';
const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const SPECS = ['ana@gmail.com|Ana Exemplo|admin', 'bia@outlook.com|Bia Exemplo|member,facilitator'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
let pglite = null;
try { pglite = (await import('@electric-sql/pglite')).PGlite; } catch { /* PostgreSQL de teste ausente: os casos de SQL real são ignorados */ }

test('configuração: modo senha sobe SEM ALLOWED_EMAIL_DOMAINS (e sem BOOTSTRAP_*); modo oidc continua exigindo lista', () => {
  const env = {AUTH_MODE: 'password', PUBLIC_BASE_URL: BASE, SESSION_SECRET: SECRET, PASSWORD_PEPPER: PEPPER, DATABASE_URL: NEON};
  const ok = loadHostedConfig(env);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.config.allowedDomains, []);
  assert.equal(ok.config.bootstrap, null);
  const oidc = loadHostedConfig({...env, AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://idp.example', OIDC_CLIENT_ID: 'x'.repeat(8), OIDC_CLIENT_SECRET: 'y'.repeat(8)});
  assert.ok(oidc.problems.some((p) => p.startsWith('ALLOWED_EMAIL_DOMAINS ou ALLOWED_EMAILS')), 'oidc segue exigindo lista de acesso');
});

test('sem domínio: contas de Gmail/Outlook funcionam; bootstrap sem domínio; nenhum cadastro público; estranho nunca entra', async () => {
  const bucket = createLocalBucket();
  const accounts = createAccountStore({bucket, pepper: PEPPER, params: FAST});
  const created = await accounts.createUser({email: 'ana@gmail.com', name: 'Ana Exemplo', groups: ['admin']});
  assert.equal(created.error, undefined);
  assert.equal((await accounts.setPasswordWithToken(created.token, GOOD)).user.status, 'active');
  const built = await buildHostedApp({AUTH_MODE: 'password', PUBLIC_BASE_URL: BASE, SESSION_SECRET: SECRET, PASSWORD_PEPPER: PEPPER, HOSTED_STORE: 'postgres', DATABASE_URL: NEON}, {bucket, accountParams: FAST});
  assert.equal(built.ok, true);
  const post = (path, body, headers = {}) => built.app(new Request(BASE + path, {method: 'POST', headers: {origin: BASE, 'x-retro': '1', 'content-type': 'application/json', ...headers}, body: JSON.stringify(body)}));
  for (const path of ['/auth/signup', '/auth/register', '/signup', '/api/signup', '/auth/create-account']) assert.equal((await post(path, {email: 'intruso@gmail.com', password: GOOD2})).status === 200, false, path + ' não existe');
  assert.equal((await post('/api/admin/users', {email: 'intruso@gmail.com', name: 'Intruso'})).status, 401, 'sem sessão não cria conta');
  assert.equal((await post('/auth/set-password', {token: keyIdOf('intruso@gmail.com') + '.' + 'A'.repeat(43), password: GOOD2})).status, 400, 'sem convite não define senha');
  assert.equal((await accounts.authenticate('intruso@gmail.com', GOOD2)).ok, false);
  assert.equal((await accounts.listUsers()).length, 1);
  // bootstrap por variável também não precisa de domínio
  const other = createAccountStore({bucket: createLocalBucket(), pepper: PEPPER, params: FAST});
  assert.equal((await other.ensureBootstrapAdmin({email: 'dono@outlook.com', secretHash: 'a'.repeat(64), allowedDomains: []})).status, 'created');
});

test('provisionamento: especificação validada (e-mail, nome, grupos, duplicados, limite, admin obrigatório)', () => {
  assert.deepEqual(parseUserSpec('Ana@Gmail.com|Ana Exemplo|admin,facilitator,admin'), {email: 'ana@gmail.com', name: 'Ana Exemplo', groups: ['admin', 'facilitator']});
  assert.deepEqual(parseUserSpec('bia@x.com|Bia').groups, ['member'], 'padrão: participante');
  for (const bad of ['sem-arroba|Ana|admin', 'a@b.com||admin', 'a@b.com|Ana|root', 'a@b.com|Ana|admin|extra', '', null]) assert.ok(parseUserSpec(bad).error, String(bad));
  const ok = (specs, extra = {}) => buildProvisioning(specs, {url: BASE, ...extra});
  assert.equal(ok(SPECS).ok, true);
  assert.equal(ok(['bia@outlook.com|Bia Exemplo|member']).error, 'no_admin', 'lote sem admin é recusado');
  assert.equal(ok(['bia@outlook.com|Bia Exemplo|member'], {allowNoAdmin: true}).ok, true);
  assert.equal(ok([...SPECS, 'ANA@gmail.com|Outra|member']).error, 'duplicate_email');
  assert.equal(ok(['x@y.com|Nome|admin|extra']).error, 'formato_invalido');
  assert.equal(ok([]).error, 'no_users');
  assert.equal(ok(Array.from({length: MAX_USERS + 1}, (_, i) => `u${i}@x.com|U ${i}|admin`)).error, 'too_many_users');
  assert.equal(buildProvisioning(SPECS, {url: 'http://inseguro.example'}).error, 'invalid_url');
  assert.equal(buildProvisioning(SPECS, {url: BASE + '/caminho'}).error, 'invalid_url');
  assert.equal(ok(SPECS, {validHours: 0}).error, 'invalid_valid_hours');
  assert.equal(ok(SPECS, {validHours: 169}).error, 'invalid_valid_hours');
});

test('SQL gerado: só hash do código (nunca o código nem senha), conta pendente sem senha, links utilizáveis pelo servidor', async () => {
  const result = buildProvisioning(SPECS, {url: BASE, now: Date.parse('2026-01-08T15:00:00Z'), validHours: 72});
  assert.equal(result.ok, true);
  assert.equal(result.expiresAt, '2026-01-11T15:00:00.000Z');
  for (const {link} of result.links) {
    const [, token] = link.split('#t=');
    assert.match(link, /^https:\/\/retro-ficticio\.onrender\.com\/auth\/set-password#t=[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);
    assert.equal(result.sql.includes(token.split('.')[1]), false, 'o código do link nunca está no SQL');
    assert.equal(result.sql.includes(sha(token.split('.')[1])), true, 'só o hash dele');
  }
  assert.equal(/password|senha.*=|scrypt/i.test(result.sql.replace(/--.*$/gm, '')), false, 'nenhuma senha ou hash de senha no SQL');
  assert.match(result.sql, /BEGIN;[\s\S]*COMMIT;/);
  assert.match(result.sql, /RAISE EXCEPTION 'nenhum administrador/);
  assert.equal(/DROP|DELETE|TRUNCATE|ALTER/i.test(result.sql.replace(/--.*$/gm, '')), false, 'sem comando destrutivo');
  assert.equal((result.sql.match(/INSERT INTO armazenamento_objetos/g) ?? []).length, 3, '2 contas + índice');
  assert.equal(/\bambiente\b[^;]*'demo'/.test(result.sql), false, 'só o ambiente real');
  // a conta do SQL é lida e ativada pelo próprio servidor (mesmo formato)
  const doc = JSON.parse(result.sql.match(/\$j[0-9a-f]+\$(\{.*?\})\$j[0-9a-f]+\$/)[1]);
  assert.deepEqual([doc.v, doc.status, doc.hash, doc.sv], [1, 'pending', null, 1]);
  assert.deepEqual(Object.keys(doc), ['v', 'id', 'email', 'name', 'groups', 'status', 'hash', 'sv', 'failed', 'lockedUntil', 'lastLoginAt', 'token', 'createdAt', 'updatedAt']);
  const bucket = createLocalBucket();
  for (const item of result.links) {
    const keyId = keyIdOf(item.email);
    const docText = [...result.sql.matchAll(/\$j[0-9a-f]+\$(\{.*?\})\$j[0-9a-f]+\$/g)].map((m) => m[1]).find((t) => JSON.parse(t).email === item.email);
    assert.ok(docText);
    await bucket.put('auth/v1/user/' + keyId, docText);
  }
  await bucket.put('auth/v1/index', JSON.stringify({v: 1, users: result.links.map((i) => keyIdOf(i.email))}));
  const accounts = createAccountStore({bucket, pepper: PEPPER, params: FAST, now: () => Date.parse('2026-01-09T10:00:00Z')});
  assert.deepEqual((await accounts.listUsers()).map((u) => u.status), ['pending', 'pending']);
  const [, ana] = result.links[0].link.split('#t=');
  assert.equal((await accounts.setPasswordWithToken(ana, GOOD)).user.status, 'active');
  assert.equal((await accounts.authenticate('ana@gmail.com', GOOD)).ok, true);
  assert.deepEqual((await accounts.listUsers()).find((u) => u.email === 'ana@gmail.com').groups, ['admin']);
});

test('linha de comando offline: grava o arquivo sem sobrescrever, mostra links e recusa entradas ruins', () => {
  const out = [], err = [], files = new Map();
  const io = {out: (t) => out.push(t), err: (t) => err.push(t), writeFile: (name, text) => files.set(name, text), fileExists: (name) => files.has(name)};
  const args = ['--url', BASE, '--user', SPECS[0], '--user', SPECS[1], '--sql-file', 'provisionar.sql'];
  assert.equal(provisionSqlCommand(args, io), 0);
  assert.match(files.get('provisionar.sql'), /BEGIN;/);
  assert.equal(out.join('\n').includes('BEGIN;'), false, 'o SQL vai ao arquivo, não à tela');
  assert.equal((out.join('\n').match(/auth\/set-password#t=/g) ?? []).length, 2);
  assert.equal(provisionSqlCommand(args, io), 2, 'não sobrescreve arquivo existente');
  assert.match(err.at(-1), /já existe/);
  assert.equal(provisionSqlCommand(['--url', BASE, '--user', 'x@y.com|X|member'], io), 2);
  assert.match(err.at(-1), /ao menos um administrador/);
  assert.equal(provisionSqlCommand(['--url', 'http://x.example', '--user', SPECS[0]], io), 2);
  assert.equal(provisionSqlCommand(['--url', BASE, '--user', 'x@y.com|X|root'], io), 2);
  const sqlOnScreen = [];
  assert.equal(provisionSqlCommand(['--url', BASE, '--user', SPECS[0]], {...io, out: (t) => sqlOnScreen.push(t)}), 0);
  assert.match(sqlOnScreen.join('\n'), /INÍCIO DO SQL/);
});

const realSql = pglite ? test : test.skip;
realSql('PostgreSQL real de teste (PGlite, em memória): SQL aplica, é idempotente, não toca conta ativa, desfaz sem admin e o servidor lê o resultado', async () => {
  const db = new pglite();
  await db.exec(read('hosting/sql/001_armazenamento_objetos.sql'));
  const pool = {query: (text, values) => db.query(text, values)};
  const bucket = createPostgresBucket({pool, ambiente: 'real'});
  const now = Date.parse('2026-01-08T15:00:00Z');
  const first = buildProvisioning(SPECS, {url: BASE, now});
  await db.exec(first.sql);
  const rows = (await db.query("select chave, conteudo, etag, versao from armazenamento_objetos order by chave")).rows;
  assert.equal(rows.length, 3);
  for (const row of rows) assert.equal(row.etag, sha(row.conteudo).slice(0, 32), 'etag = sha256 do texto, como o adaptador do servidor: ' + row.chave);
  const index = JSON.parse(rows.find((r) => r.chave === 'auth/v1/index').conteudo);
  assert.deepEqual([...index.users].sort(), SPECS.map((s) => keyIdOf(s.split('|')[0])).sort());
  // o servidor (adaptador PostgreSQL + contas) lê, ativa e autentica
  const accounts = createAccountStore({bucket, pepper: PEPPER, params: FAST, now: () => now + 3600_000});
  assert.deepEqual((await accounts.listUsers()).map((u) => u.status), ['pending', 'pending']);
  assert.equal((await accounts.setPasswordWithToken(first.links[0].link.split('#t=')[1], GOOD)).user.status, 'active');
  assert.equal((await accounts.authenticate('ana@gmail.com', GOOD)).ok, true);
  // reexecutar com novos códigos: conta ATIVA fica intacta (senha segue valendo); pendente é renovada; índice sem repetição
  const second = buildProvisioning(SPECS, {url: BASE, now: now + 7200_000});
  await db.exec(second.sql);
  assert.equal((await accounts.authenticate('ana@gmail.com', GOOD)).ok, true, 'conta ativa não foi alterada');
  assert.equal((await accounts.setPasswordWithToken(first.links[0].link.split('#t=')[1], GOOD2)).error, 'invalid_token');
  assert.equal((await accounts.setPasswordWithToken(first.links[1].link.split('#t=')[1], GOOD2)).error, 'invalid_token', 'convite antigo da conta pendente foi substituído');
  assert.equal((await accounts.setPasswordWithToken(second.links[1].link.split('#t=')[1], GOOD2)).user.status, 'active');
  assert.equal(JSON.parse((await db.query("select conteudo from armazenamento_objetos where chave = 'auth/v1/index'")).rows[0].conteudo).users.length, 2);
  // outra pessoa depois: o índice existente é preservado e ampliado
  await db.exec(buildProvisioning(['caio@gmail.com|Caio Exemplo|member'], {url: BASE, allowNoAdmin: true}).sql);
  assert.equal((await accounts.listUsers()).length, 3);
  // banco vazio + lote sem admin (forçado): a trava desfaz tudo
  const empty = new pglite();
  await empty.exec(read('hosting/sql/001_armazenamento_objetos.sql'));
  await assert.rejects(empty.exec(buildProvisioning(['caio@gmail.com|Caio Exemplo|member'], {url: BASE, allowNoAdmin: true}).sql), /nenhum administrador/);
  await empty.exec('ROLLBACK;'); // o erro deixa a transação aberta e abortada; nada foi confirmado
  assert.equal((await empty.query('select count(*)::int n from armazenamento_objetos')).rows[0].n, 0, 'nada ficou gravado');
});

test('blueprint e guia: sem domínio nem BOOTSTRAP no formulário, só PUBLIC_BASE_URL e DATABASE_URL; site dinâmico explicado', () => {
  const render = read('render.yaml');
  const code = render.replace(/#.*$/gm, '');
  const prompted = [...code.matchAll(/\{key: ([A-Z_]+), sync: false\}/g)].map((m) => m[1]).sort();
  assert.deepEqual(prompted, ['DATABASE_URL', 'PUBLIC_BASE_URL'], 'o formulário do Render pede só estas duas variáveis');
  assert.match(code, /type: web\b/);
  assert.match(code, /runtime: node/);
  assert.equal(/runtime: static|type: static/.test(code), false);
  const guide = existsSync(new URL('LEIA-ME-RENDER.md', root)) ? read('LEIA-ME-RENDER.md') : read('hosting/LEIA-ME-RENDER.md');
  for (const fragment of ['provision-sql', 'provisionar.sql', 'sem domínio de e-mail', 'Web Service', 'website dinâmico', 'Static Site', 'conta ativa', 'SQL Editor do Neon', 'nunca altera conta já ativa', 'Método B']) assert.ok(guide.includes(fragment), fragment);
  assert.equal(/provision-sql[^\n]*(senha|password)\s*[:=]/i.test(guide), false);
});
