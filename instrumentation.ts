// Runs once when the server process starts (Next.js calls register()).
//
// The Node-only work lives in instrumentation-node.ts and is imported inside this exact `if`: because the app has a
// middleware, Next.js also compiles this file for the Edge runtime, and only this form lets it drop the Node-only
// imports there.
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startup } = await import('./instrumentation-node')
    startup()
  }
}
