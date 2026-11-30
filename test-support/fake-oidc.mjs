// Provedor OIDC FALSO, só para testes e para a demonstração local (loopback). Usuários fictícios; chaves geradas a cada
// execução; nada de rede externa. Aceita falhas injetadas (`idp.fault`) para provar que o cliente recusa tokens ruins.
import {createServer} from 'node:http';
import {createHash, createSign, generateKeyPairSync, randomBytes} from 'node:crypto';

const b64 = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

export async function createFakeIdp({clientId, clientSecret, users, kid = 'fake-key-1', now = () => Date.now()}) {
  const {publicKey, privateKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
  const other = generateKeyPairSync('rsa', {modulusLength: 2048});
  const codes = new Map();
  const idp = {fault: {}, issuedFor: [], tokenRequests: 0};

  function mint(user, nonce) {
    const fault = idp.fault;
    const nowSeconds = Math.floor((fault.now ?? now()) / 1000);
    const claims = {
      iss: fault.iss ?? idp.issuer, aud: fault.aud ?? clientId, sub: user.sub, email: user.email, email_verified: fault.emailVerified ?? true,
      name: user.name, iat: nowSeconds, exp: nowSeconds + (fault.expiresIn ?? 3600), nonce: fault.nonce ?? nonce
    };
    const header = {alg: fault.alg ?? 'RS256', typ: 'JWT', kid: fault.kid ?? kid};
    const data = b64(header) + '.' + b64(claims);
    if (header.alg === 'none') return data + '.';
    if (header.alg !== 'RS256') return data + '.' + b64('hmac-forjado');
    const signer = createSign('RSA-SHA256').update(data);
    return data + '.' + signer.sign(fault.signWithOtherKey ? other.privateKey : privateKey).toString('base64url');
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, idp.issuer);
    const send = (status, body, type = 'application/json') => res.writeHead(status, {'Content-Type': type}).end(typeof body === 'string' ? body : JSON.stringify(body));
    if (url.pathname === '/.well-known/openid-configuration') {
      return send(200, {issuer: idp.issuer, authorization_endpoint: idp.issuer + '/authorize', token_endpoint: idp.issuer + '/token', jwks_uri: idp.issuer + '/jwks'});
    }
    if (url.pathname === '/jwks') return send(200, {keys: [{...publicKey.export({format: 'jwk'}), kid, use: 'sig', alg: 'RS256'}]});
    if (url.pathname === '/authorize') {
      const q = url.searchParams;
      const hint = q.get('login_hint');
      const choose = (user) => {
        const code = randomBytes(12).toString('hex');
        codes.set(code, {user, nonce: q.get('nonce'), challenge: q.get('code_challenge'), redirect: q.get('redirect_uri')});
        const target = new URL(q.get('redirect_uri'));
        target.searchParams.set('code', code);
        target.searchParams.set('state', q.get('state'));
        res.writeHead(302, {Location: target.href}).end();
      };
      if (hint) { const user = users.find((item) => item.email === hint); return user ? choose(user) : send(400, {error: 'unknown_user'}); }
      const items = users.map((user) => '<li><a href="' + url.pathname + '?' + new URLSearchParams({...Object.fromEntries(q), login_hint: user.email}) + '">' + user.name + ' (' + user.email + ')</a></li>').join('');
      return send(200, '<!doctype html><meta charset="utf-8"><title>Provedor de identidade de teste</title><body style="font:17px system-ui;margin:3rem"><h1>Provedor de identidade de TESTE</h1><p>Usuários fictícios. Escolha quem vai entrar:</p><ul>' + items + '</ul>', 'text/html; charset=utf-8');
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      idp.tokenRequests += 1;
      let text = '';
      for await (const chunk of req) text += chunk;
      const form = new URLSearchParams(text);
      const entry = codes.get(form.get('code'));
      codes.delete(form.get('code'));
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || form.get('client_id') !== clientId || form.get('client_secret') !== clientSecret || form.get('redirect_uri') !== entry.redirect || challenge !== entry.challenge) {
        return send(400, {error: 'invalid_grant'});
      }
      idp.issuedFor.push(entry.user.email);
      return send(200, {id_token: mint(entry.user, entry.nonce), access_token: 'nao-usado', token_type: 'Bearer'});
    }
    return send(404, {error: 'not_found'});
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  idp.issuer = 'http://127.0.0.1:' + server.address().port;
  idp.close = () => new Promise((resolve) => server.close(resolve));
  return idp;
}
