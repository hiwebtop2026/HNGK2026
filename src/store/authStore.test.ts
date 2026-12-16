import { describe, it, expect, beforeEach, vi } from 'vitest';

// 未配置 Supabase 的环境：认证必须直接失败，不得回退到本地账号体系。
vi.mock('../lib/supabase', () => ({
  supabase: null,
  isSupabaseConfigured: false,
}));

import { useAuthStore, isPasswordStrong, isEmail } from './authStore';

const initialState = useAuthStore.getState();

beforeEach(() => {
  useAuthStore.setState(initialState, true);
  localStorage.clear();
});

describe('isPasswordStrong', () => {
  it('接受 8 位以上且同时包含字母和数字的密码', () => {
    expect(isPasswordStrong('Passw0rd')).toBe(true);
    expect(isPasswordStrong('a1234567')).toBe(true);
  });

  it('拒绝过短、纯字母或纯数字的密码', () => {
    expect(isPasswordStrong('Ab1')).toBe(false);
    expect(isPasswordStrong('abcdefgh')).toBe(false);
    expect(isPasswordStrong('12345678')).toBe(false);
    expect(isPasswordStrong('')).toBe(false);
  });
});

describe('isEmail', () => {
  it('识别合法与非法邮箱', () => {
    expect(isEmail('user@example.com')).toBe(true);
    expect(isEmail('user+tag@example.co')).toBe(true);
    expect(isEmail('user')).toBe(false);
    expect(isEmail('user@')).toBe(false);
    expect(isEmail('user @example.com')).toBe(false);
  });
});

describe('useAuthStore 在未配置 Supabase 时的行为', () => {
  it('注册参数非法时给出校验错误', async () => {
    const ok = await useAuthStore.getState().register('not-an-email', 'Passw0rd', '小明');

    expect(ok).toBe(false);
    expect(useAuthStore.getState().error).toBe('请输入正确的邮箱地址');
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it('密码不满足强度要求时拒绝注册', async () => {
    const ok = await useAuthStore.getState().register('user@example.com', '12345678', '小明');

    expect(ok).toBe(false);
    expect(useAuthStore.getState().error).toBe('密码至少8位，且必须包含字母和数字');
  });

  it('注册参数合法但后端未配置时直接报错，不产生本地登录态', async () => {
    const ok = await useAuthStore.getState().register('user@example.com', 'Passw0rd', '小明');

    expect(ok).toBe(false);
    expect(useAuthStore.getState().error).toBe('认证服务未配置，请联系管理员');
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().user).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it('登录在未配置 Supabase 时直接失败，不生成用户', async () => {
    const ok = await useAuthStore.getState().login('user@example.com', 'Passw0rd');

    expect(ok).toBe(false);
    expect(useAuthStore.getState().error).toBe('认证服务未配置，请联系管理员');
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().user).toBeNull();
  });

  it('登出后清空登录态', async () => {
    useAuthStore.setState({ isAuthenticated: true, user: { id: 'u1', email: 'a@b.com', nickname: '小明', registeredAt: '' } });

    const ok = await useAuthStore.getState().logout();

    expect(ok).toBe(true);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().user).toBeNull();
  });

  it('sessionStorage.removeItem 抛错时 logout 不中断，仍清空登录态', async () => {
    useAuthStore.setState({ isAuthenticated: true, user: { id: 'u1', email: 'a@b.com', nickname: '小明', registeredAt: '' } });
    const spy = vi.spyOn(window.Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('SecurityError: storage access denied');
    });

    try {
      await expect(useAuthStore.getState().logout()).resolves.toBe(true);
    } finally {
      spy.mockRestore();
    }

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().user).toBeNull();
  });

  it('checkAuth 在未配置后端时置为未登录', async () => {
    useAuthStore.setState({ isAuthenticated: true });

    await useAuthStore.getState().checkAuth();

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().isLoading).toBe(false);
  });
});
