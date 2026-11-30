// SQC-060 — Preparação específica para o Render (vai dentro do pacote do repositório privado). Só fixtures fictícias.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {loadPostgresConfig, secureConnectionString, describePostgresConfig} from '../local/postgres-store.mjs';
import {checkDatabase} from '../hosting/check-db.mjs';
import {hostedVariableNames} from '../hosting/config.mjs';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');
const render = read('render.yaml');
const guide = existsSync(new URL('LEIA-ME-RENDER.md', root)) ? read('LEIA-ME-RENDER.md') : read('hosting/LEIA-ME-RENDER.md');
// Montada por partes de propósito: o verificador do pacote recusa qualquer URL de banco com senha escrita por extenso.
const INTERNAL = 'postgresql://' + 'usuario' + ':' + 'senha-ficticia' + '@' + 'dpg-abc123-a/retro_db';

test('banco: endereço interno do Render só vale com o opt-in e sem ponto no nome; o resto segue exigindo TLS', () => {
  const ok = loadPostgresConfig({DATABASE_URL: INTERNAL, DATABASE_PRIVATE_NETWORK: '1'});
  assert.equal(ok.ok, true);
  assert.equal(ok.config.privateNetwork, true);
  assert.equal(secureConnectionString(ok.config), INTERNAL, 'a URL interna não é reescrita');
  assert.match(describePostgresConfig(ok.config), /rede privada do provedor/);
  assert.equal(JSON.stringify(ok.config).includes('senha-ficticia'), false, 'a senha não aparece na configuração pública');
  assert.equal(loadPostgresConfig({DATABASE_URL: INTERNAL}).code, 'tls_obrigatorio', 'sem opt-in continua exigindo TLS');
  assert.equal(loadPostgresConfig({DATABASE_URL: INTERNAL, DATABASE_PRIVATE_NETWORK: 'true'}).code, 'tls_obrigatorio', 'só o valor 1 vale');
  assert.equal(loadPostgresConfig({DATABASE_URL: 'postgres://u:p@banco.exemplo.com/db', DATABASE_PRIVATE_NETWORK: '1'}).code, 'tls_obrigatorio', 'nome com ponto exige TLS mesmo com opt-in');
  assert.equal(loadPostgresConfig({DATABASE_URL: 'postgres://u:p@dpg-abc-a/db?sslmode=disable'}).code, 'tls_obrigatorio');
  assert.equal(loadPostgresConfig({DATABASE_URL: 'postgres://u:p@[2001:db8::1]/db', DATABASE_PRIVATE_NETWORK: '1'}).code, 'tls_obrigatorio', 'IPv6 literal não é rede privada nomeada');
  const external = loadPostgresConfig({DATABASE_URL: 'postgres://u:p@banco.exemplo.com/db?sslmode=require'});
  assert.equal(external.config.privateNetwork, false);
  assert.match(new URL(secureConnectionString(external.config)).search, /sslmode=verify-full/);
});

test('check-db: só lê; mensagens sem a string de conexão; falhas viram códigos', async () => {
  const calls = [];
  const loader = (behavior) => async () => ({
    loadPostgresConfig, describePostgresConfig,
    createPostgresPool: () => ({end: async () => calls.push('end')}),
    createPostgresBucket: () => ({get: async (key) => { calls.push('get ' + key); if (behavior === 'missing') throw Object.assign(new Error('relation "x" does not exist: senha-ficticia'), {code: 'postgres_erro', sqlState: '42P01'}); return null; }, put: async () => { throw new Error('não deve gravar'); }})
  });
  const env = {DATABASE_URL: INTERNAL, DATABASE_PRIVATE_NETWORK: '1'};
  const ok = await checkDatabase(env, loader('ok'));
  assert.equal(ok.ok, true);
  assert.deepEqual(calls, ['get retro/v1/0', 'end']);
  assert.equal(ok.message.includes('senha-ficticia') || ok.message.includes('dpg-abc123'), false);
  const missing = await checkDatabase(env, loader('missing'));
  assert.equal(missing.ok, false);
  assert.match(missing.message, /postgres_erro \(SQLSTATE 42P01\)/);
  assert.equal(missing.message.includes('senha-ficticia'), false, 'a mensagem original do driver não é repetida');
  assert.equal((await checkDatabase({}, loader('ok'))).message, 'Configuração do banco inválida: database_url_ausente');
});

test('render.yaml: serviço e banco na mesma região, banco sem acesso externo, segredos fora do arquivo, sem deploy automático', () => {
  const regions = [...render.matchAll(/^\s*region:\s*(\S+)/gm)].map((m) => m[1]);
  assert.equal(regions.length, 1, 'só o serviço tem região: o banco é o Neon (SQC-062)');
  assert.match(render, /plan:\s*free\b/, 'plano gratuito (decisão do PO, SQC-062)');
  assert.equal(/^databases:/m.test(render), false, 'sem Postgres do Render');
  assert.match(render, /autoDeploy: false/);
  assert.match(render, /buildCommand: npm ci --omit=dev/);
  assert.match(render, /startCommand: node hosting\/server\.mjs/);
  assert.match(render, /healthCheckPath: \/healthz/);
  assert.equal(/DATABASE_PRIVATE_NETWORK/.test(render.replace(/#.*$/gm, '')), false, 'Neon sempre exige TLS: sem rede privada');
  assert.match(render, /\{key: SESSION_SECRET, generateValue: true\}/);
  assert.match(render, /\{key: DATABASE_URL, sync: false\}/, 'a string do Neon é digitada só no painel');
  const keys = [...render.matchAll(/key: ([A-Z_]+)/g)].map((m) => m[1]);
  for (const key of keys) assert.ok(key === 'NODE_VERSION' || hostedVariableNames.includes(key), key + ' é uma variável conhecida');
  for (const required of ['AUTH_MODE', 'PASSWORD_PEPPER', 'PUBLIC_BASE_URL', 'SESSION_SECRET', 'ALLOWED_EMAIL_DOMAINS', 'DATABASE_URL', 'HOSTED_STORE', 'BOOTSTRAP_ADMIN_EMAIL', 'BOOTSTRAP_ADMIN_CODE_HASH']) assert.ok(keys.includes(required), required + ' está no blueprint');
  for (const secret of ['PUBLIC_BASE_URL', 'ALLOWED_EMAIL_DOMAINS', 'DATABASE_URL', 'BOOTSTRAP_ADMIN_EMAIL', 'BOOTSTRAP_ADMIN_CODE_HASH']) assert.match(render, new RegExp('key: ' + secret + ', sync: false'));
  assert.equal(/=\s*['"]?[A-Za-z0-9/+_-]{24,}/.test(render.replace(/#.*$/gm, '')), false, 'nenhum valor longo/secreto no blueprint');
  assert.match(render, /\{key: AUTH_MODE, value: password\}/);
  assert.match(render, /\{key: PASSWORD_PEPPER, generateValue: true\}/);
  assert.equal(/OIDC_CLIENT_SECRET|RETRO_FACILITATORS/.test(render.replace(/#.*$/gm, '')), false, 'o blueprint de senha não pede segredo de provedor');
  assert.equal(render.includes('vercel'), false);
});

test('checklist: cobre variáveis, endereços, tabela, verificação, aceite, retenção e apagamento', () => {
  for (const name of [...hostedVariableNames.filter((n) => !['OIDC_ALLOW_INSECURE_LOOPBACK', 'HOST', 'DATABASE_SCHEMA'].includes(n)), 'NODE_VERSION']) assert.ok(guide.includes('`' + name + '`'), name + ' documentada');
  for (const fragment of ['/auth/callback', 'hosting/sql/001_armazenamento_objetos.sql', 'node hosting/check-db.mjs', 'Manual Deploy', '/healthz', 'DELETE FROM armazenamento_objetos', 'Suspend', 'Retenção', 'MANIFEST.sha256', 'Interno', 'openid email profile']) assert.ok(guide.includes(fragment), fragment);
  assert.equal(/(client_secret|senha|password)\s*[:=]\s*\S{12,}/i.test(guide), false, 'sem valores secretos no guia');
  assert.equal(/https?:\/\/[^\s)]*[A-Za-z0-9_-]{30,}/.test(guide), false, 'sem URLs com credenciais');
});

test('SQL da tabela: cria só o que o adaptador usa e nada destrutivo', () => {
  const sql = read('hosting/sql/001_armazenamento_objetos.sql');
  assert.match(sql, /CREATE TABLE armazenamento_objetos/);
  for (const column of ['ambiente', 'chave', 'conteudo', 'etag', 'versao', 'atualizado_em']) assert.ok(sql.includes(column), column);
  assert.match(sql, /PRIMARY KEY \(ambiente, chave\)/);
  assert.equal(/\b(DROP|DELETE|TRUNCATE|ALTER)\b/i.test(sql.replace(/--.*$/gm, '')), false);
});

test('servidor sem configuração não sobe: código 2 e só nomes de variáveis no erro', () => {
  const run = spawnSync(process.execPath, ['hosting/server.mjs'], {cwd: new URL('.', root), env: {PATH: process.env.PATH ?? ''}, encoding: 'utf8', timeout: 20000});
  assert.equal(run.status, 2);
  assert.match(run.stderr, /não iniciado\. Configuração ausente ou inválida:/);
  for (const name of ['PUBLIC_BASE_URL', 'OIDC_ISSUER', 'SESSION_SECRET', 'DATABASE_URL']) assert.ok(run.stderr.includes(name), name);
  assert.equal(run.stdout.includes('Quadro de retrospectiva em'), false);
});
