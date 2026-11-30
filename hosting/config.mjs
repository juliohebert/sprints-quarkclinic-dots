// Configuração da hospedagem do quadro de retrospectiva. Lê só variáveis de ambiente; devolve apenas NOMES de
// variáveis em mensagens (nunca valores). Falha fechada: sem tudo o que é necessário, o servidor não sobe.
import {MIN_SECRET_LENGTH} from './session.mjs';

export const hostedVariableNames = [
  'AUTH_MODE', 'PASSWORD_PEPPER', 'PUBLIC_BASE_URL', 'OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'SESSION_SECRET',
  'ALLOWED_EMAIL_DOMAINS', 'ALLOWED_EMAILS', 'RETRO_FACILITATORS', 'DATABASE_URL', 'DATABASE_PRIVATE_NETWORK', 'DATABASE_SCHEMA',
  'HOSTED_STORE', 'OIDC_ALLOW_INSECURE_LOOPBACK', 'PORT', 'HOST', 'BOOTSTRAP_ADMIN_EMAIL', 'BOOTSTRAP_ADMIN_NAME', 'BOOTSTRAP_ADMIN_CODE_HASH', 'DATABASE_CONNECT_TIMEOUT_MS'
];

const list = (value) => String(value ?? '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
const loopbackHost = (hostname) => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname);
const placeholder = (value) => !value || /[<>]/.test(value);

export function loadHostedConfig(env = process.env) {
  const problems = [];
  const read = (name) => String(env[name] ?? '').trim();

  let base = null;
  try { base = new URL(read('PUBLIC_BASE_URL')); } catch { problems.push('PUBLIC_BASE_URL'); }
  if (base && (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || (base.pathname !== '/' && base.pathname !== ''))) problems.push('PUBLIC_BASE_URL');
  const devLoopback = Boolean(base) && loopbackHost(base.hostname);
  if (base && base.protocol !== 'https:' && !devLoopback) problems.push('PUBLIC_BASE_URL (https obrigatório fora do loopback)');

  // Modo de login: "oidc" (provedor de identidade) ou "password" (contas com senha própria; ver hosting/accounts.mjs).
  const authMode = read('AUTH_MODE') || 'oidc';
  if (!['oidc', 'password'].includes(authMode)) problems.push('AUTH_MODE (oidc ou password)');
  const oidc = authMode === 'oidc';

  let issuer = null;
  if (oidc) {
    try { issuer = new URL(read('OIDC_ISSUER')); } catch { problems.push('OIDC_ISSUER'); }
    for (const name of ['OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET']) if (placeholder(read(name))) problems.push(name);
  }
  const allowInsecure = oidc && read('OIDC_ALLOW_INSECURE_LOOPBACK') === '1' && devLoopback && Boolean(issuer) && loopbackHost(issuer.hostname);
  if (issuer && issuer.protocol !== 'https:' && !allowInsecure) problems.push('OIDC_ISSUER (https obrigatório)');
  if (authMode === 'password') {
    // A pimenta é um segredo do servidor, separado do banco e da chave de sessão: quem copiar só o banco não testa senhas offline.
    if (read('PASSWORD_PEPPER').length < MIN_SECRET_LENGTH || placeholder(read('PASSWORD_PEPPER'))) problems.push('PASSWORD_PEPPER (mínimo ' + MIN_SECRET_LENGTH + ' caracteres)');
    else if (read('PASSWORD_PEPPER') === read('SESSION_SECRET')) problems.push('PASSWORD_PEPPER (deve ser diferente de SESSION_SECRET)');
  }
  if (read('SESSION_SECRET').length < MIN_SECRET_LENGTH || placeholder(read('SESSION_SECRET'))) problems.push('SESSION_SECRET (mínimo ' + MIN_SECRET_LENGTH + ' caracteres)');

  const domains = list(env.ALLOWED_EMAIL_DOMAINS), emails = list(env.ALLOWED_EMAILS);
  if (domains.some((item) => !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(item))) problems.push('ALLOWED_EMAIL_DOMAINS');
  if (emails.some((item) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item))) problems.push('ALLOWED_EMAILS');
  if (oidc && !domains.length && !emails.length) problems.push('ALLOWED_EMAIL_DOMAINS ou ALLOWED_EMAILS (ao menos um)');
  const facilitators = list(env.RETRO_FACILITATORS);
  if (facilitators.some((item) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item))) problems.push('RETRO_FACILITATORS');

  // Primeiro administrador sem Shell: e-mail + HASH do código (nunca o código). Os dois juntos ou nenhum; só vale no modo senha.
  const bootEmail = read('BOOTSTRAP_ADMIN_EMAIL').toLowerCase(), bootHash = read('BOOTSTRAP_ADMIN_CODE_HASH').toLowerCase(), bootName = read('BOOTSTRAP_ADMIN_NAME');
  let bootstrap = null;
  if (bootEmail || bootHash || bootName) {
    if (authMode !== 'password') problems.push('BOOTSTRAP_ADMIN_* só vale com AUTH_MODE=password');
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(bootEmail)) problems.push('BOOTSTRAP_ADMIN_EMAIL');
    else if (!/^[0-9a-f]{64}$/.test(bootHash)) problems.push('BOOTSTRAP_ADMIN_CODE_HASH (64 caracteres hexadecimais; é o hash do código, não o código)');
    else if (domains.length && !domains.includes(bootEmail.slice(bootEmail.lastIndexOf('@') + 1))) problems.push('BOOTSTRAP_ADMIN_EMAIL (fora de ALLOWED_EMAIL_DOMAINS)');
    else bootstrap = {email: bootEmail, secretHash: bootHash, name: bootName || 'Administrador'};
  }

  const store = read('HOSTED_STORE') || 'postgres';
  if (!['postgres', 'memory'].includes(store)) problems.push('HOSTED_STORE');
  if (store === 'memory' && !devLoopback) problems.push('HOSTED_STORE=memory só é permitido em desenvolvimento (loopback)');
  if (store === 'postgres' && placeholder(read('DATABASE_URL'))) problems.push('DATABASE_URL');

  const port = Number(read('PORT') || (devLoopback ? 8787 : 10000));
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('PORT');

  if (problems.length) return {ok: false, problems: [...new Set(problems)]};
  return {ok: true, config: {
    authMode, baseUrl: base.origin, issuer: issuer ? issuer.href.replace(/\/+$/, '') : null, clientId: read('OIDC_CLIENT_ID'),
    allowedDomains: domains, allowedEmails: emails, facilitators, store, port,
    host: read('HOST') || (devLoopback ? '127.0.0.1' : '0.0.0.0'), allowInsecureLoopback: allowInsecure,
    schema: read('DATABASE_SCHEMA') || null, bootstrap
  }, secrets: {clientSecret: read('OIDC_CLIENT_SECRET'), sessionSecret: read('SESSION_SECRET'), pepper: read('PASSWORD_PEPPER')}};
}
