import net from 'net'
import type { AddressInfo } from 'net'

// A tiny TCP proxy that sits between the app and Redis so a test can break the connection on demand:
//   pass       forward everything (normal)
//   blackhole  accept bytes but never forward them or answer (a hung network)
//   kill()     drop every connection and refuse new ones (Redis died)
//   revive()   listen again on the same port (Redis is back)
export class ChaosProxy {
  private server: net.Server | null = null
  private sockets = new Set<net.Socket>()
  mode: 'pass' | 'blackhole' = 'pass'
  port = 0
  connections = 0

  constructor(private targetHost: string, private targetPort: number) {}

  static fromUrl(url: string): ChaosProxy {
    const u = new URL(url)
    return new ChaosProxy(u.hostname, Number(u.port || 6379))
  }

  get url(): string {
    return `redis://127.0.0.1:${this.port}`
  }

  start(port = 0): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((client) => {
        this.connections++
        const upstream = net.connect(this.targetPort, this.targetHost)
        for (const s of [client, upstream]) {
          this.sockets.add(s)
          s.on('close', () => this.sockets.delete(s))
          s.on('error', () => {})
        }
        client.on('data', (d) => this.mode === 'pass' && upstream.write(d))
        upstream.on('data', (d) => this.mode === 'pass' && client.write(d))
        client.on('close', () => upstream.destroy())
        upstream.on('close', () => client.destroy())
      })
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => {
        this.server = server
        this.port = (server.address() as AddressInfo).port
        resolve()
      })
    })
  }

  async kill(): Promise<void> {
    for (const s of this.sockets) s.destroy()
    this.sockets.clear()
    const server = this.server
    this.server = null
    if (server) await new Promise<void>((r) => server.close(() => r()))
  }

  async revive(): Promise<void> {
    this.mode = 'pass'
    await this.start(this.port)
  }

  setMode(mode: 'pass' | 'blackhole') {
    this.mode = mode
  }
}
