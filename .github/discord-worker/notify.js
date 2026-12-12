// スマホ（ntfy）への知らせ。houkoku.py と同じ形（https://ntfy.sh/ に {topic, title, message}）。同じ日の2回目からは送らない
import { dayKeyJst } from './keys.js';

export async function notifyOnce(env, db, key, title, message, deps) {
  if (!env.NTFY_TOPIC) return;
  const flag = `notified:${key}:${dayKeyJst(deps.now())}`;
  if (await db.getFlag(flag)) return;
  await db.setFlag(flag, '1');
  try {
    await deps.fetch('https://ntfy.sh/', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: env.NTFY_TOPIC, title, message }),
    });
  } catch (e) {
    console.log('スマホへ知らせられませんでした（通信エラー）');
  }
}
