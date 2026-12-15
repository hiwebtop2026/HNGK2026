import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  {
    ignores: [
      'dist',
      // backup/ 是 2026-07-03 的历史快照，仅用于对照旧实现，不参与构建与发布。
      // 为保持快照原始可回溯，不对其做格式化或代码修复，故排除在 lint 门禁之外。
      'backup/**',
      // 以下 4 个 .js 文件内部直接写了 TypeScript 语法（类型注解、泛型），
      // 按 JS 解析必定失败；它们都是一次性爬虫/生成器，保持原样存档即可。
      'scripts/generate_major_scores_sql.js',
      'scripts/playwright_scraper.js',
      'scripts/playwright_scraper_optimized.js',
      'scripts/scrape_major_scores_playwright.js',
    ],
  },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': [
        'warn',
        { allowConstantExport: true },
      ],
    },
  },
  {
    // scripts/ 下是数据采集、导入、诊断类的一次性脚本（Playwright/Selenium 爬虫、
    // SQL 生成器等），不属于产品代码，也不进入前端打包产物。它们长期积累了大量
    // 历史遗留问题：显式 any、未使用变量、CommonJS require，部分 .js 文件还直接
    // 写了 TypeScript 语法（esprima/espree 会报 Parsing error）。这些脚本多数已
    // 执行完毕，逐条改写风险大于收益，因此在这里单独放宽：
    //   - 换用 TS parser，保证语法层面仍能检查；
    //   - 关闭类型与未使用变量类规则。
    // 新增的产品级脚本请放进 src/ 并遵循上面的严格规则。
    files: ['scripts/**/*.{js,mjs,cjs,ts}'],
    languageOptions: {
      parser: tseslint.parser,
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.browser,
      },
    },
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
)
