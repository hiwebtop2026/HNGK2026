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
  /**
   * v7 稳定组 uid（由数据层映射表下发）。
   * 列不存在时为 undefined；只有 uid_status='anchored' 且唯一命中时才用于跨年身份，
   * 缺失时按严格键 + 1:1 候选匹配，不由 group_code 反推。
   */
  group_uid?: string | null;
  uid_status?: 'anchored' | 'annual_domain' | null;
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

  async getSchoolStats(schoolName?: string): Promise<SchoolScoreStats[]> {
    if (!supabase) return [];
    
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