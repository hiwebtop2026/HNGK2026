// send-otp 的纯函数部分：不依赖 Deno / 网络，便于用 Vitest 单独验证。
export const NICKNAME_MIN_LENGTH = 2;
export const NICKNAME_MAX_LENGTH = 20;

/**
 * 归一化并校验昵称：
 * - 只接受字符串，去掉首尾空白；
 * - 长度 2-20，与前端注册校验、profiles.nickname 约束保持一致；
 * - 拒绝控制字符（换行、制表符等），避免污染邮件内容与数据库查询。
 * 校验不通过返回 null。
 */
export function normalizeNickname(value: unknown): string | null {
  if (typeof value !== 'string') return null;

  const trimmed = value.trim();
  if (trimmed.length < NICKNAME_MIN_LENGTH || trimmed.length > NICKNAME_MAX_LENGTH) {
    return null;
  }
  for (const char of trimmed) {
    const codePoint = char.codePointAt(0) ?? 0;
    if (codePoint < 0x20 || codePoint === 0x7f) {
      return null;
    }
  }
  return trimmed;
}

/** 转义昵称中的 HTML 特殊字符，防止验证码邮件正文被注入标签。 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
