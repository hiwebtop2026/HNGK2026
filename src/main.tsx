import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { syncReloadMarkerFromUrl } from './utils/chunkReload'
import './index.css'

// 发版窗口期兜底（只做一件事）：上一次自动重载留下的 __r 若还在地址上而
// sessionStorage 被 webview 清空，这里把「已重载」标记补回去，避免二次自动重载。
// 注意：清理 __r 必须在路由初始化之后（见 App.tsx），此处不能清。
syncReloadMarkerFromUrl()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
