import type { SchoolScore } from './schoolMeta';

// 静态投档线明细（src/data/schoolData.ts，约 1MB）按需加载：
// 该文件只在“云端数据为空、需要本地兜底”或分析页等场景使用，
// 不应进入首屏主包。这里做一次性缓存 + 并发去重，避免重复下载/解析。
let cachedData: SchoolScore[] | null = null;
let pending: Promise<SchoolScore[]> | null = null;

export function getCachedStaticSchoolData(): SchoolScore[] | null {
  return cachedData;
}

export function loadStaticSchoolData(): Promise<SchoolScore[]> {
  if (cachedData) {
    return Promise.resolve(cachedData);
  }

  if (!pending) {
    pending = import('./schoolData')
      .then(module => {
        cachedData = module.SCHOOL_DATA;
        return module.SCHOOL_DATA;
      })
      .finally(() => {
        pending = null;
      });
  }

  return pending;
}
