import { afterEach, expect, it, vi } from 'vitest'
import { diagnosticsEnabled } from './diagnostics.js'

afterEach(() => vi.unstubAllEnvs())

it.each([
  ['localhost', true],
  ['127.0.0.1', true],
  ['drs-client-mu.vercel.app', false],
  ['localhost.example.org', false],
  ['192.168.1.20', false],
])('a production build on %s shows the diagnostics page: %s', (hostname, expected) => {
  vi.stubEnv('DEV', false)
  expect(diagnosticsEnabled(hostname)).toBe(expected)
})
