// Global test setup for Vitest (see `test.setupFiles` in vite.config.js).
import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

// Vitest globals are off, so React Testing Library cannot register its own cleanup hook.
afterEach(() => {
  cleanup()
  localStorage.clear()
})
