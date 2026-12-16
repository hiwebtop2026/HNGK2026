import { create } from 'zustand';
import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { clearPersistedPlan } from '../services/planPersistence';

// P2：客户端不再持久化邮箱明文。历史版本写入的 key 会在登录成功后主动清理。
const REMEMBER_EMAIL_KEY = 'hngk_remember_email';
// 验证码有效期由服务端（Supabase Auth / Edge Function）控制，前端无需重复维护本地常量

/** 昵称登录链路：edge = Edge Function nickname-login（默认）；legacy = 回滚开关 B，旧 RPC 路径 */
export type NicknameLoginMode = 'edge' | 'legacy';

interface User {
  id: string;
  email: string;
  nickname: string;
  registeredAt: string;
}

interface AuthState {
  isAuthenticated: boolean;
  user: User | null;
  isLoading: boolean;
  error: string | null;
  successMessage: string | null;

  register: (email: string, password: string, nickname: string) => Promise<boolean>;
  sendOtp: (email: string, nickname?: string) => Promise<boolean>;
  verifyOtpAndRegister: (email: string, token: string, password: string, nickname: string) => Promise<boolean>;
  login: (identifier: string, password: string) => Promise<boolean>;
  logout: () => Promise<boolean>;
  checkAuth: () => Promise<void>;
  setError: (error: string | null) => void;
  setSuccessMessage: (message: string | null) => void;
}

/** Edge Function nickname-login 的成功响应（只含 session 与 id/nickname，无邮箱） */
interface NicknameLoginPayload {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
  user: { id: string; nickname: string };
}

/** 昵称登录失败：按稳定机器码传递，文案由 mapLoginError 统一映射 */
export class NicknameLoginError extends Error {
  readonly code: string;
  readonly retryAfter?: number;

  constructor(code: string, message: string, retryAfter?: number) {
    super(message);
    this.name = 'NicknameLoginError';
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

const NICKNAME_LOGIN_ERROR_TEXT: Record<string, string> = {
  AUTH_FAILED: '昵称或密码错误',
  RATE_LIMITED: '请求过于频繁，请稍后再试',
  INVALID_NICKNAME_FORMAT: '昵称长度2-20个字符',
  INVALID_BODY: '请求参数有误',
  PAYLOAD_TOO_LARGE: '请求参数有误',
  UNSUPPORTED_MEDIA_TYPE: '请求参数有误',
  UPSTREAM_ERROR: '登录服务暂不可用，请稍后再试',
  UPSTREAM_TIMEOUT: '登录服务响应超时，请稍后再试',
  INTERNAL: '服务器繁忙，请稍后再试',
  NICKNAME_LOGIN_DISABLED: '昵称登录暂不可用，请使用邮箱登录',
};

/** 优先按 Edge Function 的稳定 code 映射；未知 code 走兜底文案 */
export function mapLoginError(code?: string | null): string {
  if (!code) return '登录失败，请稍后重试';
  return NICKNAME_LOGIN_ERROR_TEXT[code] ?? '登录失败，请稍后重试';
}

/** 回滚开关 B：构建变量 VITE_NICKNAME_LOGIN_MODE=legacy 时走旧路径（需重新发布） */
export function nicknameLoginMode(): NicknameLoginMode {
  return import.meta.env.VITE_NICKNAME_LOGIN_MODE === 'legacy' ? 'legacy' : 'edge';
}

export function isPasswordStrong(password: string): boolean {
  return /^(?=.*[a-zA-Z])(?=.*\d).{8,}$/.test(password);
}

export function isEmail(str: string): boolean {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(str);
}

function translateSupabaseError(errorMessage: string): string {
  if (errorMessage.includes('rate limit exceeded') || errorMessage.includes('rate limited')) {
    return '请求过于频繁，请稍后再试';
  }
  if (errorMessage.includes('User already registered')) {
    return '该邮箱已注册，请直接登录';
  }
  if (errorMessage.includes('Invalid login credentials')) {
    // B1：与昵称分支统一文案，避免按入口区分错误形态
    return '昵称或密码错误';
  }
  if (errorMessage.includes('Email not confirmed')) {
    return '邮箱尚未验证，请先完成验证后登录';
  }
  if (errorMessage.includes('Password should be at least')) {
    return '密码长度至少8位，且必须包含字母和数字';
  }
  if (errorMessage.includes('Invalid email')) {
    return '请输入正确的邮箱地址';
  }
  if (errorMessage.includes('Invalid OTP') || errorMessage.includes('otp') || errorMessage.includes('验证码')) {
    return '验证码错误或已过期，请重新获取';
  }
  if (errorMessage.includes('too many requests') || errorMessage.includes('Too Many Requests')) {
    return '请求过于频繁，请稍后再试';
  }
  if (errorMessage.includes('User not found')) {
    return '该账号不存在，请先注册';
  }
  if (errorMessage.includes('email already exists')) {
    return '该邮箱已注册，请直接登录';
  }
  if (errorMessage.includes('Network error') || errorMessage.includes('fetch failed')) {
    return '网络连接失败，请检查网络后重试';
  }
  if (errorMessage.includes('Internal Server Error') || errorMessage.includes('500')) {
    return '服务器繁忙，请稍后再试';
  }
  return errorMessage;
}

async function fetchNicknameFromProfile(userId: string): Promise<string | null> {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('nickname')
      .eq('id', userId)
      .single();
    if (!error && data?.nickname) {
      return data.nickname;
    }
    return null;
  } catch {
    return null;
  }
}

/** 登录成功后清理历史遗留的邮箱明文缓存（P2：客户端不再持久化邮箱） */
function clearRememberedEmail() {
  try {
    localStorage.removeItem(REMEMBER_EMAIL_KEY);
  } catch {
    // localStorage 不可用（隐私模式/存储已满）时静默降级，不阻塞登录流程
  }
}

/**
 * 调用 Edge Function nickname-login。
 * supabase-js v2：非 2xx 时 data === null，错误体在 error.context（Response），
 * 必须再 json() 一次才能拿到稳定 code。
 */
async function invokeNicknameLogin(nickname: string, password: string): Promise<NicknameLoginPayload> {
  const client = supabase;
  if (!client) {
    throw new NicknameLoginError('INTERNAL', '认证服务未配置');
  }

  const { data, error } = await client.functions.invoke('nickname-login', {
    body: { nickname, password },
  });

  if (error) {
    let payload: { code?: string; error?: string; retry_after?: number } = {};
    try {
      const context = (error as { context?: Response }).context;
      if (context && typeof context.json === 'function') {
        payload = (await context.json()) ?? {};
      }
    } catch {
      // 错误体不是 JSON 时保持空对象，走兜底 code
    }
    throw new NicknameLoginError(
      payload.code ?? 'UPSTREAM_ERROR',
      payload.error ?? 'nickname login failed',
      payload.retry_after,
    );
  }

  const envelope = data as { success?: boolean; data?: NicknameLoginPayload } | null;
  const session = envelope?.data;
  if (!session?.access_token || !session.refresh_token || !session.user?.id) {
    throw new NicknameLoginError('UPSTREAM_ERROR', 'invalid nickname login payload');
  }
  return session;
}

/**
 * 回滚开关 B 的旧路径（get_email_by_nickname + signInWithPassword）。
 * 仅 nicknameLoginMode() === 'legacy' 时可达；不再作为公开 store API 暴露。
 */
async function legacyLookupEmailByNickname(nickname: string): Promise<string | null> {
  if (!isSupabaseConfigured || !supabase) return null;
  try {
    const { data, error } = await supabase.rpc('get_email_by_nickname', { p_nickname: nickname });
    if (!error && typeof data === 'string') return data;
    return null;
  } catch {
    return null;
  }
}

export const useAuthStore = create<AuthState>((set) => {
  /** 登录成功后的统一收尾：写埋点、清理邮箱缓存、落登录态 */
  const finishLogin = async (user: User): Promise<void> => {
    try {
      await supabase?.from('usage_logs').insert({
        user_id: user.id,
        email: user.email,
        action: 'login',
        details: { source: 'web' },
        user_agent: navigator.userAgent,
      });
    } catch {
      // 日志写入失败不影响主流程
    }

    clearRememberedEmail();
    set({ isLoading: false, isAuthenticated: true, user, error: null, successMessage: null });
  };

  /** 昵称 + 密码：默认走 Edge Function nickname-login，成功后用 setSession 落地 */
  const loginWithNickname = async (nickname: string, password: string): Promise<boolean> => {
    if (nickname.length < 2 || nickname.length > 20) {
      set({ isLoading: false, error: '昵称长度2-20个字符' });
      return false;
    }

    if (nicknameLoginMode() === 'legacy') {
      return loginWithLegacyNickname(nickname, password);
    }

    const client = supabase;
    if (!client) {
      set({ isLoading: false, error: '认证服务未配置，请联系管理员' });
      return false;
    }

    try {
      const session = await invokeNicknameLogin(nickname, password);
      const { error: sessionError } = await client.auth.setSession({
        access_token: session.access_token,
        refresh_token: session.refresh_token,
      });
      if (sessionError) {
        set({ isLoading: false, error: '登录失败，请稍后重试' });
        return false;
      }

      const { data: { session: localSession } } = await client.auth.getSession();
      const user: User = {
        id: session.user.id,
        // 邮箱只取自本地 session（本人凭据），不取自 Edge Function 响应体
        email: localSession?.user.email ?? '',
        // 昵称取服务端 canonical 值；为空时再读一次 profiles 兜底
        nickname: session.user.nickname || (await fetchNicknameFromProfile(session.user.id)) || '',
        registeredAt: localSession?.user.created_at ?? new Date().toISOString(),
      };

      await finishLogin(user);
      return true;
    } catch (err: unknown) {
      const code = (err as { code?: string }).code;
      // 服务端回滚开关 A 生效：同一次点击内自动降级到旧路径，无需刷新
      if (code === 'NICKNAME_LOGIN_DISABLED') {
        return loginWithLegacyNickname(nickname, password);
      }
      if (import.meta.env.DEV) {
        console.error('昵称登录失败:', code ?? err);
      }
      const retryAfter = (err as { retryAfter?: number }).retryAfter;
      const message = mapLoginError(code);
      set({
        isLoading: false,
        error: retryAfter ? `${message}（${retryAfter} 秒后重试）` : message,
      });
      return false;
    }
  };

  /** 回滚开关 B：旧 RPC 两步登录，仅 legacy 模式或收到 NICKNAME_LOGIN_DISABLED 时可达 */
  const loginWithLegacyNickname = async (nickname: string, password: string): Promise<boolean> => {
    const client = supabase;
    if (!client) {
      set({ isLoading: false, error: '认证服务未配置，请联系管理员' });
      return false;
    }

    try {
      const email = await legacyLookupEmailByNickname(nickname);
      if (!email) {
        set({ isLoading: false, error: '昵称或密码错误' });
        return false;
      }

      const { data, error } = await client.auth.signInWithPassword({ email, password });
      if (error) {
        set({ isLoading: false, error: translateSupabaseError(error.message) });
        return false;
      }
      if (!data.user) {
        set({ isLoading: false, error: '登录失败，请稍后重试' });
        return false;
      }

      const profileNickname = await fetchNicknameFromProfile(data.user.id);
      const user: User = {
        id: data.user.id,
        email: data.user.email || email,
        nickname: profileNickname || (data.user.user_metadata?.nickname as string) || '',
        registeredAt: data.user.created_at || new Date().toISOString(),
      };

      await finishLogin(user);
      return true;
    } catch (err: unknown) {
      if (import.meta.env.DEV) {
        console.error('昵称登录（旧路径）失败:', err);
      }
      set({ isLoading: false, error: '网络异常，请检查网络后重试' });
      return false;
    }
  };

  return {
  isAuthenticated: false,
  user: null,
  isLoading: false,
  error: null,
  successMessage: null,

  register: async (email: string, password: string, nickname: string) => {
    set({ isLoading: true, error: null, successMessage: null });

    if (!email || !email.includes('@')) {
      set({ isLoading: false, error: '请输入正确的邮箱地址' });
      return false;
    }
    if (!nickname || nickname.trim().length < 2) {
      set({ isLoading: false, error: '昵称至少2个字符' });
      return false;
    }
    if (nickname.trim().length > 20) {
      set({ isLoading: false, error: '昵称最多20个字符' });
      return false;
    }
    if (!password || !isPasswordStrong(password)) {
      set({ isLoading: false, error: '密码至少8位，且必须包含字母和数字' });
      return false;
    }

    if (!isSupabaseConfigured || !supabase) {
      set({ isLoading: false, error: '认证服务未配置，请联系管理员' });
      return false;
    }

    try {
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: {
          data: { nickname: nickname.trim() },
          emailRedirectTo: window.location.origin + '/',
        }
      });

      if (error) {
        set({ isLoading: false, error: translateSupabaseError(error.message) });
        return false;
      }

      if (data.user) {
        const user: User = {
          id: data.user.id,
          email: data.user.email || email,
          nickname: (data.user.user_metadata?.nickname as string) || nickname.trim(),
          registeredAt: data.user.created_at || new Date().toISOString(),
        };

        try {
          await supabase.from('usage_logs').insert({
            user_id: data.user.id,
            email: data.user.email || email,
            action: 'register',
            details: { source: 'web' },
            user_agent: navigator.userAgent,
          });
        } catch {
          // 注册日志写入失败不影响注册主流程
        }

        if (data.session) {
          set({ isLoading: false, isAuthenticated: true, user, error: null, successMessage: '注册成功！' });
          return true;
        }

        set({
          isLoading: false,
          isAuthenticated: false,
          user: null,
          error: null,
          successMessage: '注册成功！请查收邮件完成验证后登录，或直接使用密码登录。'
        });
        return true;
      }

      set({ isLoading: false, error: '注册失败，请稍后重试' });
      return false;
    } catch (err: unknown) {
      if (import.meta.env.DEV) {
        console.error('注册失败:', err);
      }
      set({ isLoading: false, error: '网络异常，请检查网络后重试' });
      return false;
    }
  },

  sendOtp: async (email: string, nickname?: string): Promise<boolean> => {
    set({ isLoading: true, error: null, successMessage: null });

    if (!email || !isEmail(email)) {
      set({ isLoading: false, error: '请输入正确的邮箱地址' });
      return false;
    }

    if (!isSupabaseConfigured || !supabase) {
      set({ isLoading: false, error: '认证服务未配置，请联系管理员' });
      return false;
    }

    try {
      // 使用 Supabase Auth 自带的 OTP 功能发送验证码
      // 邮件由 Supabase 服务端发送，不需要暴露 Resend API key
      const { error: otpError } = await supabase.auth.signInWithOtp({
        email: email.trim(),
        options: {
          data: nickname ? { nickname: nickname.trim() } : undefined,
        },
      });

      if (otpError) {
        const errorMessage = translateSupabaseError(otpError.message);
        set({ isLoading: false, error: errorMessage });
        return false;
      }

      set({
        isLoading: false,
        successMessage: '验证码已发送，请查收邮箱',
        error: null,
      });
      return true;
    } catch (err: unknown) {
      if (import.meta.env.DEV) {
        console.error('发送验证码失败:', err);
      }
      set({ isLoading: false, error: '发送验证码失败，请稍后重试' });
      return false;
    }
  },

  verifyOtpAndRegister: async (
    email: string,
    token: string,
    password: string,
    nickname: string
  ): Promise<boolean> => {
    set({ isLoading: true, error: null, successMessage: null });

    if (!email || !isEmail(email)) {
      set({ isLoading: false, error: '请输入正确的邮箱地址' });
      return false;
    }
    if (!token || token.length !== 6) {
      set({ isLoading: false, error: '请输入6位验证码' });
      return false;
    }
    if (!password || !isPasswordStrong(password)) {
      set({ isLoading: false, error: '密码至少8位，且必须包含字母和数字' });
      return false;
    }
    if (!nickname || nickname.trim().length < 2 || nickname.trim().length > 20) {
      set({ isLoading: false, error: '昵称长度2-20个字符' });
      return false;
    }

    if (!isSupabaseConfigured || !supabase) {
      set({ isLoading: false, error: '认证服务未配置，请联系管理员' });
      return false;
    }

    try {
      // 使用 Supabase Auth 自带的 OTP 验证功能
      // 验证成功后用户自动登录，然后设置密码和昵称
      const { data: verifyData, error: verifyError } = await supabase.auth.verifyOtp({
        email: email.trim(),
        token: token.trim(),
        type: 'email',
      });

      if (verifyError) {
        set({ isLoading: false, error: translateSupabaseError(verifyError.message) });
        return false;
      }

      if (verifyData.user) {
        // 验证成功，设置密码和昵称
        const { error: updateError } = await supabase.auth.updateUser({
          password,
          data: { nickname: nickname.trim() },
        });

        if (updateError) {
          if (import.meta.env.DEV) {
            console.error('设置密码失败:', updateError);
          }
          set({ isLoading: false, error: translateSupabaseError(updateError.message) });
          return false;
        }

        const profileNickname = await fetchNicknameFromProfile(verifyData.user.id);
        const user: User = {
          id: verifyData.user.id,
          email: verifyData.user.email || email,
          nickname: profileNickname || nickname.trim(),
          registeredAt: verifyData.user.created_at || new Date().toISOString(),
        };

        try {
          await supabase.from('usage_logs').insert({
            user_id: verifyData.user.id,
            email: verifyData.user.email || email,
            action: 'register',
            details: { source: 'web', otp: true },
            user_agent: navigator.userAgent,
          });
        } catch {
          // 日志写入失败不影响主流程（验证码登录）
        }

        clearRememberedEmail();

        set({ isLoading: false, isAuthenticated: true, user, error: null, successMessage: '注册成功！' });
        return true;
      }

      set({ isLoading: false, error: '验证失败，请稍后重试' });
      return false;
    } catch (err: unknown) {
      if (import.meta.env.DEV) {
        console.error('OTP注册失败:', err);
      }
      set({ isLoading: false, error: '网络异常，请检查网络后重试' });
      return false;
    }
  },

  login: async (identifier: string, password: string): Promise<boolean> => {
    set({ isLoading: true, error: null, successMessage: null });

    if (!identifier) {
      set({ isLoading: false, error: '请输入邮箱或昵称' });
      return false;
    }

    if (!password) {
      set({ isLoading: false, error: '请输入密码' });
      return false;
    }

    if (!isSupabaseConfigured || !supabase) {
      set({ isLoading: false, error: '认证服务未配置，请联系管理员' });
      return false;
    }

    const trimmed = identifier.trim();

    // 昵称分支：邮箱只允许在服务端解析，客户端不再持有
    if (!isEmail(trimmed)) {
      return loginWithNickname(trimmed, password);
    }

    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: trimmed,
        password,
      });

      if (error) {
        set({ isLoading: false, error: translateSupabaseError(error.message) });
        return false;
      }

      if (data.user) {
        const profileNickname = await fetchNicknameFromProfile(data.user.id);
        const user: User = {
          id: data.user.id,
          email: data.user.email || trimmed,
          nickname: profileNickname || (data.user.user_metadata?.nickname as string) || trimmed.split('@')[0],
          registeredAt: data.user.created_at || new Date().toISOString(),
        };

        await finishLogin(user);
        return true;
      }

      set({ isLoading: false, error: '登录失败，请稍后重试' });
      return false;
    } catch (err: unknown) {
      if (import.meta.env.DEV) {
        console.error('登录失败:', err);
      }
      set({ isLoading: false, error: '网络异常，请检查网络后重试' });
      return false;
    }
  },

  logout: async () => {
    // 登出即清理结果页方案快照，避免同一浏览器换账号后读到上一账号的方案
    clearPersistedPlan();
    try {
      if (isSupabaseConfigured && supabase) {
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.user) {
          try {
            await supabase.from('usage_logs').insert({
              user_id: session.user.id,
              email: session.user.email,
              action: 'logout',
              details: { source: 'web' },
              user_agent: navigator.userAgent,
            });
          } catch {
            // 登出日志写入失败不影响登出主流程
          }
        }
        await supabase.auth.signOut();
      }
      set({ isAuthenticated: false, user: null, error: null });
      return true;
    } catch (err: unknown) {
      if (import.meta.env.DEV) {
        console.error('退出失败:', err);
      }
      set({ error: err instanceof Error ? err.message : '退出失败' });
      return false;
    }
  },

  checkAuth: async () => {
    set({ isLoading: true });

    try {
      if (isSupabaseConfigured && supabase) {
        const { data: { session } } = await supabase.auth.getSession();

        if (session?.user) {
          const profileNickname = await fetchNicknameFromProfile(session.user.id);
          const user: User = {
            id: session.user.id,
            email: session.user.email || '',
            nickname: profileNickname || (session.user.user_metadata?.nickname as string) || (session.user.email || '').split('@')[0],
            registeredAt: session.user.created_at || new Date().toISOString(),
          };
          set({ isAuthenticated: true, user, isLoading: false });
        } else {
          set({ isAuthenticated: false, user: null, isLoading: false });
        }
      } else {
        set({ isAuthenticated: false, user: null, isLoading: false });
      }
    } catch {
      set({ isAuthenticated: false, user: null, isLoading: false });
    }
  },

  setError: (error) => set({ error }),
  setSuccessMessage: (message) => set({ successMessage: message }),
  };
});

