// Builds the response security headers. Kept apart from middleware.ts so it can be unit tested.

export interface HeaderOptions {
  nonce: string
  supabaseUrl?: string
  dev?: boolean
  https?: boolean
}

function supabaseSources(url?: string): string[] {
  if (!url) return []
  try {
    const u = new URL(url)
    return [u.origin, `wss://${u.host}`]
  } catch {
    return []
  }
}

// Content-Security-Policy for pages.
//  - script-src: only our own files, plus scripts that carry this request's random nonce ('strict-dynamic' lets
//    those load what they need). No 'unsafe-inline' and no 'unsafe-eval' in production.
//  - style-src needs 'unsafe-inline' because React sets style attributes; Google Fonts is where the fonts come from.
//  - connect-src is where the page may send data: itself and the Supabase project (sign-in).
//  - img-src has no external hosts: model output cannot load a remote image.
export function pageCsp(o: HeaderOptions): string {
  const connect = ["'self'", ...supabaseSources(o.supabaseUrl)]
  const directives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${o.nonce}' 'strict-dynamic'${o.dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob:",
    `connect-src ${connect.join(' ')}`,
    "worker-src 'self' blob:",
    "media-src 'self'",
    "manifest-src 'self'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ]
  if (o.https && !o.dev) directives.push('upgrade-insecure-requests')
  return directives.join('; ')
}

// API responses are data, never pages: nothing may load from them.
export const API_CSP = "default-src 'none'; frame-ancestors 'none'"

export function securityHeaders(o: { https?: boolean; api?: boolean }): Record<string, string> {
  const h: Record<string, string> = {
    // The browser must not guess a content type (stops a text response being run as a script).
    'X-Content-Type-Options': 'nosniff',
    // Old browsers: this page may not be shown inside a frame (modern ones use frame-ancestors in the CSP).
    'X-Frame-Options': 'DENY',
    // Only send the site name, not the full address, when following a link to another site.
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    // Switch off browser features the app never uses.
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    // Other sites' windows cannot keep a handle on this one.
    'Cross-Origin-Opener-Policy': 'same-origin',
    // Other sites may not embed this site's responses.
    'Cross-Origin-Resource-Policy': 'same-origin',
  }
  // Tell the browser to use HTTPS only, for two years. Sent only when the request really came over HTTPS.
  if (o.https) h['Strict-Transport-Security'] = 'max-age=63072000; includeSubDomains'
  if (o.api) h['Cache-Control'] = 'no-store'
  return h
}
