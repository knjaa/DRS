import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

// In dev the Vite server proxies /api and /socket.io to the Engine, mirroring nginx in Docker,
// so the browser always talks to a single origin.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const engine = env.ENGINE_URL || 'http://localhost:5000'
  return {
    plugins: [react()],
    server: {
      port: 5173,
      proxy: {
        '/api': engine,
        '/socket.io': { target: engine, ws: true },
      },
    },
  }
})
