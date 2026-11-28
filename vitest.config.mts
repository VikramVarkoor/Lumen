import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'url'

const root = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
  // tsconfig keeps JSX as-is for Next.js; the tests need it compiled (the Markdown renderer is a React component).
  // (this Vite uses oxc as the transformer; the option name differs from the esbuild one)
  oxc: { jsx: { runtime: 'automatic' } },
  resolve: {
    // Same "@/..." alias as tsconfig. A regex so scoped packages like @anthropic-ai/sdk are untouched.
    alias: [{ find: /^@\//, replacement: root }],
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup.ts'],
    // The integration files share one Redis, so run files one at a time.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})
