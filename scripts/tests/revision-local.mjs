// Serve the real Vite build and function on loopback alongside an isolated local Engine.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import revision from '../../client/api/revision.js'

const dist = process.argv[2] ?? 'client/dist'
const manifest = readFileSync(join(dist, 'version.json'), 'utf8')
const sha = JSON.parse(manifest).commit_sha
assert.match(sha, /^[0-9a-f]{40}$/)
const other = (sha[0] === '0' ? '1' : '0') + sha.slice(1)
const requests = new Set()
let scenario

const server = createServer((req, res) => {
  if (req.url.startsWith('/api/revision?')) {
    assert(!requests.has(req.url), 'reused revision URL')
    requests.add(req.url)
    if (
      requests.size > 1 &&
      (scenario === 'replay' || (scenario === 'retry' && requests.size === 2))
    ) {
      req.url = requests.values().next().value
    }
    process.env.VERCEL_GIT_COMMIT_SHA = scenario === 'changed' && requests.size > 1 ? other : sha
    return revision(req, res)
  }
  if (req.url === '/version.json') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Vercel-Cache': 'HIT',
      Age: '118',
    })
    return res.end(scenario === 'mismatch' ? JSON.stringify({ commit_sha: other }) : manifest)
  }
  if (req.url === '/' || /^\/assets\/[\w.-]+\.js$/.test(req.url)) {
    const html = req.url === '/'
    res.setHeader('Content-Type', html ? 'text/html' : 'text/javascript')
    return res.end(readFileSync(join(dist, html ? 'index.html' : req.url)))
  }
  res.writeHead(404).end()
})

server.listen(58080, '127.0.0.1')
try {
  for (const [name, expected, calls, row] of [
    ['match', 0, 2],
    ['retry', 0, 3],
    ['replay', 2, 3, 'revision.vercel.end'],
    ['changed', 1, 2, 'revision.vercel.end'],
    ['mismatch', 1, 2, 'frontend'],
    ['availability', 2, 0],
  ]) {
    scenario = name
    requests.clear()
    const args = [
      '-NoProfile',
      '-File',
      'scripts/cloud-smoke.ps1',
      '-Local',
      '-Json',
      '-InitialDelay',
      '1',
      '-MaxAttempts',
      '2',
      '-TotalSeconds',
      '30',
    ]
    if (name !== 'availability') args.push('-ExpectedSha', sha)
    const { stdout, code = 0 } = await promisify(execFile)('pwsh', args, { timeout: 45000 }).catch(
      (error) => {
        if (!error.stdout || error.killed) throw error
        return error
      },
    )
    const report = JSON.parse(stdout)
    assert.equal(code, expected, stdout)
    assert.equal(report.exitCode, code)
    assert.equal(report.result, ['PASS', 'FAIL', 'BLOCKED'][code])
    assert.equal(requests.size, calls)
    if (name !== 'availability') assert.equal(report.checks.length, 21)
    for (const { check, status } of report.checks) {
      if (check === 'worker.execution') assert.equal(status, 'NOT VERIFIED')
      else if (name === 'availability' && check.startsWith('revision.'))
        assert.equal(status, 'BLOCKED')
      else assert.equal(status, check === row ? report.result : 'PASS', check)
    }
    console.log(`${name}: ${report.result} (${code}), ${calls} revision requests`)
  }
} finally {
  server.close()
}
