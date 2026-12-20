import { createClient } from "@supabase/supabase-js";
import { chromium } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";

const MAX_URLS = 25;
const MIN_DELAY_MS = 4000;
const MAX_DELAY_MS = 6000;
const USER_ID = process.env.ROYALR_USER_ID;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!USER_ID || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("Missing ROYALR_USER_ID, SUPABASE_URL, or SUPABASE_SERVICE_ROLE_KEY.");
}

const rawUrls = process.env.COLLECTOR_URLS ?? "";
const urls = [...new Set(rawUrls.split(/\s+/).map((value) => value.trim()).filter(Boolean))];

if (urls.length === 0) throw new Error("Provide at least one Royal Road fiction URL.");
if (urls.length > MAX_URLS) throw new Error(`Maximum ${MAX_URLS} URLs per run; received ${urls.length}.`);

function normalizeFictionUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid URL: ${value}`);
  }

  if (!["royalroad.com", "www.royalroad.com"].includes(url.hostname) ||
      !/^\/fiction\/\d+(?:\/|$)/i.test(url.pathname)) {
    throw new Error(`Unsupported URL: ${value}`);
  }
  url.hostname = "www.royalroad.com";
  url.protocol = "https:";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function parseNumber(value) {
  if (!value) return null;
  const parsed = Number(value.replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function metricFromText(text, labels) {
  for (const label of labels) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = text.match(new RegExp(
      `(?:^|\\n)\\s*(?:\\*\\s*)?${escaped}\\s*:?\\s*(?:\\n\\s*(?:\\*\\s*)?)?([\\d,]+(?:\\.\\d+)?)`,
      "i"
    ));
    if (match) return parseNumber(match[1]);
  }
  return null;
}

function extractProfile(text, title, author, url, publishedAt) {
  const metrics = {
    views: metricFromText(text, ["Total Views", "Views"]),
    average_views: metricFromText(text, ["Average Views", "Avg Views"]),
    followers: metricFromText(text, ["Followers", "Follows"]),
    favorites: metricFromText(text, ["Favorites", "Favourites"]),
    rating_count: metricFromText(text, ["Ratings", "Rating Count"]),
    pages: metricFromText(text, ["Pages", "Total Pages"]),
    chapters: metricFromText(text, ["Chapters", "Total Chapters"]),
    rating: metricFromText(text, ["Average Rating", "Overall Rating", "Rating"]),
  };

  const statusMatch = text.match(/\b(ONGOING|COMPLETED|HIATUS|DROPPED|STUB)\b/i);
  const fictionId = url.match(/\/fiction\/(\d+)/i)?.[1] ?? null;

  return {
    novel: {
      source_id: fictionId,
      fiction_url: url,
      title: title?.trim() || "Untitled Royal Road fiction",
      author_name: author?.trim() || null,
      published_at: publishedAt || null,
      tags: [],
      genre: null,
      publication_status: statusMatch?.[1]?.toLowerCase() ?? null,
      chapter_count: metrics.chapters,
      page_count: metrics.pages,
    },
    metrics,
  };
}

async function scrapeOne(page, url) {
  const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  if (!response) throw new Error("No main-document response.");
  if (response.status() === 403 || response.status() === 429) {
    throw new Error(`Royal Road returned HTTP ${response.status()}; stopping rather than retrying or attempting to bypass protection.`);
  }
  if (!response.ok()) throw new Error(`Royal Road returned HTTP ${response.status()}.`);

  await page.locator("body").waitFor({ state: "visible", timeout: 10000 });
  const bodyText = await page.locator("body").innerText();
  if (/verify you are human|captcha|just a moment\.\.\.|cloudflare.*challenge/i.test(bodyText.slice(0, 3000))) {
    throw new Error("A browser challenge or CAPTCHA was detected. Collection stopped; no challenge bypass is attempted.");
  }

  const title = await page.locator("h1").first().textContent().catch(() => null);
  const author = await page.locator('a[href^="/profile/"]').first().textContent().catch(() => null);
  const publishedAt = await page.locator('meta[property="article:published_time"], meta[itemprop="datePublished"]')
    .first().getAttribute("content").catch(() => null);

  return extractProfile(bodyText, title, author, url, publishedAt?.slice(0, 10) ?? null);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const { data: run, error: runError } = await supabase
  .from("ingestion_runs")
  .insert({
    user_id: USER_ID,
    source_type: "playwright_collector",
    source_label: "Royal Road Playwright collection",
    records_seen: urls.length,
  })
  .select("id")
  .single();

if (runError) throw runError;

let created = 0;
let updated = 0;
let failed = 0;
let browser;
const records = [];
const errors = [];

try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    locale: "en-US",
    userAgent: "RoyalR-StatsCollector/1.0 (personal research; statistics only)",
  });
  const page = await context.newPage();

  for (let index = 0; index < urls.length; index += 1) {
    let url = urls[index];
    try {
      url = normalizeFictionUrl(urls[index]);
      const { novel, metrics } = await scrapeOne(page, url);

      const { data: existing, error: lookupError } = await supabase
        .from("novels")
        .select("id")
        .eq("user_id", USER_ID)
        .eq("fiction_url", url)
        .maybeSingle();

      if (lookupError) throw lookupError;

      const { data: savedNovel, error: novelError } = await supabase
        .from("novels")
        .upsert({ ...novel, user_id: USER_ID, last_seen_at: new Date().toISOString() }, {
          onConflict: "user_id,fiction_url",
        })
        .select("id")
        .single();

      if (novelError) throw novelError;

      const metricValues = {
        views: metrics.views,
        average_views: metrics.average_views,
        followers: metrics.followers,
        favorites: metrics.favorites,
        rating: metrics.rating,
        rating_count: metrics.rating_count,
        review_count: null,
        pages: metrics.pages,
        chapters: metrics.chapters,
      };
      const missingFields = Object.entries(metricValues)
        .filter(([, value]) => value === null)
        .map(([key]) => key);
      const hasAnyMetric = Object.values(metricValues).some((value) => value !== null);
      const collectedAt = new Date().toISOString();
      const collectionStatus = !hasAnyMetric ? "failed" : missingFields.length ? "partial" : "success";

      const { error: snapshotError } = await supabase.from("metric_snapshots").insert({
        user_id: USER_ID,
        novel_id: savedNovel.id,
        source_type: "playwright",
        source_reference: url,
        ...metricValues,
        collection_status: collectionStatus,
        missing_fields: missingFields,
        raw_data: { collector: "royalr-playwright", collected_at: collectedAt },
      });
      if (snapshotError) throw snapshotError;

      if (existing?.id) updated += 1;
      else created += 1;

      records.push({
        novel,
        metrics: metricValues,
        collection_status: collectionStatus,
        missing_fields: missingFields,
        collected_at: collectedAt,
      });
      console.log(`[${index + 1}/${urls.length}] Saved: ${novel.title} (${missingFields.length} missing fields)`);
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      errors.push({ input: urls[index], normalized_url: url, message });
      console.error(`[${index + 1}/${urls.length}] Failed: ${url}: ${message}`);

      const { error: logError } = await supabase.from("ingestion_run_errors").insert({
        user_id: USER_ID,
        run_id: run.id,
        row_number: index + 1,
        fiction_url: url,
        error_code: "COLLECTION_FAILED",
        error_message: message.slice(0, 1000),
      });
      if (logError) console.error("Could not save ingestion error:", logError.message);

      if (/challenge|CAPTCHA|HTTP 403|HTTP 429/i.test(message)) break;
    }

    if (index < urls.length - 1) {
      const delay = MIN_DELAY_MS + Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS + 1));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  await context.close();
} finally {
  if (browser) await browser.close().catch(() => {});
  const status = failed === 0 ? "completed" : (created + updated > 0 ? "completed_with_errors" : "failed");
  const finishedAt = new Date().toISOString();

  const { error: finishError } = await supabase.from("ingestion_runs").update({
    finished_at: finishedAt,
    records_created: created,
    records_updated: updated,
    records_skipped: 0,
    failures: failed,
    run_status: status,
  }).eq("id", run.id);
  if (finishError) console.error("Could not finalize ingestion run:", finishError.message);

  await mkdir("output", { recursive: true });
  const outputPath = `output/royalroad-stats-${finishedAt.replace(/[:.]/g, "-")}.json`;
  const exportData = {
    schema_version: 1,
    source: "Royal Road public fiction statistics",
    generated_at: finishedAt,
    ingestion_run_id: run.id,
    summary: { requested: urls.length, created, updated, failed, status },
    records,
    errors,
  };
  await writeFile(outputPath, JSON.stringify(exportData, null, 2), "utf8");
  console.log(`JSON export written to ${outputPath}`);
  console.log(JSON.stringify(exportData.summary));
}
