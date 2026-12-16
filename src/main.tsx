import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { installChunkReloadGuard } from './utils/chunkReload'
import './index.css'

// 发版窗口期：旧页面引用的 chunk 已被新产物替换时自动重载一次（10s 内只重载一次）
installChunkReloadGuard()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
