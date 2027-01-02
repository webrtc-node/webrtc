import { cp, readdir } from "node:fs/promises";
import { join } from "node:path";
import { defineConfig } from "vitepress";

const site = "https://webrtc-node.github.io/webrtc/";
const repository = "https://github.com/webrtc-node/webrtc";
const npm = "https://www.npmjs.com/package/@webrtc-node/webrtc";

// The pages carry no front matter, because GitHub shows it as a table.
const descriptions: Record<string, string> = {
  "index.md":
    "WebRTC data channels for Node.js with the browser API and prebuilt binaries for Linux, macOS and Windows.",
  "webrtc-in-nodejs.md":
    "How to use WebRTC in Node.js, fix the error RTCPeerConnection is not defined, and connect a browser to a Node.js server with a data channel.",
  "installation.md":
    "System requirements, containers, bundlers and process lifetime of @webrtc-node/webrtc.",
  "libraries.md": "Use simple-peer, y-webrtc, PeerJS and Trystero on Node.js.",
  "comparison.md":
    "Compare @webrtc-node/webrtc, @roamhq/wrtc, node-datachannel, webrtc-polyfill and werift by features, platforms and limits.",
  "migration.md":
    "Replace wrtc, @roamhq/wrtc, node-datachannel or webrtc-polyfill in a Node.js project that uses data channels.",
  "production.md":
    "Memory and CPU per connection, backpressure, limits and shutdown for servers with many WebRTC peers.",
  "nonstandard.md":
    "ICE UDP mux on one port, port ranges, certificate import and other extensions beyond the browser API.",
  "divergences.md": "Every known difference between @webrtc-node/webrtc and browsers.",
  "compatibility.md": "What the version numbers of @webrtc-node/webrtc promise.",
  "upgrading.md": "Changes between versions that can affect your application.",
  "troubleshooting.md":
    "Solve build, load and connection problems of @webrtc-node/webrtc, and report them upstream.",
  "architecture.md": "Threads, event dispatch and send backlog of @webrtc-node/webrtc.",
  "conformance.md": "The selected Web Platform Tests of @webrtc-node/webrtc and how they run.",
  "development.md": "Build, test and benchmark @webrtc-node/webrtc from source.",
};

export default defineConfig({
  lang: "en-US",
  title: "webrtc-node",
  titleTemplate: ":title | webrtc-node",
  description: descriptions["index.md"],
  base: "/webrtc/",
  srcExclude: ["README.md"],
  vite: { publicDir: "assets" },
  sitemap: { hostname: site },

  head: [
    ["link", { rel: "icon", type: "image/svg+xml", href: "/webrtc/logo.svg" }],
    [
      "meta",
      { name: "google-site-verification", content: "jF1R352-2fO5NTf3b6FN9wpZI4U41neYYmKt6QZfXcQ" },
    ],
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:site_name", content: "webrtc-node" }],
    ["meta", { property: "og:image", content: `${site}social-preview.png` }],
    ["meta", { name: "twitter:card", content: "summary_large_image" }],
  ],

  transformPageData(page) {
    page.description = descriptions[page.relativePath] ?? page.description;
  },

  transformHead({ page, title, description }) {
    if (page === "404.md") return [];
    const url = site + page.replace(/(^|\/)index\.md$/, "$1").replace(/\.md$/, ".html");
    return [
      ["link", { rel: "canonical", href: url }],
      ["meta", { property: "og:url", content: url }],
      ["meta", { property: "og:title", content: title }],
      ["meta", { property: "og:description", content: description }],
    ];
  },

  // llms.txt points to the Markdown sources, so they stay available beside the pages.
  async buildEnd({ srcDir, outDir }) {
    for (const file of await readdir(srcDir)) {
      if (file === "llms.txt" || (file.endsWith(".md") && file !== "index.md")) {
        await cp(join(srcDir, file), join(outDir, file));
      }
    }
  },

  markdown: {
    theme: { light: "github-light-high-contrast", dark: "github-dark-default" },
    anchor: {
      // The anchors of GitHub, so that links work in both places.
      slugify: (text) =>
        text
          .trim()
          .toLowerCase()
          .replace(/[^\p{L}\p{N}\p{Pc}\- ]/gu, "")
          .replace(/ /g, "-"),
    },
  },

  themeConfig: {
    logo: { src: "/logo.svg", alt: "" },
    search: { provider: "local" },
    outline: { level: [2, 3] },
    externalLinkIcon: true,
    nav: [
      { text: "Guide", link: "/webrtc-in-nodejs", activeMatch: "/(webrtc-in|install|libr|prod)" },
      { text: "Reference", link: "/nonstandard", activeMatch: "/(nonst|diverg|compat|upgr|troub)" },
      { text: "Comparison", link: "/comparison" },
      {
        text: "Releases",
        items: [
          { text: "Changelog", link: `${repository}/blob/main/CHANGELOG.md` },
          { text: "Upgrading", link: "/upgrading" },
          { text: "npm", link: npm },
        ],
      },
    ],
    sidebar: [
      {
        text: "Get started",
        items: [
          { text: "WebRTC in Node.js", link: "/webrtc-in-nodejs" },
          { text: "Installation", link: "/installation" },
          { text: "Comparison of packages", link: "/comparison" },
          { text: "Moving from another package", link: "/migration" },
        ],
      },
      {
        text: "Guides",
        items: [
          { text: "Using WebRTC libraries", link: "/libraries" },
          { text: "Running in production", link: "/production" },
          { text: "Troubleshooting", link: "/troubleshooting" },
          { text: "Upgrading", link: "/upgrading" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "Differences from browsers", link: "/divergences" },
          { text: "Nonstandard extensions", link: "/nonstandard" },
          { text: "Versions and compatibility", link: "/compatibility" },
        ],
      },
      {
        text: "Contributing",
        items: [
          { text: "Architecture", link: "/architecture" },
          { text: "Conformance", link: "/conformance" },
          { text: "Development", link: "/development" },
        ],
      },
    ],
    socialLinks: [
      { icon: "npm", link: npm },
      { icon: "github", link: repository },
    ],
    editLink: { pattern: `${repository}/edit/main/docs/:path`, text: "Edit this page on GitHub" },
    footer: { message: "Released under the Mozilla Public License 2.0." },
  },
});
