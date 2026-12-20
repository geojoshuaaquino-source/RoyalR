import chromium from "@sparticuz/chromium";
import puppeteer from "puppeteer-core";
import tls from "node:tls";
import https from "node:https";

const allowedHost = (hostname) => hostname === "royalroad.com" || hostname === "www.royalroad.com";


async function probeRoyalRoadTls() {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: "www.royalroad.com",
      port: 443,
      servername: "www.royalroad.com",
      ALPNProtocols: ["h2", "http/1.1"],
      timeout: 8000,
    });
    const finish = (fn, value) => {
      socket.destroy();
      fn(value);
    };
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      finish(resolve, {
        host: "www.royalroad.com",
        port: 443,
        tls_version: socket.getProtocol(),
        cipher: socket.getCipher()?.name || null,
        alpn: socket.alpnProtocol || null,
        authorized: socket.authorized,
        authorization_error: socket.authorizationError || null,
        certificate: cert && Object.keys(cert).length ? {
          subject: cert.subject || null,
          issuer: cert.issuer || null,
          valid_from: cert.valid_from || null,
          valid_to: cert.valid_to || null,
          fingerprint_sha256: cert.fingerprint256 || null,
        } : null,
        note: "This reports negotiated TLS properties. It is not a JA3/JA4 ClientHello fingerprint; Vercel's serverless runtime does not expose the outbound ClientHello packet.",
      });
    });
    socket.once("timeout", () => finish(reject, new Error("TLS handshake timed out after 8 seconds.")));
    socket.once("error", error => finish(reject, error));
  });
}


async function probeRoyalRoadHttpTls(targetUrl) {
  return new Promise((resolve, reject) => {
    const request = https.get(targetUrl, {
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ALPNProtocols: ["http/1.1"],
      timeout: 12000,
      headers: {
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "User-Agent": "RoyalR diagnostics (TLS compatibility test)",
      },
    }, response => {
      const chunks = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const headers = {
          get: name => response.headers[String(name).toLowerCase()] || null,
        };
        resolve({
          status: response.statusCode || null,
          http_version: response.httpVersion || null,
          tls_version: response.socket.getProtocol(),
          cipher: response.socket.getCipher()?.name || null,
          alpn: response.socket.alpnProtocol || null,
          authorized: response.socket.authorized,
          final_url: targetUrl,
          diagnostics: responseDiagnostics({ status: response.statusCode, headers }, body),
          challenge_detected: isChallengePage({ headers }, body),
        });
      });
    });
    request.once("timeout", () => request.destroy(new Error("TLS-configured HTTP request timed out after 12 seconds.")));
    request.once("error", reject);
  });
}

async function fetchApiSh(path, params) {
  const key = process.env.APISH_API_KEY;
  if (!key) throw new Error("APISH_API_KEY is not configured.");
  const endpoint = new URL("https://api.api.sh/royalroad/v1/" + path);
  for (const [name, value] of Object.entries(params)) endpoint.searchParams.set(name, String(value));
  const response = await fetch(endpoint, {
    headers: { "x-api-key": key, "Accept": "application/json" },
    signal: AbortSignal.timeout(25000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success === false) {
    const error = data.error || ("API.SH returned HTTP " + response.status);
    const err = new Error(error);
    err.status = response.status;
    throw err;
  }
  return data;
}

function mapApiShFiction(data, url) {
  const stats = data.stats || {};
  const scores = data.scores || {};
  const tags = Array.isArray(data.tags) ? data.tags.map(tag => typeof tag === "string" ? tag : tag?.name).filter(Boolean) : [];
  const id = String(data.id || fictionId(url) || "");
  const canonical = data.canonical_url || data.url || url;
  const metrics = {
    views: stats.total_views ?? null,
    followers: stats.followers ?? null,
    favorites: stats.favorites ?? null,
    rating: scores.overall ?? null,
    rating_count: stats.ratings ?? null,
    review_count: data.reviews_count ?? null,
    chapters: data.chapter_count ?? (Array.isArray(data.chapters) ? data.chapters.length : null),
    pages: stats.pages ?? null,
    average_views: stats.average_views ?? null,
    raw_data: {
      word_count: stats.words ?? null,
      overall_score: scores.overall ?? null,
      style_score: scores.style ?? null,
      story_score: scores.story ?? null,
      grammar_score: scores.grammar ?? null,
      character_score: scores.character ?? null,
    },
  };
  const hasMetrics = Object.entries(metrics).some(([key, value]) => key !== "raw_data" && value !== null);
  return {
    ok: true,
    novel: {
      fiction_url: canonical,
      source_id: id,
      title: data.title || "Untitled Royal Road fiction",
      author_name: data.author?.name || null,
      description: data.description || null,
      published_at: data.first_chapter?.date ? String(data.first_chapter.date).slice(0, 10) : null,
      tags,
      genre: tags[0] || null,
      publication_status: data.status || null,
      chapter_count: metrics.chapters,
      page_count: metrics.pages,
    },
    metrics: hasMetrics ? metrics : null,
    note: hasMetrics ? null : "API.SH returned fiction metadata but no supported metrics.",
  };
}

function decode(value = "") {
  return value
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function cleanText(html = "") {
  return decode(html.replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

function meta(html, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp("<meta[^>]+(?:property|name)=[\\\"']" + escaped + "[\\\"'][^>]+content=[\\\"']([^\\\"']*)", "i"),
    new RegExp("<meta[^>]+content=[\\\"']([^\\\"']*)[\\\"'][^>]+(?:property|name)=[\\\"']" + escaped + "[\\\"']", "i"),
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) return decode(match[1]);
  }
  return null;
}

function jsonLd(html) {
  const scripts = [...html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const script of scripts) {
    try {
      const parsed = JSON.parse(script[1]);
      const entries = Array.isArray(parsed) ? parsed : [parsed];
      const found = entries.find(x => x && (x["@type"] === "Book" || x["@type"] === "CreativeWork" || x.name));
      if (found) return found;
    } catch {}
  }
  return {};
}

function extractMetric(text, labels) {
  for (const label of labels) {
    const re = new RegExp("\\b" + label + "\\b\\s*[:\\-]?\\s*([0-9][0-9,]*(?:\\.[0-9]+)?)", "i");
    const match = text.match(re);
    if (match) {
      const value = Number(match[1].replace(/,/g, ""));
      if (Number.isFinite(value)) return value;
    }
  }
  return null;
}

function responseDiagnostics(response, body = "") {
  const headers = {};
  for (const name of ["server", "cf-ray", "cf-mitigated", "content-type", "location", "retry-after"]) {
    const value = response.headers.get(name);
    if (value) headers[name] = value.slice(0, 200);
  }
  const sample = body.slice(0, 12000).toLowerCase();
  let protection = "none_detected";
  if (response.headers.get("cf-mitigated") === "challenge") protection = "cloudflare_challenge";
  else if (sample.includes("anubis") || sample.includes("techaro.lol-anubis-auth")) protection = "anubis_challenge";
  else if (response.status === 403) protection = "unclassified_403";
  else if (response.status === 429) protection = "rate_limited";
  return { protection, headers };
}


async function fetchRoyalRoadPage(targetUrl) {
  let browser;
  try {
    browser = await puppeteer.launch({
      args: chromium.args,
      defaultViewport: chromium.defaultViewport,
      executablePath: await chromium.executablePath(),
      headless: chromium.headless,
    });
    const page = await browser.newPage();
    page.setDefaultNavigationTimeout(6000);
    await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" });
    const response = await page.goto(targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: 6000,
    });
    if (!response) throw new Error("Chromium received no main-document response.");
    const headers = response.headers();
    const html = await page.content();
    return {
      status: response.status(),
      headers: { get: name => headers[String(name).toLowerCase()] || null },
      html,
      finalUrl: page.url(),
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

function isChallengePage(response, html = "") {
  const sample = html.slice(0, 30000).toLowerCase();
  return response.headers.get("cf-mitigated") === "challenge" ||
    sample.includes("challenge-platform") ||
    sample.includes("cf-chl-") ||
    sample.includes("techaro.lol-anubis-auth") ||
    sample.includes("anubis challenge") ||
    sample.includes("just a moment...");
}

function fictionId(url) {
  return url.match(/\/fiction\/(\d+)/i)?.[1] || null;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const publishableKey = process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (!token || !supabaseUrl || !publishableKey) {
    return res.status(401).json({ error: "Sign in is required to use the scraper." });
  }
  try {
    const authCheck = await fetch(supabaseUrl.replace(/\/$/, "") + "/auth/v1/user", {
      headers: { "apikey": publishableKey, "Authorization": "Bearer " + token },
      signal: AbortSignal.timeout(5000),
    });
    if (!authCheck.ok) return res.status(401).json({ error: "Your session is invalid or expired. Sign in again." });
  } catch {
    return res.status(503).json({ error: "Could not verify your session with Supabase." });
  }

  if (req.body?.mode === "diagnose_tls_http") {
    try {
      const result = await probeRoyalRoadHttpTls("https://www.royalroad.com/fictions/latest-updates");
      return res.status(200).json({
        ok: true,
        test: "Node HTTPS request explicitly constrained to TLS 1.3 and HTTP/1.1",
        result,
        note: "This is a compatibility comparison, not a browser impersonation or challenge bypass. The production scraper still uses Chromium and its own TLS stack.",
      });
    } catch (error) {
      return res.status(200).json({ ok: false, error: error?.message || "TLS-configured HTTP test failed." });
    }
  }

  if (req.body?.mode === "diagnose_tls") {
    try {
      const tls = await probeRoyalRoadTls();
      let http = null;
      try {
        const response = await fetchRoyalRoadPage("https://www.royalroad.com/fictions/latest-updates");
        http = {
          status: response.status,
          final_url: response.finalUrl,
          diagnostics: responseDiagnostics(response, response.html),
          challenge_detected: isChallengePage(response, response.html),
        };
      } catch (error) {
        http = { error: error?.message || "Browser request failed." };
      }
      return res.status(200).json({ ok: true, tls, http, diagnostic_scope: "TLS negotiation and HTTP response only; no CAPTCHA solving, fingerprint spoofing, or challenge bypass." });
    } catch (error) {
      return res.status(200).json({ ok: false, error: "TLS diagnostic failed: " + (error?.message || "unknown error") });
    }
  }

  if (req.body?.mode === "discover_latest_updates") {
    const requestedPage = Number(req.body?.page || 1);
    const page = Number.isInteger(requestedPage) ? Math.min(20, Math.max(1, requestedPage)) : 1;
    if (process.env.APISH_API_KEY) {
      try {
        const data = await fetchApiSh("list", { list: "latest-updates", page });
        const fictions = (data.fictions || []).map(item => ({
          url: item.url || (item.id ? "https://www.royalroad.com/fiction/" + item.id : null),
          title: item.title || null,
        })).filter(item => item.url);
        return res.status(200).json({ ok: true, page, source_url: "API.SH Royal Road latest-updates", fictions, provider: "api.sh", credits_used: data.credits_used ?? null });
      } catch (error) {
        console.error("API.SH Latest Updates error", error);
        return res.status(502).json({ ok: false, error: "The alternate Royal Road data provider failed: " + (error?.message || "unknown error") });
      }
    }
    const latestUrl = new URL("https://www.royalroad.com/fictions/latest-updates");
    if (page > 1) latestUrl.searchParams.set("page", String(page));
    try {
      const response = await fetchRoyalRoadPage(latestUrl.toString());
      const html = response.html;
      if (response.status === 403 || response.status === 429) {
        const diagnostics = responseDiagnostics(response, html);
        console.info("RoyalR Latest Updates fetch blocked", { status: response.status, ...diagnostics });
        return res.status(200).json({ ok: false, status: response.status, diagnostics, error: response.status === 403
          ? "Royal Road denied the Latest Updates request (HTTP 403). Configure APISH_API_KEY to use the supported alternate data provider."
          : "Royal Road rate-limited the Latest Updates request (HTTP 429). Wait before trying again or configure APISH_API_KEY." });
      }
      if (!response.ok) return res.status(200).json({ ok: false, status: response.status, error: "Royal Road returned HTTP " + response.status + " for Latest Updates." });
      if (isChallengePage(response, html)) {
        const diagnostics = responseDiagnostics(response, html);
        console.info("RoyalR Latest Updates browser challenge detected", { status: response.status, ...diagnostics });
        return res.status(200).json({ ok: false, status: response.status, diagnostics, error: "Royal Road returned an anti-bot challenge. Configure APISH_API_KEY for the alternate provider." });
      }
      if (!html || /captcha|verify you are human|access denied/i.test(cleanText(html).slice(0, 1200))) {
        return res.status(200).json({ ok: false, error: "Royal Road did not return a readable Latest Updates page." });
      }
      const found = new Map();
      for (const match of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']*\/fiction\/\d+(?:\/[^"'?#]*)?(?:\?[^"']*)?)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
        let fictionUrl;
        try { fictionUrl = new URL(decode(match[1]), "https://www.royalroad.com"); } catch { continue; }
        if (!allowedHost(fictionUrl.hostname) || !/^\/fiction\/\d+(?:\/|$)/i.test(fictionUrl.pathname)) continue;
        fictionUrl.search = ""; fictionUrl.hash = "";
        const canonical = "https://www.royalroad.com" + fictionUrl.pathname;
        const title = cleanText(match[2]).trim();
        if (!found.has(canonical)) found.set(canonical, { url: canonical, title: title || null });
      }
      return res.status(200).json({ ok: true, page, source_url: latestUrl.toString(), fictions: [...found.values()] });
    } catch (error) {
      const message = error?.name === "TimeoutError" ? "Chromium navigation timed out after 6 seconds." : "Could not fetch Latest Updates: " + (error?.message || "unknown network error");
      return res.status(200).json({ ok: false, error: message });
    }
  }

  const rawUrl = typeof req.body?.url === "string" ? req.body.url : "";
  let url;
  try { url = new URL(rawUrl); } catch { return res.status(400).json({ error: "Invalid URL." }); }
  if (!allowedHost(url.hostname) || !/^\/fiction\/\d+(?:\/|$)/i.test(url.pathname)) {
    return res.status(400).json({ error: "Only Royal Road fiction URLs are supported." });
  }
  url.search = "";
  url.hash = "";
  if (process.env.APISH_API_KEY) {
    try {
      const data = await fetchApiSh("fiction", { id: fictionId(url.toString()) });
      return res.status(200).json(mapApiShFiction(data, url.toString()));
    } catch (error) {
      console.error("API.SH fiction lookup error", error);
      return res.status(502).json({ ok: false, url: url.toString(), error: "Alternate Royal Road data provider failed: " + (error?.message || "unknown error") });
    }
  }
  try {
    const response = await fetchRoyalRoadPage(url.toString());
    const html = response.html;
    if (response.status === 403 || response.status === 429) {
      const diagnostics = responseDiagnostics(response, html);
      console.info("RoyalR fiction fetch blocked", { status: response.status, url: url.toString(), ...diagnostics });
      return res.status(200).json({
        ok: false, url: url.toString(), status: response.status, diagnostics,
        error: response.status === 403
          ? "Royal Road denied this request (HTTP 403). Configure APISH_API_KEY to use the supported alternate data provider."
          : "Royal Road rate-limited this request (HTTP 429). Wait before trying again or configure APISH_API_KEY.",
      });
    }
    if (!response.ok) return res.status(200).json({ ok: false, url: url.toString(), status: response.status, error: "Royal Road returned HTTP " + response.status + "." });
    if (isChallengePage(response, html)) {
      const diagnostics = responseDiagnostics(response, html);
      console.info("RoyalR fiction browser challenge detected", { status: response.status, url: url.toString(), ...diagnostics });
      return res.status(200).json({ ok: false, url: url.toString(), status: response.status, diagnostics, error: "Royal Road returned an anti-bot challenge. Configure APISH_API_KEY for the alternate provider." });
    }
    if (!html || /captcha|verify you are human|access denied/i.test(cleanText(html).slice(0, 1200))) {
      return res.status(200).json({ ok: false, url: url.toString(), error: "Royal Road did not return a readable fiction page." });
    }
    const ld = jsonLd(html);
    const text = cleanText(html);
    const title = meta(html, "og:title") || ld.name || (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ? cleanText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)[1]) : null);
    const author = typeof ld.author === "string" ? ld.author : ld.author?.name || null;
    const description = meta(html, "og:description") || ld.description || null;
    const published = ld.datePublished || meta(html, "article:published_time") || null;
    const tags = Array.isArray(ld.genre) ? ld.genre : (ld.genre ? [ld.genre] : []);
    const metrics = {
      views: extractMetric(text, ["Views", "Total Views"]),
      followers: extractMetric(text, ["Followers", "Follows"]),
      favorites: extractMetric(text, ["Favorites", "Favourites"]),
      rating: extractMetric(text, ["Rating", "Overall Rating"]),
      rating_count: extractMetric(text, ["Ratings", "Rating Count"]),
      review_count: extractMetric(text, ["Reviews", "Review Count"]),
      chapters: extractMetric(text, ["Chapters", "Chapter Count"]),
      pages: null,
      average_views: null,
    };
    const chapterMatch = text.match(/(Ongoing|Completed|Hiatus|Dropped|Stub)[\s|,]+(?:[\d,.]+\s*)?Chapters?/i);
    const status = chapterMatch?.[1] || null;
    const hasMetrics = Object.values(metrics).some(value => value !== null);
    return res.status(200).json({
      ok: true,
      novel: {
        fiction_url: url.toString(), source_id: fictionId(url.toString()),
        title: title?.replace(/\s*\|\s*Royal Road\s*$/i, "").trim() || "Untitled Royal Road fiction",
        author_name: author, description, published_at: published ? published.slice(0, 10) : null,
        tags, genre: tags[0] || null, publication_status: status,
        chapter_count: metrics.chapters, page_count: null,
      },
      metrics: hasMetrics ? metrics : null,
      note: hasMetrics ? null : "The page was readable, but no supported metric fields were detected. Novel metadata can still be saved.",
    });
  } catch (error) {
    const message = error?.name === "TimeoutError" ? "Chromium navigation timed out after 6 seconds." : "Could not fetch the Royal Road page: " + (error?.message || "unknown network error");
    return res.status(200).json({ ok: false, url: url.toString(), error: message });
  }
}
