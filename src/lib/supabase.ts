import { createClient } from '@supabase/supabase-js';

// Supabase 配置
// 获取方式：登录 supabase.com → 创建项目 → Settings → API
// anon key 是为客户端设计的公开密钥，可以安全地包含在前端代码中
// 安全说明：anon key 是公开密钥，安全性依赖于 Supabase 的 RLS（Row Level Security）策略
// 注意：不提供硬编码 fallback 密钥；未配置环境变量时视为未启用后端，
//       页面自动回退到本地数据模式，避免密钥漂移与意外泄露
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || '';
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || '';

// 检查是否配置了 Supabase
export const isSupabaseConfigured = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

// 创建 Supabase 客户端
export const supabase = isSupabaseConfigured
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    })
  : null;

// 数据库表名
export const TABLES = {
  USERS: 'profiles',
  VOLUNTEER_PLANS: 'volunteer_plans',
  // 投档线读取切到带 uid 的视图；视图暴露 id 与原业务列，查询形态保持不变。
  ADMISSION_SCORES: 'v_admission_scores_with_uid',
  SUBJECT_REQUIREMENTS: 'subject_requirements',
} as const;