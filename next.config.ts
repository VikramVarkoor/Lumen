import path from 'path'
import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  // Do not announce the framework in a response header.
  poweredByHeader: false,
  // Never publish source maps for the browser bundle (they would hand out the original source).
  productionBrowserSourceMaps: false,
  // Self-contained server bundle (.next/standalone) so the Docker image ships only what it runs.
  output: 'standalone',
  // Pin the tracing root; otherwise a stray lockfile in a parent directory makes Next nest
  // the output (e.g. standalone/Downloads/lumen/server.js) and `node server.js` breaks.
  outputFileTracingRoot: path.join(__dirname),
  // Static files skip the middleware, so they get the one header that matters for them here.
  async headers() {
    return [{ source: '/_next/static/:path*', headers: [{ key: 'X-Content-Type-Options', value: 'nosniff' }] }]
  },
  experimental: {
    serverActions: {
      bodySizeLimit: '2mb',
    },
  },
}

export default nextConfig
