# How the status page works

## Schedule

`.github/workflows/status.yml` probes, renders and deploys. `.github/workflows/ticker.yml` runs one job of about
5 h 50 min that dispatches `status.yml` every 5 minutes, then dispatches itself. Its hourly schedule restarts the
chain if it breaks. `GITHUB_TOKEN` may start `workflow_dispatch` runs, so no extra secret is needed.

The ticker exists because GitHub ran a plain `*/5` cron only every few hours, which left the page saying "every 5
minutes" while its last check was hours old.

To stop the checks, disable `ticker` and `status` under Actions.

## History

The `data` branch holds `history.jsonl`, one line per run, in a single commit that each run replaces. It is pruned to
7 days. `index.html` and `status.json` are rebuilt from it on every run.

## Alerts

After each probe, `node src/status.mjs alert` reads the history. It sends an email when a probe has failed two checks
in a row (once per outage) and again when the probe recovers. A single failed check never emails.

- Recipients: the repository variable `ALERT_EMAILS`, comma-separated.
- Sender: Resend, using the secret `RESEND_API_KEY`.
- Checks that email but are not on the page: the secret `PRIVATE_PROBES`, a JSON list of `{id, name, url}`. The history
  and the logs name them by id only.
  A check like this is up when it answers 200. If a failing answer holds `{"problems": ["..."]}`, the email lists them;
  they are asked for again when the email is sent and never written down. While such a check stays down, it emails again
  once a day. Add an address only once it is live: until it answers 200, it counts as down.
- A failed send marks the step failed, but the step is `continue-on-error`, so the page still updates.

## Setting it up on a new repository

1. Merge the workflows to `main`. The first run creates the `data` branch.
2. Optional: add the secret `SUPABASE_ANON_KEY` (the public anon key). Without it the database probe still works,
   since a 401 proves the API is answering.
3. Settings > Pages > Source: **GitHub Actions**.
4. Add the repository variable `PAGES_ENABLED=true`. The deploy job is skipped until then, so the schedule does not
   fail every 5 minutes before Pages exists.
5. For a custom domain: add a `CNAME` record pointing at `<org>.github.io`, set the domain under Settings > Pages,
   tick Enforce HTTPS once the certificate is issued, and verify the domain for the organization so no other account
   can claim it. With a GitHub Actions Pages source, the domain is this setting; a `CNAME` file in the site is ignored.
