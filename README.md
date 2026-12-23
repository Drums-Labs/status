# Drums status

The status page for Drums: [status.drums.run](https://status.drums.run). It runs on GitHub Actions rather than on our
own infrastructure, so it still reports when the console or gateways are down.

## What it checks

Every 5 minutes, from GitHub's runners:

- the console sign-in page
- the API gateways (`/gw/healthz`)
- the models API (`/health`)
- the control-plane database's REST endpoint

A check is **up** if it gets the expected answer within 3 s, **slow** if it gets it later, and **down** on a wrong
status, a 5xx, a network error or no answer within 10 s. Uptime over 24 hours and 7 days counts slow as available.
GitHub sometimes delays scheduled runs; a skipped run shows as a gap, not as downtime.

The probe list lives in [`src/status.mjs`](src/status.mjs).

## Run it locally

Node 20 or later, no dependencies:

```bash
node src/status.mjs probe  --history data/history.jsonl   # probe once, append, prune to 7 days
node src/status.mjs render --history data/history.jsonl --out site
node --test test/*.test.mjs
```

Open `site/index.html` to see the page.

How the scheduling, history branch, alert emails and Pages deployment fit together: [docs/how-it-works.md](docs/how-it-works.md).
