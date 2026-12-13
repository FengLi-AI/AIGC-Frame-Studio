import { StrictMode, Component, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { cache } from './core/cache'
import App from './App'
import './styles/base.css'
import './styles/studio.css'
import './styles/viewer.css'
import './styles/gallery.css'
import './styles/workspace.css'

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? (
      <div className="empty">
        <strong>页面未能正常加载</strong>
        <p>请检查本地服务，刷新后可继续使用。</p>
        <button className="btn dark" onClick={() => location.reload()}>
          重新加载
        </button>
      </div>
    ) : (
      this.props.children
    )
  }
}
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Boundary>
      <QueryClientProvider client={cache}>
        <App />
      </QueryClientProvider>
    </Boundary>
  </StrictMode>,
)
