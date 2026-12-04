import { defineConfig } from 'vitest/config';
import { loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

/** Collect the distinct host origins a `connect-src` directive must permit. */
function collectConnectOrigins(edgeOrigin: string, extraUrls: string[]): string[] {
  const origins = new Set<string>();
  const add = (scheme: string, host: string): void => {
    if (host) origins.add(`${scheme}://${host}`);
  };

  add('https', edgeOrigin);
  add('wss', edgeOrigin);

  for (const raw of extraUrls) {
    if (!raw) continue;
    try {
      const url = new URL(raw);
      if (url.protocol === 'https:' || url.protocol === 'http:') {
        add('https', url.host);
        add('wss', url.host);
      } else if (url.protocol === 'wss:' || url.protocol === 'ws:') {
        add('wss', url.host);
        add('https', url.host);
      }
    } catch {
      /* ignore unparseable overrides — the default origin still applies */
    }
  }

  // Local Windows PC agent (Fleet Ops drain) — loopback only.
  add('http', '127.0.0.1:8080');
  add('http', 'localhost:8080');

  return [...origins];
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const edgeOrigin = env.VITE_EDGE_ORIGIN?.trim() || 'edge.furlpay.example';
  const connectSrc = [
    "'self'",
    ...collectConnectOrigins(edgeOrigin, [
      env.VITE_MUTATIONS_URL ?? '',
      env.VITE_SYNC_URL ?? '',
      env.VITE_BALANCES_URL ?? '',
      env.VITE_EDGE_HEALTH_URL ?? '',
      env.VITE_PC_AGENT_URL ?? '',
    ]),
  ]
    .filter(Boolean)
    .join(' ');

  // WEB-05: a strict CSP is injected into the built shell only. Delivering it via
  // `transformIndexHtml` (build) rather than a static meta keeps `vite dev` — which
  // injects an inline React-refresh preamble — working, while production ships locked down.
  const contentSecurityPolicy = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    `connect-src ${connectSrc}`,
    "manifest-src 'self'",
    "worker-src 'self'",
    'upgrade-insecure-requests',
  ].join('; ');

  return {
    plugins: [
      react(),
      {
        name: 'furlpay-csp',
        apply: 'build',
        transformIndexHtml() {
          return [
            {
              tag: 'meta',
              attrs: { 'http-equiv': 'Content-Security-Policy', content: contentSecurityPolicy },
              injectTo: 'head-prepend',
            },
          ];
        },
      },
    ],
    build: {
      target: 'es2022',
      // WEB-03: never ship source maps to the public origin. Use 'hidden' + private
      // upload to an error tracker if maps are ever needed for production debugging.
      sourcemap: false,
    },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: ['./test/setup.ts'],
      include: ['src/**/*.test.{ts,tsx}', 'test/**/*.test.{ts,tsx}'],
      restoreMocks: true,
    },
  };
});
