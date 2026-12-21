import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { PlanRestoreGate } from './PlanRestoreGate';
import { useAppStore } from '../store/appStore';
import { useAuthStore } from '../store/authStore';
import {
  PLAN_SCHEMA_VERSION,
  PLAN_STORAGE_KEY,
  clearPersistedPlan,
  savePlan,
  type PlanInputSnapshot,
} from '../services/planPersistence';
import type { VolunteerResult } from '../utils/volunteerUtils';

const initialAppState = useAppStore.getState();
const initialAuthState = useAuthStore.getState();

const OWNER = 'user-a';

function makeInput(): PlanInputSnapshot {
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
    selectedMajorCategories: [],
    selectedNatures: [],
    selectedMajors: [],
    excludedMajors: [],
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

function HomeProbe() {
  const location = useLocation();
  const state = location.state as { planRestoreError?: string } | null;
  return <div data-testid="home">{`首页:${state?.planRestoreError ?? 'none'}`}</div>;
}

function renderResultPage(initialEntries: string[] = ['/result']) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <Routes>
        <Route path="/" element={<HomeProbe />} />
        <Route
          path="/result"
          element={
            <PlanRestoreGate>
              <div data-testid="result-page">结果页</div>
            </PlanRestoreGate>
          }
        />
      </Routes>
    </MemoryRouter>
  );
}

function setUser(id: string) {
  useAuthStore.setState({
    isAuthenticated: true,
    user: { id, email: `${id}@example.com`, nickname: id, registeredAt: '' },
  });
}

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  clearPersistedPlan();
  useAppStore.setState(initialAppState, true);
  useAuthStore.setState(initialAuthState, true);
});

afterEach(() => {
  cleanup();
});

describe('PlanRestoreGate 结果页方案恢复', () => {
  it('刷新后从 sessionStorage 恢复方案，条数一致并回填输入', async () => {
    savePlan({
      input: makeInput(),
      results: [makeResult(1), makeResult(2), makeResult(3)],
      ownerId: OWNER,
    });
    setUser(OWNER);
    useAppStore.setState({ results: [], baseScore: null });

    renderResultPage();

    await waitFor(() => expect(screen.getByTestId('result-page')).not.toBeNull());

    expect(useAppStore.getState().results).toHaveLength(3);
    expect(useAppStore.getState().baseScore).toBe(620);
    expect(useAppStore.getState().currentRegion).toBe('海南');
    expect(screen.queryByTestId('home')).toBeNull();
  });

  it('清空缓存后回首页并提示，不展示空方案', async () => {
    setUser(OWNER);
    useAppStore.setState({ results: [] });

    renderResultPage();

    await waitFor(() => expect(screen.getByTestId('home')).not.toBeNull());
    expect(screen.getByTestId('home').textContent).toContain('missing');
    expect(screen.queryByTestId('result-page')).toBeNull();
    expect(screen.queryByTestId('plan-restoring')).toBeNull();
  });

  it('版本不匹配时丢弃快照并回首页', async () => {
    const plan = savePlan({ input: makeInput(), results: [makeResult(1)], ownerId: OWNER });
    expect(plan).not.toBeNull();
    sessionStorage.setItem(
      PLAN_STORAGE_KEY,
      JSON.stringify({ ...plan, schemaVersion: PLAN_SCHEMA_VERSION + 1 })
    );
    setUser(OWNER);

    renderResultPage();

    await waitFor(() => expect(screen.getByTestId('home')).not.toBeNull());
    expect(screen.getByTestId('home').textContent).toContain('version_mismatch');
    expect(sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();
    expect(screen.queryByTestId('result-page')).toBeNull();
  });

  it('换账号后不串数据：归属不符时回首页并清空内存结果', async () => {
    savePlan({ input: makeInput(), results: [makeResult(1)], ownerId: OWNER });
    setUser('user-b');
    useAppStore.setState({ results: [makeResult(9)] });

    renderResultPage();

    await waitFor(() => expect(screen.getByTestId('home')).not.toBeNull());
    expect(screen.getByTestId('home').textContent).toContain('owner_mismatch');
    expect(useAppStore.getState().results).toHaveLength(0);
    expect(sessionStorage.getItem(PLAN_STORAGE_KEY)).toBeNull();
  });

  it('刚生成方案（内存归属当前用户）时直接展示，不等待存储', () => {
    savePlan({ input: makeInput(), results: [makeResult(1), makeResult(2)], ownerId: OWNER });
    setUser(OWNER);
    useAppStore.setState({ results: [makeResult(1), makeResult(2)] });

    renderResultPage();

    expect(screen.getByTestId('result-page')).not.toBeNull();
    expect(screen.queryByTestId('plan-restoring')).toBeNull();
  });
});
