-- ========================================
-- 夸克高考专业分数线数据表 SQL
-- 在 Supabase Dashboard → SQL Editor 中执行
-- ========================================

-- 1. 创建 major_scores 表（如果已存在则跳过）
CREATE TABLE IF NOT EXISTS major_scores (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_name TEXT NOT NULL,
  school_code TEXT,
  province TEXT DEFAULT '海南',
  level TEXT,
  major_name TEXT NOT NULL,
  major_group TEXT,
  subject_requirement TEXT,
  year INTEGER NOT NULL,
  min_score INTEGER,
  min_rank INTEGER,
  avg_score INTEGER,
  batch TEXT,
  batch_line INTEGER,
  batch_line_diff INTEGER,
  person_count INTEGER,
  source TEXT DEFAULT '夸克高考',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. 创建索引（提升查询速度）
CREATE INDEX IF NOT EXISTS idx_major_scores_school_name ON major_scores(school_name);
CREATE INDEX IF NOT EXISTS idx_major_scores_year ON major_scores(year);
CREATE INDEX IF NOT EXISTS idx_major_scores_province ON major_scores(province);
CREATE INDEX IF NOT EXISTS idx_major_scores_major_name ON major_scores(major_name);

-- 3. RLS（行级安全）
-- 本文件只负责建表与索引，不再声明 RLS。
-- RLS 统一由唯一真源启用与配置：
--     supabase/migrations/20261215000000_rls_single_source.sql
-- 该表为公开参考数据：仅开放 SELECT，写入只允许 service_role。

-- 8. 创建更新触发器
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS update_major_scores_updated_at ON major_scores;
CREATE TRIGGER update_major_scores_updated_at
  BEFORE UPDATE ON major_scores
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

-- 9. 清空表（可选，用于重新导入）
-- TRUNCATE TABLE major_scores;

-- 10. 验证表结构
SELECT column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_name = 'major_scores'
ORDER BY ordinal_position;

-- ========================================
-- 一分一段表（score_distribution）
-- ========================================

CREATE TABLE IF NOT EXISTS score_distribution (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  year INTEGER NOT NULL,
  score INTEGER NOT NULL,
  cumulative_count INTEGER NOT NULL,
  rank INTEGER NOT NULL,
  category TEXT DEFAULT '全体',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_score_distribution_year ON score_distribution(year);
CREATE INDEX IF NOT EXISTS idx_score_distribution_score ON score_distribution(score);
CREATE INDEX IF NOT EXISTS idx_score_distribution_rank ON score_distribution(rank);
CREATE INDEX IF NOT EXISTS idx_score_distribution_category ON score_distribution(category);

-- RLS 统一由 supabase/migrations/20261215000000_rls_single_source.sql 配置：
-- 本表仅开放 SELECT，写入只允许 service_role。

-- ========================================
-- 院校基础信息表（school_info）
-- ========================================

CREATE TABLE IF NOT EXISTS school_info (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_name TEXT NOT NULL,
  school_code TEXT,
  province TEXT,
  level TEXT,
  nature TEXT,
  type TEXT,
  founded_year INTEGER,
  campus_count INTEGER,
  description TEXT,
  website TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_school_info_name ON school_info(school_name);
CREATE INDEX IF NOT EXISTS idx_school_info_code ON school_info(school_code);
CREATE INDEX IF NOT EXISTS idx_school_info_province ON school_info(province);
CREATE INDEX IF NOT EXISTS idx_school_info_level ON school_info(level);
CREATE INDEX IF NOT EXISTS idx_school_info_nature ON school_info(nature);

-- RLS 统一由 supabase/migrations/20261215000000_rls_single_source.sql 配置：
-- 本表仅开放 SELECT，写入只允许 service_role。

DROP TRIGGER IF EXISTS update_school_info_updated_at ON school_info;
CREATE TRIGGER update_school_info_updated_at
  BEFORE UPDATE ON school_info
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();
