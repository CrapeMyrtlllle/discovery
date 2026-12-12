// 会員パスワードの照合（純粋な判定。通信も台帳もさわらない）
import { monthKeyJst, nextMonthKey } from './keys.js';

// 前後の空白を取り、全角の英数字と記号（！〜～）を半角に
export function normalizePw(s) {
  return String(s || '')
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .trim();
}

// 長さに関係なく、全部の文字を比べてから答える
function sameStr(a, b) {
  const n = Math.max(a.length, b.length);
  let d = a.length ^ b.length;
  for (let i = 0; i < n; i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

// 今月のパスワード → 今月末まで、来月のパスワード → 来月末まで。今月の分が無ければ準備中
export function judge(input, passwords, nowMs) {
  const cur = monthKeyJst(nowMs);
  const nxt = nextMonthKey(cur);
  if (!passwords || !passwords[cur]) return { ready: false };
  const pw = normalizePw(input);
  if (!pw) return { ok: false };
  const hitCur = sameStr(pw, passwords[cur]);
  const hitNxt = !!passwords[nxt] && sameStr(pw, passwords[nxt]);
  if (hitNxt) return { ok: true, until: nxt };
  if (hitCur) return { ok: true, until: cur };
  return { ok: false };
}

export function laterMonth(a, b) {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

// "2026-12" → "12"（成功の文言の「12月末まで」に使う）
export const untilLabel = (until) => String(Number(until.split('-')[1]));
