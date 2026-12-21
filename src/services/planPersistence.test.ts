import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  PLAN_SCHEMA_VERSION,
  PLAN_STORAGE_KEY,
  PLAN_TTL_MS,
  clearPersistedPlan,
  extractPlanInput,
  getPlanRestoreMessage,
  isInMemoryPlanOwnedBy,
  readPlan,
  savePlan,
  type PlanInputSnapshot,
} from './planPersistence';
import type { VolunteerResult } from '../utils/volunteerUtils';

const OWNER = 'user-a';
const BASE_TIME = new Date('2026-12-16T10:00:00.000Z').getTime();

function makeInput(overrides: Partial<PlanInputSnapshot> = {}): PlanInputSnapshot {
  return {
    baseScore: 620,
    scoreRange: 15,
    subject: 54,
    selectedSubjects: ['物理', '化学'],
    totalVolunteers: 30,
    strategy: '稳妥',
    currentRegion: '海南',
    selectedLevels: ['985', '211'],
    selectedProvinces: ['海南'],
    selectedMajorCategories: ['cs'],
    selectedNatures: ['公办'],
    selectedMajors: ['计算机科学与技术'],
    excludedMajors: ['土木工程'],
    ...overrides,
  };
}

function makeResult(index: number): VolunteerResult {
  return {
    index,
    tier: '稳',
    code: `00${index}`,
    name: `专业组${index}`,
    schoolName: `测试大学${index}`,
    campusName: `测试大学${index}`,
    batchType: '本科普通批',
    subjectRequirement: '54',
    dataYears: [2026, 2025, 2024, 2023],
    planIssues: [],
    missingYears: [],
    missingYearReasons: {},
    sourceKind: 'official',
    matchStatus: 'exact',
    refYear: 2026,
    website: null,
    subject: 54,
    subjectText: '物理',
    province: '海南',
    level: '普通本科',
    nature: '公办',
    score2026: 600,
    score2025: 595,
    score2024: 590,
    score2023: 585,
    refScore: 600,
    majorSuggestion: '计算机科学与技术',
    majorRecommendations: [],
    reason: '测试数据',
    admissionProbability: 60,
    scoreTrend: 'stable',
    trendValue: 0,
    volatility: 1,
    matchedMajors: [],
    rankDiff: 0,
    rankPercentage: 1,
    candidateRank: 1000,
    schoolRank: 1100,
    batchLine: 500,
    scoreAboveBatch: 100,
    warnings: [],
    riskLevel: 'low',
    riskFactors: [],
    majorSpread: null,
    admissionGap: 0,
  };
}

function rawStored(): Record<string, unknown> {
  return JSON.parse(sessionStorage.getItem(PLAN_STORAGE_KEY) || 'null');
}

beforeEach(() => {
  sessionStorage.clear();
  clearPersistedPlan();
});

describe('planPersistence 保存与恢复', () => {
  it('保存后可读取同一份方案，结果条数一致', () => {
    const results = [makeResult(1), makeResult(2), makeResult(3)];

    savePlan({ input: makeInput(), results, ownerId: OWNER, now: BASE_TIME });
    const outcome = readPlan(OWNER, BASE_TIME + 1000);

    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;
    expect(outcome.plan.schemaVersion).toBe(PLAN_SCHEMA_VERSION);
    expect(outcome.plan.planId).toBeTruthy();
    expect(outcome.plan.ownerId).toBe(OWNER);
    expect(outcome.plan.generatedAt).toBe(new Date(BASE_TIME).toISOString());
    expect(outcome.plan.expiresAt).toBe(BASE_TIME + PLAN_TTL_MS);
    expect(outcome.plan.results).toHaveLength(3);
    expect(outcome.plan.results.map((r) => r.schoolName)).toEqual([
      '测试大学1',
      '测试大学2',
      '测试大学3',
    ]);
    expect(outcome.plan.input).toEqual(makeInput());
  });

  it('只写入白名单字段，不写入 schoolData 等大对象', () => {
    const inputWithExtra = {
      ...makeInput(),
      schoolData: [{ name: '大对象' }],
      results: [makeResult(1)],
    } as unknown as PlanInputSnapshot;

    savePlan({ input: inputWithExtra, results: [makeResult(1)], ownerId: OWNER, now: BASE_TIME });

    const stored = rawStored();
    expect(stored).not.toHaveProperty('schoolData');
    expect(stored.input).not.toHaveProperty('schoolData');
    expect(stored.input).not.toHaveProperty('results');
    expect(Object.keys(stored.input as Record<string, unknown>).sort()).toEqual(
      [
        'baseScore',
        'currentRegion',
        'excludedMajors',
        'scoreRange',
        'selectedLevels',
        'selectedMajorCategories',
        'selectedMajors',
        'selectedNatures',
        'selectedProvinces',
        'selectedSubjects',
        'strategy',
        'subject',
        'totalVolunteers',
      ].sort()
    );
  });

  it('超过 7 天有效期后判定过期并删除快照', () => {
    savePlan({ input: makeInput(), results: [makeResult(1)], ownerId: OWNER, now: BASE_TIME });

    expect(readPlan(OWNER, BASE_TIME + PLAN_TTL_MS - 1).status).toBe('ok');

    const expired = readPlan(OWNER, BASE_TIME + PLAN_TTL_MS);
    expect(expired.status).toBe('expired');
    expect(sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();
  });

  it('schemaVersion 不匹配时丢弃快照', () => {
    const plan = savePlan({ input: makeInput(), results: [makeResult(1)], ownerId: OWNER, now: BASE_TIME });
    expect(plan).not.toBeNull();
    sessionStorage.setItem(
      PLAN_STORAGE_KEY,
      JSON.stringify({ ...plan, schemaVersion: PLAN_SCHEMA_VERSION + 1 })
    );

    expect(readPlan(OWNER, BASE_TIME + 1000).status).toBe('version_mismatch');
    expect(sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();
  });

  it('v1 旧快照（修复前保存）按 version_mismatch 丢弃，不允许恢复后导出', () => {
    const plan = savePlan({ input: makeInput(), results: [makeResult(1)], ownerId: OWNER, now: BASE_TIME });
    expect(plan).not.toBeNull();
    sessionStorage.setItem(PLAN_STORAGE_KEY, JSON.stringify({ ...plan, schemaVersion: 1 }));

    expect(readPlan(OWNER, BASE_TIME + 1000).status).toBe('version_mismatch');
    expect(sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();
  });

  it('v2 快照缺少新增字段（dataYears/missingYears/planIssues 等）判为 invalid', () => {
    const plan = savePlan({ input: makeInput(), results: [makeResult(1)], ownerId: OWNER, now: BASE_TIME })!;
    const legacyResult = { ...makeResult(1) } as Record<string, unknown>;
    delete legacyResult.dataYears;
    delete legacyResult.missingYears;
    delete legacyResult.missingYearReasons;
    delete legacyResult.planIssues;

    sessionStorage.setItem(
      PLAN_STORAGE_KEY,
      JSON.stringify({ ...plan, results: [legacyResult] })
    );

    expect(readPlan(OWNER, BASE_TIME + 1000).status).toBe('invalid');
    expect(sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();
  });

  it('快照缺失或损坏时安全回退', () => {
    expect(readPlan(OWNER, BASE_TIME).status).toBe('missing');

    sessionStorage.setItem(PLAN_STORAGE_KEY, '{not-json');
    expect(readPlan(OWNER, BASE_TIME).status).toBe('invalid');
    expect(sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();

    sessionStorage.setItem(PLAN_STORAGE_KEY, JSON.stringify({ schemaVersion: PLAN_SCHEMA_VERSION }));
    expect(readPlan(OWNER, BASE_TIME).status).toBe('invalid');
  });

  it('结果为空时不写入快照', () => {
    const saved = savePlan({ input: makeInput(), results: [], ownerId: OWNER, now: BASE_TIME });

    expect(saved).toBeNull();
    expect(sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();
  });

  it('归属用户不一致时判定 owner_mismatch 并删除快照', () => {
    savePlan({ input: makeInput(), results: [makeResult(1)], ownerId: OWNER, now: BASE_TIME });

    expect(readPlan('user-b', BASE_TIME + 1000).status).toBe('owner_mismatch');
    expect(sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();
  });

  it('clearPersistedPlan 同时清理存储与内存归属标记', () => {
    savePlan({ input: makeInput(), results: [makeResult(1)], ownerId: OWNER, now: BASE_TIME });
    expect(isInMemoryPlanOwnedBy(OWNER)).toBe(true);
    expect(isInMemoryPlanOwnedBy('user-b')).toBe(false);

    clearPersistedPlan();

    expect(sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();
    expect(isInMemoryPlanOwnedBy(OWNER)).toBe(false);
  });
});

describe('getPlanRestoreMessage', () => {
  it('每种失败原因都有明确提示', () => {
    const statuses = ['missing', 'expired', 'version_mismatch', 'invalid', 'owner_mismatch'] as const;
    const messages = statuses.map(getPlanRestoreMessage);

    messages.forEach((message) => expect(message.length).toBeGreaterThan(0));
    expect(new Set(messages).size).toBe(statuses.length);
  });
});

describe('extractPlanInput', () => {
  it('只保留白名单字段并复制数组', () => {
    const source = makeInput();
    const extracted = extractPlanInput(source);

    expect(extracted).toEqual(source);
    expect(extracted.selectedSubjects).not.toBe(source.selectedSubjects);
  });
});

describe('存储异常降级', () => {
  it('sessionStorage.removeItem 抛错时 clearPersistedPlan 不抛出', () => {
    const spy = vi.spyOn(window.Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('SecurityError: storage access denied');
    });

    try {
      expect(() => clearPersistedPlan()).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });

  it('getItem 抛错时 readPlan 降级为 missing，不抛出', () => {
    const spy = vi.spyOn(window.Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError: storage access denied');
    });

    try {
      expect(readPlan(OWNER)).toEqual({ status: 'missing' });
    } finally {
      spy.mockRestore();
    }
  });

  it('setItem 抛错时 savePlan 返回 null，不抛出', () => {
    const spy = vi.spyOn(window.Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });

    try {
      let saved: ReturnType<typeof savePlan> | undefined;
      expect(() => {
        saved = savePlan({ input: makeInput(), results: [makeResult(1)], ownerId: OWNER });
      }).not.toThrow();
      expect(saved).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('now 非法导致 toISOString 抛错时 savePlan 返回 null，不抛出', () => {
    let saved: ReturnType<typeof savePlan> | undefined;
    expect(() => {
      saved = savePlan({
        input: makeInput(),
        results: [makeResult(1)],
        ownerId: OWNER,
        now: Number.NaN,
      });
    }).not.toThrow();
    expect(saved).toBeNull();
    expect(sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();
  });
});
