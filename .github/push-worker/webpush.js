// Web Push の送信部品（暗号）。外部の部品は使わず WebCrypto だけで書く（Node と Cloudflare Workers の両方で動く）。
// 本文の暗号化は RFC 8291（aes128gcm・RFC 8188 の1レコード）、送り主の証明は RFC 8292（VAPID・ES256 の JWT）。
// 鍵はどれも base64url（パディングなし）。VAPID の秘密鍵は Worker のシークレット VAPID_PRIVATE から渡す（ここでは保存も表示もしない）。

const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();
const RS = 4096; // レコードの大きさ（RFC 8291 の例と同じ）
// 平文の上限は RFC 8291 4章の 3993 バイト（押し出し先が受ける本文 4096＝ヘッダー86＋平文＋区切り1＋タグ16）
const MAX_PLAINTEXT = 4096 - 86 - 1 - 16;
const DEFAULT_TTL = 3600; // ttl を省いたときの預け時間（秒）。0 だと寝ている端末に届かない
const URGENCIES = ['very-low', 'low', 'normal', 'high'];
const VAPID_MAX_SEC = 12 * 3600; // JWT の有効期限は12時間以内

export function b64uEncode(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecode(str) {
  const s = String(str).replace(/\s+/g, '').replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// 65バイトの非圧縮の公開鍵（0x04||x||y）と32バイトの秘密鍵 d から JWK を作る
function p256Jwk(publicRaw, privateD) {
  if (publicRaw.length !== 65 || publicRaw[0] !== 4) throw new Error('公開鍵は P-256 の非圧縮形式（65バイト）にしてください');
  const jwk = { kty: 'EC', crv: 'P-256', x: b64uEncode(publicRaw.slice(1, 33)), y: b64uEncode(publicRaw.slice(33, 65)), ext: true };
  if (privateD !== undefined) jwk.d = privateD;
  return jwk;
}

async function hkdf(salt, ikm, info, length) {
  const key = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

// 送り手の使い捨ての ECDH 鍵。serverKeys {publicKey, privateKey}（base64url）を渡すと固定（テスト用）
async function serverKeyPair(serverKeys) {
  if (serverKeys) {
    const pub = b64uDecode(serverKeys.publicKey);
    const privateKey = await subtle.importKey('jwk', p256Jwk(pub, serverKeys.privateKey), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    return { publicRaw: pub, privateKey };
  }
  const kp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return { publicRaw: new Uint8Array(await subtle.exportKey('raw', kp.publicKey)), privateKey: kp.privateKey };
}

function checkSub(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || !sub.endpoint.startsWith('https://')) throw new Error('購読の宛先（endpoint）が https ではありません');
  if (!sub.keys || !sub.keys.p256dh || !sub.keys.auth) throw new Error('購読の鍵（p256dh・auth）が欠けています');
}

// RFC 8291：本文を aes128gcm で暗号化する。返すのは本文（ヘッダー86バイト＋暗号文）と付けるヘッダー
export async function encryptPayload(sub, payload, { salt, serverKeys } = {}) {
  if (!sub || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) throw new Error('購読の鍵（p256dh・auth）が欠けています');
  if (typeof payload !== 'string') throw new Error('文面は文字列（JSON）で渡してください');
  const plaintext = te.encode(payload);
  if (plaintext.length > MAX_PLAINTEXT) throw new Error('文面が大きすぎます（' + plaintext.length + 'バイト）');
  const uaPublic = b64uDecode(sub.keys.p256dh);
  const authSecret = b64uDecode(sub.keys.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('p256dh の形が正しくありません');
  if (authSecret.length !== 16) throw new Error('auth の長さが正しくありません');
  const saltBytes = salt ? new Uint8Array(salt) : globalThis.crypto.getRandomValues(new Uint8Array(16));
  if (saltBytes.length !== 16) throw new Error('salt は16バイトです');

  const as = await serverKeyPair(serverKeys);
  const uaKey = await subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));

  // IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info" 0x00 || ua_public || as_public, 32)
  const keyInfo = concat(te.encode('WebPush: info\0'), uaPublic, as.publicRaw);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const cek = await hkdf(saltBytes, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(saltBytes, ikm, te.encode('Content-Encoding: nonce\0'), 12);

  // 1レコードだけなので、区切りは 0x02（最後のレコード）。詰め物は付けない
  const record = concat(plaintext, new Uint8Array([2]));
  const aesKey = await subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, record));

  // ヘッダー：salt(16) || rs(4, ビッグエンディアン) || idlen(1) || keyid(as_public 65)
  const header = new Uint8Array(16 + 4 + 1 + as.publicRaw.length);
  header.set(saltBytes, 0);
  new DataView(header.buffer).setUint32(16, RS, false);
  header[20] = as.publicRaw.length;
  header.set(as.publicRaw, 21);

  return {
    body: concat(header, ciphertext),
    headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' },
  };
}

// RFC 8292：VAPID の Authorization ヘッダー。aud は宛先のオリジン、exp は12時間以内に収める
export async function vapidHeaders(endpoint, vapid, expSec) {
  if (!vapid || !vapid.publicKey || !vapid.privateKey) throw new Error('VAPID の鍵が設定されていません');
  const subject = String(vapid.subject || '');
  if (!/^(mailto:|https:\/\/)/.test(subject)) throw new Error('VAPID の subject は mailto: か https:// で始めてください');
  const aud = new URL(endpoint).origin;
  const now = Math.floor(Date.now() / 1000);
  let exp = Number.isFinite(expSec) ? Math.floor(expSec) : now + VAPID_MAX_SEC;
  if (exp > now + VAPID_MAX_SEC) exp = now + VAPID_MAX_SEC;
  if (exp <= now) throw new Error('VAPID の有効期限が過ぎています');

  const pub = b64uDecode(vapid.publicKey);
  const d = b64uDecode(vapid.privateKey);
  if (d.length !== 32) throw new Error('VAPID の秘密鍵の長さが正しくありません');
  const key = await subtle.importKey('jwk', p256Jwk(pub, b64uEncode(d)), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64uEncode(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64uEncode(te.encode(JSON.stringify({ aud, exp, sub: subject })));
  const unsigned = head + '.' + body;
  // WebCrypto の ECDSA の署名は r||s（64バイト）の形で、JWS の ES256 と同じ
  const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(unsigned)));
  return { Authorization: 'vapid t=' + unsigned + '.' + b64uEncode(sig) + ', k=' + b64uEncode(pub) };
}

// 1件送る。返すのは押し出し先の返事の status だけ（201 は受付、404・410 は宛先切れ。扱いは呼ぶ側で決める）
export async function sendPush(sub, payload, vapid, opts = {}) {
  checkSub(sub);
  const ttl = opts.ttl === undefined || opts.ttl === null ? DEFAULT_TTL : Math.floor(Number(opts.ttl));
  if (!Number.isFinite(ttl) || ttl < 0) throw new Error('ttl は0以上の秒数にしてください');
  if (opts.urgency !== undefined && !URGENCIES.includes(opts.urgency)) throw new Error('urgency は very-low・low・normal・high のどれかです');
  const doFetch = opts.fetch || globalThis.fetch;
  const { body, headers } = await encryptPayload(sub, payload);
  const auth = await vapidHeaders(sub.endpoint, vapid);
  const h = { ...headers, ...auth, TTL: String(ttl) };
  if (opts.urgency) h.Urgency = String(opts.urgency);
  const res = await doFetch(sub.endpoint, { method: 'POST', headers: h, body });
  return { status: res.status };
}
