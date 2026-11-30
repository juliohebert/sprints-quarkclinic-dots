// SQC-059 — Hospedagem do quadro de retrospectiva: configuração, sessão, login OIDC, aplicação HTTP e arquivos de implantação.
// Só fixtures fictícias: provedor de identidade falso em loopback, usuários inventados, armazenamento em memória. Sem rede externa.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, existsSync} from 'node:fs';
import {createServer as createNetServer} from 'node:net';
import {createFakeIdp} from '../test-support/fake-oidc.mjs';
import {createLocalBucket} from '../local/local-store.mjs';
import {createRetroStore, boardKey} from '../retro/store.mjs';
import {createOidcAuth} from '../hosting/oidc.mjs';
import {createHostedApp} from '../hosting/app.mjs';
import {loadHostedConfig, hostedVariableNames} from '../hosting/config.mjs';
import {buildHostedApp} from '../hosting/bootstrap.mjs';
import {createNodeServer} from '../hosting/server.mjs';
import {open, seal, personKey} from '../hosting/session.mjs';

const SECRET = 'segredo-de-sessao-ficticio-com-mais-de-32-caracteres';
const CLIENT = {id: 'cliente-ficticio', secret: 'segredo-do-cliente-ficticio'};
const USERS = [
  {sub: 'u-ana', email: 'ana@time.example', name: 'Ana Exemplo'},
  {sub: 'u-bia', email: 'bia@time.example', name: 'Bia Exemplo'},
  {sub: 'u-caio', email: 'caio@time.example', name: 'Caio Exemplo'},
  {sub: 'u-fora', email: 'fora@outra-empresa.example', name: 'Pessoa de Fora'}
];
const BASE = 'http://127.0.0.1:8787';
const root = new URL('../', import.meta.url);

const cookieOf = (response, name) => response.headers.getSetCookie().map((line) => line.split(';')[0]).find((pair) => pair.startsWith(name + '=')) ?? null;

async function setup({base = BASE, clock = {ms: Date.parse('2026-01-08T15:00:00Z')}, fault = {}} = {}) {
  const idp = await createFakeIdp({clientId: CLIENT.id, clientSecret: CLIENT.secret, users: USERS, now: () => clock.ms});
  Object.assign(idp.fault, fault);
  const bucket = createLocalBucket();
  const auth = createOidcAuth({
    issuer: idp.issuer, clientId: CLIENT.id, clientSecret: CLIENT.secret, baseUrl: base, sessionSecret: SECRET,
    allowedDomains: ['time.example'], allowedEmails: [], allowInsecureLoopback: true, now: () => clock.ms
  });
  const app = createHostedApp({store: createRetroStore(bucket), auth, baseUrl: base, facilitators: ['ana@time.example'], sessionSecret: SECRET, now: () => new Date(clock.ms)});
  async function signIn(email, returnTo = '/retro/102') {
    const login = await app(new Request(base + '/auth/login?return_to=' + encodeURIComponent(returnTo)));
    const loginCookie = cookieOf(login, auth.cookieNames.login);
    const hop = await fetch(login.headers.get('location') + '&login_hint=' + encodeURIComponent(email), {redirect: 'manual'});
    const callback = await app(new Request(hop.headers.get('location'), {headers: {cookie: loginCookie ?? ''}}));
    return {login, callback, session: cookieOf(callback, auth.cookieNames.session), loginCookie};
  }
  return {idp, bucket, auth, app, clock, signIn, close: () => idp.close()};
}

const write = (base, cookie, body, extra = {}) => new Request(base + (extra.path ?? '/api/retro/102'), {
  method: 'POST', headers: {cookie, origin: base, 'x-retro': '1', 'content-type': 'application/json', ...extra.headers}, body: typeof body === 'string' ? body : JSON.stringify(body)
});
const read = (base, cookie, path = '/api/retro/102') => new Request(base + path, {headers: {cookie}});

test('configuração: falha fechada, só nomes de variáveis, nunca valores', () => {
  const empty = loadHostedConfig({});
  assert.equal(empty.ok, false);
  for (const name of ['PUBLIC_BASE_URL', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'SESSION_SECRET', 'DATABASE_URL']) assert.ok(empty.problems.some((item) => item.startsWith(name)), name);
  const good = {PUBLIC_BASE_URL: 'https://retro.empresa.example', OIDC_ISSUER: 'https://accounts.exemplo.example', OIDC_CLIENT_ID: 'id', OIDC_CLIENT_SECRET: 'segredo-x', SESSION_SECRET: SECRET,
    ALLOWED_EMAIL_DOMAINS: 'time.example', RETRO_FACILITATORS: 'ana@time.example', DATABASE_URL: 'postgres://u:senha-secreta@db.example/x?sslmode=require'};
  const ok = loadHostedConfig(good);
  assert.equal(ok.ok, true);
  assert.equal(ok.config.host, '0.0.0.0');
  assert.equal(ok.config.store, 'postgres');
  assert.equal(JSON.stringify(ok.config).includes('segredo'), false, 'segredos não ficam na configuração pública');
  const bad = (patch) => loadHostedConfig({...good, ...patch});
  assert.equal(bad({PUBLIC_BASE_URL: 'http://retro.empresa.example'}).ok, false, 'http só no loopback');
  assert.equal(bad({OIDC_ISSUER: 'http://idp.example'}).ok, false);
  assert.equal(bad({SESSION_SECRET: 'curto'}).ok, false);
  assert.equal(bad({ALLOWED_EMAIL_DOMAINS: '', ALLOWED_EMAILS: ''}).ok, false, 'sem lista de acesso ninguém entra');
  assert.equal(bad({ALLOWED_EMAIL_DOMAINS: 'não é domínio'}).ok, false);
  assert.equal(bad({HOSTED_STORE: 'memory'}).ok, false, 'memória só em desenvolvimento');
  assert.equal(bad({DATABASE_URL: ''}).ok, false);
  assert.equal(bad({OIDC_CLIENT_SECRET: '<preencher>'}).ok, false);
  const failures = [bad({SESSION_SECRET: 'curto'}), bad({DATABASE_URL: ''})].map((r) => JSON.stringify(r)).join('');
  for (const value of ['senha-secreta', 'segredo-x', SECRET]) assert.equal(failures.includes(value), false, 'nenhum valor nas mensagens');
  const dev = loadHostedConfig({...good, PUBLIC_BASE_URL: 'http://127.0.0.1:9000', OIDC_ISSUER: 'http://127.0.0.1:9100', HOSTED_STORE: 'memory', DATABASE_URL: '', OIDC_ALLOW_INSECURE_LOOPBACK: '1'});
  assert.equal(dev.ok, true);
  assert.equal(dev.config.allowInsecureLoopback, true);
  assert.equal(loadHostedConfig({...good, OIDC_ALLOW_INSECURE_LOOPBACK: '1'}).config.allowInsecureLoopback, false, 'o modo inseguro não vale fora do loopback');
});

test('sessão selada: ida e volta; adulteração, outro propósito e outra chave são recusados', () => {
  const sealed = seal(SECRET, 'session', {sub: 'x', exp: 1});
  assert.deepEqual(open(SECRET, 'session', sealed), {sub: 'x', exp: 1});
  assert.equal(open(SECRET, 'login', sealed), null, 'outro propósito');
  assert.equal(open(SECRET + 'x', 'session', sealed), null, 'outra chave');
  const raw = Buffer.from(sealed, 'base64url');
  raw[raw.length - 1] ^= 1;
  assert.equal(open(SECRET, 'session', raw.toString('base64url')), null, 'adulterado');
  for (const bad of [undefined, null, '', 'abc', 'x'.repeat(5000), 42]) assert.equal(open(SECRET, 'session', bad), null);
  assert.equal(sealed.includes('"sub"'), false);
  assert.match(personKey(SECRET, 'u-ana'), /^[0-9a-f]{24}$/);
  assert.notEqual(personKey(SECRET, 'u-ana'), personKey(SECRET, 'u-bia'));
  assert.notEqual(personKey(SECRET, 'u-ana'), personKey(SECRET + 'x', 'u-ana'));
});

test('login OIDC: PKCE, state e nonce; cookie de sessão HttpOnly/SameSite; destino validado', async () => {
  const t = await setup();
  try {
    const login = await t.app(new Request(BASE + '/auth/login?return_to=/retro/102'));
    assert.equal(login.status, 302);
    const target = new URL(login.headers.get('location'));
    assert.equal(target.origin, t.idp.issuer);
    for (const [name, value] of [['response_type', 'code'], ['client_id', CLIENT.id], ['scope', 'openid email profile'], ['code_challenge_method', 'S256'], ['redirect_uri', BASE + '/auth/callback']]) assert.equal(target.searchParams.get(name), value, name);
    for (const name of ['state', 'nonce', 'code_challenge']) assert.ok(target.searchParams.get(name)?.length >= 20, name);
    const loginCookie = login.headers.getSetCookie()[0];
    assert.match(loginCookie, /HttpOnly/);
    assert.match(loginCookie, /SameSite=Lax/);
    assert.equal(loginCookie.includes('verifier'), false, 'o verificador PKCE não aparece em claro');
    const {callback, session} = await t.signIn('ana@time.example');
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), '/retro/102');
    const flags = callback.headers.getSetCookie().find((line) => line.startsWith('retro_session='));
    assert.match(flags, /HttpOnly; SameSite=Lax; Max-Age=28800/);
    assert.ok(session);
    assert.equal(session.includes('ana@time.example'), false, 'e-mail não aparece em claro no cookie');
    assert.equal(callback.headers.getSetCookie().some((line) => /^retro_login=;.*Max-Age=0/.test(line)), true, 'cookie de login é apagado');
    // destinos fora do padrão /retro/<id> viram "/"
    for (const evil of ['https://evil.example/', '//evil.example', '/retro/1/../2', '/retro/abc', 'javascript:alert(1)', '/auth/login']) {
      const run = await t.signIn('ana@time.example', evil);
      assert.equal(run.callback.headers.get('location'), '/', evil);
    }
  } finally { await t.close(); }
});

test('login OIDC em https usa cookies __Host- e Secure', async () => {
  const t = await setup({base: 'https://retro.empresa.example'});
  try {
    const {callback, session} = await t.signIn('bia@time.example');
    assert.ok(session.startsWith('__Host-retro_session='));
    assert.match(callback.headers.getSetCookie().find((line) => line.startsWith('__Host-retro_session=')), /; Secure$/);
    const page = await t.app(read('https://retro.empresa.example', session, '/retro/102'));
    assert.match(page.headers.get('strict-transport-security'), /max-age=31536000/);
  } finally { await t.close(); }
});

test('login OIDC recusa tokens e pedidos ruins (nenhuma sessão é criada)', async () => {
  const cases = [
    ['nonce errado', {nonce: 'outro'}], ['público (aud) errado', {aud: 'outro-cliente'}], ['emissor errado', {iss: 'https://evil.example'}], ['token expirado', {expiresIn: -4000}],
    ['e-mail não verificado', {emailVerified: false}], ['algoritmo none', {alg: 'none'}], ['algoritmo HS256', {alg: 'HS256'}], ['chave desconhecida', {kid: 'nao-existe'}], ['assinatura de outra chave', {signWithOtherKey: true}]
  ];
  for (const [name, fault] of cases) {
    const t = await setup({fault});
    try {
      const {callback, session} = await t.signIn('ana@time.example');
      assert.equal(callback.status, 401, name);
      assert.equal(session, null, name + ': sem sessão');
      assert.equal(JSON.stringify(await callback.text()).includes('eyJ'), false, 'sem eco de token');
    } finally { await t.close(); }
  }
  const t = await setup();
  try {
    const outsider = await t.signIn('fora@outra-empresa.example');
    assert.equal(outsider.callback.status, 401);
    assert.equal(outsider.session, null);
    assert.match(await outsider.callback.text(), /não tem acesso/);
    // state errado, sem cookie de login, cookie adulterado, login expirado, erro do provedor, código repetido
    const login = await t.app(new Request(BASE + '/auth/login'));
    const loginCookie = cookieOf(login, t.auth.cookieNames.login);
    const hop = await fetch(login.headers.get('location') + '&login_hint=ana@time.example', {redirect: 'manual'});
    const good = new URL(hop.headers.get('location'));
    const withState = new URL(good); withState.searchParams.set('state', 'forjado');
    assert.equal((await t.app(new Request(withState, {headers: {cookie: loginCookie}}))).status, 401, 'state errado');
    assert.equal((await t.app(new Request(good))).status, 401, 'sem cookie de login');
    assert.equal((await t.app(new Request(good, {headers: {cookie: loginCookie.slice(0, -3) + 'abc'}}))).status, 401, 'cookie adulterado');
    const denied = new URL(good); denied.searchParams.delete('code'); denied.searchParams.set('error', 'access_denied');
    assert.equal((await t.app(new Request(denied, {headers: {cookie: loginCookie}}))).status, 401, 'erro do provedor');
    t.clock.ms += 11 * 60_000;
    assert.equal((await t.app(new Request(good, {headers: {cookie: loginCookie}}))).status, 401, 'login expirado (10 min)');
    t.clock.ms -= 11 * 60_000;
    assert.equal((await t.app(new Request(good, {headers: {cookie: loginCookie}}))).status, 302, 'o pedido válido passa');
    assert.equal((await t.app(new Request(good, {headers: {cookie: loginCookie}}))).status, 401, 'código só vale uma vez');
  } finally { await t.close(); }
});

test('app: sem login só /healthz, estáticos e a página inicial; o painel e os dados do Jira não existem aqui', async () => {
  const t = await setup();
  try {
    assert.equal((await t.app(new Request(BASE + '/healthz'))).status, 200);
    const page = await t.app(new Request(BASE + '/retro/102'));
    assert.equal(page.status, 302);
    assert.equal(page.headers.get('location'), '/auth/login?return_to=%2Fretro%2F102');
    assert.equal((await t.app(new Request(BASE + '/api/retro/102'))).status, 401);
    assert.equal((await t.app(new Request(BASE + '/retro/assets/retro.js'))).status, 200);
    assert.equal((await t.app(new Request(BASE + '/retro/assets/retro.css'))).status, 200);
    assert.equal((await t.app(new Request(BASE + '/'))).status, 200);
    for (const path of ['/index.html', '/dados.js', '/snapshot.js', '/individual-data.js', '/api/jira/sincronizar', '/api/quality-note/CLINIC-1', '/relatorios/sprint-review-quarkclinic.pdf', '/.env', '/hosting/oidc.mjs', '/retro/abc', '/retro/1/2', '/retro/assets/../../.env', '/api/retro/102/x']) {
      const response = await t.app(new Request(BASE + path));
      assert.equal(response.status, 404, path);
    }
    assert.equal((await t.app(new Request(BASE + '/retro/102', {method: 'DELETE'}))).status, 405);
  } finally { await t.close(); }
});

test('app: fluxo completo — criar (facilitador), cartões, autoria, votos, encerrar e resumo', async () => {
  const t = await setup();
  try {
    const ana = (await t.signIn('ana@time.example')).session, bia = (await t.signIn('bia@time.example')).session, caio = (await t.signIn('caio@time.example')).session;
    const missing = await (await t.app(read(BASE, bia))).json();
    assert.deepEqual([missing.error, missing.canCreate], ['board_not_found', false]);
    assert.equal((await t.app(write(BASE, bia, {type: 'create', name: 'Quadro da Bia'}))).status, 403, 'só facilitador cria');
    assert.equal((await (await t.app(read(BASE, ana))).json()).canCreate, true);
    const created = await t.app(write(BASE, ana, {type: 'create', name: 'Retrospectiva da sprint 102'}));
    assert.equal(created.status, 201);
    assert.equal((await t.app(write(BASE, ana, {type: 'create', name: 'Outro'}))).status, 409, 'não recria');
    const add = (cookie, col, text) => t.app(write(BASE, cookie, {type: 'add', col, text}));
    assert.equal((await add(bia, 'good', 'Entregamos com qualidade')).status, 200);
    await add(caio, 'good', 'Boa comunicação');
    await add(bia, 'actions', 'Revisar o fluxo de validação');
    const asCaio = (await (await t.app(read(BASE, caio))).json()).board;
    assert.equal(asCaio.columns[0].cards.length, 2);
    assert.equal(asCaio.columns[0].cards.find((c) => c.text.startsWith('Entregamos')).author, 'Bia Exemplo');
    const cardId = asCaio.columns[0].cards[0].id;
    assert.equal((await t.app(write(BASE, caio, {type: 'vote', id: cardId}))).status, 200);
    assert.equal((await t.app(write(BASE, caio, {type: 'delete', id: asCaio.columns[0].cards.find((c) => c.mine) ? 'c1' : 'c1'}))).status, 403, 'não exclui cartão alheio');
    assert.equal((await t.app(write(BASE, ana, {type: 'settings', showAuthors: false}))).status, 200);
    assert.equal(JSON.stringify(await (await t.app(read(BASE, caio))).json()).includes('Bia Exemplo'), false, 'autores ocultos quando o facilitador desliga');
    assert.equal((await t.app(write(BASE, bia, {type: 'close'}))).status, 403);
    const closed = await (await t.app(write(BASE, ana, {type: 'close'}))).json();
    assert.equal(closed.board.state, 'closed');
    assert.equal(closed.board.summary.actions.length, 1);
    assert.equal((await t.app(write(BASE, bia, {type: 'add', col: 'good', text: 'tarde demais'}))).status, 409);
    assert.equal((await t.app(write(BASE, ana, {type: 'reopen'}))).status, 200);
    // a página do quadro é a mesma em qualquer ID e não carrega dados
    const html = await (await t.app(read(BASE, bia, '/retro/102'))).text();
    assert.equal(html.includes('Entregamos'), false);
    assert.match(html, /retro\.js/);
  } finally { await t.close(); }
});

test('app: CSRF, tamanho, JSON inválido, sessão adulterada ou vencida', async () => {
  const t = await setup();
  try {
    const ana = (await t.signIn('ana@time.example')).session;
    await t.app(write(BASE, ana, {type: 'create', name: 'Quadro'}));
    const expect = async (request, status, label) => assert.equal((await t.app(request)).status, status, label);
    await expect(new Request(BASE + '/api/retro/102', {method: 'POST', headers: {cookie: ana, 'content-type': 'application/json'}, body: '{}'}), 403, 'sem Origin nem x-retro');
    await expect(write(BASE, ana, {type: 'close'}, {headers: {origin: 'http://evil.example'}}), 403, 'Origin de outro site');
    await expect(write(BASE, ana, {type: 'close'}, {headers: {'x-retro': '0'}}), 403, 'sem cabeçalho x-retro');
    await expect(write(BASE, ana, {type: 'close'}, {headers: {'content-type': 'text/plain'}}), 403, 'tipo de conteúdo errado');
    await expect(write(BASE, ana, 'x'.repeat(5000)), 413, 'corpo grande');
    await expect(write(BASE, ana, '{não é json'), 400, 'JSON inválido');
    await expect(write(BASE, ana, '[1]'), 400, 'JSON que não é objeto');
    await expect(write(BASE, ana, {type: 'explodir'}), 400, 'ação desconhecida');
    await expect(write(BASE, ana, {type: 'add', col: 'good', text: 'x'.repeat(281)}), 400, 'texto longo');
    await expect(new Request(BASE + '/auth/logout', {method: 'POST', headers: {cookie: ana}}), 403, 'logout sem CSRF');
    await expect(read(BASE, ana.slice(0, -2) + 'zz'), 401, 'cookie adulterado');
    await expect(read(BASE, 'retro_session=abc'), 401, 'cookie inválido');
    const logout = await t.app(new Request(BASE + '/auth/logout', {method: 'POST', headers: {cookie: ana, origin: BASE, 'x-retro': '1'}}));
    assert.equal(logout.status, 204);
    assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
    t.clock.ms += 9 * 3600_000;
    await expect(read(BASE, ana), 401, 'sessão de 8 h vencida');
  } finally { await t.close(); }
});

test('app: cabeçalhos de segurança em todas as respostas e limite de taxa', async () => {
  const t = await setup();
  try {
    const ana = (await t.signIn('ana@time.example')).session;
    for (const request of [new Request(BASE + '/healthz'), new Request(BASE + '/'), new Request(BASE + '/retro/assets/retro.js'), new Request(BASE + '/nada'), read(BASE, ana, '/retro/102'), read(BASE, ana)]) {
      const response = await t.app(request);
      assert.match(response.headers.get('content-security-policy'), /default-src 'none'.*script-src 'self'.*frame-ancestors 'none'/, request.url);
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('x-frame-options'), 'DENY');
      assert.equal(response.headers.get('referrer-policy'), 'same-origin');
    }
    assert.equal((await t.app(read(BASE, ana))).headers.get('cache-control'), 'private, no-store');
    const csp = (await t.app(new Request(BASE + '/'))).headers.get('content-security-policy');
    assert.equal(csp.includes('unsafe-inline') || csp.includes('unsafe-eval'), false);
    await t.app(write(BASE, ana, {type: 'create', name: 'Quadro'}));
    let limited = 0;
    for (let i = 0; i < 70; i += 1) if ((await t.app(write(BASE, ana, {type: 'add', col: 'good', text: 'c' + i}))).status === 429) limited += 1;
    assert.ok(limited >= 9, 'após 60 escritas por minuto vem 429 (limitadas: ' + limited + ')');
    t.clock.ms += 61_000;
    assert.equal((await t.app(write(BASE, ana, {type: 'add', col: 'good', text: 'depois'}))).status, 200, 'a janela renova');
  } finally { await t.close(); }
});

test('app: escritas simultâneas de várias pessoas não se perdem; nada de e-mail ou identificador do provedor é gravado', async () => {
  const t = await setup();
  try {
    const sessions = await Promise.all(['ana', 'bia', 'caio'].map(async (name) => (await t.signIn(name + '@time.example')).session));
    await t.app(write(BASE, sessions[0], {type: 'create', name: 'Quadro'}));
    await Promise.all(Array.from({length: 12}, (_, i) => t.app(write(BASE, sessions[i % 3], {type: 'add', col: 'improve', text: 'Simultâneo ' + i}))));
    const board = (await (await t.app(read(BASE, sessions[0]))).json()).board;
    assert.equal(board.totalCards, 12);
    const stored = await (await t.bucket.get(boardKey('102'))).text();
    for (const secret of ['@', 'u-ana', 'u-bia', 'u-caio', 'time.example', SECRET]) assert.equal(stored.includes(secret), false, 'não grava: ' + secret);
    assert.match(JSON.parse(stored).cards[0].authorKey, /^[0-9a-f]{24}$/);
  } finally { await t.close(); }
});

test('implantação: servidor Node de ponta a ponta (HTTP real, loopback), arquivos do Render/Vercel e isolamento do painel', async () => {
  // porta livre
  const port = await new Promise((resolve) => { const s = createNetServer().listen(0, '127.0.0.1', () => { const {port: p} = s.address(); s.close(() => resolve(p)); }); });
  const idp = await createFakeIdp({clientId: CLIENT.id, clientSecret: CLIENT.secret, users: USERS});
  const env = {PUBLIC_BASE_URL: 'http://127.0.0.1:' + port, OIDC_ISSUER: idp.issuer, OIDC_CLIENT_ID: CLIENT.id, OIDC_CLIENT_SECRET: CLIENT.secret, SESSION_SECRET: SECRET,
    ALLOWED_EMAIL_DOMAINS: 'time.example', RETRO_FACILITATORS: 'ana@time.example', HOSTED_STORE: 'memory', OIDC_ALLOW_INSECURE_LOOPBACK: '1', PORT: String(port)};
  const built = await buildHostedApp(env);
  assert.equal(built.ok, true);
  const server = createNodeServer(built.app, built.config.baseUrl);
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  try {
    const base = 'http://127.0.0.1:' + port;
    assert.equal((await fetch(base + '/healthz')).status, 200);
    const gate = await fetch(base + '/retro/102', {redirect: 'manual'});
    assert.equal(gate.status, 302);
    const login = await fetch(base + '/auth/login?return_to=/retro/102', {redirect: 'manual'});
    const loginCookie = login.headers.getSetCookie()[0].split(';')[0];
    const hop = await fetch(login.headers.get('location') + '&login_hint=ana@time.example', {redirect: 'manual'});
    const done = await fetch(hop.headers.get('location'), {redirect: 'manual', headers: {cookie: loginCookie}});
    assert.equal(done.status, 302);
    const session = done.headers.getSetCookie().map((line) => line.split(';')[0]).find((pair) => pair.startsWith('retro_session='));
    const created = await fetch(base + '/api/retro/102', {method: 'POST', headers: {cookie: session, origin: base, 'x-retro': '1', 'content-type': 'application/json'}, body: JSON.stringify({type: 'create', name: 'Quadro real via HTTP'})});
    assert.equal(created.status, 201);
    assert.equal((await created.json()).board.name, 'Quadro real via HTTP');
    const big = await fetch(base + '/api/retro/102', {method: 'POST', headers: {cookie: session, origin: base, 'x-retro': '1', 'content-type': 'application/json'}, body: 'x'.repeat(6000)});
    assert.equal(big.status, 413);
    assert.equal((await fetch(base + '/api/retro/102', {headers: {host: 'evil.example'}})).status, 401, 'o Host enviado pelo cliente não muda o endereço usado');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await idp.close();
  }
  // arquivos de implantação
  const render = readFileSync(new URL('render.yaml', root), 'utf8');
  assert.match(render, /startCommand: node hosting\/server\.mjs/);
  assert.match(render, /healthCheckPath: \/healthz/);
  assert.match(render, /autoDeploy: false/);
  assert.match(render, /generateValue: true/);
  for (const name of ['PUBLIC_BASE_URL', 'ALLOWED_EMAIL_DOMAINS']) assert.match(render, new RegExp(name + ', sync: false'), name + ' é informada no painel');
  assert.equal(/(postgres(ql)?:\/\/|secret.*[:=]\s*[A-Za-z0-9]{16,})/i.test(render), false, 'sem valores secretos no blueprint');
  assert.ok(existsSync(new URL('hosting/server.mjs', root)));
  const example = readFileSync(new URL('hosting/hosted.env.example', root), 'utf8');
  assert.deepEqual([...example.matchAll(/^([A-Z_]+)=/gm)].map((m) => m[1]).sort(), [...hostedVariableNames].sort());
  const assignments = example.split('\n').filter((line) => /^[A-Z_]+=/.test(line));
  assert.equal(assignments.filter((line) => line.split('=')[1] !== '').join(','), 'HOSTED_STORE=postgres', 'o exemplo não traz valores (só o modo de armazenamento)');
  // isolamento: o quadro não importa o painel, o Worker, dados do Jira nem lê .env
  for (const dir of ['hosting', 'retro']) {
    for (const file of readdirSync(new URL(dir + '/', root)).filter((name) => name.endsWith('.mjs'))) {
      const code = readFileSync(new URL(dir + '/' + file, root), 'utf8');
      assert.equal(/from '\.\.\/(dist|worker)\//.test(code), false, dir + '/' + file + ' não importa o painel');
      assert.equal(/\.env['"`]|loadEnvFile|local\/atlassian|\.local-data/.test(code), false, dir + '/' + file + ' não toca .env nem a integração Atlassian');
    }
  }
});
