// Cookies selados (criptografados e autenticados, AES-256-GCM) para a sessão e para o estado do login.
// Sem dependências: node:crypto. A chave vem de SESSION_SECRET (nunca é impressa nem gravada).
import {createCipheriv, createDecipheriv, createHash, createHmac, randomBytes} from 'node:crypto';

export const MIN_SECRET_LENGTH = 32;

const keyFrom = (secret) => createHash('sha256').update('retro-hosting-v1|' + secret).digest();
const b64 = (buffer) => Buffer.from(buffer).toString('base64url');

/** Sela um objeto JSON para um "propósito" (a mesma carga não vale em outro uso: vai como dado autenticado adicional). */
export function seal(secret, purpose, payload) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  cipher.setAAD(Buffer.from(purpose));
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return b64(Buffer.concat([iv, cipher.getAuthTag(), body]));
}

/** Abre um cookie selado. Devolve o objeto ou null (adulterado, de outro propósito, de outra chave ou malformado). */
export function open(secret, purpose, value) {
  try {
    if (typeof value !== 'string' || value.length > 4096) return null;
    const raw = Buffer.from(value, 'base64url');
    if (raw.length < 12 + 16 + 2) return null;
    const decipher = createDecipheriv('aes-256-gcm', keyFrom(secret), raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(raw.subarray(12, 28));
    const text = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Identificador de pessoa para o quadro: HMAC do "sub" do provedor (não reversível sem a chave). */
export const personKey = (secret, sub) => createHmac('sha256', keyFrom(secret)).update('person|' + sub).digest('hex').slice(0, 24);

export function parseCookies(header) {
  const jar = new Map();
  for (const part of String(header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) jar.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return jar;
}

export function serializeCookie(name, value, {maxAgeSeconds, secure}) {
  return name + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAgeSeconds + (secure ? '; Secure' : '');
}

export const clearCookie = (name, secure) => name + '=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' + (secure ? '; Secure' : '');
