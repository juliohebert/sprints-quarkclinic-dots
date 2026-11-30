// Verificação SOMENTE DE LEITURA do banco do quadro de retrospectiva (rodar no Shell do serviço no Render, depois de aplicar
// hosting/sql/001_armazenamento_objetos.sql). Não cria, altera nem apaga nada; não imprime a string de conexão.
// Uso: node hosting/check-db.mjs
import {pathToFileURL} from 'node:url';

export async function checkDatabase(env = process.env, load = () => import('../local/postgres-store.mjs')) {
  const {loadPostgresConfig, createPostgresPool, createPostgresBucket, describePostgresConfig} = await load();
  const loaded = loadPostgresConfig(env);
  if (!loaded.ok) return {ok: false, message: 'Configuração do banco inválida: ' + loaded.code};
  const pool = createPostgresPool(loaded.config);
  try {
    const bucket = createPostgresBucket({pool, ambiente: 'real', schema: loaded.config.schema ?? undefined});
    await bucket.get('retro/v1/0'); // consulta simples: falha se a tabela armazenamento_objetos não existir
    return {ok: true, message: 'Banco acessível e tabela armazenamento_objetos presente (' + describePostgresConfig(loaded.config) + ').'};
  } catch (error) {
    return {ok: false, message: 'Não foi possível consultar o banco: ' + (error?.code ?? 'erro') + (error?.sqlState ? ' (SQLSTATE ' + error.sqlState + ')' : '')};
  } finally {
    await pool.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await checkDatabase();
  console.log(result.message);
  process.exit(result.ok ? 0 : 1);
}
