# Profound Pipeline

A working prototype of a quantitative deal-sourcing engine, built for Cyber Profound Inc.'s
buy-side mandate. Continuously screens the U.S. cybersecurity universe and ranks targets
against the platform's stated thesis (sub-sector fit, size, ownership, geographic gap, growth
signal).

Built solo by [Minh Son Le](https://minhsonle.sunhomelab.com) in response to a LinkedIn
outreach from Cyber Profound founder Nest Gjinaj. Pitches a Quant Dev role alongside the
firm's open Investment Banker mandate.

Live: https://pipeline.sunhomelab.com

## Stack

- Astro 5 + Tailwind 3
- Cloudflare Pages / Workers (`@astrojs/cloudflare` adapter)
- Vanilla JS for the interactive screener (no React)
- Public-data seed for 24 real U.S. cyber firms

## Local dev

```bash
npm install
npm run dev   # http://localhost:4321
```

## Build & deploy

```bash
npm run build           # builds to ./dist
npx wrangler login      # one-time, opens browser to authorize Cloudflare
npx wrangler deploy     # deploys to *.workers.dev (or custom domain via dashboard)
```

After first `wrangler deploy`, attach `pipeline.sunhomelab.com` in the Cloudflare dashboard:
**Workers & Pages → profound-pipeline → Settings → Domains & Routes → Add Custom Domain**.
DNS is already in `sunhomelab.com` zone so the CNAME provisions automatically.

## Project layout

```
src/
  layouts/Base.astro        page shell, fonts, scroll-reveal
  components/
    Nav.astro               sticky top nav
    Hero.astro              opening pitch + headline stats
    Thesis.astro            quotes from CP + the friction in personal-network sourcing
    Methodology.astro       data inputs + weighted fit-score formula
    Screener.astro          interactive filter / sort / rank table (vanilla JS)
    Dossier.astro           sample auto-generated target one-pager
    Builder.astro           about Minh + the Quant Dev pitch
    CTA.astro               mailto + direct contact card
    Footer.astro
  data/
    site.ts                 site-wide config (URL, contact, target firm)
    targets.ts              seed dataset (24 real U.S. cyber firms)
  pages/index.astro
  styles/global.css
public/
  favicon.svg
  robots.txt
```

## Honesty notes

- The 24-firm seed is a public-data demo; the production pipeline would refresh nightly off
  Crunchbase / LinkedIn / SimilarWeb / SAM.gov / state-SOS feeds and would cover ~5,000+ U.S.
  cyber firms.
- Employee bands and ownership signals come from public LinkedIn / Crunchbase / press —
  approximations clearly flagged in the UI.
- This site is not affiliated with or endorsed by Cyber Profound Inc.
