// The diagnostics page drives /api/system/*, which exists for development only (D15). The Docker
// client is a production build too, so the build mode cannot tell the two apart: show the page
// only on the dev server and on a stack opened through localhost, never on a deployed host.
export function diagnosticsEnabled(hostname = window.location.hostname) {
  return import.meta.env.DEV || ['localhost', '127.0.0.1', '[::1]'].includes(hostname)
}
