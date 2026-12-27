import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { MouseEvent } from 'react'
import { flushSync } from 'react-dom'
import { Moon, Sun } from 'lucide-react'
import './App.css'
import { Feed } from './Feed'
import { ArticleReader } from './ArticleReader'

function subscribeToLocation(callback: () => void) {
  window.addEventListener('popstate', callback)
  return () => window.removeEventListener('popstate', callback)
}

function getPath() { return window.location.pathname }

type Theme = 'light' | 'dark'
type Locale = 'en' | 'vi'

const copy = {
  en: {
    brand: 'TechBrief',
    title: 'Today’s technology brief',
    subtitle: 'Technology news with brief summaries and links to the sources',
    switchTheme: 'Switch theme',
    switchLanguage: 'Chuyển sang tiếng Việt',
    light: 'Light',
    dark: 'Dark',
  },
  vi: {
    brand: 'TechBrief',
    title: 'Điểm tin công nghệ hôm nay',
    subtitle: 'Tin công nghệ, tóm tắt ngắn và liên kết đến nguồn',
    switchTheme: 'Đổi giao diện',
    switchLanguage: 'Switch to English',
    light: 'Sáng',
    dark: 'Tối',
  },
} as const

function getPreferredTheme(): Theme {
  return window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light'
}

function App() {
  const path = useSyncExternalStore(subscribeToLocation, getPath)
  const articleId = /^\/articles\/(\d+)\/?$/.exec(path)?.[1]
  const feedScroll = useRef(0)
  const lastArticle = useRef<HTMLAnchorElement | null>(null)
  const [theme, setTheme] = useState<Theme>(getPreferredTheme)
  const [locale, setLocale] = useState<Locale>('en')
  const text = copy[locale]

  function navigate(event: MouseEvent<HTMLElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[href]')
    if (!link || link.target || link.hasAttribute('download')) return
    const url = new URL(link.href)
    if (url.origin !== window.location.origin || (url.pathname !== '/' && !/^\/articles\/\d+\/?$/.test(url.pathname))) return
    event.preventDefault()
    if (!articleId) {
      feedScroll.current = window.scrollY
      lastArticle.current = link
    }
    window.history.pushState(null, '', url.pathname + url.search + url.hash)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }

  function switchLanguage() {
    const swapLocale = () => setLocale(current => current === 'en' ? 'vi' : 'en')

    if (!document.startViewTransition || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      swapLocale()
      return
    }

    document.startViewTransition(() => flushSync(swapLocale))
  }

  useEffect(() => {
    window.scrollTo(0, articleId ? 0 : feedScroll.current)
    if (!articleId) lastArticle.current?.focus({ preventScroll: true })
  }, [articleId])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  const nextTheme = theme === 'light' ? 'dark' : 'light'
  const ThemeIcon = theme === 'light' ? Sun : Moon

  return (
    <main className="app-shell" onClick={navigate}>
      <header className="masthead">
        <a className="brand" href="/" aria-label={text.brand}>
          <img className="brand-mark" src={`${import.meta.env.BASE_URL}favicon.svg`} alt="" width="32" height="32" />
          {text.brand}
        </a>

        <div className="masthead-actions">
          <button
            type="button"
            className="preference-button theme-button"
            aria-label={text.switchTheme}
            aria-pressed={theme === 'dark'}
            onClick={() => setTheme(nextTheme)}
          >
            <ThemeIcon className="interface-icon" aria-hidden="true" />
            <span className="theme-label">{text[theme]}</span>
          </button>
          <button
            type="button"
            className="preference-button"
            aria-label={text.switchLanguage}
            onClick={switchLanguage}
          >
            <span className="language-code">{locale === 'en' ? 'VI' : 'EN'}</span>
          </button>
        </div>
      </header>

      <div className="localized-content">
        <div hidden={!!articleId}>
          <section className="brief-intro" aria-labelledby="brief-title">
            <h1 id="brief-title">{text.title}</h1>
            <p>{text.subtitle}</p>
          </section>
          <Feed locale={locale} active={!articleId} />
        </div>
        {articleId && <ArticleReader key={articleId} id={articleId} locale={locale} />}
      </div>
    </main>
  )
}

export default App
