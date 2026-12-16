/// <reference types="vite/client" />

// 与 src/lib/supabase.ts、src/store/authStore.ts 读取的构建变量保持一致，
// 避免 tsc -b 因 import.meta.env 未声明而报错。
interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL?: string;
  readonly VITE_SUPABASE_ANON_KEY?: string;
  /**
   * 昵称登录回滚开关 B：
   *   'edge'（默认）= 走 Edge Function nickname-login
   *   'legacy'      = 回滚到旧 get_email_by_nickname + signInWithPassword
   * 改动需重新构建并发布 gh-pages 才生效。
   */
  readonly VITE_NICKNAME_LOGIN_MODE?: 'edge' | 'legacy';
  /**
   * L2 影子双读开关（默认 off）：
   *   '1'  = 开启，只读对比 staging 视图 v_major_scores_norm，结果只进 console/sessionStorage
   *   未设置或其他值 = 关闭（必须不发新路径请求）
   */
  readonly VITE_SHADOW_GROUP_UID?: string;
}
