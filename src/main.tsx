import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { bootstrapChunkRecovery } from './utils/chunkReload'
import './index.css'

// 发版窗口期：旧页面引用的 chunk 已被新产物替换时，每会话最多自动重载一次
// （内部顺序：装 preload 守卫 → 用 URL 的 __r 兜底补标记 → 清掉 __r）
bootstrapChunkRecovery()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
