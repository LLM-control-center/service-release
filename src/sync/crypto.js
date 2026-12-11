// End-to-end encryption for sync. Only standard primitives that exist in
// WebCrypto, React Native (quick-crypto), iOS CryptoKit and Android, so any
// future client can implement the same protocol:
//   PBKDF2-SHA256 → HKDF-SHA256 → AES-256-GCM
// The password never leaves the device. The relay only ever sees `authKey`
// (to log in) and ciphertext.
import crypto from 'node:crypto';
import zlib from 'node:zlib';

export const KDF_DEFAULT = { alg: 'pbkdf2-sha256', iter: 600000 };
const b64 = (buf) => Buffer.from(buf).toString('base64url');
const unb64 = (s) => Buffer.from(String(s), 'base64url');

export function randomSalt() {
  return b64(crypto.randomBytes(16));
}

// password + salt → { authKey (sent to relay), kek (wraps the master key, stays local) }
export function deriveKeys(password, salt, kdf = KDF_DEFAULT) {
  if (kdf.alg !== 'pbkdf2-sha256') throw new Error('지원하지 않는 키 유도 방식: ' + kdf.alg);
  const base = crypto.pbkdf2Sync(String(password).normalize('NFC'), unb64(salt), kdf.iter, 32, 'sha256');
  const hk = (info) => Buffer.from(crypto.hkdfSync('sha256', base, Buffer.alloc(0), Buffer.from(info), 32));
  return { authKey: b64(hk('llmcc/auth/v1')), kek: hk('llmcc/kek/v1') };
}

function seal(key, plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, ct, c.getAuthTag()]);
}
function open(key, box, aad) {
  const iv = box.subarray(0, 12);
  const tag = box.subarray(box.length - 16);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(box.subarray(12, box.length - 16)), d.final()]);
}

export function newMasterKey() {
  return crypto.randomBytes(32);
}
export function wrapKey(kek, masterKey) {
  return b64(seal(kek, masterKey, 'llmcc/mk/v1'));
}
export function unwrapKey(kek, wrapped) {
  try {
    return open(kek, unb64(wrapped), 'llmcc/mk/v1');
  } catch {
    throw new Error('비밀번호가 맞지 않아요');
  }
}

// Change batch → blob. Layout (base64url): [version=1][flags: 1=gzip][iv 12][ciphertext][tag 16]
// AAD = account id, so a blob can't be replayed into another account.
export function encryptBatch(masterKey, accountId, records) {
  const json = Buffer.from(JSON.stringify(records));
  const gz = json.length > 512;
  const box = seal(masterKey, gz ? zlib.gzipSync(json) : json, accountId);
  return b64(Buffer.concat([Buffer.from([1, gz ? 1 : 0]), box]));
}
export function decryptBatch(masterKey, accountId, blob) {
  const buf = unb64(blob);
  if (buf[0] !== 1) throw new Error('unknown blob version ' + buf[0]);
  const plain = open(masterKey, buf.subarray(2), accountId);
  return JSON.parse((buf[1] & 1 ? zlib.gunzipSync(plain) : plain).toString('utf8'));
}
