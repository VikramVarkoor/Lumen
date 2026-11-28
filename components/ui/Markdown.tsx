import type { ReactNode } from 'react'

// Small, dependency-free markdown renderer for model output.
// Handles: headings, bullet/numbered lists (properly wrapped in ul/ol), fenced code
// (including a fence that is still open while streaming), bold, italic, inline code, http(s) links.
// Never renders HTML or images: model output cannot inject markup or make the browser fetch anything by itself.
//
// With `animate`, every plain-text word is its own span with a stable key. While text streams in,
// React keeps the spans it already has and only adds new ones, so only the NEW words play the
// fade-in animation (a word that is still being typed keeps its span, so it does not restart).

const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g

// A link in model output is untrusted: the words can promise one place while the address goes to another. So the real
// host is always shown next to the words, the full address is in the tooltip, and the link carries no referrer and no
// window handle. (Images are not supported at all, so output cannot load anything from another site on its own.)
function ExternalLink({ text, url }: { text: string; url: string }) {
  let host = ''
  try {
    host = new URL(url).host
  } catch {
    return <>{text}</>
  }
  return (
    <>
      <a href={url} target="_blank" rel="noopener noreferrer nofollow ugc" title={url}>{text}</a>
      <span className="link-host"> ({host})</span>
    </>
  )
}

function words(text: string, kb: string): ReactNode[] {
  return text.split(/(\s+)/).map((tok, i) =>
    tok === '' || /^\s+$/.test(tok) ? tok : (
      <span key={`${kb}-w${i}`} className="w">{tok}</span>
    )
  )
}

function inline(text: string, anim: boolean, kb: string): ReactNode {
  return text.split(INLINE).map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={i}>{part.slice(2, -2)}</strong>
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={i}>{part.slice(1, -1)}</code>
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) return <em key={i}>{part.slice(1, -1)}</em>
    const link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(part)
    if (link) return <ExternalLink key={i} text={link[1]} url={link[2]} />
    return anim ? words(part, `${kb}-${i}`) : part
  })
}

function blocks(chunk: string, keyPrefix: string, anim: boolean): ReactNode[] {
  const out: ReactNode[] = []
  let list: { ordered: boolean; items: string[] } | null = null

  const flush = () => {
    if (!list) return
    const Tag = list.ordered ? 'ol' : 'ul'
    const lk = `${keyPrefix}-l${out.length}`
    out.push(
      <Tag key={lk}>
        {list.items.map((t, i) => <li key={i}>{inline(t, anim, `${lk}-${i}`)}</li>)}
      </Tag>
    )
    list = null
  }

  chunk.split('\n').forEach((line, i) => {
    const ul = /^\s*[-*]\s+(.*)$/.exec(line)
    const ol = /^\s*\d+\.\s+(.*)$/.exec(line)
    if (ul || ol) {
      const ordered = Boolean(ol)
      if (!list || list.ordered !== ordered) {
        flush()
        list = { ordered, items: [] }
      }
      list.items.push((ul ?? ol)![1])
      return
    }
    flush()
    if (!line.trim()) return
    const key = `${keyPrefix}-${i}`
    if (line.startsWith('### ')) return void out.push(<h3 key={key}>{inline(line.slice(4), anim, key)}</h3>)
    if (line.startsWith('## ')) return void out.push(<h2 key={key}>{inline(line.slice(3), anim, key)}</h2>)
    if (line.startsWith('# ')) return void out.push(<h1 key={key}>{inline(line.slice(2), anim, key)}</h1>)
    out.push(<p key={key}>{inline(line, anim, key)}</p>)
  })
  flush()
  return out
}

export function Markdown({ text, className = '', animate = false }: { text: string; className?: string; animate?: boolean }) {
  // Odd-numbered segments are code; an unclosed fence at the end still counts as code.
  const parts = text.split('```')
  return (
    <div className={`prose ${animate ? 'anim' : ''} ${className}`}>
      {parts.map((part, i) => {
        if (i % 2 === 1) {
          const nl = part.indexOf('\n')
          const lang = nl === -1 ? part.trim() : part.slice(0, nl).trim()
          const code = nl === -1 ? '' : part.slice(nl + 1).replace(/\n$/, '')
          return (
            <pre key={i} className="code-block">
              {lang && <span className="code-lang">{lang}</span>}
              <code>{code}</code>
            </pre>
          )
        }
        return <div key={i}>{blocks(part, `b${i}`, animate)}</div>
      })}
    </div>
  )
}
