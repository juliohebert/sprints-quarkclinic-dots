// Servidor Node do quadro de retrospectiva (Render e execução local). Só converte HTTP do Node para fetch(Request).
// O endereço da requisição é montado com PUBLIC_BASE_URL (nunca com o cabeçalho Host) e o corpo é limitado.
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';
import {buildHostedApp} from './bootstrap.mjs';

const BODY_LIMIT = 4096;
const forwarded = ['cookie', 'origin', 'content-type', 'content-length', 'x-retro', 'x-forwarded-for'];

export function createNodeServer(app, baseUrl) {
  const origin = new URL(baseUrl).origin;
  return createServer(async (req, res) => {
    try {
      const headers = new Headers();
      for (const name of forwarded) if (req.headers[name] !== undefined) headers.set(name, String(req.headers[name]));
      const hasBody = !['GET', 'HEAD'].includes(req.method);
      let body;
      if (hasBody) {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > BODY_LIMIT) { res.writeHead(413, {'Content-Type': 'application/json'}).end('{"error":"too_large"}'); return; }
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
      }
      const response = await app(new Request(origin + req.url, {method: req.method, headers, body: hasBody ? body : undefined}));
      const out = {};
      for (const [name, value] of response.headers) if (name !== 'set-cookie') out[name] = value;
      const cookies = response.headers.getSetCookie();
      if (cookies.length) out['set-cookie'] = cookies;
      res.writeHead(response.status, out).end(req.method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer()));
    } catch {
      res.writeHead(500, {'Content-Type': 'application/json'}).end('{"error":"internal_error"}');
    }
  });
}

async function main() {
  const built = await buildHostedApp(process.env).catch((error) => ({ok: false, problems: ['armazenamento: ' + (error?.message ?? 'erro')]}));
  if (!built.ok) {
    console.error('Quadro de retrospectiva não iniciado. Configuração ausente ou inválida: ' + built.problems.join('; '));
    process.exit(2);
  }
  const {config, app} = built;
  createNodeServer(app, config.baseUrl).listen(config.port, config.host, () => console.log('Quadro de retrospectiva em ' + config.baseUrl + ' (porta ' + config.port + ')'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
