import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { versionAsset } from '../../version.js'

it.each([
  ['A'.repeat(40), 'a'.repeat(40)],
  [undefined, null],
  ['abc', null],
  ['g'.repeat(40), null],
  ['a'.repeat(40) + '\n', null],
])('emits only validated revision metadata for %s', (input, expected) => {
  const emitFile = vi.fn()
  versionAsset(input).generateBundle.call({ emitFile })
  expect(emitFile).toHaveBeenCalledWith({
    type: 'asset',
    fileName: 'version.json',
    source: JSON.stringify({ commit_sha: expected }),
  })
})

it('writes the build SHA to version.json in the Vite output directory', () => {
  const out = mkdtempSync(join(tmpdir(), 'drs-dist-'))
  const sha = '0123456789abcdef0123456789abcdef01234567'
  try {
    execFileSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', out], {
      env: { ...process.env, NODE_ENV: 'production', VITE_VERCEL_GIT_COMMIT_SHA: sha },
      timeout: 30000,
    })
    expect(JSON.parse(readFileSync(join(out, 'version.json'), 'utf8'))).toEqual({ commit_sha: sha })
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}, 35000)
