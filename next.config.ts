import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  // `npm run demo` builds into its own folder so it can run next to the real app.
  distDir: process.env.DAWN_DEMO === "1" ? ".next-demo" : ".next",
  // Defense in depth for a local app: no framing (clickjacking on approve or
  // kill-switch buttons), no MIME sniffing, and no referrer sent to other sites. (Not "no-referrer":
  // that makes browsers send "Origin: null" on POSTs, which fails the origin check.)
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
        ],
      },
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
