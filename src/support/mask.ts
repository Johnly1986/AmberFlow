/**
 * 敏感值掩码与敏感名判定的**唯一契约**（P0-0.7）。
 *
 * 此前 sentinel 分散在三处且靠注释同步：
 *   - `src/app/redaction.ts: MASKED_SLOT = "***"`（顶层 slots / 收尾 scrubSecrets）；
 *   - `src/engine/executor-pure.ts: EFFECT_MASK = "***"`（effect 读回掩码，engine 不反向依赖 app）；
 *   - `src/engine/executor-pure.ts: redactValue` 的 `***(${len})`（password/file/hidden 输入形态）。
 * 同一安全契约的三个字面量靠注释人工同步 = 改一处漏两处的风险。现在 L0 叶子单源：
 * 所有掩码形状都从这里取 sentinel；改掩码形状只改这一行，并跑 `npm run check`（secret-scan / examples canary）。
 *
 * 纪律：产物/报告/stdout/trace/dry 的任何掩码一律引用 `MASK`；新增输出面不得手写 `"***"`。
 */
export const MASK = "***";

/**
 * 名字像凭据的**强词**：出现在键名任意位置即算（`user_password`、`apiKey`、`db_secret`）。
 * 这些词几乎只用于凭据，多掩一个的代价（日志少一段文字）远小于漏掩一个。
 */
const CREDENTIAL_STRONG =
  /(password|passwd|pwd|secret|token|api[_-]?key|apikey|credential|otp|private[_-]?key|jwt|passcode)/i;

/**
 * **弱词**：只有出现在名字末尾（或整名）时才算——`pin` / `pass` / `session` / `cookie` / `auth`
 * 也是普通业务词（`pin_count`、`passenger_count`、`session_notes`）。弱词判定同时用于掩码与
 * 线上用例的明文凭据闸，所以这里必须收紧：放宽会把正常数据字段拒之门外。
 */
const CREDENTIAL_WEAK = /(?:^|[_-])(?:pass|pin|session|cookie|auth)$/i;

/** 这个键名是否像敏感槽位/凭据（大小写不敏感）。 */
export function looksSecretName(key: string): boolean {
  return CREDENTIAL_STRONG.test(key) || CREDENTIAL_WEAK.test(key);
}
