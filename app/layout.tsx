import type { Metadata } from 'next'
import { headers } from 'next/headers'
import { Navbar } from '@/components/layout/Navbar'
import { ShaderBackground } from '@/components/fx/ShaderBackground'
import { FieldBackground } from '@/components/fx/FieldBackground'
import { MotesBackground } from '@/components/fx/MotesBackground'
import { PointerLight } from '@/components/fx/PointerLight'
import { SpectralCursor } from '@/components/fx/SpectralCursor'
import { SmoothScroll } from '@/components/fx/SmoothScroll'
import { PageTransition } from '@/components/fx/PageTransition'
import { CommandPalette } from '@/components/fx/CommandPalette'
import './globals.css'
import './styles/landing.css'
import './styles/workspace.css'
import './styles/history.css'

export const metadata: Metadata = {
  title: 'Lumen — Ask once, hear from every model',
  description: 'Ask GPT-OSS, Qwen and Gemini in parallel. A judge model scores the answers and synthesizes the best one.',
}

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  // Reading the request headers makes every page render per request, which is what lets the middleware's
  // Content-Security-Policy nonce reach Next.js's own scripts (a prebuilt static page could not carry it).
  await headers()
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Instrument+Serif:ital@0;1&family=DM+Mono:wght@400;500&family=DM+Sans:ital,opsz,wght@0,9..40,300;0,9..40,400;0,9..40,500;0,9..40,600&display=swap"
          rel="stylesheet"
        />
      </head>
      <body>
        {/* Background, back to front: light shader, dot lattice, motes, faint horizon, grain */}
        <ShaderBackground />
        <FieldBackground />
        <MotesBackground />
        <div className="bg-horizon" aria-hidden="true" />
        <div className="bg-grain" aria-hidden="true" />
        <PointerLight />
        <SpectralCursor />
        <SmoothScroll />
        <a href="#main" className="skip-link">Skip to content</a>
        <PageTransition>
          <Navbar />
          {children}
          <CommandPalette />
        </PageTransition>
      </body>
    </html>
  )
}
