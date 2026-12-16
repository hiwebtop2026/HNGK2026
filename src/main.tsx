import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { clearReloadQueryParam, installChunkReloadGuard } from './utils/chunkReload'
import './index.css'

// 发版窗口期：旧页面引用的 chunk 已被新产物替换时，每会话最多自动重载一次
installChunkReloadGuard()
// 重载成功后清掉 ?__r=<ts>，避免地址栏残留
clearReloadQueryParam()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
