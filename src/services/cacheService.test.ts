import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cacheService } from './cacheService';

beforeEach(() => {
  cacheService.clear();
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('cacheService', () => {
  it('相同参数只真正执行一次 fetcher', async () => {
    const fetcher = vi.fn(async () => ({ value: 1 }));

    const first = await cacheService.get('demo', fetcher, 'a', 1);
    const second = await cacheService.get('demo', fetcher, 'a', 1);

    expect(first).toEqual({ value: 1 });
    expect(second).toEqual({ value: 1 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('同一 key 的并发请求只执行一次 fetcher（并发去重）', async () => {
    let resolveFetch: (value: string) => void = () => {};
    const fetcher = vi.fn(() => new Promise<string>(resolve => { resolveFetch = resolve; }));

    const first = cacheService.get('demo', fetcher, 'concurrent');
    const second = cacheService.get('demo', fetcher, 'concurrent');
    resolveFetch('shared');

    await expect(Promise.all([first, second])).resolves.toEqual(['shared', 'shared']);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('参数不同视为不同缓存键', async () => {
    let call = 0;
    const fetcher = vi.fn(async () => ({ seq: (call += 1) }));

    const first = await cacheService.get('demo', fetcher, 'a');
    const second = await cacheService.get('demo', fetcher, 'b');

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(first).toEqual({ seq: 1 });
    expect(second).toEqual({ seq: 2 });
  });

  it('invalidate 后重新执行 fetcher', async () => {
    const fetcher = vi.fn(async () => 'v1');

    await cacheService.get('demo', fetcher, 'x');
    cacheService.invalidate('demo', 'x');
    await cacheService.get('demo', fetcher, 'x');

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('clearByPrefix 只清除对应前缀的缓存', async () => {
    const alpha = vi.fn(async () => 'alpha');
    const beta = vi.fn(async () => 'beta');

    await cacheService.get('alpha', alpha, 1);
    await cacheService.get('beta', beta, 1);
    cacheService.clearByPrefix('alpha');

    await cacheService.get('alpha', alpha, 1);
    await cacheService.get('beta', beta, 1);

    expect(alpha).toHaveBeenCalledTimes(2);
    expect(beta).toHaveBeenCalledTimes(1);
  });

  it('超过缓存有效期后重新执行 fetcher', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const fetcher = vi.fn(async () => 'value');

    await cacheService.get('demo', fetcher, 'ttl');
    expect(fetcher).toHaveBeenCalledTimes(1);

    // 缓存有效期 30 分钟，向前推进 31 分钟
    vi.setSystemTime(new Date('2026-01-01T00:31:00Z'));
    await cacheService.get('demo', fetcher, 'ttl');

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('fetcher 返回 null 时不缓存，下次调用会重新执行', async () => {
    const fetcher = vi.fn(async () => null);

    expect(await cacheService.get('demo', fetcher, 'nil')).toBeNull();
    expect(await cacheService.get('demo', fetcher, 'nil')).toBeNull();

    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('空数组结果不写入缓存，避免一次失败在 TTL 内持续返回空数据', async () => {
    const fetcher = vi.fn(async () => []);

    await cacheService.get('demo', fetcher, 'empty');
    await cacheService.get('demo', fetcher, 'empty');

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem('gaokao_cache:demo:["empty"]')).toBeNull();
  });

  it('持久化缓存未过期时命中，不重新执行 fetcher', async () => {
    localStorage.setItem(
      'gaokao_cache:demo:["persisted"]',
      JSON.stringify({ data: { from: 'localStorage' }, timestamp: Date.now() }),
    );
    const fetcher = vi.fn(async () => ({ from: 'network' }));

    const value = await cacheService.get('demo', fetcher, 'persisted');

    expect(value).toEqual({ from: 'localStorage' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('持久化缓存超过 TTL 后被视为过期并重新拉取', async () => {
    localStorage.setItem(
      'gaokao_cache:demo:["stale"]',
      JSON.stringify({ data: 'old', timestamp: Date.now() - 31 * 60 * 1000 }),
    );
    const fetcher = vi.fn(async () => 'fresh');

    const value = await cacheService.get('demo', fetcher, 'stale');

    expect(value).toBe('fresh');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('gaokao_cache:demo:["stale"]')).not.toBeNull();
  });

  it('缓存写入 localStorage，重新加载模块后仍可命中', async () => {
    const fetcher = vi.fn(async () => ({ persisted: true }));
    await cacheService.get('persist', fetcher, 'k');

    vi.resetModules();
    const { cacheService: reloaded } = await import('./cacheService');
    const fetcherAfterReload = vi.fn(async () => ({ persisted: false }));
    const value = await reloaded.get('persist', fetcherAfterReload, 'k');

    expect(value).toEqual({ persisted: true });
    expect(fetcherAfterReload).not.toHaveBeenCalled();
  });
});
