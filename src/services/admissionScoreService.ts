import { supabase, TABLES } from '../lib/supabase';
import { fetchAllPages } from '../lib/paginatedQuery';
import { buildSafeLikePattern } from '../utils/inputSanitizer';

export interface AdmissionScore {
  id: string;
  year: number;
  group_code: string;
  group_name: string;
  school_name: string;
  school_code: string;
  group_number: string;
  subject_requirement: string;
  score: number;
  plan_count?: number;
  admission_count?: number;
  batch_type: string;
  province: string;
  created_at: string;
  updated_at: string;
}

export interface SubjectRequirement {
  code: string;
  description: string;
  subjects: string;
  requirement_type: string;
}

export interface SchoolScoreStats {
  school_name: string;
  school_code: string;
  years_count: number;
  min_score: number;
  max_score: number;
  avg_score: number;
  score_2023?: number;
  score_2024?: number;
  score_2025?: number;
}

export interface GroupScoreChange {
  group_code: string;
  group_name: string;
  school_name: string;
  subject_requirement: string;
  score_2023?: number;
  score_2024?: number;
  score_2025?: number;
  change_23_24?: number;
  change_24_25?: number;
}

export const admissionScoreService = {
  async getByYear(year: number): Promise<AdmissionScore[]> {
    if (!supabase) return [];
    
    // 分页拉取，避免 limit(10000) 在数据量更大时截断
    const { rows, error } = await fetchAllPages<AdmissionScore>({
      pageSize: 500,
      fetchPage: async (from, to) => {
        const { data, error } = await supabase
          .from(TABLES.ADMISSION_SCORES)
          .select('*')
          .eq('year', year)
          .order('score', { ascending: false })
          .range(from, to);
        
        return { data, error };
      },
    });
    
    if (error) {
      if (import.meta.env.DEV) console.error('获取投档分数线失败:', error);
    }
    
    return rows;
  },

  async getByProvince(province: string): Promise<AdmissionScore[]> {
    if (!supabase) return [];
    
    const { rows, error } = await fetchAllPages<AdmissionScore>({
      pageSize: 500,
      fetchPage: async (from, to) => {
        const { data, error } = await supabase
          .from(TABLES.ADMISSION_SCORES)
          .select('*')
          .eq('province', province)
          .order('id')
          .range(from, to);
        
        return { data, error };
      },
      onPage: (page, pageRows, total) => {
        if (import.meta.env.DEV) console.log(`[DEBUG][admissionScoreService] 获取${province}数据 - 页面${page + 1}: ${pageRows.length}条, 累计${total}条`);
      },
    });
    
    if (error) {
      if (import.meta.env.DEV) console.error(`获取${province}投档分数线失败:`, error);
    }
    
    if (import.meta.env.DEV) console.log(`[DEBUG][admissionScoreService] 获取${province}投档分数线完成，总记录数: ${rows.length}`);
    
    return rows;
  },

  async getByProvinceAndYear(province: string, year: number): Promise<AdmissionScore[]> {
    if (!supabase) return [];
    
    const { rows, error } = await fetchAllPages<AdmissionScore>({
      pageSize: 500,
      fetchPage: async (from, to) => {
        const { data, error } = await supabase
          .from(TABLES.ADMISSION_SCORES)
          .select('*')
          .eq('province', province)
          .eq('year', year)
          .order('id')
          .range(from, to);
        
        return { data, error };
      },
    });
    
    if (error) {
      if (import.meta.env.DEV) console.error(`获取${province}${year}年投档分数线失败:`, error);
    }
    
    // 注意：原实现在 error 分支 break 后仍会打印这行"完成"日志，
    // 因此这里不能 early-return，否则会少一条日志（行为差异）。
    if (import.meta.env.DEV) console.log(`[DEBUG][admissionScoreService] 获取${province}${year}年投档分数线完成，总记录数: ${rows.length}`);
    
    return rows;
  },

  async getBySchool(schoolName: string): Promise<AdmissionScore[]> {
    if (!supabase) return [];
    
    const { data, error } = await supabase
      .from(TABLES.ADMISSION_SCORES)
      .select('*')
      .ilike('school_name', buildSafeLikePattern(schoolName))
      .order('year', { ascending: false })
      .order('score', { ascending: false });
    
    if (error) {
      if (import.meta.env.DEV) console.error('获取学校投档分数线失败:', error);
      return [];
    }
    
    return data || [];
  },

  async getByScoreRange(minScore: number, maxScore: number, year?: number): Promise<AdmissionScore[]> {
    if (!supabase) return [];
    
    // 分页拉取，避免 limit(10000) 在数据量更大时截断
    const { rows, error } = await fetchAllPages<AdmissionScore>({
      pageSize: 500,
      fetchPage: async (from, to) => {
        let query = supabase
          .from(TABLES.ADMISSION_SCORES)
          .select('*')
          .gte('score', minScore)
          .lte('score', maxScore)
          .range(from, to);
        
        if (year) {
          query = query.eq('year', year);
        }
        
        return await query.order('score', { ascending: false });
      },
    });
    
    if (error) {
      if (import.meta.env.DEV) console.error('获取分数段投档线失败:', error);
    }
    
    return rows;
  },

  async getSchoolStats(schoolName?: string): Promise<SchoolScoreStats[]> {    if (!supabase) return [];
    
    let query = supabase
      .from('admission_score_stats')
      .select('*');
    
    if (schoolName) {
      query = query.ilike('school_name', buildSafeLikePattern(schoolName));
    }

    const { data, error } = await query.order('avg_score', { ascending: false });

    if (error) {
      if (import.meta.env.DEV) console.error('获取学校统计失败:', error);
      return [];
    }
    
    return data || [];
  },

  /**
   * 按校名批量读取院校统计视图（admission_score_stats）。
   * 视图按 school_name + school_code 分组、每年一列，school_code 逐年会变，
   * 调用方必须按 school_name 逐年聚合，不能把 school_code 当跨年键。
   */
  async getSchoolStatsByNames(schoolNames: string[]): Promise<SchoolScoreStats[]> {
    const names = [...new Set(schoolNames.map(name => (name ?? '').trim()).filter(Boolean))];
    if (!supabase || names.length === 0) return [];

    const { data, error } = await supabase
      .from('admission_score_stats')
      .select('*')
      .in('school_name', names);

    if (error) {
      if (import.meta.env.DEV) console.error('批量获取学校统计失败:', error);
      return [];
    }

    return data || [];
  },

  /**
   * 读取指定学校在指定年份的全部组行（只取院校最低分口径需要的列）。
   * 用于从「院校最低分」中剔除中外合作/专项等特殊类型，避免把 640 这类
   * 中外合作分当成普通学校线。
   */
  async getSchoolYearlyScores(
    schoolNames: string[],
    years: number[]
  ): Promise<Array<{
    school_name: string;
    year: number;
    score: number;
    group_name: string | null;
    batch_type: string | null;
  }>> {
    const names = [...new Set(schoolNames.map(name => (name ?? '').trim()).filter(Boolean))];
    const targetYears = [...new Set(years.filter(year => Number.isFinite(year)))];
    if (!supabase || names.length === 0 || targetYears.length === 0) return [];

    const { rows, error } = await fetchAllPages<{
      school_name: string;
      year: number;
      score: number;
      group_name: string | null;
      batch_type: string | null;
    }>({
      pageSize: 500,
      fetchPage: async (from, to) =>
        await supabase!
          .from(TABLES.ADMISSION_SCORES)
          .select('school_name,year,score,group_name,batch_type')
          .in('school_name', names)
          .in('year', targetYears)
          .range(from, to)
          .order('year', { ascending: true }),
    });

    if (error) {
      if (import.meta.env.DEV) console.error('批量获取院校年度组行失败:', error);
      return [];
    }

    return rows;
  },

  async getGroupScoreChanges(schoolName?: string): Promise<GroupScoreChange[]> {
    if (!supabase) return [];
    
    let query = supabase
      .from('group_score_changes')
      .select('*');
    
    if (schoolName) {
      query = query.ilike('school_name', buildSafeLikePattern(schoolName));
    }

    const { data, error } = await query.order('school_name', { ascending: true });

    if (error) {
      if (import.meta.env.DEV) console.error('获取专业组分数变化失败:', error);
      return [];
    }
    
    return data || [];
  },

  async getSubjectRequirement(code: string): Promise<SubjectRequirement | null> {
    if (!supabase) return null;
    
    const { data, error } = await supabase
      .from(TABLES.SUBJECT_REQUIREMENTS)
      .select('*')
      .eq('code', code)
      .limit(1);
    
    if (error) {
      if (import.meta.env.DEV) console.error('获取科目要求失败:', error);
      return null;
    }
    
    return data?.[0] || null;
  },

  async getAllSubjectRequirements(): Promise<SubjectRequirement[]> {
    if (!supabase) return [];
    
    const { data, error } = await supabase
      .from(TABLES.SUBJECT_REQUIREMENTS)
      .select('*');
    
    if (error) {
      if (import.meta.env.DEV) console.error('获取所有科目要求失败:', error);
      return [];
    }
    
    return data || [];
  },

  async searchSchools(keyword: string, year?: number): Promise<AdmissionScore[]> {
    if (!supabase) return [];
    
    let query = supabase
      .from(TABLES.ADMISSION_SCORES)
      .select('*')
      .ilike('school_name', buildSafeLikePattern(keyword));
    
    if (year) {
      query = query.eq('year', year);
    }
    
    const { data, error } = await query.order('score', { ascending: false }).limit(50);
    
    if (error) {
      if (import.meta.env.DEV) console.error('搜索学校失败:', error);
      return [];
    }
    
    return data || [];
  },

  async getYearStats(year: number): Promise<{ min_score: number; max_score: number; avg_score: number; count: number } | null> {
    if (!supabase) return null;
    
    const { data, error } = await supabase
      .from(TABLES.ADMISSION_SCORES)
      .select('score')
      .eq('year', year);
    
    if (error) {
      if (import.meta.env.DEV) console.error('获取年份统计失败:', error);
      return null;
    }
    
    if (!data || data.length === 0) return null;
    
    const scores = data.map(d => d.score);
    return {
      min_score: Math.min(...scores),
      max_score: Math.max(...scores),
      avg_score: Math.round(scores.reduce((a, b) => a + b, 0) / scores.length),
      count: scores.length,
    };
  },
};