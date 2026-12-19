// Discord の Interactions の署名を確かめる（Ed25519。timestamp + 本文 を Public Key で検証）
function hexToBytes(hex) {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export async function verifyDiscord(req, publicKeyHex) {
  const body = await req.text();
  const sig = hexToBytes(req.headers.get('X-Signature-Ed25519') || '');
  const ts = req.headers.get('X-Signature-Timestamp') || '';
  const pk = hexToBytes(publicKeyHex || '');
  if (!sig || sig.length !== 64 || !ts || !pk || pk.length !== 32) return { ok: false, body };
  try {
    const key = await crypto.subtle.importKey('raw', pk, { name: 'Ed25519' }, false, ['verify']);
    const ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, sig, new TextEncoder().encode(ts + body));
    return { ok, body };
  } catch (e) {
    return { ok: false, body };
  }
}
