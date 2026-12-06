/**
 * 文字稳定性判定（L0 叶子，零依赖的纯正则）：一眼会随每次运行漂移的字面量不能成为信号参数，
 * 也不能当稳定句柄。放在 support 而不是归纳模块里，是因为 model 面的 hint 记忆也要用它——
 * 让 model 反向 import flow 只为一行正则会新增一条跨层反向边。
 */

/** Volatile literals must never become signal arguments: they differ every run. */
export function isVolatile(text: string): boolean {
  const s = String(text ?? "");
  if (!s.trim()) return true;
  if (/\d{4,}/.test(s)) return true;                       // counts, years, prices, ids
  if (/[0-9a-f]{8,}/i.test(s)) return true;                // uuid / hash / token
  if (/\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}/.test(s)) return true;    // dates
  if (/\d{1,2}:\d{2}/.test(s)) return true;                       // clock times
  if (/([a-z])\1{4,}/i.test(s)) return true;               // lorem-ish filler
  return false;
}
