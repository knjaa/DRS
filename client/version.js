export function versionAsset(sha) {
  const valid = typeof sha === 'string' && /^[0-9a-f]{40}$/i.test(sha)
  return {
    name: 'drs-version',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify({ commit_sha: valid ? sha.toLowerCase() : null }),
      })
    },
  }
}
