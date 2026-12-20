# RoyalR Playwright Collector

A separate Node.js worker that collects publicly displayed Royal Road fiction statistics and stores them in the existing RoyalR Supabase tables.

## What it collects

- Fiction title and author
- Publication date and status, when present
- Total views, average views, followers, favorites
- Rating, rating count, pages, and chapters

Unavailable fields are stored as null and listed in `missing_fields`. The collector does not collect chapter/story text.

## Run through GitHub Actions

1. In GitHub repository settings, add these Actions secrets:
   - `SUPABASE_URL`: your Supabase project URL.
   - `SUPABASE_SERVICE_ROLE_KEY`: the Supabase service-role key. Keep this secret; never use it in the browser.
   - `ROYALR_USER_ID`: the UUID of the authenticated RoyalR user who owns the collected records.
2. Open **Actions → Collect Royal Road statistics → Run workflow**.
3. Paste up to 25 Royal Road fiction URLs, one per line.
4. Open the completed workflow run and download the `royalroad-statistics-json` artifact. It contains the collected records and any per-URL errors.
5. Check the RoyalR `ingestion_runs`, `ingestion_run_errors`, `novels`, and `metric_snapshots` tables.

The JSON artifact is retained by GitHub Actions for 14 days. Each run accepts up to 25 URLs; for a 200-novel dataset, run eight batches and combine the resulting JSON files. The collector does not automatically combine separate runs.

Each profile is saved as it is processed, so a later failure does not discard earlier successful records.

## Local run

From the repository root:

```sh
cd collector
npm install
npx playwright install chromium
```

Set `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ROYALR_USER_ID`, and `COLLECTOR_URLS`, then run:

```sh
npm run collect
```

## Safety and operating limits

- Only `www.royalroad.com/fiction/{id}` and `royalroad.com/fiction/{id}` URLs are accepted.
- Maximum 25 URLs per run.
- Requests are spaced by approximately 4–6 seconds.
- HTTP 403, HTTP 429, CAPTCHA, and browser challenges stop collection; the collector does not attempt to bypass them.
- The service-role key is used only by the server-side worker.
