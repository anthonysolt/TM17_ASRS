import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const isProduction = process.env.NODE_ENV === 'production';

// Content-Security-Policy, sent as a static header. Next.js injects inline
// bootstrap scripts and the app uses inline styles, so 'unsafe-inline' is
// needed for both. That is the price of a static header: per-request nonces
// (a proxy.js middleware plus dynamic rendering) would allow dropping it for
// scripts. Other sources are limited to this origin, plus data:/blob: images
// and data: fonts. The dev server also needs 'unsafe-eval' and websockets
// (ws:/wss:) for hot reload.
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isProduction ? '' : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self'${isProduction ? '' : ' ws: wss:'}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: contentSecurityPolicy },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
  // HTTPS only (sent in production; browsers ignore it over plain HTTP).
  ...(isProduction ? [{ key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' }] : []),
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Don't advertise the framework in an X-Powered-By header.
  poweredByHeader: false,
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
  // pg is loaded only by server-side route handlers and the DB worker.
  serverExternalPackages: ['pg'],
  // Build output folder; NEXT_DIST_DIR lets a second dev server run side by side.
  distDir: process.env.NEXT_DIST_DIR || '.next',
  // Pin the project root. Without it Turbopack picks up a stray package-lock.json
  // in a parent folder (e.g. the home directory) and treats that as the root.
  turbopack: {
    root: projectRoot,
  },
};

export default nextConfig;
