// Monta a aplicação hospedada a partir do ambiente (usado pelo servidor Node do Render e pela função da Vercel).
// Falha fechada: devolve {ok:false, problems} (só nomes de variáveis) em vez de subir com configuração incompleta.
import {createRetroStore} from '../retro/store.mjs';
import {loadHostedConfig} from './config.mjs';
import {createOidcAuth} from './oidc.mjs';
import {createAccountStore} from './accounts.mjs';
import {createPasswordAuth} from './password-auth.mjs';
import {createHostedApp} from './app.mjs';

export async function openBucket(config, env) {
  if (config.store === 'memory') return (await import('../local/local-store.mjs')).createLocalBucket(); // só desenvolvimento/testes
  // O driver do PostgreSQL só é carregado quando necessário; a string de conexão nunca sai de local/postgres-store.mjs.
  const {loadPostgresConfig, createPostgresPool, createPostgresBucket} = await import('../local/postgres-store.mjs');
  const loaded = loadPostgresConfig(env);
  if (!loaded.ok) throw new Error(loaded.code);
  return createPostgresBucket({pool: createPostgresPool(loaded.config), ambiente: 'real', schema: loaded.config.schema ?? undefined});
}

const bootstrapMessages = {
  created: 'primeiro administrador: conta pendente criada; defina a senha com o link local (hosting/admin.mjs bootstrap-code)',
  rearmed: 'primeiro administrador: convite rearmado; defina a senha com o link local',
  pending_exists: 'primeiro administrador: convite já pendente',
  ignored_admin_exists: 'primeiro administrador: ignorado (já existe administrador ativo); remova BOOTSTRAP_ADMIN_* do painel',
  ignored_account_in_use: 'primeiro administrador: ignorado (e-mail já usado por outra conta)'
};
/** Cria/rearma o convite do primeiro admin. Tenta de novo com espera (o banco Neon pode estar acordando). Só escreve mensagens fixas. */
export async function runBootstrapAdmin(accounts, bootstrap, {allowedDomains = [], log = console.log, delays = [2000, 4000, 8000, 16000, 30000]} = {}) {
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      const result = await accounts.ensureBootstrapAdmin({...bootstrap, allowedDomains});
      log(result.status ? bootstrapMessages[result.status] : 'primeiro administrador: não configurado (' + result.error + ')');
      return result;
    } catch {
      if (attempt === delays.length) { log('primeiro administrador: banco indisponível; reinicie o serviço depois de conferir DATABASE_URL'); return {error: 'database_unavailable'}; }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

export async function buildHostedApp(env = process.env, {fetchImpl = globalThis.fetch, bucket = null, now, accountParams, bootstrapLog = console.log, bootstrapDelays} = {}) {
  const loaded = loadHostedConfig(env);
  if (!loaded.ok) return loaded;
  const {config, secrets} = loaded;
  const opened = bucket ?? await openBucket(config, env);
  const clock = now ? () => now().getTime() : undefined;
  let auth, bootstrapAdmin = null;
  if (config.authMode === 'password') {
    const accounts = createAccountStore({bucket: opened, pepper: secrets.pepper, ...(clock ? {now: clock} : {}), ...(accountParams ? {params: accountParams} : {})});
    if (config.bootstrap) bootstrapAdmin = runBootstrapAdmin(accounts, config.bootstrap, {allowedDomains: config.allowedDomains, log: bootstrapLog, ...(bootstrapDelays ? {delays: bootstrapDelays} : {})});
    auth = createPasswordAuth({accounts, baseUrl: config.baseUrl, sessionSecret: secrets.sessionSecret, ...(clock ? {now: clock} : {})});
  } else {
    auth = createOidcAuth({
      issuer: config.issuer, clientId: config.clientId, clientSecret: secrets.clientSecret, baseUrl: config.baseUrl, sessionSecret: secrets.sessionSecret,
      allowedDomains: config.allowedDomains, allowedEmails: config.allowedEmails, allowInsecureLoopback: config.allowInsecureLoopback, fetchImpl, ...(clock ? {now: clock} : {})
    });
  }
  const store = createRetroStore(opened);
  const app = createHostedApp({store, auth, baseUrl: config.baseUrl, facilitators: config.facilitators, allowedDomains: config.allowedDomains, sessionSecret: secrets.sessionSecret, ...(now ? {now} : {})});
  return {ok: true, app, config, auth, bucket: opened, bootstrapAdmin}; // bootstrapAdmin: promessa (não bloqueia a subida)
}
