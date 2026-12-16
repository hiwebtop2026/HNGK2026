import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// B1：昵称登录改走 Edge Function nickname-login。
// 这里 mock 出 functions.invoke / auth.setSession / auth.getSession / rpc，
// 覆盖成功、401、429、服务端回滚开关、客户端回滚开关与参数校验六条路径。
const mocks = vi.hoisted(() => {
  const invoke = vi.fn();
  const setSession = vi.fn();
  const getSession = vi.fn();
  const signInWithPassword = vi.fn();
  const rpc = vi.fn();
  const insert = vi.fn().mockResolvedValue({ error: null });
  const single = vi.fn().mockResolvedValue({ data: { nickname: null }, error: null });

  const client = {
    functions: { invoke },
    auth: { setSession, getSession, signInWithPassword, signOut: vi.fn() },
    rpc,
    from: vi.fn((table: string) => {
      if (table === 'profiles') {
        return { select: () => ({ eq: () => ({ single }) }) };
      }
      return { insert };
    }),
  };

  return { client, invoke, setSession, getSession, signInWithPassword, rpc, insert, single };
});

vi.mock('../lib/supabase', () => ({
  supabase: mocks.client,
  isSupabaseConfigured: true,
}));

import { useAuthStore } from './authStore';

const REMEMBER_EMAIL_KEY = 'hngk_remember_email';
const initialState = useAuthStore.getState();

const SESSION_PAYLOAD = {
  success: true,
  data: {
    access_token: 'access-token',
    refresh_token: 'refresh-token',
    expires_in: 3600,
    token_type: 'bearer',
    user: { id: 'user-1', nickname: '服务端昵称' },
  },
};

function invokeError(payload: Record<string, unknown>) {
  return {
    data: null,
    error: Object.assign(new Error('edge function error'), {
      context: { json: async () => payload },
    }),
  };
}

beforeEach(() => {
  useAuthStore.setState(initialState, true);
  localStorage.clear();
  vi.clearAllMocks();

  mocks.setSession.mockResolvedValue({ data: { session: {} }, error: null });
  mocks.getSession.mockResolvedValue({
    data: {
      session: {
        user: { id: 'user-1', email: 'owner@example.com', created_at: '2026-01-01T00:00:00.000Z' },
      },
    },
    error: null,
  });
  mocks.insert.mockResolvedValue({ error: null });
  mocks.single.mockResolvedValue({ data: { nickname: null }, error: null });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('昵称登录（Edge Function 链路）', () => {
  it('成功后用 setSession 落地，昵称取服务端 canonical 值，并清理邮箱缓存', async () => {
    localStorage.setItem(REMEMBER_EMAIL_KEY, 'stale@example.com');
    mocks.invoke.mockResolvedValue({ data: SESSION_PAYLOAD, error: null });

    const ok = await useAuthStore.getState().login('小明', 'Passw0rd');

    expect(ok).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledWith('nickname-login', {
      body: { nickname: '小明', password: 'Passw0rd' },
    });
    // 契约 §1.11.2：只传 access_token / refresh_token
    expect(mocks.setSession).toHaveBeenCalledWith({
      access_token: 'access-token',
      refresh_token: 'refresh-token',
    });

    const state = useAuthStore.getState();
    expect(state.isAuthenticated).toBe(true);
    expect(state.user?.id).toBe('user-1');
    expect(state.user?.nickname).toBe('服务端昵称');
    // 邮箱只来自本地 session，不来自 Edge Function 响应体
    expect(state.user?.email).toBe('owner@example.com');
    expect(localStorage.getItem(REMEMBER_EMAIL_KEY)).toBeNull();
    // 不再调用旧 RPC
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('AUTH_FAILED：统一文案「昵称或密码错误」', async () => {
    mocks.invoke.mockResolvedValue(invokeError({ success: false, code: 'AUTH_FAILED', error: '昵称或密码错误' }));

    const ok = await useAuthStore.getState().login('小明', 'wrong');

    expect(ok).toBe(false);
    expect(useAuthStore.getState().error).toBe('昵称或密码错误');
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it('RATE_LIMITED：带 retry_after 时提示退避秒数', async () => {
    mocks.invoke.mockResolvedValue(
      invokeError({ success: false, code: 'RATE_LIMITED', error: '请求过于频繁，请稍后再试', retry_after: 120 }),
    );

    const ok = await useAuthStore.getState().login('小明', 'Passw0rd');

    expect(ok).toBe(false);
    expect(useAuthStore.getState().error).toBe('请求过于频繁，请稍后再试（120 秒后重试）');
  });

  it('UPSTREAM_ERROR：与契约统一为「登录服务暂不可用，请稍后再试」', async () => {
    mocks.invoke.mockResolvedValue(invokeError({ success: false, code: 'UPSTREAM_ERROR' }));

    const ok = await useAuthStore.getState().login('小明', 'Passw0rd');

    expect(ok).toBe(false);
    expect(useAuthStore.getState().error).toBe('登录服务暂不可用，请稍后再试');
  });

  it('NICKNAME_LOGIN_DISABLED：同一次点击内自动降级到旧 RPC 路径', async () => {    mocks.invoke.mockResolvedValue(
      invokeError({ success: false, code: 'NICKNAME_LOGIN_DISABLED', error: '昵称登录暂不可用，请使用邮箱登录' }),
    );
    mocks.rpc.mockResolvedValue({ data: 'legacy@example.com', error: null });
    mocks.signInWithPassword.mockResolvedValue({
      data: { user: { id: 'user-2', email: 'legacy@example.com', user_metadata: { nickname: '旧路径昵称' }, created_at: '2026-02-02T00:00:00.000Z' } },
      error: null,
    });

    const ok = await useAuthStore.getState().login('小明', 'Passw0rd');

    expect(ok).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.rpc).toHaveBeenCalledWith('get_email_by_nickname', { p_nickname: '小明' });
    expect(mocks.signInWithPassword).toHaveBeenCalledWith({ email: 'legacy@example.com', password: 'Passw0rd' });
    expect(useAuthStore.getState().user?.nickname).toBe('旧路径昵称');
  });

  it('客户端回滚开关 B：VITE_NICKNAME_LOGIN_MODE=legacy 时不请求 nickname-login', async () => {
    vi.stubEnv('VITE_NICKNAME_LOGIN_MODE', 'legacy');
    mocks.rpc.mockResolvedValue({ data: 'legacy@example.com', error: null });
    mocks.signInWithPassword.mockResolvedValue({
      data: { user: { id: 'user-3', email: 'legacy@example.com', user_metadata: {}, created_at: '2026-02-02T00:00:00.000Z' } },
      error: null,
    });

    const ok = await useAuthStore.getState().login('小明', 'Passw0rd');

    expect(ok).toBe(true);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
  });

  it('昵称长度非法时不发起任何请求', async () => {
    const ok = await useAuthStore.getState().login('小', 'Passw0rd');

    expect(ok).toBe(false);
    expect(useAuthStore.getState().error).toBe('昵称长度2-20个字符');
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('失败路径不得出现「该昵称未注册」提示（枚举预言机）', async () => {
    mocks.invoke.mockResolvedValue(invokeError({ success: false, code: 'AUTH_FAILED' }));

    await useAuthStore.getState().login('不存在的昵称', 'Passw0rd');

    expect(useAuthStore.getState().error).not.toContain('未注册');
  });
});

describe('邮箱登录分支保持原行为', () => {
  it('含 @ 的标识符仍走 signInWithPassword，不请求 Edge Function', async () => {
    mocks.signInWithPassword.mockResolvedValue({
      data: { user: { id: 'user-4', email: 'user@example.com', user_metadata: {}, created_at: '2026-03-03T00:00:00.000Z' } },
      error: null,
    });

    const ok = await useAuthStore.getState().login('user@example.com', 'Passw0rd');

    expect(ok).toBe(true);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.signInWithPassword).toHaveBeenCalledWith({ email: 'user@example.com', password: 'Passw0rd' });
  });
});

describe('公开 API 收敛', () => {
  it('store 不再暴露 findEmailByNickname / rememberEmail / setRememberEmail', () => {
    const state = useAuthStore.getState() as unknown as Record<string, unknown>;

    expect('findEmailByNickname' in state).toBe(false);
    expect('rememberEmail' in state).toBe(false);
    expect('setRememberEmail' in state).toBe(false);
  });
});
