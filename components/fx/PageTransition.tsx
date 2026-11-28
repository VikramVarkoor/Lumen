'use client'

import { createContext, useCallback, useContext, useEffect, useRef, type ReactNode } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import gsap from 'gsap'

// A spectrum wipe between pages: three bands (peach, teal, blue) sweep across and cover the
// screen, the route changes underneath, then they sweep off. Use go(href) instead of
// router.push, or <TransitionLink> instead of <Link>.

const Ctx = createContext<(href: string) => void>(() => {})
export const usePageTransition = () => useContext(Ctx)

const BARS = ['232,167,122', '121,194,176', '134,168,240']

export function PageTransition({ children }: { children: ReactNode }) {
  const router = useRouter()
  const pathname = usePathname()
  const overlayRef = useRef<HTMLDivElement>(null)
  const busy = useRef(false)
  const target = useRef<string | null>(null)
  const safety = useRef<ReturnType<typeof setTimeout> | null>(null)

  const uncover = useCallback(() => {
    const overlay = overlayRef.current
    if (!overlay) return
    if (safety.current) clearTimeout(safety.current)
    gsap.to(overlay.querySelectorAll('.pt-bar'), {
      xPercent: 101,
      duration: 0.7,
      ease: 'expo.inOut',
      stagger: 0.07,
      delay: 0.12,
      onComplete: () => {
        gsap.set(overlay, { display: 'none' })
        busy.current = false
        target.current = null
      },
    })
  }, [])

  const go = useCallback(
    (href: string) => {
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      if (busy.current) return
      if (reduce || href === pathname || !overlayRef.current) {
        router.push(href)
        return
      }
      busy.current = true
      target.current = href
      const overlay = overlayRef.current
      gsap.set(overlay, { display: 'block' })
      gsap.fromTo(
        overlay.querySelectorAll('.pt-bar'),
        { xPercent: -101 },
        { xPercent: 0, duration: 0.6, ease: 'expo.inOut', stagger: 0.07, onComplete: () => router.push(href) }
      )
      // If the route never changes (error, same page), do not leave the screen covered
      safety.current = setTimeout(uncover, 3500)
    },
    [pathname, router, uncover]
  )

  // The new page has arrived: sweep the bands off
  useEffect(() => {
    if (busy.current && target.current && pathname === target.current) uncover()
  }, [pathname, uncover])

  return (
    <Ctx.Provider value={go}>
      {children}
      <div ref={overlayRef} className="pt-overlay" aria-hidden="true">
        {BARS.map((c) => (
          <div key={c} className="pt-bar" style={{ '--c': c } as React.CSSProperties} />
        ))}
      </div>
    </Ctx.Provider>
  )
}

// A <Link> that plays the wipe. Modified clicks (new tab, etc.) behave normally.
export function TransitionLink({ href, children, ...rest }: React.ComponentProps<typeof Link>) {
  const go = usePageTransition()
  return (
    <Link
      href={href}
      {...rest}
      onClick={(e) => {
        rest.onClick?.(e)
        if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
        e.preventDefault()
        go(typeof href === 'string' ? href : (href.pathname ?? '/'))
      }}
    >
      {children}
    </Link>
  )
}
