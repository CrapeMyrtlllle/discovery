// Discord の REST（ロールを付ける・外す・案内を投稿する）。トークンの値はログに出さない
const API = 'https://discord.com/api/v10';
const headers = (env) => ({ Authorization: `Bot ${env.BOT_TOKEN}`, 'Content-Type': 'application/json' });
const roleUrl = (env, userId) => `${API}/guilds/${env.GUILD_ID}/members/${encodeURIComponent(userId)}/roles/${env.ROLE_ID}`;

export const GUIDE_TEXT = [
  '**Discovery 会員の方はこちら**',
  '今月の会員パスワードを入れると、下の会員チャンネルが見られるようになります。',
  '',
  '💭 事前予想　前日のうちに出す予想',
  '2️⃣ ２－１ピック　２－１で狙えるレースの抽出',
  '💻 展示自動解析　スタート展示・周回展示を自動で解析した結果',
  '🚨 まくり注意報　まくりが決まりそうなレースのお知らせ',
  '🔑 パスワード　今月の会員ページのパスワード',
  '',
  'パスワードは、note の今月の会員記事に載っています。',
  '会員ロールは毎月1日に外れます。新しい月のパスワードで入れ直してください。',
].join('\n');

// ロールの ID を入れた env を返す。ROLE_ID が空なら ROLE_NAME と同じ名前のロールを Discord に聞いて探す。
// 見つからない・同じ名前が2つ以上・通信の失敗は null（まちがったロールを付けないため）
export async function withRole(env, deps) {
  if (env.ROLE_ID) return env;
  if (!env.ROLE_NAME) return null;
  try {
    const r = await deps.fetch(`${API}/guilds/${env.GUILD_ID}/roles`, { method: 'GET', headers: headers(env) });
    if (!r.ok) { console.log(`ロールの一覧を取れませんでした（HTTP ${r.status}）`); return null; }
    const hit = (await r.json()).filter((x) => x.name === env.ROLE_NAME);
    if (hit.length !== 1) { console.log(`名前の合うロールが ${hit.length} 個でした（1個だけにしてください）`); return null; }
    return { ...env, ROLE_ID: hit[0].id };
  } catch (e) {
    console.log('ロールの一覧を取れませんでした（通信エラー）');
    return null;
  }
}

export async function addRole(env, userId, deps) {
  try {
    const r = await deps.fetch(roleUrl(env, userId), { method: 'PUT', headers: headers(env) });
    if (!r.ok) console.log(`ロールを付けられませんでした（HTTP ${r.status}）`);
    return r.ok;
  } catch (e) {
    console.log('ロールを付けられませんでした（通信エラー）');
    return false;
  }
}

// "ok"＝外した、"gone"＝その人がもうサーバーにいない（404・code 10007）、
// "limited"＝Discord の回数制限（429）、"fail"＝そのほかの失敗（ロールやサーバーが見つからない 404 も含む。台帳に残して次にまた試す）
export async function removeRole(env, userId, deps) {
  try {
    const r = await deps.fetch(roleUrl(env, userId), { method: 'DELETE', headers: headers(env) });
    if (r.ok) return 'ok';
    if (r.status === 429) { console.log('ロール外し: Discord の回数制限に当たりました'); return 'limited'; }
    if (r.status === 404) {
      let code = 0;
      try { code = (await r.json()).code; } catch (e) { /* 本文なし */ }
      if (code === 10007) return 'gone';
    }
    console.log(`ロールを外せませんでした（HTTP ${r.status}）`);
    return 'fail';
  } catch (e) {
    console.log('ロールを外せませんでした（通信エラー）');
    return 'fail';
  }
}

export async function postGuide(env, deps) {
  const body = {
    content: GUIDE_TEXT,
    components: [{ type: 1, components: [{ type: 2, style: 1, label: '会員認証する', custom_id: 'member_auth' }] }],
  };
  try {
    const r = await deps.fetch(`${API}/channels/${env.GUIDE_CHANNEL_ID}/messages`, { method: 'POST', headers: headers(env), body: JSON.stringify(body) });
    if (!r.ok) console.log(`案内を投稿できませんでした（HTTP ${r.status}）`);
    return r.ok;
  } catch (e) {
    console.log('案内を投稿できませんでした（通信エラー）');
    return false;
  }
}
