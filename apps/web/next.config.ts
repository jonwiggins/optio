import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // Browser tests can run alongside a developer server without sharing chunks.
  distDir: process.env.OPTIO_NEXT_DIST_DIR || ".next",
  transpilePackages: ["@optio/shared"],
  // CI's browser suite builds the app once per shard; the first shard runs these checks and the
  // others skip them (.github/workflows/ci.yml). Never set it anywhere else.
  ...(process.env.OPTIO_NEXT_SKIP_BUILD_CHECKS === "1" && {
    eslint: { ignoreDuringBuilds: true },
    typescript: { ignoreBuildErrors: true },
  }),
  webpack: (config, { webpack }) => {
    if (process.env.OPTIO_OFFLINE_FONTS === "1") {
      // Next's tsconfig paths plugin resolves @/app/fonts before aliases.
      // Replace the resolved module so an offline build never loads Google fonts.
      config.plugins.push(
        new webpack.NormalModuleReplacementPlugin(
          /[\\/]src[\\/]app[\\/]fonts\.ts$/,
          (data: { createData?: { resource?: string } }) => {
            if (data.createData?.resource) {
              data.createData.resource = data.createData.resource.replace(
                /fonts\.ts$/,
                "fonts-local.ts",
              );
            }
          },
        ),
      );
    }
    // Resolve .js imports to .ts files in workspace packages
    config.resolve.extensionAlias = {
      ".js": [".ts", ".tsx", ".js"],
    };
    // xterm.js decides it runs under Node when a `process` object with a
    // `title` exists, and webpack injects Next's browser `process` polyfill
    // ({ title: "browser" }) into every module that mentions `process`. That
    // turns off every Mac rule in the terminal: Option-typed characters
    // arrive as Esc+letter and ⌥-drag stops selecting over a program that
    // tracks the mouse. The prebuilt UMD bundle imports nothing, so include it
    // unparsed: no polyfill, and xterm sees the real browser. (Still so in
    // @xterm/xterm 6.0; fixed upstream after it.) The WebGL renderer addon
    // carries its own copy of the same platform check.
    //
    // xterm 6 also ships an ES module build and names it in `module`, which
    // webpack prefers. An ES module can't go in unparsed (its exports would be
    // lost), so both packages are pinned to their UMD bundle, the file the
    // `noParse` rules name. The other addons have no platform check and
    // resolve as usual.
    config.resolve.alias = {
      ...config.resolve.alias,
      "@xterm/xterm$": "@xterm/xterm/lib/xterm.js",
      "@xterm/addon-webgl$": "@xterm/addon-webgl/lib/addon-webgl.js",
    };
    const noParse = config.module.noParse;
    config.module.noParse = [
      ...(noParse ? (Array.isArray(noParse) ? noParse : [noParse]) : []),
      /[\\/]@xterm[\\/]xterm[\\/]lib[\\/]xterm\.js$/,
      /[\\/]@xterm[\\/]addon-webgl[\\/]lib[\\/]addon-webgl\.js$/,
    ];
    return config;
  },
  async headers() {
    const isProd = process.env.NODE_ENV === "production";
    const baseHeaders = [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      {
        key: "Permissions-Policy",
        value: "camera=(), microphone=(self), geolocation=()",
      },
      {
        key: "Content-Security-Policy-Report-Only",
        value: [
          "default-src 'self'",
          "script-src 'self' 'unsafe-inline'",
          "style-src 'self' 'unsafe-inline'",
          "connect-src 'self' wss: ws:",
          "img-src 'self' data: https:",
          "font-src 'self' data:",
          "frame-ancestors 'none'",
        ].join("; "),
      },
    ];
    if (isProd) {
      baseHeaders.push({
        key: "Strict-Transport-Security",
        value: "max-age=31536000; includeSubDomains; preload",
      });
    }
    return [
      {
        source: "/(.*)",
        headers: baseHeaders,
      },
    ];
  },
};

export default nextConfig;
