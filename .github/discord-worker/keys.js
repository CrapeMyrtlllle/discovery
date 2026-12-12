// 月の鍵（"YYYY-MM"）。日本時間（UTC+9）で数える
const key = (y, m) => `${y}-${String(m).padStart(2, '0')}`;

export function monthKeyJst(nowMs) {
  const d = new Date(nowMs + 9 * 3600 * 1000);
  return key(d.getUTCFullYear(), d.getUTCMonth() + 1);
}

export function nextMonthKey(k) {
  const [y, m] = k.split('-').map(Number);
  return m === 12 ? key(y + 1, 1) : key(y, m + 1);
}

// 日本時間の日付（"YYYY-MM-DD"）。知らせを1日1回にするための印に使う
export function dayKeyJst(nowMs) {
  return new Date(nowMs + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

export const isMonthKey = (k) => /^\d{4}-(0[1-9]|1[0-2])$/.test(k);
