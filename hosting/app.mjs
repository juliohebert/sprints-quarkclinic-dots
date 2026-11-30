// Aplicação hospedada do quadro de retrospectiva: uma função fetch(Request) => Response, independente de plataforma
// (Render usa hosting/server.mjs; Vercel usa api/retro.mjs). NÃO serve o painel nem dados do Jira: só o quadro.
//
// Regras: tudo exige login (OIDC) exceto /healthz e os arquivos estáticos do quadro (que não contêm dados);
// escritas exigem Origin igual ao endereço público + cabeçalho x-retro + JSON; limite de corpo e de taxa;
// cabeçalhos de segurança em todas as respostas; nenhum conteúdo de usuário é inserido como HTML.
import {readFileSync} from 'node:fs';
import {applyAction, createBoard, isSprintId, viewFor} from '../retro/board.mjs';
import {personKey} from './session.mjs';

const BODY_LIMIT = 4096;
const WRITE_LIMIT = {perMinute: 60};
const READ_LIMIT = {perMinute: 240};

const assets = {
  '/retro/assets/retro.js': ['retro.js', 'application/javascript; charset=utf-8'],
  '/retro/assets/retro.css': ['retro.css', 'text/css; charset=utf-8'],
  '/retro/assets/auth.js': ['auth.js', 'application/javascript; charset=utf-8'],
  '/retro/assets/admin.js': ['admin.js', 'application/javascript; charset=utf-8']
};
// Páginas do modo senha (só são servidas quando o login é por senha)
const passwordPages = {'/auth/set-password': 'set-password.html', '/auth/account': 'account.html', '/retro/admin': 'admin.html'};

export function createHostedApp({store, auth, baseUrl, facilitators = [], allowedDomains = [], sessionSecret, now = () => new Date(), publicDir = new URL('../retro/public/', import.meta.url)}) {
  const origin = new URL(baseUrl).origin;
  const secure = origin.startsWith('https:');
  const facilitatorSet = new Set(facilitators.map((item) => item.toLowerCase()));
  const files = new Map(Object.entries(assets).map(([path, [name]]) => [path, readFileSync(new URL(name, publicDir))]));
  const shell = readFileSync(new URL('retro.html', publicDir));
  const pages = new Map(Object.entries(passwordPages).map(([path, name]) => [path, readFileSync(new URL(name, publicDir))]));
  const passwordMode = auth.mode === 'password';
  const buckets = new Map();

  const securityHeaders = {
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    ...(secure ? {'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'} : {})
  };
  const respond = (body, status, type, extra = {}) => {
    const response = body instanceof Response ? body : new Response(body, {status, headers: {'Content-Type': type, ...extra}});
    for (const [name, value] of Object.entries(securityHeaders)) if (!response.headers.has(name)) response.headers.set(name, value);
    return response;
  };
  const json = (status, body) => respond(JSON.stringify(body), status, 'application/json; charset=utf-8');

  function throttled(key, limit) {
    const minute = Math.floor(now().getTime() / 60000), id = key + '|' + limit.perMinute;
    const slot = buckets.get(id);
    if (!slot || slot.minute !== minute) { buckets.set(id, {minute, count: 1}); return false; }
    slot.count += 1;
    if (buckets.size > 5000) for (const [name, value] of buckets) if (value.minute !== minute) buckets.delete(name);
    return slot.count > limit.perMinute;
  }

  const sameOriginWrite = (request) => request.headers.get('origin') === origin && request.headers.get('x-retro') === '1'
    && /^application\/json\b/i.test(request.headers.get('content-type') ?? '');

  async function readJson(request) {
    const declared = Number(request.headers.get('content-length') ?? 0);
    if (declared > BODY_LIMIT) return {error: 'too_large', status: 413};
    const text = await request.text();
    if (text.length > BODY_LIMIT) return {error: 'too_large', status: 413};
    try {
      const value = JSON.parse(text || '{}');
      return value && typeof value === 'object' && !Array.isArray(value) ? {value} : {error: 'invalid_json', status: 400};
    } catch {
      return {error: 'invalid_json', status: 400};
    }
  }

  const actorFrom = (session) => ({key: personKey(sessionSecret, session.sub), name: session.name, facilitator: session.facilitator ?? facilitatorSet.has(session.email)});
  const publicMe = (actor) => ({name: actor.name, facilitator: actor.facilitator});

  async function boardApi(request, sprintId, session) {
    const actor = actorFrom(session);
    if (request.method === 'GET') {
      if (throttled(actor.key + '|r', READ_LIMIT)) return json(429, {error: 'rate_limited'});
      const current = await store.read(sprintId);
      if (!current) return json(404, {error: 'board_not_found', canCreate: actor.facilitator, me: publicMe(actor)});
      return json(200, {board: viewFor(current.board, actor), me: publicMe(actor)});
    }
    if (request.method !== 'POST') return json(405, {error: 'method_not_allowed'});
    if (!sameOriginWrite(request)) return json(403, {error: 'request_not_allowed'});
    if (throttled(actor.key + '|w', WRITE_LIMIT)) return json(429, {error: 'rate_limited'});
    const parsed = await readJson(request);
    if (parsed.error) return json(parsed.status, {error: parsed.error});
    const action = parsed.value;
    const stamp = now().toISOString();

    if (action.type === 'create') {
      const created = createBoard({sprintId, name: action.name, actor, now: stamp});
      if (created.error) return json(created.status, {error: created.error});
      const saved = await store.create(created.board);
      const current = await store.read(sprintId);
      if (!current) return json(503, {error: 'storage_failure'});
      return json(saved ? 201 : 409, {...(saved ? {} : {error: 'board_exists'}), board: viewFor(current.board, actor), me: publicMe(actor)});
    }
    const result = await store.update(sprintId, (board) => applyAction(board, action, actor, stamp));
    if (result.error) return json(result.status ?? 400, {error: result.error});
    return json(200, {board: viewFor(result.board, actor), me: publicMe(actor)});
  }

  return async function handle(request) {
    try {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === '/healthz' && request.method === 'GET') return json(200, {ok: true});
      if (files.has(path) && ['GET', 'HEAD'].includes(request.method)) {
        const [, type] = assets[path];
        return respond(request.method === 'HEAD' ? null : files.get(path), 200, type, {'Cache-Control': 'public, max-age=300'});
      }
      if (passwordMode) {
        const own = (request.method === 'POST' && ['/auth/login', '/auth/set-password', '/auth/change-password'].includes(path)) || path.startsWith('/api/admin/');
        if (own) {
          const session = path === '/auth/login' || path === '/auth/set-password' ? null : await auth.sessionFrom(request);
          return respond(await auth.handle(request, {session, allowedDomains}) ?? json(404, {error: 'not_found'}));
        }
        if (path === '/auth/set-password' && request.method === 'GET') return respond(pages.get(path), 200, 'text/html; charset=utf-8');
        if ((path === '/auth/account' || path === '/retro/admin') && request.method === 'GET') {
          const session = await auth.sessionFrom(request);
          if (!session) return respond(new Response(null, {status: 302, headers: {Location: '/auth/login?return_to=' + encodeURIComponent(path)}}));
          if (path === '/retro/admin' && !session.admin) return json(403, {error: 'forbidden'});
          return respond(pages.get(path), 200, 'text/html; charset=utf-8');
        }
      }
      if (path === '/auth/login' && request.method === 'GET') return respond(await auth.login(request));
      if (path === '/auth/callback' && request.method === 'GET' && auth.callback) return respond(await auth.callback(request));
      if (path === '/auth/logout' && request.method === 'POST') {
        if (request.headers.get('origin') !== origin || request.headers.get('x-retro') !== '1') return json(403, {error: 'request_not_allowed'});
        return respond(auth.logout());
      }
      if (path === '/' && request.method === 'GET') {
        return respond('<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Quadro de retrospectiva</title><link rel="stylesheet" href="/retro/assets/retro.css"><body class="plain"><main><h1>Quadro de retrospectiva</h1><p>Use o link do quadro da sprint que você recebeu.</p></main></body></html>', 200, 'text/html; charset=utf-8');
      }

      const page = path.match(/^\/retro\/(\d{1,9})$/);
      const api = path.match(/^\/api\/retro\/(\d{1,9})$/);
      if (!page && !api) return json(404, {error: 'not_found'});
      const sprintId = (page ?? api)[1];
      if (!isSprintId(sprintId)) return json(404, {error: 'not_found'});

      const session = await auth.sessionFrom(request);
      if (api) {
        if (!session) return json(401, {error: 'sign_in_required'});
        return await boardApi(request, sprintId, session);
      }
      if (!['GET', 'HEAD'].includes(request.method)) return json(405, {error: 'method_not_allowed'});
      if (!session) return respond(new Response(null, {status: 302, headers: {Location: '/auth/login?return_to=' + encodeURIComponent('/retro/' + sprintId)}}));
      return respond(request.method === 'HEAD' ? null : shell, 200, 'text/html; charset=utf-8');
    } catch {
      return json(500, {error: 'internal_error'}); // sem detalhes e sem eco da requisição
    }
  };
}
