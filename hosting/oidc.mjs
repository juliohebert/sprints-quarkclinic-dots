// Login por OpenID Connect (fluxo "authorization code" com PKCE), delegado a um provedor de identidade gerenciado
// (Google Workspace, Microsoft Entra ID, Auth0, Okta...). Este módulo é só o lado "cliente" (relying party): NÃO guarda
// senhas, não cria contas e não tem tela de usuário/senha.
//
// O que é verificado em cada login: state (CSRF), nonce, PKCE, assinatura RS256 do id_token pela chave publicada pelo
// provedor (JWKS), emissor, público (client_id), validade, e-mail verificado e domínio/lista autorizada.
// Algoritmos aceitos: somente RS256 ("none" e HS* são recusados). Sessão: cookie selado, HttpOnly, SameSite=Lax, curto.
import {createHash, createPublicKey, randomBytes, verify as cryptoVerify} from 'node:crypto';
import {open, seal, parseCookies, serializeCookie, clearCookie} from './session.mjs';

const MINUTE = 60_000;
export const SESSION_TTL_MS = 8 * 60 * MINUTE;
const LOGIN_TTL_MS = 10 * MINUTE;
const CLOCK_SKEW_MS = MINUTE;
const returnPattern = /^\/retro\/\d{1,9}$/;

const sha256Url = (text) => createHash('sha256').update(text).digest('base64url');
const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
const decodeJson = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

function isLoopbackHost(hostname) {
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname);
}

export function createOidcAuth({
  issuer, clientId, clientSecret, baseUrl, sessionSecret, allowedDomains = [], allowedEmails = [],
  allowInsecureLoopback = false, fetchImpl = globalThis.fetch, now = () => Date.now(), sessionTtlMs = SESSION_TTL_MS
}) {
  const base = new URL(baseUrl);
  const secure = base.protocol === 'https:';
  const issuerUrl = String(issuer).replace(/\/+$/, '');
  const domains = new Set(allowedDomains.map((item) => item.trim().toLowerCase()).filter(Boolean));
  const emails = new Set(allowedEmails.map((item) => item.trim().toLowerCase()).filter(Boolean));
  if (!domains.size && !emails.size) throw new Error('allowlist_required'); // sem lista autorizada, ninguém entra
  if (!secure && !isLoopbackHost(base.hostname)) throw new Error('https_required');
  const sessionName = (secure ? '__Host-' : '') + 'retro_session';
  const loginName = (secure ? '__Host-' : '') + 'retro_login';
  const redirectUri = base.origin + '/auth/callback';

  const checkEndpoint = (value) => {
    const url = new URL(value);
    const loopback = isLoopbackHost(url.hostname);
    if (url.protocol !== 'https:' && !(allowInsecureLoopback && loopback && url.protocol === 'http:')) throw new Error('insecure_endpoint');
    return url;
  };

  let discovery = null;
  let discoveredAt = 0;
  async function getDiscovery() {
    if (discovery && now() - discoveredAt < 60 * MINUTE) return discovery;
    const response = await fetchImpl(issuerUrl + '/.well-known/openid-configuration', {headers: {accept: 'application/json'}});
    if (!response.ok) throw new Error('discovery_failed');
    const document = await response.json();
    if (String(document.issuer).replace(/\/+$/, '') !== issuerUrl) throw new Error('issuer_mismatch');
    for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) checkEndpoint(document[field]);
    discovery = document;
    discoveredAt = now();
    return discovery;
  }

  let jwks = null;
  let jwksAt = 0;
  async function getKey(kid) {
    const find = () => jwks?.keys?.find((key) => key.kid === kid && key.kty === 'RSA' && (!key.use || key.use === 'sig'));
    if (!find() && (!jwks || now() - jwksAt > MINUTE)) {
      const document = await getDiscovery();
      const response = await fetchImpl(document.jwks_uri, {headers: {accept: 'application/json'}});
      if (!response.ok) throw new Error('jwks_failed');
      jwks = await response.json();
      jwksAt = now();
    }
    const jwk = find();
    if (!jwk) throw new Error('unknown_key');
    return createPublicKey({key: jwk, format: 'jwk'});
  }

  /** Valida o id_token e devolve a identidade, ou lança Error com um código fixo (nunca com o token). */
  async function verifyIdToken(token, expectedNonce) {
    const parts = String(token ?? '').split('.');
    if (parts.length !== 3) throw new Error('malformed_token');
    const header = decodeJson(parts[0]);
    if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw new Error('bad_algorithm');
    const key = await getKey(header.kid);
    const valid = cryptoVerify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key, Buffer.from(parts[2], 'base64url'));
    if (!valid) throw new Error('bad_signature');
    const claims = decodeJson(parts[1]);
    const document = await getDiscovery();
    if (String(claims.iss).replace(/\/+$/, '') !== String(document.issuer).replace(/\/+$/, '')) throw new Error('bad_issuer');
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(clientId) || (audiences.length > 1 && claims.azp !== clientId)) throw new Error('bad_audience');
    const nowMs = now();
    if (!Number.isFinite(claims.exp) || claims.exp * 1000 < nowMs - CLOCK_SKEW_MS) throw new Error('token_expired');
    if (!Number.isFinite(claims.iat) || claims.iat * 1000 > nowMs + CLOCK_SKEW_MS) throw new Error('bad_iat');
    if (claims.nonce !== expectedNonce) throw new Error('bad_nonce');
    if (typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 255) throw new Error('bad_subject');
    if (typeof claims.email !== 'string' || claims.email_verified !== true) throw new Error('email_not_verified');
    const email = claims.email.trim().toLowerCase();
    const at = email.lastIndexOf('@');
    if (at < 1) throw new Error('bad_email');
    if (!emails.has(email) && !domains.has(email.slice(at + 1))) throw new Error('not_allowed');
    const display = String(claims.name ?? '').replace(/[^\p{L}\p{N} .'-]/gu, '').trim().slice(0, 80) || email.slice(0, at).slice(0, 40);
    return {sub: claims.sub, name: display, email};
  }

  // Página simples, sem estilo inline (a política de segurança do conteúdo não permite); usa a folha de estilo do quadro.
  const page = (status, title, message) => new Response(
    '<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title +
    '</title><link rel="stylesheet" href="/retro/assets/retro.css"><body class="plain"><main><h1>' + title +
    '</h1><p>' + message + '</p><p><a href="/auth/login">Tentar entrar de novo</a></p></main></body></html>',
    {status, headers: {'Content-Type': 'text/html; charset=utf-8'}});

  function sessionFrom(request) {
    const value = parseCookies(request.headers.get('cookie')).get(sessionName);
    const session = open(sessionSecret, 'session', value);
    if (!session || !Number.isFinite(session.exp) || session.exp <= now() || typeof session.sub !== 'string' || typeof session.email !== 'string') return null;
    return {sub: session.sub, name: String(session.name ?? ''), email: session.email};
  }

  async function login(request) {
    const url = new URL(request.url);
    const returnTo = returnPattern.test(url.searchParams.get('return_to') ?? '') ? url.searchParams.get('return_to') : '/';
    const document = await getDiscovery();
    const state = randomToken(16), nonce = randomToken(16), verifier = randomToken(32);
    const target = new URL(document.authorization_endpoint);
    target.search = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: 'openid email profile',
      state, nonce, code_challenge: sha256Url(verifier), code_challenge_method: 'S256'
    }).toString();
    const cookie = seal(sessionSecret, 'login', {state, nonce, verifier, returnTo, exp: now() + LOGIN_TTL_MS});
    return new Response(null, {status: 302, headers: {Location: target.href, 'Set-Cookie': serializeCookie(loginName, cookie, {maxAgeSeconds: LOGIN_TTL_MS / 1000, secure})}});
  }

  async function callback(request) {
    const url = new URL(request.url);
    const stored = open(sessionSecret, 'login', parseCookies(request.headers.get('cookie')).get(loginName));
    const fresh = stored && stored.exp > now();
    const clear = clearCookie(loginName, secure);
    const refuse = (message) => { const response = page(401, 'Não foi possível entrar', message); response.headers.append('Set-Cookie', clear); return response; };
    if (!fresh || url.searchParams.get('state') !== stored.state) return refuse('O pedido de login expirou ou não é válido.');
    const code = url.searchParams.get('code');
    if (url.searchParams.get('error') || !code) return refuse('O provedor de login não autorizou o acesso.');
    try {
      const document = await getDiscovery();
      const response = await fetchImpl(document.token_endpoint, {
        method: 'POST', headers: {'content-type': 'application/x-www-form-urlencoded', accept: 'application/json'},
        body: new URLSearchParams({grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: clientId, client_secret: clientSecret, code_verifier: stored.verifier}).toString()
      });
      if (!response.ok) return refuse('O provedor de login recusou a troca do código.');
      const tokens = await response.json();
      const identity = await verifyIdToken(tokens.id_token, stored.nonce);
      const session = seal(sessionSecret, 'session', {...identity, iat: now(), exp: now() + sessionTtlMs});
      const headers = new Headers({Location: returnPattern.test(stored.returnTo) ? stored.returnTo : '/'});
      headers.append('Set-Cookie', serializeCookie(sessionName, session, {maxAgeSeconds: sessionTtlMs / 1000, secure}));
      headers.append('Set-Cookie', clear);
      return new Response(null, {status: 302, headers});
    } catch (error) {
      return refuse(error?.message === 'not_allowed' ? 'Esta conta não tem acesso ao quadro.' : 'Não foi possível validar o login.');
    }
  }

  function logout() {
    return new Response(null, {status: 204, headers: {'Set-Cookie': clearCookie(sessionName, secure)}});
  }

  return {sessionFrom, login, callback, logout, verifyIdToken, redirectUri, cookieNames: {session: sessionName, login: loginName}};
}
