import type { VolunteerResult } from '../utils/volunteerUtils';

interface MajorDataScopeBadgeProps {
  /** 专业推荐数据口径：仅 school（回退到母体校名）时展示 */
  scope?: VolunteerResult['majorDataScope'];
  /** 回退命中的母体校名，用于「按 XX 校级数据」文案 */
  parentSchoolName?: string;
  isDark?: boolean;
}

/**
 * 专业推荐的「校级数据」标记。
 * major_scores 只有母体校名粒度，含校区校名（如「电子科技大学(沙河校区)」）查不到时
 * 会回退母体校名，这里明确告知用户：下面的专业来自全校口径，不区分校区。
 */
export function MajorDataScopeBadge({ scope, parentSchoolName, isDark = false }: MajorDataScopeBadgeProps) {
  if (scope !== 'school') return null;

  const text = parentSchoolName ? `按 ${parentSchoolName} 校级数据` : '校级数据';

  return (
    <span
      title="该校区无独立分专业录取数据，以下专业按母体校名（全校）数据展示"
      className={`text-xs px-1.5 py-0.5 rounded ${isDark ? 'bg-purple-500/20 text-purple-300' : 'bg-purple-100 text-purple-700'}`}
    >
      {text}
    </span>
  );
}
