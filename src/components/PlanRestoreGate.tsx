import { useEffect, useState, type ReactNode } from 'react';
import { Navigate } from 'react-router-dom';
import { useAppStore } from '../store/appStore';
import { useAuthStore } from '../store/authStore';
import { getProvinceConfig } from '../data/provinceConfigs';
import {
  isInMemoryPlanOwnedBy,
  readPlan,
  type PersistedPlan,
  type PlanRestoreFailure,
} from '../services/planPersistence';

/**
 * 把落盘快照回填到 appStore。
 * 除输入参数与结果外，还要同步 provinceConfig，避免恢复出的地区与配置不一致。
 */
function applyPlanToStore(plan: PersistedPlan): void {
  const { input } = plan;
  useAppStore.setState({
    baseScore: input.baseScore,
    scoreRange: input.scoreRange,
    subject: input.subject,
    selectedSubjects: input.selectedSubjects,
    totalVolunteers: input.totalVolunteers,
    strategy: input.strategy,
    currentRegion: input.currentRegion,
    provinceConfig: getProvinceConfig(input.currentRegion) || null,
    selectedLevels: input.selectedLevels,
    selectedProvinces: input.selectedProvinces,
    selectedMajorCategories: input.selectedMajorCategories,
    selectedNatures: input.selectedNatures,
    selectedMajors: input.selectedMajors,
    excludedMajors: input.excludedMajors,
    results: plan.results,
  });
  // 同步用户偏好，保证回首页后输入项仍是方案对应的那一套
  useAppStore.getState().savePreferences();
}

/**
 * 结果页方案恢复门：
 * - 刚生成方案（内存中归属当前用户）直接放行；
 * - 否则从 sessionStorage 恢复；
 * - 恢复失败（缺失/过期/版本不符/归属不符）直接回首页并带上提示原因，
 *   不渲染空方案，也不在结果页停留。
 */
export function PlanRestoreGate({ children }: { children: ReactNode }) {
  const hasResults = useAppStore((s) => s.results.length > 0);
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const [ready, setReady] = useState(() => hasResults && isInMemoryPlanOwnedBy(userId));
  const [failure, setFailure] = useState<PlanRestoreFailure | null>(null);

  useEffect(() => {
    if (ready) return;

    if (isInMemoryPlanOwnedBy(userId) && useAppStore.getState().results.length > 0) {
      setReady(true);
      return;
    }

    const outcome = readPlan(userId);
    if (outcome.status === 'ok') {
      applyPlanToStore(outcome.plan);
      setReady(true);
      return;
    }

    // 归属/版本不符时可能是上一账号残留：顺手清空内存结果，避免继续展示。
    if (useAppStore.getState().results.length > 0) {
      useAppStore.setState({ results: [] });
    }
    setFailure(outcome.status);
  }, [ready, userId]);

  if (failure) {
    return <Navigate to="/" replace state={{ planRestoreError: failure }} />;
  }

  if (!ready) {
    return (
      <div
        data-testid="plan-restoring"
        className="min-h-screen flex items-center justify-center bg-gray-50"
      >
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary-500" />
      </div>
    );
  }

  return <>{children}</>;
}
