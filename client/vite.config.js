import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { versionAsset } from './version.js'

// In dev the Vite server proxies /api and /socket.io to the Engine, mirroring nginx in Docker,
// so the browser always talks to a single origin.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const engine = env.ENGINE_URL || 'http://localhost:5000'
  return {
    plugins: [react(), versionAsset(process.env.VITE_VERCEL_GIT_COMMIT_SHA)],
    server: {
      // Fail instead of silently moving to another port: the Engine's CORS_ORIGINS must list
      // this exact origin or Socket.IO connections are rejected.
      port: Number(env.CLIENT_DEV_PORT || 5173),
      strictPort: true,
      proxy: {
        '/api': engine,
        '/uploads': engine,
        '/socket.io': { target: engine, ws: true },
      },
    },
    // Vitest reads this block; `vite build` and `vite` ignore it.
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.js'],
      include: ['src/**/*.test.{js,jsx}'],
      restoreMocks: true,
      unstubGlobals: true,
    },
  }
})
