/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  allowedDevOrigins: ["127.0.0.1"],
  // Each instance writes its own build output. `next build` and `next dev`
  // share one directory by default, so a production build replaces the dev
  // server's chunk manifest and the running console answers 200 while every
  // `/_next/static` asset 404s. `MOBILECLOUD_NEXT_DIST_DIR` selects the
  // directory; `server/instance.mjs` derives it from the instance's port.
  distDir: process.env.MOBILECLOUD_NEXT_DIST_DIR || ".next",
  async rewrites() {
    // The identity endpoints are implemented by the catch-all API route. These
    // rewrites give them the paths the standards name, so a relying party can
    // be configured with the discovery document alone and never learns that
    // the implementation happens to live under /api.
    return [
      { source: "/.well-known/openid-configuration", destination: "/api/.well-known/openid-configuration" },
      { source: "/.well-known/jwks.json", destination: "/api/.well-known/jwks.json" },
      { source: "/oauth/:path*", destination: "/api/oauth/:path*" },
      { source: "/saml/:path*", destination: "/api/saml/:path*" },
      { source: "/scim/:path*", destination: "/api/scim/:path*" },
    ];
  },
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' ws: wss: https:; form-action 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ...(process.env.NODE_ENV === "production" && process.env.MOBILECLOUD_PUBLIC_ORIGIN?.startsWith("https://")
          ? [{ key: "Strict-Transport-Security", value: "max-age=31536000" }]
          : []),
      ],
    }];
  },
};

export default nextConfig;
