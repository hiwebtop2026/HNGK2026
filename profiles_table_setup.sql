-- ========================================
-- 高考志愿助手 - 用户资料表 SQL
-- 在 Supabase Dashboard → SQL Editor 中执行以下语句
-- 用于支持昵称登录（nickname -> email 映射）
-- ========================================

-- 1. 创建 profiles 表
CREATE TABLE IF NOT EXISTS profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT UNIQUE NOT NULL,
  nickname TEXT UNIQUE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 2. 创建索引
CREATE INDEX IF NOT EXISTS idx_profiles_nickname ON profiles(nickname);
CREATE INDEX IF NOT EXISTS idx_profiles_email ON profiles(email);

-- 3. RLS（行级安全）
-- 本文件只负责建表、索引、昵称查询函数与注册触发器，不再声明 RLS。
-- RLS 统一由唯一真源启用与配置：
--     supabase/migrations/20261215000000_rls_single_source.sql
-- profiles 的策略：本人可 SELECT / UPDATE 自己的资料；
-- 注册建档由下面的 SECURITY DEFINER 触发器完成（可绕过 RLS）。

-- 7. 创建安全的昵称查询函数（用于昵称登录）
-- 使用 SECURITY DEFINER 允许匿名用户查询邮箱，但只能按昵称精确查询
CREATE OR REPLACE FUNCTION public.get_email_by_nickname(p_nickname TEXT)
RETURNS TEXT AS $$
BEGIN
  RETURN (
    SELECT email FROM public.profiles
    WHERE nickname = p_nickname
    LIMIT 1
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 8. 创建触发器函数：用户注册时自动创建 profile
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.profiles (id, email, nickname)
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(NEW.raw_user_meta_data->>'nickname', split_part(NEW.email, '@', 1))
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- 9. 绑定触发器到 auth.users
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- ========================================
-- 验证
-- ========================================
-- 查看 profiles 表结构
-- SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'profiles' ORDER BY ordinal_position;

-- 查看 RLS 策略
-- SELECT policyname, cmd, roles, qual, with_check FROM pg_policies WHERE tablename = 'profiles';

-- 测试昵称查询函数
-- SELECT public.get_email_by_nickname('testuser');
