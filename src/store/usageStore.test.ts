import { describe, it, expect, beforeEach, vi } from 'vitest';

// 未配置 Supabase：使用记录走 localStorage 本地模式。
vi.mock('../lib/supabase', () => ({
  supabase: null,
  isSupabaseConfigured: false,
}));

import { useUsageStore } from './usageStore';

const STORAGE_KEY = 'hngk_usage_logs_local';

beforeEach(() => {
  localStorage.clear();
  useUsageStore.setState({ isLogging: false });
});

describe('useUsageStore 本地模式', () => {
  it('记录行为日志并返回成功', async () => {
    const ok = await useUsageStore.getState().logAction('login', { source: 'web' });

    expect(ok).toBe(true);
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    expect(stored).toHaveLength(1);
    expect(stored[0].action).toBe('login');
    expect(stored[0].details).toEqual({ source: 'web' });
    expect(stored[0].created_at).toBeTruthy();
  });

  it('按 action 聚合出当前用户统计', async () => {
    await useUsageStore.getState().logAction('login');
    await useUsageStore.getState().logAction('generate_plan');
    await useUsageStore.getState().logAction('generate_plan');

    const stats = await useUsageStore.getState().getCurrentUserStats();

    expect(stats).toEqual({ login: 1, generate_plan: 2 });
  });

  it('logGeneratePlan 写入生成方案所需字段', async () => {
    const ok = await useUsageStore.getState().logGeneratePlan(620, 54, 30, 12, { province: '海南' });

    expect(ok).toBe(true);
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    expect(stored[0].action).toBe('generate_plan');
    expect(stored[0].details).toMatchObject({
      base_score: 620,
      subject: 54,
      total_volunteers: 30,
      results_count: 12,
      province: '海南',
    });
  });

  it('本地日志最多保留最近 100 条', async () => {
    for (let i = 0; i < 105; i += 1) {
      await useUsageStore.getState().logAction('view_result');
    }

    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    expect(stored).toHaveLength(100);
    const stats = await useUsageStore.getState().getCurrentUserStats();
    expect(stats?.view_result).toBe(100);
  });
});
