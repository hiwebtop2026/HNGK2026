-- ============================================================
-- B1 昵称一致性审计（只读，可重复执行，不改任何数据）
-- 目的：合并前确认「跨来源无重复昵称」与「profiles / user_metadata 昵称一致」
-- 用法：SQL Editor 逐段执行（编辑器只显示最后一个结果集）。
--       全程只读，可在生产执行；不需要写权限。
-- ============================================================
-- 判定标准
--   A. cross_source_duplicates 必须为 0 行  → 否则迁移 ① 会让相关昵称 fail-closed 返回 NULL
--   B. profile_metadata_mismatch 必须为 0 行 → 否则同一用户两个来源给出不同昵称，
--      可能出现「用 A 昵称查不到、用 B 昵称能查到」或重复计数
--   C. metadata_missing 允许存在，但建议补成与 profiles 一致（见 fix 脚本）
-- ============================================================

-- ---------- A. 跨来源重复昵称（与迁移 ① 完全相同的去重口径：按用户去重后计数） ----------
with src as (
  select 'profiles'::text as source, p.id, lower(btrim(p.nickname)) as nick_key
    from public.profiles p
   where p.nickname is not null and btrim(p.nickname) <> ''
  union
  select 'metadata'::text as source, u.id, lower(btrim(u.raw_user_meta_data->>'nickname')) as nick_key
    from auth.users u
   where coalesce(btrim(u.raw_user_meta_data->>'nickname'), '') <> ''
)
select nick_key,
       count(*)                    as entries,        -- 来源条目数（1 用户 2 来源 = 2）
       count(distinct id)          as distinct_users, -- 去重后的用户数
       array_agg(distinct source)  as sources
  from src
 group by nick_key
having count(distinct id) > 1
 order by distinct_users desc, entries desc;

-- ---------- B. 同一账号两个来源昵称不一致（大小写/首尾空格不敏感比较） ----------
select p.id,
       p.nickname                              as profile_nickname,
       u.raw_user_meta_data->>'nickname'       as metadata_nickname,
       u.created_at                            as user_created_at
  from public.profiles p
  join auth.users u on u.id = p.id
 where coalesce(btrim(u.raw_user_meta_data->>'nickname'), '') <> ''
   and lower(btrim(p.nickname)) is distinct from lower(btrim(u.raw_user_meta_data->>'nickname'))
 order by u.created_at;

-- ---------- C. metadata 完全缺昵称（用 profiles 兜底即可） ----------
select p.id, p.nickname as profile_nickname, u.created_at
  from public.profiles p
  join auth.users u on u.id = p.id
 where coalesce(btrim(u.raw_user_meta_data->>'nickname'), '') = ''
   and p.nickname is not null and btrim(p.nickname) <> ''
 order by u.created_at;

-- ---------- D. 汇总（一条结果，便于留证/贴 PR） ----------
select jsonb_build_object(
  'checked_at', now(),
  'cross_source_duplicates', (
    select count(*) from (
      with src as (
        select p.id, lower(btrim(p.nickname)) as k from public.profiles p
         where p.nickname is not null and btrim(p.nickname) <> ''
        union
        select u.id, lower(btrim(u.raw_user_meta_data->>'nickname')) from auth.users u
         where coalesce(btrim(u.raw_user_meta_data->>'nickname'), '') <> ''
      )
      select k from src group by k having count(distinct id) > 1
    ) d
  ),
  'profile_metadata_mismatch', (
    select count(*) from public.profiles p join auth.users u on u.id = p.id
     where coalesce(btrim(u.raw_user_meta_data->>'nickname'), '') <> ''
       and lower(btrim(p.nickname)) is distinct from lower(btrim(u.raw_user_meta_data->>'nickname'))
  ),
  'metadata_missing', (
    select count(*) from public.profiles p join auth.users u on u.id = p.id
     where coalesce(btrim(u.raw_user_meta_data->>'nickname'), '') = ''
       and p.nickname is not null and btrim(p.nickname) <> ''
  ),
  'profiles_total', (select count(*) from public.profiles)
) as audit;
