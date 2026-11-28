'use client'

import { useState } from 'react'
import { usePathname } from 'next/navigation'
import { useAuth } from '@/lib/hooks/useAuth'
import { AuthModal } from '../ui/AuthModal'
import { PrismMark } from '../ui/PrismMark'
import { TransitionLink as Link } from '../fx/PageTransition'
import { OPEN_PALETTE_EVENT } from '../fx/CommandPalette'

export function Navbar() {
  const { user, signOut } = useAuth()
  const [showAuth, setShowAuth] = useState(false)
  const pathname = usePathname()

  return (
    <>
      <nav className="navbar" aria-label="Main">
        <Link href="/" className="nav-logo" aria-label="Lumen home">
          <PrismMark size={26} className="logo-mark" />
          <span className="logo-text">Lumen</span>
        </Link>

        <div className="nav-links">
          <button
            className="cmdk-trigger"
            onClick={() => window.dispatchEvent(new Event(OPEN_PALETTE_EVENT))}
            aria-label="Open command palette"
          >
            <span className="cmdk-trigger-text">Search or run</span>
            <kbd>⌘K</kbd>
          </button>
          <Link href="/dashboard" className={`nav-link ${pathname === '/dashboard' ? 'active' : ''}`}>
            Workspace
          </Link>
          {user && (
            <Link href="/history" className={`nav-link ${pathname === '/history' ? 'active' : ''}`}>
              History
            </Link>
          )}
          {user ? (
            <button onClick={signOut} className="btn btn-ghost">
              Sign out
            </button>
          ) : (
            <button onClick={() => setShowAuth(true)} className="btn btn-primary">
              Sign in
            </button>
          )}
        </div>
      </nav>

      {showAuth && <AuthModal onClose={() => setShowAuth(false)} />}
    </>
  )
}
