import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { escapeHtml, normalizeNickname } from './nickname.ts';

const SENDGRID_API_KEY = Deno.env.get('SENDGRID_API_KEY');
const FROM_EMAIL = Deno.env.get('FROM_EMAIL') || 'no-reply@haogaokao.dev';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

/** 6 位数字验证码，使用加密安全随机数，避免 Math.random 可预测。 */
function generateOtp(): string {
  const random = new Uint32Array(1);
  crypto.getRandomValues(random);
  return String(100000 + (random[0] % 900000));
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  let nickname: string | null = null;
  try {
    const body = await req.json();
    // 客户端只传昵称：请求体里的 email 字段一律忽略，
    // 邮箱只能由服务端按昵称解析，避免调用方指定收件地址。
    nickname = normalizeNickname(body?.nickname);
  } catch {
    return json({ success: false, error: '请求格式不正确' }, 400);
  }

  if (!nickname) {
    return json({ success: false, error: '昵称格式不正确' }, 400);
  }

  if (!SENDGRID_API_KEY) {
    // 安全说明：邮件服务未配置时不得将验证码明文返回给客户端，
    // 否则验证码机制形同虚设，任何请求方都能直接获取验证码
    return json({ success: false, error: '邮件服务未配置，请联系管理员' }, 500);
  }

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
      { auth: { autoRefreshToken: false, persistSession: false } }
    );

    // 仅 service_role 可执行（迁移 20261216000000 已收回 anon/authenticated 权限）：
    // 昵称 → 邮箱，优先 profiles，缺失时回退 auth.users 元数据
    const { data: email, error: lookupError } = await supabase.rpc(
      'resolve_email_by_nickname',
      { p_nickname: nickname }
    );

    if (lookupError) {
      console.error('按昵称查询用户失败:', lookupError);
      return json({ success: false, error: '服务器错误' }, 500);
    }

    // 防账号枚举：昵称不存在时与发送成功返回完全一致的响应，且不发送邮件。
    // 产品侧若要区分“昵称未注册”，需要另做安全评估后再调整。
    if (typeof email !== 'string' || !isEmail(email)) {
      return json({ success: true });
    }

    const code = generateOtp();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    const { error: insertError } = await supabase.from('auth_otps').insert({
      email,
      code,
      expires_at: expiresAt,
      used: false,
    });

    if (insertError) {
      console.error('保存验证码失败:', insertError);
      return json({ success: false, error: '验证码生成失败' }, 500);
    }

    const safeNickname = escapeHtml(nickname);
    const htmlContent = `
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>注册验证码</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
  <div style="background: linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%); padding: 20px; border-radius: 12px; text-align: center; color: white;">
    <h2 style="margin: 0; font-size: 24px;">智能高考志愿助手</h2>
  </div>
  <div style="margin-top: 20px; padding: 20px; background: #f8fafc; border-radius: 8px;">
    <h3 style="color: #1e293b; margin: 0 0 16px;">您的验证码</h3>
    <p style="color: #64748b; margin: 0 0 20px;">您好${safeNickname ? '，' + safeNickname : ''}，感谢使用智能高考志愿助手！</p>
    <div style="text-align: center; margin-bottom: 20px;">
      <span style="display: inline-block; font-size: 48px; font-weight: bold; letter-spacing: 8px; color: #6366f1; font-family: monospace;">${code}</span>
    </div>
    <p style="color: #94a3b8; font-size: 14px; margin: 0;">验证码有效期为10分钟，请尽快使用。</p>
    <p style="color: #cbd5e1; font-size: 12px; margin: 10px 0 0;">如果这不是您的操作，请忽略此邮件。</p>
  </div>
</body>
</html>
    `;

    const sendgridResponse = await fetch('https://api.sendgrid.com/v3/mail/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${SENDGRID_API_KEY}`,
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email }] }],
        from: { email: FROM_EMAIL, name: '智能高考志愿助手' },
        subject: '【智能高考志愿助手】注册验证码',
        content: [
          { type: 'text/html', value: htmlContent },
          { type: 'text/plain', value: `您的验证码是：${code}\n验证码有效期为10分钟。` },
        ],
      }),
    });

    if (!sendgridResponse.ok) {
      const errorData = await sendgridResponse.json().catch(() => null);
      console.error('发送邮件失败:', errorData);
      return json({ success: false, error: '邮件发送失败' }, 500);
    }

    return json({ success: true });
  } catch (error) {
    console.error('Edge Function 错误:', error);
    return json({ success: false, error: '服务器错误' }, 500);
  }
}
