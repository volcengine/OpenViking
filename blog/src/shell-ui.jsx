import SiteSwitcher from './SiteSwitcher.jsx';
import { bindLanguageMenu } from './header-language.js';
import './header-language.css';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  BlogContext, ExternalArrowIcon, pickLocale, ReadingProgress, TOC,
  getAllPosts, getAllTags, getPostBySlug, neighbors,
} from './blog-components';
import {
  LANGS, languagePreference, themePreference,
  useSiteRouter, useShellStrings, makeFormatDate, applyTheme, currentTheme, isDark,
  buildPath, postPath, estimateReadingMinutes, getInitialLang,
} from './shell-core';
import { VikingBotWidget } from './vikingbot-widget';
import { trackPageView } from './track';

/* ---------- topbar ---------- */

function Topbar({ lang, preference, theme, onLang, onToggleTheme, onHome, S }) {
  const dark = isDark(theme);
  const languageMenu = useRef(null);
  useEffect(() => bindLanguageMenu(languageMenu.current), []);
  return (
    <header className="b-topbar">
      <div className="b-topbar__inner">
        <SiteSwitcher lang={lang} dark={dark} onHome={onHome} />
        <div className="b-topbar__nav">
          <details className="ov-language" ref={languageMenu}>
            <summary aria-label={lang === 'zh' ? `语言：简体中文${preference === 'auto' ? '（跟随浏览器）' : ''}` : `Language: English${preference === 'auto' ? ' (following browser)' : ''}`}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M3 5h12M9 3v2m4 0c-1 7-5 10-10 12m2-9c1 4 4 7 8 9m0 4 5-13 5 13m-8-4h6"/></svg>
              <span>{lang === 'zh' ? '中' : 'EN'}</span>
              <svg className="ov-language-chevron" width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>
            </summary>
            <div className="ov-language-options">
              {[{ code: 'auto', label: S.followBrowser }, ...LANGS].map(item => (
                <button key={item.code} type="button" lang={item.code === 'auto' ? undefined : item.code === 'zh' ? 'zh-CN' : 'en'} aria-pressed={preference === item.code} onClick={() => { onLang(item.code); languageMenu.current.open = false; languageMenu.current.querySelector('summary').focus(); }}>
                  {item.code === 'zh' ? '简体中文' : item.label}
                  <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m4 10 4 4 8-8"/></svg>
                </button>
              ))}
            </div>
          </details>
          <button
            className="b-mode-toggle"
            aria-label={lang === 'zh' ? (dark ? '切换到浅色模式' : '切换到深色模式') : (dark ? 'Switch to light mode' : 'Switch to dark mode')}
            onClick={onToggleTheme}>
            {dark ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="5"/>
                <line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/>
                <line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/>
                <line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/>
                <line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>
              </svg>
            )}
          </button>
        </div>
      </div>
    </header>
  );
}

/* ---------- index hero + list ---------- */

export function IndexView({ lang, t, theme, navigate, S, formatDate }) {
  const all = useMemo(() => getAllPosts(), []);
  const tags = useMemo(() => getAllTags(), []);
  const [filter, setFilter] = useState('all');
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [sort, setSort] = useState('newest');
  const compactFilters = useMemo(() => ['all', ...tags.slice(0, 2)], [tags]);

  const list = useMemo(() => {
    let xs = filter === 'all' ? all : all.filter(p => (p.meta.tags || []).includes(filter));
    if (sort === 'oldest') xs = [...xs].reverse();
    return xs;
  }, [all, filter, sort]);

  const featured = list[0];
  const rest = list.slice(1);
  const selectFilter = (next) => {
    setFilter(next);
    setFiltersExpanded(!compactFilters.includes(next));
  };

  return (
    <main className="b-shell__main">
      <section className="b-hero">
        <div className="b-hero__eyebrow">{S.indexEyebrow}</div>
        <h1 className="b-hero__title">{S.indexTitle}</h1>
        <p className="b-hero__lede">{S.indexLede}</p>
        <div className="b-hero__meta">
          <span className="b-hero__count">{S.countLabel(all.length)}</span>
          <span>{S.indexFocus}</span>
          <span>{S.indexCadence}</span>
        </div>
      </section>

      <section className="b-list">
        <div className="b-list__bar">
          <div className={`b-list__filters ${filtersExpanded ? 'is-expanded' : ''}`}>
            <button className={`b-list__filter ${filter === 'all' ? 'is-active' : ''}`} onClick={() => selectFilter('all')}>{S.filterAll}</button>
            {tags.map(tg => (
              <button key={tg} className={`b-list__filter ${filter === tg ? 'is-active' : ''}`} onClick={() => selectFilter(tg)}>#{tg}</button>
            ))}
          </div>
          <button
            type="button"
            className="b-list__filter b-list__more"
            aria-expanded={filtersExpanded}
            onClick={() => setFiltersExpanded(v => !v)}
          >
            {filtersExpanded ? S.filterLess : S.filterMore}
          </button>
          <div className="b-list__sort">
            <button className="b-list__filter" onClick={() => setSort(sort === 'newest' ? 'oldest' : 'newest')}>
              <span className="b-list__sort-full">{sort === 'newest' ? S.sortNewest : S.sortOldest}</span>
              <span className="b-list__sort-short">{sort === 'newest' ? S.sortNewestShort : S.sortOldestShort}</span> ↕
            </button>
          </div>
        </div>

        <div className="b-card-grid">
          {featured ? <PostCard post={featured} lang={lang} navigate={navigate} S={S} formatDate={formatDate} featured /> : null}
          {rest.map(p => (
            <PostCard key={p.id} post={p} lang={lang} navigate={navigate} S={S} formatDate={formatDate} />
          ))}
        </div>
      </section>
    </main>
  );
}

function PostCard({ post, lang, navigate, S, formatDate, featured }) {
  const m = post.meta;
  const title = pickLocale(m.title, lang);
  const excerpt = pickLocale(m.description, lang);
  const readingTime = pickLocale(m.readingTime, lang);
  const cover = m.cardCover || m.cover;
  const author = (m.authors || [])[0];
  const href = postPath(post.id);
  const open = (e) => {
    e.preventDefault();
    navigate(href);
  };
  return (
    <a className={`b-card ${featured ? 'b-card--featured' : ''}`} href={href} onClick={open}>
      {cover ? (
        <div className="b-card__cover">
          <img src={cover} alt="" loading="lazy" decoding="async" />
        </div>
      ) : null}
      <div className="b-card__body">
        <div className="b-card__meta">
          <span>{formatDate(m.publishedAt)}</span>
          {readingTime ? <span>{S.readingTime(readingTime)}</span> : null}
          {m.category ? <span>{pickLocale(m.category, lang)}</span> : null}
        </div>
        <h2 className="b-card__title">{title}</h2>
        {excerpt ? <p className="b-card__excerpt">{excerpt}</p> : null}
        <div className="b-card__foot">
          {author ? (
            <div className="b-card__author">
              {author.avatar ? (
                <img src={author.avatar} className="b-card__avatar" alt="" loading="lazy" decoding="async" />
              ) : null}
              <span>{author.name}</span>
            </div>
          ) : <span/>}
          {m.tags?.length ? (
            <div className="b-card__tags">
              {m.tags.slice(0, 2).map(t => <span key={t} className="b-tag">#{t}</span>)}
            </div>
          ) : null}
        </div>
      </div>
    </a>
  );
}

/* ---------- post view ---------- */

export function PostView({ slug, lang, theme, navigate, S, formatDate, t }) {
  const post = getPostBySlug(slug);
  const m = post.meta;
  const bodyRef = useRef(null);
  const supported = m.languages || ['en'];
  const effectiveLang = supported.includes(lang) ? lang : (supported[0] || 'en');
  const langMissing = effectiveLang !== lang;
  const fallbackReadingTime = pickLocale(m.readingTime, effectiveLang) || null;
  const [readingTime, setReadingTime] = useState(fallbackReadingTime);

  useEffect(() => {
    setReadingTime(fallbackReadingTime);
  }, [fallbackReadingTime, slug, effectiveLang]);

  useEffect(() => {
    const text = bodyRef.current?.innerText || '';
    const next = estimateReadingMinutes(text, effectiveLang);
    if (next) setReadingTime(next);
  }, [slug, effectiveLang]);

  const Component = post.Component;
  const postS = useShellStrings(effectiveLang);
  const ctx = {
    lang: effectiveLang,
    theme,
    fallbackLang: 'en',
    t: (m) => pickLocale(m, effectiveLang),
    formatDate: makeFormatDate(effectiveLang),
    navigate,
    postSlug: slug,
  };

  const { prev, next, more } = neighbors(slug);

  return (
    <main className="b-shell__main b-post">
      <div className="b-post__hero">
        {m.cover ? (
          <div className="b-post__cover">
            <img src={m.cover} alt="" loading="eager" decoding="async" fetchpriority="high" />
          </div>
        ) : null}
      </div>

      <header className="b-post__head">
        <div className="b-post__eyebrow">
          <a className="b-a" href="/" onClick={(e) => { e.preventDefault(); navigate('/'); }}>{S.backToIndex}</a>
          {m.category ? <span>· {pickLocale(m.category, lang)}</span> : null}
        </div>
        <h1 className="b-post__title">{pickLocale(m.title, effectiveLang)}</h1>
        {m.description ? <p className="b-post__sub">{pickLocale(m.description, effectiveLang)}</p> : null}
        <div className="b-post__byline">
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
            {(m.authors || []).map(a => (
              <div key={a.name} className="b-author">
                {a.avatar ? (
                  <img src={a.avatar} className="b-author__avatar" alt="" loading="lazy" decoding="async" />
                ) : null}
                <div>
                  <div className="b-author__name">
                    {a.github ? <a href={`https://github.com/${a.github}`} target="_blank" rel="noreferrer">{a.name}<ExternalArrowIcon /></a> : a.name}
                  </div>
                </div>
              </div>
            ))}
          </div>
          <div className="b-post__times">
            <span><b>{S.publishedOn}</b> {formatDate(m.publishedAt)}</span>
            {m.updatedAt ? <span><b>{S.updatedOn}</b> {formatDate(m.updatedAt)}</span> : null}
            {readingTime ? <span>{S.readingTime(readingTime)}</span> : null}
          </div>
        </div>
        {langMissing ? (
          <div className="b-callout b-callout--info" style={{ marginBottom: 32 }}>
            <div className="b-callout__label">i18n</div>
            <div className="b-callout__body"><p className="b-p">{S.notAvailableLang}</p></div>
          </div>
        ) : null}
      </header>

      <BlogContext.Provider value={ctx}>
        <div className="b-post__layout">
          <aside className="b-post__sidebar">
            <TOC key={`${slug}:${effectiveLang}`} title={postS.contents} lang={effectiveLang} foldable={false} />
          </aside>
          <div className="b-post__body" ref={bodyRef}>
            <Component {...ctx} />
          </div>
        </div>
      </BlogContext.Provider>

      <footer className="b-post__foot">
        {m.tags?.length ? (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
            <span style={{ fontFamily: 'var(--th-font-mono)', fontSize: 11, letterSpacing: '0.18em', textTransform: 'uppercase', color: 'var(--th-mute)' }}>{S.tags}</span>
            {m.tags.map(tg => <span key={tg} className="b-tag">#{tg}</span>)}
          </div>
        ) : null}
        <div className="b-post__nav">
          {[[prev, postS.prev], [next, postS.next], [more, postS.more]].map(([p, label]) => p
            ? <NavCard key={p.id} post={p} label={label} lang={effectiveLang} formatDate={ctx.formatDate} navigate={navigate} />
            : null)}
        </div>
      </footer>
    </main>
  );
}

function NavCard({ post, label, lang, formatDate, navigate }) {
  const m = post.meta;
  const href = postPath(post.id);
  const cover = m.cardCover || m.cover;
  return (
    <a className="b-post__navcard" href={href}
       onClick={(e) => { e.preventDefault(); navigate(href); }}>
      {cover ? (
        <div className="b-post__navcard__cover"><img src={cover} alt="" loading="lazy" decoding="async" /></div>
      ) : null}
      <div className="b-post__navcard__body">
        <div className="b-post__navcard__meta"><span>{label}</span><span>{formatDate(m.publishedAt)}</span></div>
        <div className="b-post__navcard__title">{pickLocale(m.title, lang)}</div>
      </div>
    </a>
  );
}

function NotFound({ S, lang }) {
  const latest = getAllPosts()[0];
  useEffect(() => {
    const previousTitle = document.title;
    const stale = [...document.head.querySelectorAll('link[rel="canonical"], meta[name="robots"], meta[property="og:url"], script[type="application/ld+json"]')];
    stale.forEach(node => node.remove());
    document.title = `404 — ${S.notFoundLabel} | ${S.siteName}`;
    const robots = document.createElement('meta');
    robots.name = 'robots';
    robots.content = 'noindex, follow';
    document.head.append(robots);
    return () => {
      document.title = previousTitle;
      robots.remove();
      stale.forEach(node => document.head.append(node));
    };
  }, [S]);

  // Native links also work in the static error document without JavaScript,
  // and load the destination's own metadata instead of retaining noindex.
  return (
    <main className="b-shell__main b-not-found" aria-labelledby="not-found-title">
      <section className="b-not-found__spread">
        <div className="b-not-found__art" aria-hidden="true">
          <span className="b-not-found__folio">OPENVIKING / FIELD NOTES</span>
          <div className="b-not-found__number">4<span className="b-not-found__missing">0</span>4</div>
          <div className="b-not-found__rule"><span>—</span><span>404</span></div>
        </div>
        <div className="b-not-found__copy">
          <p className="b-not-found__eyebrow">404 / {S.notFoundLabel}</p>
          <h1 id="not-found-title">{S.notFoundTitle}</h1>
          <p className="b-not-found__body">{S.notFoundBody}</p>
          <a className="b-not-found__home" href="/">{S.notFoundHome}<span aria-hidden="true">↗</span></a>
          <a className="b-not-found__docs" href={`https://docs.openviking.ai/${lang}/`}>{S.notFoundDocs}<span aria-hidden="true"> ↗</span></a>
        </div>
      </section>
      {latest && <aside className="b-not-found__reading" aria-label={S.notFoundRead}>
        <div><p className="b-not-found__eyebrow">{S.notFoundRead}</p><p className="b-not-found__note">{S.notFoundNote}</p></div>
        <a href={postPath(latest.id)} className="b-not-found__essay">
          <span>{pickLocale(latest.meta.title, lang)}</span><span aria-hidden="true">↗</span>
        </a>
      </aside>}
    </main>
  );
}

/* ---------- footer ---------- */

function Footer({ S, showLicense = true }) {
  return (
    <footer className="b-footer">
      <span>© 2026 {S.siteName}{showLicense && <> · <a className="b-footer__link" href="https://github.com/volcengine/OpenViking/blob/main/LICENSE" target="_blank" rel="noreferrer">AGPLv3</a></>}</span>
      <div className="b-footer__icons">
        <a href="https://github.com/volcengine/openviking?utm_source=blog&utm_medium=referral&utm_campaign=blog" target="_blank" rel="noreferrer" aria-label="GitHub">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 0C5.37 0 0 5.37 0 12c0 5.3 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61-.546-1.385-1.335-1.755-1.335-1.755-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 21.795 24 17.295 24 12c0-6.63-5.37-12-12-12z"/></svg>
        </a>
        <a href="https://x.com/openvikingai" target="_blank" rel="noreferrer" aria-label="X">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
        </a>
      </div>
    </footer>
  );
}

/* ---------- root app ---------- */

export function BlogShell({ router, lang, preference = 'auto', theme, onLang = () => {}, onToggleTheme = () => {}, S, formatDate, t }) {
  const missing = router.route.name === 'notFound' || (router.route.name === 'post' && !getPostBySlug(router.route.slug));
  const onHome = () => router.navigate(buildPath({ name: 'index' }, router.query));

  return (
    <div className="b-shell">
      <Topbar lang={lang} preference={preference} theme={theme} onLang={onLang} onToggleTheme={onToggleTheme} onHome={missing ? undefined : onHome} S={S} />
      {!missing && router.route.name === 'post' && <ReadingProgress />}
      <div className="b-shell__page">
        {missing ? <NotFound S={S} lang={lang} /> : router.route.name === 'index'
          ? <IndexView lang={lang} t={t} theme={theme} navigate={router.navigate} S={S} formatDate={formatDate} />
          : <PostView slug={router.route.slug} lang={lang} theme={theme} navigate={router.navigate} S={S} formatDate={formatDate} t={t} />}
        <Footer S={S} showLicense={!missing} />
      </div>
      {!missing && <VikingBotWidget lang={lang} navigate={router.navigate} />}
    </div>
  );
}

export default function App() {
  const router = useSiteRouter();
  const [lang, setLang] = useState(() => getInitialLang(router.query.lang));
  const [theme, setTheme] = useState(currentTheme);
  const [preference, setPreference] = useState(languagePreference.read);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => themePreference.subscribe(() => setTheme(currentTheme())), []);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.classList.remove('blog-language-pending');
  }, [lang]);

  useEffect(() => {
    const sync = () => {
      setLang(getInitialLang(languagePreference.query()));
      setPreference(languagePreference.read());
    };
    sync();
    return languagePreference.subscribe(sync);
  }, [router.query.lang]);

  const onLang = (code) => {
    languagePreference.clearQuery();
    languagePreference.save(code);
    setLang(getInitialLang());
    setPreference(languagePreference.read());
    router.setQuery({ lang: null });
  };
  const onToggleTheme = () => {
    themePreference.toggle();
    setTheme(currentTheme());
  };

  useEffect(() => { window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' }); }, [router.route.name, router.route.slug, router.route.path]);

  useEffect(() => { trackPageView(window.location.pathname); }, [router.route.name, router.route.slug, router.route.path]);

  const S = useShellStrings(lang);
  const formatDate = useMemo(() => makeFormatDate(lang), [lang]);
  const t = (m) => pickLocale(m, lang);

  return <BlogShell router={router} lang={lang} preference={preference} theme={theme} onLang={onLang} onToggleTheme={onToggleTheme} S={S} formatDate={formatDate} t={t} />;
}
