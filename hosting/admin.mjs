// Linha de comando do OPERADOR para as contas do quadro (rodar no Shell do serviço, onde as variáveis já existem).
// A senha do primeiro administrador é digitada no terminal, sem eco: nunca vai por argumento, variável de ambiente, arquivo,
// chat ou log. Nenhuma conta padrão existe: sem rodar `create-admin`, ninguém entra.
//
//   node hosting/admin.mjs create-admin --email <e-mail> --name "<nome>"   (só se ainda não houver administrador)
//   node hosting/admin.mjs issue-link   --email <e-mail>                   (convite/redefinição: link de uso único, 24 h)
//   node hosting/admin.mjs bootstrap-code --email <e-mail> --url <https://endereço-do-serviço>
//        (OFFLINE, no seu computador: não usa banco nem rede. Gera o link secreto do 1º administrador e o HASH para o painel do Render)
//   node hosting/admin.mjs provision-sql --url https://<serviço> --user "<e-mail>|<Nome>|<grupos>" [--user ...] [--valid-hours 72] [--sql-file arquivo.sql]
//        (OFFLINE: gera o SQL para o SQL Editor do Neon + um link de uso único por pessoa; sem senha, sem pimenta, sem banco, sem domínio)
//   node hosting/admin.mjs list-users
//   node hosting/admin.mjs unlock|disable|enable --email <e-mail>
import {pathToFileURL} from 'node:url';
import {existsSync, writeFileSync} from 'node:fs';
import {createAccountStore, generateBootstrapCode} from './accounts.mjs';
import {DEFAULT_VALID_HOURS, buildProvisioning} from './provision.mjs';
import {loadHostedConfig} from './config.mjs';

const messages = {
  invalid_email: 'e-mail inválido', domain_not_allowed: 'domínio de e-mail não permitido (ALLOWED_EMAIL_DOMAINS)', invalid_name: 'nome inválido (1 a 80 caracteres)', admin_exists: 'já existe um administrador; use a página /retro/admin',
  user_exists: 'já existe uma conta com esse e-mail', not_found: 'conta não encontrada', last_admin: 'não dá para desativar o último administrador', disabled: 'a conta está desativada', no_password: 'a pessoa ainda não definiu a senha',
  write_conflict: 'conflito de gravação; tente de novo'
};
const reasons = {too_short: 'mínimo de 12 caracteres', too_long: 'máximo de 128 caracteres', too_common: 'senha comum demais', contains_identity: 'não pode conter o nome ou o e-mail', invalid: 'caracteres inválidos'};

function flags(args) {
  const found = {};
  for (let i = 0; i < args.length; i += 1) if (args[i].startsWith('--')) found[args[i].slice(2)] = args[i + 1] ?? '';
  return found;
}

/** Lê uma linha sem eco. Só funciona em terminal interativo. */
export function promptHidden(question) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) { reject(new Error('sem_terminal')); return; }
    process.stdout.write(question);
    let text = '';
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const onData = (chunk) => {
      for (const char of chunk.toString('utf8')) {
        if (char === '\r' || char === '\n') { process.stdin.setRawMode(false); process.stdin.pause(); process.stdin.off('data', onData); process.stdout.write('\n'); resolve(text); return; }
        if (char === '\u0003') { process.stdin.setRawMode(false); process.stdin.off('data', onData); reject(new Error('cancelado')); return; }
        if (char === '\u007f' || char === '\b') text = text.slice(0, -1); else text += char;
      }
    };
    process.stdin.on('data', onData);
  });
}

export async function runAdmin(argv, {accounts, baseUrl, allowedDomains = [], prompt = promptHidden, out = console.log, err = console.error}) {
  const [command, ...rest] = argv;
  const options = flags(rest);
  const fail = (result) => { err('Erro: ' + (result.reason ? (reasons[result.reason] ?? result.reason) : (messages[result.error] ?? result.error))); return 1; };
  const link = (token) => baseUrl + '/auth/set-password#t=' + token;
  switch (command) {
    case 'create-admin': {
      if (!options.email || !options.name) { err('Uso: create-admin --email <e-mail> --name "<nome>"'); return 2; }
      let password, again;
      try { password = await prompt('Senha do administrador (não aparece): '); again = await prompt('Repita a senha: '); } catch (error) { err(error.message === 'sem_terminal' ? 'Rode em um terminal interativo (Shell do serviço). A senha não pode vir por argumento nem variável.' : 'Cancelado.'); return 2; }
      if (password !== again) { err('As senhas não são iguais.'); return 1; }
      const result = await accounts.createInitialAdmin({email: options.email, name: options.name, password, allowedDomains});
      if (result.error) return fail(result);
      out('Administrador criado: ' + result.user.email + '. Entre em ' + baseUrl + '/auth/login e crie as demais contas em ' + baseUrl + '/retro/admin.');
      return 0;
    }
    case 'issue-link': {
      if (!options.email) { err('Uso: issue-link --email <e-mail>'); return 2; }
      const rows = await accounts.listUsers();
      const row = rows.find((item) => item.email === options.email.trim().toLowerCase());
      if (!row) return fail({error: 'not_found'});
      const result = await accounts.issueToken(row.email, row.status === 'pending' ? 'invite' : 'reset');
      if (result.error) return fail(result);
      out('Link de uso único (24 h) para ' + row.email + ' — envie só a ela, por canal privado:\n' + link(result.token));
      return 0;
    }
    case 'list-users': {
      for (const row of await accounts.listUsers()) out([row.email, row.groups.join('+'), row.status, row.lockedUntil && row.lockedUntil > Date.now() ? 'bloqueada' : ''].filter(Boolean).join('  '));
      return 0;
    }
    case 'unlock': case 'disable': case 'enable': {
      if (!options.email) { err('Uso: ' + command + ' --email <e-mail>'); return 2; }
      const result = command === 'unlock' ? await accounts.unlock(options.email) : await accounts.setStatus(options.email, command === 'disable' ? 'disabled' : 'active');
      if (result.error) return fail(result);
      out('Feito: ' + command + ' ' + result.user.email);
      return 0;
    }
    default:
      err('Comandos: create-admin, issue-link, bootstrap-code e provision-sql (offline), list-users, unlock, disable, enable');
      return 2;
  }
}

/** Comando offline: não precisa de banco, pimenta nem configuração. O link só aparece no terminal do dono. */
export function bootstrapCodeCommand(argv, {out = console.log, err = console.error} = {}) {
  const options = flags(argv);
  let base;
  try { base = new URL(options.url ?? ''); } catch { base = null; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(options.email ?? '') || !base || base.protocol !== 'https:' || base.pathname !== '/') { err('Uso: bootstrap-code --email <e-mail do administrador> --url https://<endereço-do-serviço>'); return 2; }
  const {token, secretHash} = generateBootstrapCode(options.email);
  out('No painel do Render (variáveis de ambiente), cadastre estes DOIS valores — nenhum deles é segredo utilizável:\n  BOOTSTRAP_ADMIN_EMAIL=' + options.email.trim().toLowerCase() + '\n  BOOTSTRAP_ADMIN_CODE_HASH=' + secretHash);
  out('\nDepois do deploy, abra ESTE link, só no seu navegador, e escolha a sua senha (não compartilhe, não cole em chat; vale uma vez):\n  ' + base.origin + '/auth/set-password#t=' + token);
  out('\nGuarde o link só até usar. Depois de entrar, remova as duas variáveis do painel.');
  return 0;
}

const provisionMessages = {
  invalid_url: '--url precisa ser https://<endereço-do-serviço> (sem caminho)', invalid_valid_hours: '--valid-hours: inteiro de 1 a 168', no_users: 'informe ao menos um --user "e-mail|Nome|grupos"',
  too_many_users: 'no máximo 50 contas por vez', invalid_email: 'e-mail inválido', invalid_name: 'nome inválido (1 a 80 letras, números, espaço . \' -)', invalid_groups: 'grupos válidos: admin, facilitator, member',
  formato_invalido: 'use "e-mail|Nome|grupos"', duplicate_email: 'e-mail repetido', no_admin: 'inclua ao menos um administrador (grupo admin) ou use --allow-no-admin se o banco já tiver um'
};

/** Comando offline: gera SQL + links. Os links são secretos (uma vez cada); o SQL não. */
export function provisionSqlCommand(argv, {out = console.log, err = console.error, writeFile = writeFileSync, fileExists = existsSync} = {}) {
  const users = [];
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--user') { users.push(argv[i + 1] ?? ''); i += 1; }
    else if (argv[i] === '--allow-no-admin') options.allowNoAdmin = true;
    else if (argv[i].startsWith('--')) { options[argv[i].slice(2)] = argv[i + 1] ?? ''; i += 1; }
  }
  const validHours = options['valid-hours'] === undefined ? DEFAULT_VALID_HOURS : Number(options['valid-hours']);
  const result = buildProvisioning(users, {url: options.url, validHours, allowNoAdmin: options.allowNoAdmin === true});
  if (!result.ok) { err('Erro: ' + (provisionMessages[result.error] ?? result.error) + (result.detail ? ' (' + result.detail + ')' : '')); return 2; }
  const file = options['sql-file'];
  if (file) {
    if (fileExists(file)) { err('Erro: o arquivo ' + file + ' já existe; escolha outro nome (nada é sobrescrito).'); return 2; }
    writeFile(file, result.sql, {flag: 'wx'});
    out('SQL gravado em ' + file + ' (só contém hashes; pode ser colado no SQL Editor do Neon).');
  } else {
    out('----- INÍCIO DO SQL (cole no SQL Editor do Neon, banco dedicado do quadro) -----\n' + result.sql + '----- FIM DO SQL -----');
  }
  out('\nLINKS DE USO ÚNICO (secretos; válidos até ' + result.expiresAt + '). Entregue cada um só à própria pessoa, por canal privado. Não cole em chat público nem no repositório:');
  for (const item of result.links) out('  ' + item.email + '  [' + item.groups.join('+') + ']\n    ' + item.link);
  out('\nCada pessoa abre o link e escolhe a própria senha (12+ caracteres). Rode o SQL ANTES de entregar os links. Para renovar um convite vencido, gere de novo e rode o SQL de novo (conta já ativa nunca é alterada).');
  return 0;
}

async function main() {
  if (process.argv[2] === 'provision-sql') process.exit(provisionSqlCommand(process.argv.slice(3)));
  if (process.argv[2] === 'bootstrap-code') process.exit(bootstrapCodeCommand(process.argv.slice(3)));
  const loaded = loadHostedConfig(process.env);
  if (!loaded.ok || loaded.config.authMode !== 'password') { console.error('Configuração ausente ou não está em AUTH_MODE=password: ' + (loaded.ok ? 'AUTH_MODE' : loaded.problems.join('; '))); process.exit(2); }
  const {openBucket} = await import('./bootstrap.mjs');
  const accounts = createAccountStore({bucket: await openBucket(loaded.config, process.env), pepper: loaded.secrets.pepper});
  const code = await runAdmin(process.argv.slice(2), {accounts, baseUrl: loaded.config.baseUrl, allowedDomains: loaded.config.allowedDomains});
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
