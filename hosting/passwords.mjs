// Senhas: política, hash forte com sal e "pimenta", verificação em tempo constante. Só node:crypto (sem dependências).
//
// Hash: scrypt (memória-intensivo) com os parâmetros que o OWASP lista como mínimo equivalente (N=2^15, r=8, p=3, ~32 MiB),
// sal aleatório de 16 bytes por senha e uma PIMENTA (segredo do servidor, fora do banco) aplicada antes por HMAC-SHA256:
// quem copiar só o banco não consegue testar senhas offline sem também ter a pimenta. A senha em texto nunca é gravada.
// Formato guardado: scrypt$v1$N$r$p$<sal>$<hash> (parâmetros dentro do próprio valor, para poder subir o custo depois).
import {createHmac, randomBytes, scrypt, timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';

const scryptAsync = promisify(scrypt);
export const PASSWORD_PARAMS = {N: 32768, r: 8, p: 3};
export const PASSWORD_POLICY = {min: 12, max: 128};
const SALT_BYTES = 16;
const HASH_BYTES = 32;

const normalize = (password) => String(password).normalize('NFKC');
const prehash = (password, pepper) => createHmac('sha256', pepper).update(normalize(password)).digest();
const sane = ({N, r, p}) => Number.isInteger(N) && N >= 1024 && N <= 2 ** 20 && (N & (N - 1)) === 0 && Number.isInteger(r) && r >= 1 && r <= 16 && Number.isInteger(p) && p >= 1 && p <= 8;
const maxmem = ({N, r}) => 256 * N * r + 4 * 1024 * 1024;

export async function hashPassword(password, pepper, params = PASSWORD_PARAMS) {
  if (typeof pepper !== 'string' || pepper.length < 32) throw new Error('pepper_required');
  if (!sane(params)) throw new Error('bad_params');
  const salt = randomBytes(SALT_BYTES);
  const derived = await scryptAsync(prehash(password, pepper), salt, HASH_BYTES, {...params, maxmem: maxmem(params)});
  return ['scrypt', 'v1', params.N, params.r, params.p, salt.toString('base64url'), derived.toString('base64url')].join('$');
}

/** Lê um valor guardado. Recusa formato estranho ou parâmetros fora de faixa (um banco adulterado não pode forçar custo absurdo). */
export function parseStoredHash(stored) {
  if (typeof stored !== 'string' || stored.length > 300) return null;
  const parts = stored.split('$');
  if (parts.length !== 7 || parts[0] !== 'scrypt' || parts[1] !== 'v1') return null;
  const params = {N: Number(parts[2]), r: Number(parts[3]), p: Number(parts[4])};
  if (!sane(params)) return null;
  const salt = Buffer.from(parts[5], 'base64url'), hash = Buffer.from(parts[6], 'base64url');
  if (salt.length < SALT_BYTES || hash.length !== HASH_BYTES) return null;
  return {params, salt, hash};
}

/** {ok, needsRehash}: needsRehash quando o valor guardado usa custo menor que o atual (a conta é atualizada no próximo login). */
export async function verifyPassword(password, stored, pepper) {
  const parsed = parseStoredHash(stored);
  if (!parsed || typeof pepper !== 'string' || pepper.length < 32 || typeof password !== 'string' || password.length > 1024) return {ok: false, needsRehash: false};
  const derived = await scryptAsync(prehash(password, pepper), parsed.salt, HASH_BYTES, {...parsed.params, maxmem: maxmem(parsed.params)});
  const ok = derived.length === parsed.hash.length && timingSafeEqual(derived, parsed.hash);
  const weaker = parsed.params.N < PASSWORD_PARAMS.N || parsed.params.r < PASSWORD_PARAMS.r || parsed.params.p < PASSWORD_PARAMS.p;
  return {ok, needsRehash: ok && weaker};
}

// Senhas muito comuns (sem acentos, minúsculas). Lista curta e embutida: NÃO substitui uma verificação de vazamentos.
const COMMON = new Set(['password', 'password1', 'password12', 'password123', 'password1234', '123456789012', '1234567890123', 'qwertyuiop12', 'qwerty123456', 'qwertyuiopas',
  'letmein12345', 'iloveyou1234', 'welcome12345', 'administrator', 'admin1234567', 'changeme1234', 'senha1234567', 'senha12345678', 'senhasenha123', 'mudar1234567', 'brasil123456',
  'abcdefghijkl', 'abc123456789', 'trocar123456', 'minhasenha123', 'passw0rd1234', 'p@ssw0rd1234', 'quarkclinic', 'quarkclinic1', 'quarkclinic123', 'quarkclinic2026', 'retrospectiva',
  'retrospectiva1', 'retrospectiva123', 'sprint123456', 'sprintreview', 'monkey123456', 'dragon123456', 'football1234', 'baseball1234', '111111111111', '000000000000', 'aaaaaaaaaaaa']);

const COMBINING = new RegExp('[\\u0300-\\u036f]', 'g'); // acentos separados após NFD
const strip = (text) => String(text).normalize('NFD').replace(COMBINING, '').toLowerCase();

/** Política (NIST 800-63B): comprimento é o que conta; sem regras de composição; recusa as óbvias. Devolve {ok} ou {ok:false, reason}. */
export function checkPasswordPolicy(password, {email = '', name = ''} = {}) {
  if (typeof password !== 'string') return {ok: false, reason: 'invalid'};
  const text = normalize(password);
  if ([...text].length < PASSWORD_POLICY.min) return {ok: false, reason: 'too_short'};
  if ([...text].length > PASSWORD_POLICY.max) return {ok: false, reason: 'too_long'};
  if (/[\x00-\x1f\x7f]/.test(text)) return {ok: false, reason: 'invalid'};
  const plain = strip(text).replace(/[^a-z0-9]/g, '');
  if (COMMON.has(strip(text)) || COMMON.has(plain) || new Set([...plain]).size < 5) return {ok: false, reason: 'too_common'};
  const local = strip(String(email).split('@')[0]).replace(/[^a-z0-9]/g, '');
  const tokens = [local, ...strip(name).split(/[^a-z0-9]+/)].filter((token) => token.length >= 4);
  if (strip(text) === strip(email) || tokens.some((token) => plain.includes(token))) return {ok: false, reason: 'contains_identity'};
  return {ok: true};
}
