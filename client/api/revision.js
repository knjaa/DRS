import { env } from 'node:process'

export default function revision(request, response) {
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('CDN-Cache-Control', 'no-store')
  response.setHeader('Vercel-CDN-Cache-Control', 'no-store')

  if (request.method !== 'GET') {
    response.setHeader('Allow', 'GET')
    return response.writeHead(405).end()
  }

  // Parse the original query so duplicate parameters cannot collapse into one value.
  const nonce = /^[^?]*\?nonce=([0-9a-fA-F]{32})$/.exec(request.url)?.[1]
  if (!nonce) {
    return response.writeHead(400).end()
  }

  const sha = env.VERCEL_GIT_COMMIT_SHA
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    return response.writeHead(503).end()
  }

  response.setHeader('Content-Type', 'application/json')
  response.end(
    JSON.stringify({
      commit_sha: sha.toLowerCase(),
      timestamp: new Date().toISOString(),
      nonce,
    }),
  )
}
