import { supabase } from '../lib/supabase';
import { fetchAllPages } from '../lib/paginatedQuery';
import { cacheService } from './cacheService';
import { buildSafeLikePattern, sanitizeSearchInput } from '../utils/inputSanitizer';
import { normalizeSchoolName } from '../lib/schoolName';

export interface MajorScore {
  id: string;
  school_name: string;
  year: number;
  major_name: string;
  major_group: string | null;
  min_score: number | null;
  min_rank: number | null;
  person_count: number | null;
  batch: string | null;
  major_description: string | null;
  subject_requirement: string | null;
  province: string | null;
  school_code: string | null;
  level: string | null;
  nature: string | null;
  avg_score: number | null;
  batch_line: number | null;
  batch_line_diff: number | null;
  source: string | null;
  created_at: string;
  updated_at: string;
  admission_probability?: number;
  tier?: '冲' | '稳' | '保';
}

/**
 * ilike 只能做子串匹配，查「北京大学」会把「北京大学医学部」一起查出来，
 * 生成方案时这些他校（他校区）的专业会被挂到当前院校下。
 * 这里在拿到结果后再按归一化院校名做一次精确筛选。
 * 若没有精确同名记录，则原样返回（库里只存了别名/校区名的院校不能被改成「无数据」）。
 */
function pickSameSchoolRows(rows: MajorScore[], schoolName: string): MajorScore[] {
  const target = normalizeSchoolName(schoolName);
  if (!target) return rows;

  const exact = rows.filter(row => normalizeSchoolName(row.school_name || '') === target);
  return exact.length > 0 ? exact : rows;
}

/**
 * 严格同名查询结果。
 * - rows：归一化后与查询校名**完全一致**的记录；没有同名记录时返回空数组，
 *   不像 pickSameSchoolRows 那样退化为「原样返回全部 ilike 命中」。
 * - distinctSchoolNames：本次 ilike 命中的不同院校名（归一化去重），
 *   供调用方判断母体校名是否歧义（如「中国地质大学」同时命中北京/武汉两校）。
 */
export interface StrictSameSchoolResult {
  rows: MajorScore[];
  distinctSchoolNames: string[];
}

export interface SchoolMajorStats {
  school_name: string;
  total_majors: number;
  years: number[];
  min_score: number;
  max_score: number;
  avg_score: number;
}

export interface MajorRecommendationResult {
  school_name: string;
  major_name: string;
  major_group: string | null;
  year: number;
  min_score: number;
  min_rank: number | null;
  person_count: number | null;
  batch: string | null;
  subject_requirement: string | null;
  major_description: string | null;
  admission_probability: number;
  tier: '冲' | '稳' | '保';
}

export const majorScoreService = {
  async getBySchool(schoolName: string): Promise<MajorScore[]> {
    return cacheService.get('getBySchool', async () => {
      if (!supabase) return [];
      
      const { data, error } = await supabase
        .from('major_scores')
        .select('*')
        .ilike('school_name', buildSafeLikePattern(schoolName))
        .order('year', { ascending: false })
        .order('min_score', { ascending: false })
        .limit(1000);

      if (error) {
        if (import.meta.env.DEV) console.error('获取学校专业分数线失败:', error);
        return [];
      }

      return data || [];
    }, sanitizeSearchInput(schoolName));
  },

  async getBySchoolAndProvince(schoolName: string, province: string): Promise<MajorScore[]> {
    return cacheService.get('getBySchoolAndProvince', async () => {
      if (!supabase) return [];
      
      const { data, error } = await supabase
        .from('major_scores')
        .select('*')
        .ilike('school_name', buildSafeLikePattern(schoolName))
        .eq('province', province)
        .order('year', { ascending: false })
        .order('min_score', { ascending: false })
        .limit(1000);

      if (error) {
        if (import.meta.env.DEV) console.error(`获取${province}学校专业分数线失败:`, error);
        return [];
      }

      return pickSameSchoolRows(data || [], schoolName);
    }, sanitizeSearchInput(schoolName), province);
  },

  /**
   * 严格同名查询（校区回退专用）：ilike 命中后只保留归一化后与校名完全一致的记录，
   * 没有同名记录时返回空数组。与 getBySchoolAndProvince 的宽松收敛
   * （pickSameSchoolRows：无同名时原样返回全部 ilike 命中）不同，避免回退到母体校名后
   * 把「中国地质大学(北京)」「中国地质大学(武汉)」这类异地校区的专业混在一起。
   * 同时返回本次命中的不同院校名，供调用方做母体歧义判断。
   */
  async getStrictSameSchoolMajors(schoolName: string, province: string): Promise<StrictSameSchoolResult> {
    const result = await cacheService.get<StrictSameSchoolResult>(
      'getStrictSameSchoolMajors',
      async () => {
        if (!supabase) return { rows: [], distinctSchoolNames: [] };

        const { data, error } = await supabase
          .from('major_scores')
          .select('*')
          .ilike('school_name', buildSafeLikePattern(schoolName))
          .eq('province', province)
          .order('year', { ascending: false })
          .order('min_score', { ascending: false })
          .limit(1000);

        if (error) {
          if (import.meta.env.DEV) console.error(`获取${province}学校专业分数线失败:`, error);
          return { rows: [], distinctSchoolNames: [] };
        }

        const allRows = data || [];
        const target = normalizeSchoolName(schoolName);
        const distinctSchoolNames = Array.from(
          new Set(allRows.map(row => normalizeSchoolName(row.school_name || '')).filter(Boolean))
        );
        const rows = target
          ? allRows.filter(row => normalizeSchoolName(row.school_name || '') === target)
          : [];

        return { rows, distinctSchoolNames };
      },
      sanitizeSearchInput(schoolName),
      province
    );

    // 空结果不写缓存：与数组查询保持一致，数据刚导入后重试能拿到新数据
    if (result.rows.length === 0) {
      cacheService.invalidate('getStrictSameSchoolMajors', sanitizeSearchInput(schoolName), province);
    }

    return result;
  },

  async getByProvince(province: string): Promise<MajorScore[]> {
    return cacheService.get('getByProvince', async () => {
      if (!supabase) return [];
      
      const { rows, error } = await fetchAllPages<MajorScore>({
        pageSize: 500,
        fetchPage: async (from, to) => {
          const { data, error } = await supabase
            .from('major_scores')
            .select('*')
            .eq('province', province)
            .order('id')
            .range(from, to);
          
          return { data, error };
        },
        onPage: (page, pageRows, total) => {
          if (import.meta.env.DEV) console.log(`[DEBUG][majorScoreService] 获取${province}数据 - 页面${page + 1}: ${pageRows.length}条, 累计${total}条`);
        },
      });
      
      if (error) {
        if (import.meta.env.DEV) console.error(`获取${province}专业分数线失败:`, error);
      }
      
      if (import.meta.env.DEV) console.log(`[DEBUG][majorScoreService] 获取${province}数据完成，总记录数: ${rows.length}`);
      
      return rows;
    }, province);
  },

  async getBySchoolAndYear(schoolName: string, year: number): Promise<MajorScore[]> {
    return cacheService.get('getBySchoolAndYear', async () => {
      if (!supabase) return [];
      
      const { data, error } = await supabase
        .from('major_scores')
        .select('*')
        .ilike('school_name', buildSafeLikePattern(schoolName))
        .eq('year', year)
        .order('min_score', { ascending: false })
        .limit(500);

      if (error) {
        if (import.meta.env.DEV) console.error('获取学校年度专业分数线失败:', error);
        return [];
      }

      return data || [];
    }, sanitizeSearchInput(schoolName), year);
  },

  async getByScoreRange(minScore: number, maxScore: number): Promise<MajorScore[]> {
    return cacheService.get('getByScoreRange', async () => {
      if (!supabase) return [];
      
      const { rows, error } = await fetchAllPages<MajorScore>({
        pageSize: 1000,
        fetchPage: async (from, to) => {
          const { data, error } = await supabase
            .from('major_scores')
            .select('*')
            .gte('min_score', minScore)
            .lte('min_score', maxScore)
            .order('min_score', { ascending: false })
            .range(from, to);
          
          return { data, error };
        },
      });
      
      if (error) {
        if (import.meta.env.DEV) console.error('获取分数段专业分数线失败:', error);
      }
      
      return rows;
    }, minScore, maxScore);
  },

  async getByScoreRangeAndYear(minScore: number, maxScore: number, year: number): Promise<MajorScore[]> {
    return cacheService.get('getByScoreRangeAndYear', async () => {
      if (!supabase) return [];
      
      const { rows, error } = await fetchAllPages<MajorScore>({
        pageSize: 1000,
        fetchPage: async (from, to) => {
          const { data, error } = await supabase
            .from('major_scores')
            .select('*')
            .gte('min_score', minScore)
            .lte('min_score', maxScore)
            .eq('year', year)
            .order('min_score', { ascending: false })
            .range(from, to);
          
          return { data, error };
        },
      });
      
      if (error) {
        if (import.meta.env.DEV) console.error('获取分数段专业分数线失败:', error);
      }
      
      return rows;
    }, minScore, maxScore, year);
  },

  async searchMajors(keyword: string): Promise<MajorScore[]> {
    return cacheService.get('searchMajors', async () => {
      if (!supabase) return [];
      
      const { data, error } = await supabase
        .from('major_scores')
        .select('*')
        .ilike('major_name', buildSafeLikePattern(keyword))
        .order('min_score', { ascending: false })
        .limit(100);

      if (error) {
        if (import.meta.env.DEV) console.error('搜索专业失败:', error);
        return [];
      }

      return data || [];
    }, sanitizeSearchInput(keyword));
  },

  async searchMajorsByProvince(keyword: string, province: string): Promise<MajorScore[]> {
    return cacheService.get('searchMajorsByProvince', async () => {
      if (!supabase) return [];
      
      const { data, error } = await supabase
        .from('major_scores')
        .select('*')
        .ilike('major_name', buildSafeLikePattern(keyword))
        .eq('province', province)
        .order('min_score', { ascending: false })
        .limit(200);

      if (error) {
        if (import.meta.env.DEV) console.error(`搜索${province}专业失败:`, error);
        return [];
      }

      return data || [];
    }, sanitizeSearchInput(keyword), province);
  },

  async getSchoolStats(schoolName?: string): Promise<SchoolMajorStats[]> {
    return cacheService.get('getSchoolStats', async () => {
      if (!supabase) return [];
      
      let query = supabase
        .from('major_scores')
        .select('school_name, year, min_score')
        .order('school_name', { ascending: true });
      
      if (schoolName) {
        query = query.ilike('school_name', buildSafeLikePattern(schoolName));
      }
      
      const { data, error } = await query;
      
      if (error) {
        if (import.meta.env.DEV) console.error('获取学校统计失败:', error);
        return [];
      }
      
      if (!data || data.length === 0) return [];
      
      const statsMap = new Map<string, SchoolMajorStats>();
      
      for (const item of data) {
        const name = item.school_name;
        const year = item.year;
        const score = item.min_score;
        
        if (!statsMap.has(name)) {
          statsMap.set(name, {
            school_name: name,
            total_majors: 0,
            years: [],
            min_score: score || 999,
            max_score: score || 0,
            avg_score: 0,
          });
        }
        
        const stats = statsMap.get(name)!;
        stats.total_majors++;
        if (!stats.years.includes(year)) {
          stats.years.push(year);
        }
        if (score && score < stats.min_score) stats.min_score = score;
        if (score && score > stats.max_score) stats.max_score = score;
      }
      
      return Array.from(statsMap.values()).map(stats => ({
        ...stats,
        avg_score: Math.round((stats.min_score + stats.max_score) / 2),
      }));
    }, schoolName);
  },

  async getAllSchools(): Promise<string[]> {
    return cacheService.get('getAllSchools', async () => {
      if (!supabase) return [];
      
      const { data, error } = await supabase
        .from('major_scores')
        .select('school_name');
      
      if (error) {
        if (import.meta.env.DEV) console.error('获取所有学校失败:', error);
        return [];
      }
      
      const schools = [...new Set((data || []).map(item => item.school_name))];
      return schools.sort();
    });
  },

  async getMajorsBySchool(schoolName: string): Promise<string[]> {
    return cacheService.get('getMajorsBySchool', async () => {
      if (!supabase) return [];
      
      const { data, error } = await supabase
        .from('major_scores')
        .select('major_name')
        .ilike('school_name', buildSafeLikePattern(schoolName));

      if (error) {
        if (import.meta.env.DEV) console.error('获取学校专业列表失败:', error);
        return [];
      }

      const majors = [...new Set((data || []).map(item => item.major_name))];
      return majors.sort();
    }, sanitizeSearchInput(schoolName));
  },
  
  clearCache(): void {
    cacheService.clearByPrefix('getBySchool');
    cacheService.clearByPrefix('getBySchoolAndProvince');
    cacheService.clearByPrefix('getStrictSameSchoolMajors');
    cacheService.clearByPrefix('getBySchoolAndYear');
    cacheService.clearByPrefix('getByScoreRange');
    cacheService.clearByPrefix('getByScoreRangeAndYear');
    cacheService.clearByPrefix('getByProvince');
    cacheService.clearByPrefix('searchMajors');
    cacheService.clearByPrefix('searchMajorsByProvince');
    cacheService.clearByPrefix('getSchoolStats');
    cacheService.clearByPrefix('getAllSchools');
    cacheService.clearByPrefix('getMajorsBySchool');
  },
};