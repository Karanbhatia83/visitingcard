# Card Scanner

Scan a business card with your phone camera. An AI vision model reads the
details, you review and edit, and the contact is saved both in the app and to
your Google Contacts. Built mobile-first with large, senior-friendly UI.

---

## Features

- **Camera-first scanning** — capture a card, the AI extracts name, company,
  designation, mobile/office numbers, emails, website, LinkedIn, address, notes.
- **Review & edit** before saving, with multi-value phone/email fields.
- **Google Contacts sync** — create, update, and delete via the People API.
- **Duplicate detection** — checks your local store *and* Google Contacts by
  email and phone, then lets you update the existing record or save as new.
- **Contact management** — search, sort, filter, edit, delete, view card image.
- **Export** — CSV, Excel (`.xlsx`), and vCard (`.vcf`), all contacts or one.
- **PWA** — installable, offline shell, app-shell caching.
- **Security** — Google OAuth, per-user authorization on every query, request
  validation (Zod), per-user scan rate limiting, audit logging.

## Tech stack

Next.js 14 (App Router) · React · TypeScript · Tailwind CSS · shadcn/ui-style
components · Prisma + PostgreSQL · Auth.js v5 (Google OAuth) · S3-compatible
storage (Cloudflare R2 or AWS S3) · AI vision (Anthropic / OpenAI / Gemini) ·
Netlify hosting.

## Architecture at a glance

**Scan flow:** the browser downscales and lightly enhances the photo on-device,
then `POST`s it to `/api/scan`. The server stores the image in object storage,
sends it to the configured vision model, and saves a `Scan` row with the
structured JSON. You're routed to `/review/[scanId]` to confirm.

**OCR approach (important):** there is no separate Tesseract/OpenCV pipeline.
A multimodal vision model performs OCR **and** field extraction in one step from
the photo — this is more accurate on real-world cards (logos, multi-column
layouts, stylised type) than classic OCR + regex. The strict extraction schema
and prompt live in `src/lib/ai/prompt.ts`; the provider abstraction is in
`src/lib/ai/`.

**Auth:** Auth.js v5 with a JWT session and the Prisma adapter. The Google scope
includes `.../auth/contacts` with offline access so a refresh token is stored;
`src/lib/google/tokens.ts` refreshes the access token on demand. Edge middleware
(`src/middleware.ts`) protects `/scan`, `/review`, `/contacts`, `/settings`.

**Storage:** images live under `cards/{userId}/...`. They're served through
`/api/image` (ownership-checked) which redirects to a signed URL, or directly
from `S3_PUBLIC_BASE_URL` if your bucket is public.

## Screens

Landing · Sign in · Scanner · Processing (inline) · Review · Duplicate
resolution (dialog) · Contact list · Contact detail · Edit contact · Settings.

---

## Setup

### Prerequisites

- Node.js 20+
- A PostgreSQL database (Neon or Supabase recommended for serverless pooling)
- A Google Cloud project (OAuth credentials + People API)
- An S3-compatible bucket (Cloudflare R2 or AWS S3)
- An API key for one AI provider (Anthropic, OpenAI, or Gemini)

### 1. Install

```bash
npm install
cp .env.example .env   # then fill in the values below
```

### 2. Database

Set both URLs in `.env`:

- `DATABASE_URL` — pooled connection (PgBouncer/Neon pooler) used at runtime.
- `DIRECT_URL` — direct connection used only for migrations.

Create the schema with either:

```bash
npm run db:push        # fastest: pushes the schema, no migration history
# or
npm run db:migrate     # applies prisma/migrations/0001_init
```

### 3. Google OAuth + People API

1. Google Cloud Console → **APIs & Services → Library** → enable **People API**.
2. **Credentials → Create credentials → OAuth client ID → Web application**.
3. Authorised redirect URIs:
   - `http://localhost:3000/api/auth/callback/google` (local)
   - `https://YOUR-SITE.netlify.app/api/auth/callback/google` (production)
4. On the OAuth consent screen add the scope
   `https://www.googleapis.com/auth/contacts` (plus the default
   `userinfo.email` / `userinfo.profile`). While the app is in "Testing", add
   your Google account as a test user.
5. Put the client ID/secret in `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.

### 4. AI provider

Set `AI_PROVIDER` to `anthropic`, `openai`, or `gemini`, then provide the
matching key and model. **Verify the model name against what your account can
access** — defaults are placeholders:

```
AI_PROVIDER="anthropic"
ANTHROPIC_API_KEY="..."   ANTHROPIC_MODEL="claude-sonnet-4-6"
OPENAI_API_KEY="..."      OPENAI_MODEL="gpt-4o"
GEMINI_API_KEY="..."      GEMINI_MODEL="gemini-1.5-pro"
```

### 5. Object storage (R2 or S3)

```
S3_ENDPOINT="https://<accountid>.r2.cloudflarestorage.com"  # R2
S3_REGION="auto"            # "auto" for R2; e.g. "us-east-1" for AWS
S3_BUCKET="business-cards"
S3_ACCESS_KEY_ID="..."
S3_SECRET_ACCESS_KEY="..."
S3_PUBLIC_BASE_URL=""        # set if the bucket is public; else leave blank
```

For AWS S3, use the standard regional endpoint and region. CORS isn't required
because uploads happen server-side.

### 6. Auth secret

```bash
openssl rand -base64 32      # put the result in AUTH_SECRET
```

Set `NEXTAUTH_URL` to your local or production base URL (no trailing slash).

### 7. Run locally

```bash
npm run dev
# http://localhost:3000
```

---

## Deploy to Netlify

This is a server-rendered Next.js app, so deploy from Git (drag-and-drop of a
static folder will not work).

1. Push this project to a Git repository and **Add a new site → Import** it in
   Netlify. The included `netlify.toml` sets the build command
   (`npm run build`) and the official `@netlify/plugin-nextjs`.
2. In **Site settings → Environment variables**, add every variable from
   `.env.example` (set `NEXTAUTH_URL` to your `https://...netlify.app` URL).
3. Add the production redirect URI to your Google OAuth client (step 3 above).
4. Ensure the database schema is applied (`npm run db:push` against your prod
   database, or `db:migrate`).
5. Deploy. `prisma generate` runs automatically on build.

---

## Environment variables

| Variable | Purpose |
| --- | --- |
| `NEXTAUTH_URL` | Public base URL (no trailing slash) |
| `AUTH_SECRET` | Session encryption secret (`openssl rand -base64 32`) |
| `DATABASE_URL` | Pooled Postgres URL (runtime) |
| `DIRECT_URL` | Direct Postgres URL (migrations) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth credentials |
| `AI_PROVIDER` | `anthropic` \| `openai` \| `gemini` |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` | Anthropic key + vision model |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | OpenAI key + vision model |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | Gemini key + vision model |
| `S3_ENDPOINT` / `S3_REGION` / `S3_BUCKET` | Object storage location |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | Storage credentials |
| `S3_PUBLIC_BASE_URL` | Optional public image base; blank = signed URLs |
| `RATE_LIMIT_SCANS_PER_HOUR` | Per-user scan cap (default 60) |

## Scripts

| Script | Action |
| --- | --- |
| `npm run dev` | Start the dev server |
| `npm run build` | `prisma generate` + `next build` |
| `npm start` | Start the production server |
| `npm run db:push` | Push schema to the database |
| `npm run db:migrate` | Apply migrations (`migrate deploy`) |
| `npm run db:studio` | Open Prisma Studio |

## Project structure

```
src/
  app/
    page.tsx                  Landing
    (auth)/signin/            Sign in
    scan/                     Camera + scan
    review/[scanId]/          Review extracted details
    contacts/                 List (search/sort/filter/export)
    contacts/[id]/            Detail
    contacts/[id]/edit/       Edit
    settings/                 Google sync, export, install, sign out
    api/                      scan, contacts, duplicates, export, image,
                              settings, google/resync, auth
  components/                 UI + feature components (camera, forms, nav)
  lib/
    ai/                       Provider abstraction + extraction prompt
    google/                   People API + token refresh
    contact-service.ts        Save/update/delete/sync/resync + dedup
    storage.ts export.ts validation.ts rate-limit.ts audit.ts
prisma/schema.prisma          Data model
prisma/migrations/            SQL migration
public/                       manifest, service worker, offline page, icons
```

---

## Known limitations & honest notes

- **Run a build locally first.** The codebase is complete and internally
  consistent, but a full `next build` was not executed in the authoring
  environment. Run `npm install && npm run build` once and fix any minor
  environment-specific issues before going live.
- **Auto-crop / perspective correction is light.** The client downscales and
  enhances the image; it does not do four-corner perspective warp. A drop-in
  hook is documented in `src/lib/image.ts` (e.g. add `jscanify`/`opencv.js`
  there without touching the scan flow). Modern vision models tolerate mild
  skew well.
- **Push notifications are scaffolding.** `public/sw.js` includes working
  `push`/`notificationclick` handlers, but delivery requires server-side Web
  Push (VAPID keys) and a stored `PushSubscription`, which are not wired up.
- **Background sync is a placeholder.** The `sync` handler resolves cleanly;
  replaying offline writes needs an IndexedDB queue you can add later.
- **Confirm AI model names and SDK versions.** Model identifiers are
  configurable via env vars — set ones your account can use. Dependency
  versions use caret ranges; `npm install` resolves the latest compatible.
- **Image serving.** With a private bucket, images are streamed via signed URLs
  through `/api/image`. Set `S3_PUBLIC_BASE_URL` only if your bucket is public.

---

## Bonus utility: Instagram Reel Downloader

A standalone, no-login tool lives at **`/reels`** for saving public Instagram
reels to your device.

- **Page:** `src/app/reels/page.tsx` — paste a reel link, preview it, download.
- **Resolver:** `src/lib/instagram.ts` — parses any reel/post/tv URL shape and
  resolves the direct video URL via Instagram's **logged-out web GraphQL
  query**, sent to `/api/graphql` the way the anonymous website does: the
  media-id query the logged-out post page runs (`xig_polaris_media`), with a
  self-issued `lsd` token, so it is a single request with no page load and no
  cookies. If that is refused it loads the reel page, then the embed page,
  reading the video straight from the page and retrying the query with that
  page's own tokens.
- **API:** `POST /api/reels` returns `{ author, caption, thumbnailUrl,
  downloadUrl }`. The video streams through `GET /api/reels/download`, which
  forces an attachment and is **locked to Instagram/Facebook CDN hosts** so it
  can never act as an open proxy.

It requires no authentication and is excluded from the auth-gated routes.

**Caveats.** Only **public** reels work — private accounts need a logged-in
session and are intentionally out of scope. Instagram **changes this surface
every few months**: in late 2026 it started answering logged-out
`/graphql/query` calls with 401 `require_login` for every post, then began
redirecting the homepage to the login page for cloud-server IPs (which broke
every download while the resolver still fetched its tokens from the homepage),
and it rotates the GraphQL `doc_id`s. If resolution starts failing site-wide,
check the `[reels]` warnings in the server's function logs, then refresh
`MEDIA_ID_QUERY` in `src/lib/instagram.ts` with the current value (grab it from
a logged-out browser's network tab, or from an up-to-date scraper like
[yt-dlp](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/instagram.py)
or [instaloader](https://github.com/instaloader/instaloader)). Instagram may
also rate-limit or block a busy cloud IP; if it does, set
`DOWNLOADER_PROXY_URL` (see the YouTube section below). Please download only content you have the right to
save.

## Bonus utility: YouTube Downloader

A second no-login tool lives at **`/youtube`** (switch between the two with the
Instagram / YouTube tabs at the top of either page). It downloads public
YouTube videos **and Shorts** as MP4 — or audio only as M4A.

- **Page:** `src/app/youtube/page.tsx` — paste any link shape (`watch?v=`,
  `youtu.be/`, `/shorts/`, `/live/`, `/embed/`, `m.` / `music.` subdomains),
  pick a quality (144p–1080p, with file sizes), download with a live progress
  bar and a cancel button.
- **Resolver:** `src/lib/youtube.ts` — uses YouTube's InnerTube player API via
  [`youtubei.js`](https://github.com/LuanRT/YouTube.js), trying a few app
  clients (`ANDROID_VR`, `IOS`, `VISIONOS`) that return ready-to-use stream
  URLs. Each client's links are probed before use, and the download proxy
  switches client automatically if YouTube cuts a link off mid-download.
- **API:** `POST /api/youtube` returns title, channel, thumbnail and the
  quality list. `GET /api/youtube/stream?v=&itag=&start=&end=` returns one
  ≤ 4 MiB byte range. It accepts only a video id + format number (the stream
  URL is resolved server-side), so it can never act as an open proxy.
- **Merging:** YouTube only serves HD as separate video and audio streams. The
  browser downloads both in parallel chunks (`src/lib/youtube-client.ts`) and
  merges them into one fast-start MP4 with
  [`mediabunny`](https://mediabunny.dev) — lossless, no re-encoding, no ffmpeg.
  Small chunks keep every request well inside serverless time and size limits.
  Video is H.264 so files play everywhere, including iPhone Photos.

**Caveats.** Only **public** videos work — private, members-only and
age-restricted videos need a signed-in account and are out of scope. Live
streams can be downloaded after they end. YouTube regularly tightens what
anonymous clients may download; if downloads start failing with a format or
parsing error, update `youtubei.js` first (`npm i youtubei.js@latest`) and
adjust the `CLIENTS` list in `src/lib/youtube.ts`. Very long videos at
1080p can be several hundred MB and are assembled in the browser's memory —
pick a lower quality on older phones. Please download only content you have
the right to save.

**Cloud hosting and the "not a bot" check.** YouTube answers most requests
from cloud-provider IP ranges (Vercel, Netlify, AWS, …) with *"Sign in to
confirm you're not a bot"*, whatever client or token is used, so on such a host
most videos fail with a 503. Instagram applies a milder version of the same
block. No code change gets around it: the requests have to leave from a
non-datacenter address. Set `DOWNLOADER_PROXY_URL` to an HTTP(S) proxy with a
residential or ISP address (`http://user:pass@host:port`) and both downloaders
send their Instagram / YouTube calls through it (`src/lib/upstream.ts`). The
proxy must keep one exit IP for a whole download (a "sticky session"), because
YouTube signs stream links for the IP that asked for them. Video bytes pass
through the proxy, so expect its traffic to be metered. Running the app on a
home or office connection needs no proxy.
