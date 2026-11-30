// Login com e-mail e senha (contas em hosting/accounts.mjs). Mesma interface do login OIDC para o resto da aplicação.
//
// Segurança: senha só em POST (nunca na URL), formulário protegido por token CSRF (cookie selado + campo) e checagem de Origin;
// resposta única para "senha errada / conta inexistente / conta bloqueada"; limite de tentativas por pessoa (bloqueio crescente)
// e por origem de rede; cookie de sessão selado, HttpOnly, SameSite=Lax, 8 h, revogável (versão da sessão no banco);
// links de convite/redefinição de uso único levam o token no FRAGMENTO da URL (não vai a logs nem a Referer).
import {randomBytes, timingSafeEqual} from 'node:crypto';
import {open, seal, parseCookies, serializeCookie, clearCookie} from './session.mjs';
import {GROUPS} from './accounts.mjs';

export const SESSION_TTL_MS = 8 * 3_600_000;
const CSRF_TTL_MS = 30 * 60_000;
const returnPattern = /^\/(?:retro\/(?:\d{1,9}|admin)|auth\/account)$/;
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));

export function createPasswordAuth({accounts, baseUrl, sessionSecret, now = () => Date.now(), sessionTtlMs = SESSION_TTL_MS, loginLimit = {max: 20, windowMs: 10 * 60_000}}) {
  const base = new URL(baseUrl);
  const origin = base.origin;
  const secure = base.protocol === 'https:';
  if (!secure && !['localhost', '127.0.0.1', '[::1]', '::1'].includes(base.hostname)) throw new Error('https_required');
  const sessionName = (secure ? '__Host-' : '') + 'retro_session';
  const csrfName = (secure ? '__Host-' : '') + 'retro_csrf';
  const attempts = new Map();

  const clientKey = (request) => {
    const parts = String(request.headers.get('x-forwarded-for') ?? '').split(',').map((part) => part.trim()).filter(Boolean);
    const last = parts.at(-1) ?? '';
    return /^[0-9a-fA-F:.]{3,45}$/.test(last) ? last : 'desconhecido'; // o último valor é o que o proxy mais próximo viu
  };
  function throttled(request) {
    const key = clientKey(request), stamp = now();
    const recent = (attempts.get(key) ?? []).filter((time) => stamp - time < loginLimit.windowMs);
    recent.push(stamp);
    attempts.set(key, recent);
    if (attempts.size > 5000) for (const [name, times] of attempts) if (!times.some((time) => stamp - time < loginLimit.windowMs)) attempts.delete(name);
    return recent.length > loginLimit.max;
  }

  const page = (status, body, cookies = []) => {
    const headers = new Headers({'Content-Type': 'text/html; charset=utf-8'});
    for (const cookie of cookies) headers.append('Set-Cookie', cookie);
    return new Response(body, {status, headers});
  };
  const json = (status, body, cookies = []) => {
    const headers = new Headers({'Content-Type': 'application/json; charset=utf-8'});
    for (const cookie of cookies) headers.append('Set-Cookie', cookie);
    return new Response(JSON.stringify(body), {status, headers});
  };
  const shell = (title, inner) => '<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>' + title +
    '</title><link rel="stylesheet" href="/retro/assets/retro.css"><body class="plain"><main>' + inner + '</main></body></html>';

  function loginPage(status, returnTo, message = '') {
    const csrf = randomBytes(24).toString('base64url');
    const cookie = serializeCookie(csrfName, seal(sessionSecret, 'csrf', {csrf, exp: now() + CSRF_TTL_MS}), {maxAgeSeconds: CSRF_TTL_MS / 1000, secure});
    const safeReturn = returnPattern.test(returnTo ?? '') ? returnTo : '/';
    return page(status, shell('Entrar', '<h1>Entrar no quadro</h1>' + (message ? '<p class="error" role="alert">' + escapeHtml(message) + '</p>' : '') +
      '<form method="post" action="/auth/login" class="auth"><label>E-mail<input type="email" name="email" autocomplete="username" required maxlength="254"></label>' +
      '<label>Senha<input type="password" name="password" autocomplete="current-password" required maxlength="1024"></label>' +
      '<input type="hidden" name="csrf" value="' + csrf + '"><input type="hidden" name="return_to" value="' + escapeHtml(safeReturn) + '"><button type="submit">Entrar</button></form>' +
      '<p class="muted">Não tem acesso ou esqueceu a senha? Peça um link de acesso a quem administra o quadro.</p>'), [cookie]);
  }

  async function sessionFrom(request) {
    const raw = open(sessionSecret, 'session', parseCookies(request.headers.get('cookie')).get(sessionName));
    if (!raw || !Number.isFinite(raw.exp) || raw.exp <= now()) return null;
    const user = await accounts.activeUser(raw.uid, raw.sv);
    if (!user) return null;
    return {sub: 'pw:' + user.id, name: user.name, email: user.email, keyId: user.keyId, groups: user.groups,
      admin: user.groups.includes('admin'), facilitator: user.groups.includes('admin') || user.groups.includes('facilitator')};
  }
  const sessionCookie = (user) => serializeCookie(sessionName, seal(sessionSecret, 'session', {uid: user.keyId, sv: user.sv, exp: now() + sessionTtlMs}), {maxAgeSeconds: sessionTtlMs / 1000, secure});

  const sameOrigin = (request) => request.headers.get('origin') === origin;
  const jsonWrite = (request) => sameOrigin(request) && request.headers.get('x-retro') === '1' && /^application\/json\b/i.test(request.headers.get('content-type') ?? '');
  async function readBody(request, limit) {
    const text = await request.text();
    return text.length > limit ? null : text;
  }
  async function readJson(request, limit = 4096) {
    const text = await readBody(request, limit);
    if (text === null) return {error: 'too_large', status: 413};
    try { const value = JSON.parse(text || '{}'); return value && typeof value === 'object' && !Array.isArray(value) ? {value} : {error: 'invalid_json', status: 400}; } catch { return {error: 'invalid_json', status: 400}; }
  }
  const safeEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const busy = () => json(503, {error: 'busy'});

  async function login(request) {
    const url = new URL(request.url);
    return loginPage(200, url.searchParams.get('return_to'));
  }

  async function postLogin(request) {
    if (!sameOrigin(request)) return page(403, shell('Pedido recusado', '<h1>Pedido recusado</h1><p>Recarregue a página e tente de novo.</p>'));
    const text = await readBody(request, 4096);
    if (text === null) return page(413, shell('Pedido grande demais', '<h1>Pedido grande demais</h1>'));
    const form = new URLSearchParams(text);
    const stored = open(sessionSecret, 'csrf', parseCookies(request.headers.get('cookie')).get(csrfName));
    const returnTo = form.get('return_to');
    if (!stored || stored.exp <= now() || !safeEqual(form.get('csrf'), stored.csrf)) return loginPage(403, returnTo, 'A página de login expirou. Tente de novo.');
    if (throttled(request)) return page(429, shell('Muitas tentativas', '<h1>Muitas tentativas</h1><p>Aguarde alguns minutos e tente de novo.</p>'));
    let result;
    try { result = await accounts.authenticate(form.get('email') ?? '', form.get('password') ?? ''); } catch { return page(503, shell('Tente de novo', '<h1>Servidor ocupado</h1><p>Tente novamente em instantes.</p>')); }
    if (!result.ok) return loginPage(401, returnTo, 'E-mail ou senha incorretos, ou a conta está temporariamente bloqueada.');
    const headers = new Headers({Location: returnPattern.test(returnTo ?? '') ? returnTo : '/'});
    headers.append('Set-Cookie', sessionCookie(result.user));
    headers.append('Set-Cookie', clearCookie(csrfName, secure));
    return new Response(null, {status: 302, headers});
  }

  async function postSetPassword(request) {
    if (!jsonWrite(request)) return json(403, {error: 'request_not_allowed'});
    if (throttled(request)) return json(429, {error: 'rate_limited'});
    const parsed = await readJson(request);
    if (parsed.error) return json(parsed.status, {error: parsed.error});
    try {
      const result = await accounts.setPasswordWithToken(parsed.value.token, parsed.value.password);
      if (result.error) return json(400, {error: result.error, ...(result.reason ? {reason: result.reason} : {})});
      return json(200, {ok: true});
    } catch { return busy(); }
  }

  async function postChangePassword(request, session) {
    if (!jsonWrite(request)) return json(403, {error: 'request_not_allowed'});
    if (throttled(request)) return json(429, {error: 'rate_limited'});
    const parsed = await readJson(request);
    if (parsed.error) return json(parsed.status, {error: parsed.error});
    try {
      const result = await accounts.changePassword({email: session.email, current: parsed.value.current, next: parsed.value.next});
      if (result.error) return json(result.error === 'invalid_current' ? 403 : 400, {error: result.error, ...(result.reason ? {reason: result.reason} : {})});
      return json(200, {ok: true}, [sessionCookie(result.user)]); // as outras sessões caem (versão nova)
    } catch { return busy(); }
  }

  const inviteLink = (token) => origin + '/auth/set-password#t=' + token;
  async function admin(request, session, path, allowedDomains) {
    if (!session?.admin) return json(session ? 403 : 401, {error: session ? 'forbidden' : 'sign_in_required'});
    if (request.method === 'GET' && path === '/api/admin/users') return json(200, {users: await accounts.listUsers(), groups: GROUPS});
    if (request.method !== 'POST') return json(405, {error: 'method_not_allowed'});
    if (!jsonWrite(request)) return json(403, {error: 'request_not_allowed'});
    const parsed = await readJson(request);
    if (parsed.error) return json(parsed.status, {error: parsed.error});
    const body = parsed.value;
    try {
      if (path === '/api/admin/users') {
        const created = await accounts.createUser({email: body.email, name: body.name, groups: body.groups, allowedDomains});
        if (created.error) return json(created.error === 'user_exists' ? 409 : 400, {error: created.error});
        return json(201, {user: created.user, inviteLink: inviteLink(created.token), expiresInHours: 24});
      }
      const match = path.match(/^\/api\/admin\/users\/([0-9a-f]{32})\/(reset|disable|enable|unlock|groups)$/);
      if (!match) return json(404, {error: 'not_found'});
      const row = (await accounts.listUsers()).find((item) => item.keyId === match[1]);
      if (!row) return json(404, {error: 'not_found'});
      const [, , action] = match;
      const result = action === 'reset' ? await accounts.issueToken(row.email, row.status === 'pending' ? 'invite' : 'reset')
        : action === 'disable' ? await accounts.setStatus(row.email, 'disabled') : action === 'enable' ? await accounts.setStatus(row.email, 'active')
        : action === 'unlock' ? await accounts.unlock(row.email) : await accounts.setGroups(row.email, body.groups);
      if (result.error) return json(result.error === 'not_found' ? 404 : 409, {error: result.error});
      return json(200, {user: result.user, ...(result.token ? {inviteLink: inviteLink(result.token), expiresInHours: 24} : {})});
    } catch { return busy(); }
  }

  /** Rotas próprias do modo senha. Devolve null para o que não é daqui. `allowedDomains` limita convites a domínios da empresa. */
  async function handle(request, {session = null, allowedDomains = []} = {}) {
    const path = new URL(request.url).pathname;
    if (path === '/auth/login' && request.method === 'POST') return postLogin(request);
    if (path === '/auth/set-password' && request.method === 'POST') return postSetPassword(request);
    if (path === '/auth/change-password' && request.method === 'POST') return session ? postChangePassword(request, session) : json(401, {error: 'sign_in_required'});
    if (path.startsWith('/api/admin/')) return admin(request, session, path, allowedDomains);
    return null;
  }

  return {mode: 'password', sessionFrom, login, handle, logout: () => new Response(null, {status: 204, headers: {'Set-Cookie': clearCookie(sessionName, secure)}}), cookieNames: {session: sessionName, csrf: csrfName}, pages: {returnPattern}};
}
