// Outbound fetch for the downloaders' calls to Instagram and YouTube.
//
// Both sites refuse most requests from cloud-hosting IP ranges (YouTube
// answers "Sign in to confirm you're not a bot", Instagram redirects to the
// login page). Setting DOWNLOADER_PROXY_URL sends these calls — and only
// these — through an HTTP(S) proxy with a residential/ISP address:
//
//   DOWNLOADER_PROXY_URL=http://user:pass@proxy.example.com:8080
//
// YouTube stream links are signed for the IP that asked for them, so the proxy
// must keep ONE exit IP for the whole download (a "sticky session"), not
// rotate per request.

import { fetch as undiciFetch, ProxyAgent } from 'undici';

const proxyUrl = process.env.DOWNLOADER_PROXY_URL?.trim() || '';

/** True when upstream calls are routed through DOWNLOADER_PROXY_URL. */
export const usingProxy = proxyUrl !== '';

let agent: ProxyAgent | null = null;

async function fetchViaProxy(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  agent ??= new ProxyAgent(proxyUrl);
  let url: string;
  let options: Record<string, unknown> = { ...init };

  // undici's fetch does not accept the platform's Request objects (youtubei.js
  // passes them), so unpack one into a URL + plain options first.
  if (typeof input === 'object' && 'url' in input) {
    const hasBody = input.method !== 'GET' && input.method !== 'HEAD';
    url = input.url;
    options = {
      method: input.method,
      headers: Object.fromEntries(input.headers),
      body: hasBody ? await input.arrayBuffer() : undefined,
      signal: input.signal,
      ...init,
    };
  } else {
    url = String(input);
  }

  delete options.cache; // a Next.js fetch option; undici has no cache to skip
  const res = await undiciFetch(url, { ...options, dispatcher: agent });
  return res as unknown as Response;
}

export function upstreamFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return usingProxy ? fetchViaProxy(input, init) : fetch(input, init);
}
