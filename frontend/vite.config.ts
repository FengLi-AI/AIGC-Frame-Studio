import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => {
  const { AIGC_PORT: port } = loadEnv(mode, '.', 'AIGC_PORT')
  const apiPort = /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535 ? port : '8000'
  const proxy = { '/api': { target: 'http://127.0.0.1:' + apiPort, changeOrigin: true } }
  return {
    plugins: [react()],
    server: { host: '127.0.0.1', port: 5173, proxy },
    preview: { host: '127.0.0.1', proxy },
    build: { outDir: 'dist', emptyOutDir: true },
  }
})
