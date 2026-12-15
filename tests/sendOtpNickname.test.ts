import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  normalizeNickname,
} from '../supabase/functions/send-otp/nickname';

describe('send-otp normalizeNickname', () => {
  it('去除首尾空白后接受合法昵称', () => {
    expect(normalizeNickname('  小明  ')).toBe('小明');
    expect(normalizeNickname('Tom Lee')).toBe('Tom Lee');
  });

  it('拒绝非字符串与空值', () => {
    expect(normalizeNickname(undefined)).toBeNull();
    expect(normalizeNickname(null)).toBeNull();
    expect(normalizeNickname(123456)).toBeNull();
    expect(normalizeNickname({ nickname: '小明' })).toBeNull();
  });

  it('拒绝长度不在 2-20 之间的昵称', () => {
    expect(normalizeNickname('a')).toBeNull();
    expect(normalizeNickname('   a   ')).toBeNull();
    expect(normalizeNickname('a'.repeat(21))).toBeNull();
    expect(normalizeNickname('a'.repeat(20))).toBe('a'.repeat(20));
  });

  it('拒绝含控制字符的昵称（防止邮件头/正文注入）', () => {
    expect(normalizeNickname('小\n明')).toBeNull();
    expect(normalizeNickname('小\t明')).toBeNull();
    expect(normalizeNickname('小\u0000明')).toBeNull();
  });
});

describe('send-otp escapeHtml', () => {
  it('转义 HTML 特殊字符', () => {
    expect(escapeHtml('<script>alert("x")</script>')).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'
    );
    expect(escapeHtml("Tom's & Jerry")).toBe('Tom&#39;s &amp; Jerry');
  });

  it('先转义 & 再转义其它字符，避免二次转义', () => {
    expect(escapeHtml('&lt;')).toBe('&amp;lt;');
  });
});
