// Instagram Reel resolver.
//
// Given a public Instagram reel/post URL, resolve it to a direct, downloadable
// video URL plus a little metadata (thumbnail, caption, author), the way a
// logged-out visitor's browser does. In order:
//
//   1. Ask `/api/graphql` for the post directly — a single request, no page
//      load needed.
//   2. Load the reel page, then its embed page. Each either carries the media
//      inline or hands out tokens to retry the GraphQL query with.
//
// This only works for PUBLIC content — private accounts require a logged-in
// session and are intentionally out of scope.
//
// History:
// - Until late 2026 the shortcode query could be POSTed to `/graphql/query`
//   with only an anonymous csrftoken. Instagram now answers that with 401
//   `{"require_login": true}`, so queries go to `/api/graphql`, which wants an
//   `lsd` token (header `X-FB-LSD` + form field `lsd`).
// - The token used to be scraped from the homepage. From cloud-hosting IPs the
//   homepage answers with a 302 to the login page, which broke every download
//   in production. The endpoint only checks that header and form field carry
//   the SAME token, so we now generate one ourselves and need no page at all.

import { upstreamFetch } from './upstream';

/** Instagram's public web app id — sent as X-IG-App-ID on web API calls. */
const IG_APP_ID = '936619743392459';

/** Sent as X-ASBD-ID by the logged-out web app on `/api/graphql` calls. */
const IG_ASBD_ID = '359341';

// The persisted GraphQL query the logged-out desktop post page itself runs,
// keyed by numeric media id → xig_polaris_media.if_not_gated_logged_out.
// Instagram rotates doc_ids periodically; if resolution starts failing
// site-wide, this is the first thing to refresh (grab the current value from a
// logged-out browser's network tab, or from an up-to-date scraper like yt-dlp
// or instaloader).
const MEDIA_ID_QUERY = {
  docId: '27130156389949648',
  friendlyName: 'PolarisLoggedOutDesktopWWWPostRootContentQuery',
} as const;

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/** Keeps a stalled Instagram request from hanging the serverless function. */
const REQUEST_TIMEOUT_MS = 10_000;

export interface ReelMedia {
  shortcode: string;
  videoUrl: string;
  thumbnailUrl: string | null;
  caption: string;
  author: string | null;
  /** A friendly, filesystem-safe filename (without extension). */
  filename: string;
}

export class ReelError extends Error {
  status: number;
  constructor(message: string, status = 422) {
    super(message);
    this.name = 'ReelError';
    this.status = status;
  }
}

/**
 * Extract the shortcode from any of Instagram's shareable URL shapes:
 *   instagram.com/reel/{code}/          instagram.com/reels/{code}/
 *   instagram.com/p/{code}/             instagram.com/tv/{code}/
 *   instagram.com/{user}/reel/{code}/   (and share/… redirect links)
 */
export function extractShortcode(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;

  let url: URL;
  try {
    url = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
  } catch {
    return null;
  }

  const host = url.hostname.replace(/^www\./, '');
  if (!/(^|\.)instagram\.com$/.test(host)) return null;

  const segments = url.pathname.split('/').filter(Boolean);
  const kinds = new Set(['reel', 'reels', 'p', 'tv']);
  const idx = segments.findIndex((s) => kinds.has(s));
  if (idx === -1 || !segments[idx + 1]) return null;

  const code = segments[idx + 1];
  // Shortcodes are drawn from the URL-safe base64 alphabet.
  return /^[A-Za-z0-9_-]+$/.test(code) ? code : null;
}

/** CDN hosts we are willing to stream from in the download proxy. */
export function isAllowedMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host.endsWith('.cdninstagram.com') ||
    host.endsWith('.fbcdn.net') ||
    host === 'cdninstagram.com'
  );
}

function safeFilename(shortcode: string, author: string | null): string {
  const base = [author, shortcode].filter(Boolean).join('-') || 'reel';
  return base.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80);
}

/**
 * Shortcodes are the numeric media id written in a URL-safe base64 alphabet.
 * Longer codes (private/"only followers" shares) carry an extra suffix that is
 * not part of the id.
 */
const SHORTCODE_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function shortcodeToMediaId(shortcode: string): string | null {
  const code = shortcode.length > 28 ? shortcode.slice(0, -28) : shortcode;
  let id = 0n;
  for (const ch of code) {
    const idx = SHORTCODE_ALPHABET.indexOf(ch);
    if (idx === -1) return null;
    id = id * 64n + BigInt(idx);
  }
  return id === 0n ? null : id.toString();
}

interface WebSession {
  lsdToken: string;
  /** Anonymous cookies handed out by an Instagram page, if we loaded one. */
  cookie: string;
  csrfToken: string;
}

/**
 * A session that needs no request to Instagram: `/api/graphql` accepts any
 * `lsd` token from a logged-out caller as long as the `X-FB-LSD` header and
 * the `lsd` form field agree.
 */
function selfIssuedSession(): WebSession {
  let lsdToken = '';
  for (let i = 0; i < 11; i++) {
    lsdToken += SHORTCODE_ALPHABET[Math.floor(Math.random() * SHORTCODE_ALPHABET.length)];
  }
  return { lsdToken, cookie: '', csrfToken: '' };
}

interface WebPage {
  html: string;
  /** Tokens the page handed out, when it carried an `lsd` token. */
  session: WebSession | null;
}

/** Load an Instagram page the way a logged-out browser navigation would. */
async function fetchPage(url: string): Promise<WebPage | null> {
  const res = await upstreamFetch(url, {
    headers: {
      'User-Agent': DESKTOP_UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
    },
    // A redirect here means "log in first" — following it gains nothing.
    redirect: 'manual',
    cache: 'no-store',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    console.warn(`[reels] ${url} returned ${res.status}`);
    return null;
  }

  const pairs: string[] = [];
  let csrfToken = '';
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [pair] = c.split(';');
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    pairs.push(`${name}=${value}`);
    if (name === 'csrftoken') csrfToken = value;
  }

  const html = await res.text();
  const lsdToken =
    html.match(/\["LSD",\[\],\{"token":"([^"]+)"/)?.[1] ??
    html.match(/"lsd":\{"token":"([^"]+)"/)?.[1] ??
    '';
  return {
    html,
    session: lsdToken ? { lsdToken, cookie: pairs.join('; '), csrfToken } : null,
  };
}

/**
 * POST a persisted query to Instagram's logged-out `/api/graphql` endpoint,
 * the way the anonymous web app does. Returns the parsed JSON body (which may
 * still carry an `errors` array) or null on a transport/HTTP failure.
 */
async function postGraphql(
  session: WebSession,
  shortcode: string,
  query: { docId: string; friendlyName: string },
  variables: Record<string, unknown>
): Promise<any | null> {
  const body = new URLSearchParams({
    lsd: session.lsdToken,
    fb_api_caller_class: 'RelayModern',
    fb_api_req_friendly_name: query.friendlyName,
    server_timestamps: 'true',
    doc_id: query.docId,
    variables: JSON.stringify(variables),
  });

  const headers: Record<string, string> = {
    'User-Agent': DESKTOP_UA,
    Accept: '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Content-Type': 'application/x-www-form-urlencoded',
    Origin: 'https://www.instagram.com',
    Referer: `https://www.instagram.com/reel/${shortcode}/`,
    'X-IG-App-ID': IG_APP_ID,
    'X-ASBD-ID': IG_ASBD_ID,
    'X-IG-WWW-Claim': '0',
    'X-FB-LSD': session.lsdToken,
    'X-FB-Friendly-Name': query.friendlyName,
    'X-Requested-With': 'XMLHttpRequest',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
  };
  if (session.cookie) headers.Cookie = session.cookie;
  if (session.csrfToken) headers['X-CSRFToken'] = session.csrfToken;

  const res = await upstreamFetch('https://www.instagram.com/api/graphql', {
    method: 'POST',
    headers,
    body: body.toString(),
    cache: 'no-store',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const text = await res.text();
  if (!res.ok) {
    console.warn(
      `[reels] ${query.friendlyName} ${shortcode}: HTTP ${res.status} ${text.slice(0, 200)}`
    );
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    console.warn(
      `[reels] ${query.friendlyName} ${shortcode}: non-JSON body ${text.slice(0, 120)}`
    );
    return null;
  }
}

/** Pull a downloadable reel out of Instagram's Polaris web-info media item. */
function mediaFromItem(shortcode: string, item: any): ReelMedia {
  // Reels are single videos; carousels nest their media one level down.
  const videoItem =
    item?.video_versions?.length
      ? item
      : item?.carousel_media?.find((m: any) => m?.video_versions?.length);
  const videoUrl: string | undefined = videoItem?.video_versions?.[0]?.url;
  if (!videoUrl) {
    throw new ReelError('That post has no video — reels and video posts only.', 422);
  }

  const author: string | null = item?.user?.username ?? null;
  const thumb =
    (videoItem?.image_versions2?.candidates ?? item?.image_versions2?.candidates)?.[0]?.url ??
    null;
  return {
    shortcode,
    videoUrl,
    thumbnailUrl: thumb,
    caption: item?.caption?.text ?? '',
    author,
    filename: safeFilename(shortcode, author),
  };
}

/**
 * Turn an `xig_polaris_media` object — as returned by the GraphQL query and
 * inlined in the logged-out reel page — into a reel, or null if it is absent.
 */
function mediaFromPolaris(shortcode: string, media: any): ReelMedia | null {
  const item = media?.if_not_gated_logged_out;
  if (item) return mediaFromItem(shortcode, item);
  if (media?.gating_ruling) {
    // Age/region/"followers only" gates need a logged-in viewer.
    throw new ReelError(
      'That reel can only be viewed when logged in to Instagram, so it cannot be downloaded here.',
      403
    );
  }
  return null;
}

/** The query the logged-out desktop post page itself runs, keyed by media id. */
async function resolveViaGraphql(session: WebSession, shortcode: string): Promise<ReelMedia | null> {
  const mediaId = shortcodeToMediaId(shortcode);
  if (!mediaId) return null;

  const data = await postGraphql(session, shortcode, MEDIA_ID_QUERY, { media_id: mediaId });
  const media = mediaFromPolaris(shortcode, data?.data?.xig_polaris_media);
  if (!media) {
    console.warn(
      `[reels] graphql ${shortcode}: no media ${JSON.stringify(data?.errors?.[0] ?? data ?? null).slice(0, 200)}`
    );
  }
  return media;
}

/** Depth-first search of parsed JSON for the first value stored under `key`. */
function findKey(node: unknown, key: string): unknown {
  if (!node || typeof node !== 'object') return undefined;
  if (!Array.isArray(node) && key in node) return (node as Record<string, unknown>)[key];
  for (const value of Object.values(node)) {
    const found = findKey(value, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The logged-out reel page inlines the same `xig_polaris_media` as the query. */
function resolveFromReelPage(shortcode: string, html: string): ReelMedia | null {
  const scripts = html.matchAll(/<script type="application\/json"[^>]*>([\s\S]*?)<\/script>/g);
  for (const [, json] of scripts) {
    if (!json.includes('xig_polaris_media')) continue;
    try {
      const media = mediaFromPolaris(shortcode, findKey(JSON.parse(json), 'xig_polaris_media'));
      if (media) return media;
    } catch (e) {
      if (e instanceof ReelError) throw e;
    }
  }
  return null;
}

/** The embed page inlines the video url as an escaped JSON blob. */
function resolveFromEmbedPage(shortcode: string, html: string): ReelMedia | null {
  const videoUrl =
    matchJsonString(html, 'video_url') ??
    matchMeta(html, 'og:video') ??
    matchMeta(html, 'og:video:secure_url');
  if (!videoUrl) return null;

  const author = matchJsonString(html, 'username');
  return {
    shortcode,
    videoUrl,
    thumbnailUrl: matchJsonString(html, 'display_url') ?? matchMeta(html, 'og:image'),
    caption: '',
    author,
    filename: safeFilename(shortcode, author),
  };
}

function matchMeta(html: string, property: string): string | null {
  const re = new RegExp(
    `<meta[^>]+property=["']${property}["'][^>]+content=["']([^"']+)["']`,
    'i'
  );
  const m = html.match(re);
  return m ? decodeHtml(m[1]) : null;
}

function matchJsonString(html: string, key: string): string | null {
  // Handles both plain and backslash-escaped JSON found in embed HTML.
  const re = new RegExp(`\\\\?"${key}\\\\?":\\\\?"((?:[^"\\\\]|\\\\.)*?)\\\\?"`);
  const m = html.match(re);
  if (!m) return null;

  // The blob is JSON nested inside a JSON string, so a value can be escaped
  // twice (`https:\\\/\\\/…`). Unescape once per level.
  let value = m[1];
  for (let level = 0; level < 2 && value.includes('\\'); level++) {
    try {
      value = JSON.parse(`"${value}"`);
    } catch {
      break;
    }
  }
  return decodeHtml(value);
}

function decodeHtml(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/** Resolve a reel URL to a downloadable video + metadata. */
export async function resolveReel(inputUrl: string): Promise<ReelMedia> {
  const shortcode = extractShortcode(inputUrl);
  if (!shortcode) {
    throw new ReelError('Please paste a valid Instagram reel or post link.', 400);
  }

  // A ReelError from a strategy means it reached the post and got a definite
  // answer ("no video", "login required"), so it propagates. Anything else is
  // a blocked or changed endpoint: log it and move on to the next strategy.
  const attempt = async <T>(label: string, fn: () => Promise<T | null> | T | null) => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ReelError) throw e;
      console.warn(`[reels] ${label} ${shortcode}: ${(e as Error)?.message ?? e}`);
      return null;
    }
  };

  // 1) One request, no page load.
  const direct = await attempt('graphql', () => resolveViaGraphql(selfIssuedSession(), shortcode));
  if (direct) return direct;

  // 2) Pages that either carry the media inline or hand out real tokens.
  const pages = [
    { url: `https://www.instagram.com/reel/${shortcode}/`, extract: resolveFromReelPage },
    { url: `https://www.instagram.com/reel/${shortcode}/embed/captioned/`, extract: resolveFromEmbedPage },
  ];
  for (const { url, extract } of pages) {
    const page = await attempt('page', () => fetchPage(url));
    if (!page) continue;

    const inline = await attempt('inline', () => extract(shortcode, page.html));
    if (inline) return inline;

    const session = page.session;
    if (session) {
      const viaTokens = await attempt('graphql', () => resolveViaGraphql(session, shortcode));
      if (viaTokens) return viaTokens;
    }
  }

  throw new ReelError(
    'Could not fetch that reel. It may be private or removed, or Instagram is blocking our server right now. Please try again.',
    502
  );
}
