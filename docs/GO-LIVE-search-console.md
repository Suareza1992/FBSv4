# Google Search Console — sitemap and crawl setup

Two files now exist, both served straight out of `public/`:

| File | URL | What it does |
|---|---|---|
| `public/sitemap.xml` | `https://fitbysuarez.com/sitemap.xml` | Lists the 4 pages a signed-out visitor can reach |
| `public/robots.txt` | `https://fitbysuarez.com/robots.txt` | Keeps crawlers out of the API and the SPA fragments, and points at the sitemap |

Before these existed, **both of those URLs returned the 128 KB SPA shell as
`text/html`**, because `app.get('*')` sends `index.html` for anything that isn't
a real file. Search Console rejects a sitemap that isn't XML, and a `robots.txt`
made of HTML is parsed as "no rules at all". `express.static('public')` is
registered at `server.js:345`, long before the catch-all at `server.js:9241`, so
simply adding the two files is enough — no route changes.

Verified locally against a throwaway DB:

```
/robots.txt   200  text/plain; charset=UTF-8   1006 bytes
/sitemap.xml  200  application/xml             1769 bytes
```

---

## What's in the sitemap, and why it's only four URLs

```
https://fitbysuarez.com/                 lastmod 2026-12-01
https://fitbysuarez.com/signup.html      lastmod 2026-09-25
https://fitbysuarez.com/privacidad.html  lastmod 2026-08-18
https://fitbysuarez.com/terminos.html    lastmod 2026-08-18
```

`lastmod` is the real last-commit date of each file. Keep it that way — a
`lastmod` that moves while the page doesn't teaches Google to ignore the field.
`changefreq` and `priority` are included because they're conventional, but
Google has publicly said it ignores both. Only `loc` and `lastmod` matter.

**Everything else on the domain is deliberately absent:**

- **The app itself** (`/#/clientes`, `/#/nutricion`, `/#/client_nutricion`, …)
  is behind the login *and* lives on hash routes. Google does not treat a URL
  fragment as a separate page — everything after `#` is stripped before the
  request is even made. There is no sitemap entry that could represent them.
- **The blog articles** are the same story. All three published posts render as
  cards inside `#blog-section` on the landing page, deep-linked as
  `/#post-<slug>`. To Google that is one URL: `/`. The articles' text *is*
  indexable (Googlebot runs the JS and sees the rendered cards), but it is
  indexed as part of the home page, not as three separate results.
- **SPA fragments** (`*_content.html`, `client_*.html`, the two dashboards) are
  bare `<div>`s with no `<head>`. A navigation to one 302s to the app, so a
  crawler following an old link only wastes budget. Blocked in `robots.txt`.
- **`/api/`** is not a page surface. Blocked.

CSS, JS, images and fonts are intentionally **not** blocked. Googlebot renders
the landing page with JavaScript; blocking those would make it see an empty
shell instead of the hero, pricing, "about me" and article cards.

---

## Submitting it

1. Go to <https://search.google.com/search-console> and add a property.
   Choose **Domain** (`fitbysuarez.com`) if you can add a DNS TXT record at the
   registrar — it covers every subdomain and both protocols in one go.
   Otherwise choose **URL prefix** and enter `https://fitbysuarez.com` exactly,
   with no trailing path.
2. Verify ownership. For a Domain property it's a TXT record. For a URL-prefix
   property the easiest route is the HTML file method: Google gives you a file
   like `google<hash>.html`, which you drop into `public/` and deploy — it will
   be served as a real file for the same reason the sitemap is.
3. **Sitemaps** in the left sidebar → enter `sitemap.xml` → **Submit**.
   Expect "Success" and "4 discovered URLs". It is normal for the discovered
   count to lag by a day.
4. **URL Inspection** → paste `https://fitbysuarez.com/` → **Request indexing**.
   That is the one page worth nudging by hand.

### Host notes (already checked)

- `https://fitbysuarez.com` is the canonical host. `www.fitbysuarez.com` does
  not resolve at all, so there is no www/non-www duplicate to reconcile.
- `http://` 301s to `https://`. Good.
- `api.fitbysuarez.com` answers on `/`. It needs no Search Console property and
  should never be submitted; if it ever starts serving HTML, give it its own
  `robots.txt` with a blanket `Disallow: /`.

---

## What is in place now

Alongside the sitemap, all four public pages carry a full search + link-preview
block (`<meta name="description">`, `<link rel="canonical">`, Open Graph and
Twitter card tags, `theme-color`). The shared preview image is
`public/og-image.jpg` — 1200x630, 96 KB, the brand mark on the house black with
the wordmark and tagline. It is referenced by **absolute** URL on every page,
because scrapers do not resolve a relative path against the page they read.

Descriptions are 140–152 characters, under the ~155 Google truncates at:

| Page | Description |
|---|---|
| `/` | Plataforma de entrenamiento y nutrición de Ángel Suárez: rutinas personalizadas, seguimiento de macros y métricas de progreso en un solo lugar. |
| `/signup.html` | Elige tu plan y crea tu cuenta. Entrenamiento y nutrición personalizados, con rutinas, macros y seguimiento de progreso desde el primer día. |
| `/privacidad.html` | Qué datos recoge FitbySuárez, para qué se usan, con quién se comparten, cuánto tiempo se conservan y cómo ejercer tus derechos. En español e inglés. |
| `/terminos.html` | Condiciones de uso de FitbySuárez: cuenta, planes y facturación, cancelaciones y reembolsos, descargo de salud y responsabilidades. En español e inglés. |

### Gotcha that bit us writing these

The comment above the block was first written with a `*`-bordered banner closed
with `*/` instead of `-->`. HTML has no `*/`, so the comment never terminated
and **swallowed the rest of `<head>` — including `<link href="/output.css">`.**
The pages still returned 200 with every meta tag present in the source; they
just rendered as unstyled black-on-white text. Nothing in a header check or a
status-code check catches that. Only loading the page does.

Two rules fall out of it: an HTML comment ends with `-->` and nothing else, and
it may not contain `--` anywhere inside (so no `url -- scrapers`). After any
edit to a `<head>`, load the page and look at it.

## Known gaps that remain

1. **No favicon anywhere on the web app.** Google shows a favicon beside every
   mobile search result, and the browser tab is blank today. The mobile repo has
   a 1024x1024 `icon.png` that could be resized into one.
2. **No JSON-LD.** An `Organization` or `LocalBusiness` block would let Google
   show the brand properly in a knowledge panel.
3. **The landing page `<title>` is "FitbySuárez - Plataforma"**, which is what
   Google uses as the clickable headline. `og:title` is already the better
   "FitbySuárez — Entrena con inteligencia"; the `<title>` could match it.
4. **The ES/EN toggle is JavaScript on one URL.** Both languages share `/`, with
   the switch flipping `data-key` text in place. No `hreflang` is possible and
   Google will only ever index Spanish (`<html lang="es">`). Splitting into `/`
   and `/en/` would be the fix — a real piece of work, not a tag.
5. **Blog articles still cannot rank on their own.** Three Spanish-language
   fitness articles are invisible as search results because they have no URLs.
   Server-rendering them at `/blog/<slug>` (the data is already public and
   unauthenticated at `GET /api/blog/:slug`) would turn them into three
   indexable pages, and is the most direct route to organic traffic that isn't
   someone typing the brand name.

Items 1–3 are small. Items 4 and 5 are projects.

### Checking the link previews

Paste `https://fitbysuarez.com` into Facebook's
[Sharing Debugger](https://developers.facebook.com/tools/debug/) and
[LinkedIn's Post Inspector](https://www.linkedin.com/post-inspector/) once this
is deployed. Both cache aggressively, and both have a "Scrape Again" button —
use it after any change to the image or the tags. WhatsApp and iMessage have no
debugger and no manual flush; their cache expires on its own.

## Maintenance

The sitemap is static and hand-maintained. It needs an edit only when a **real,
non-hash page** is added or removed. Adding a client screen, a trainer tab or a
blog post does **not** require touching it. If `/blog/<slug>` pages ever get
built (gap 6), the sitemap should become generated rather than hand-written.
