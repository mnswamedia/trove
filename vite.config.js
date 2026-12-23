import { createHash } from "node:crypto";
import { existsSync, globSync, readFileSync } from "node:fs";
import { defineConfig } from "vite";

const ICONS = "node_modules/lucide-static/icons";
const CSP = [
  "default-src 'self'",
  "connect-src 'self' https:", // the Worker address is a setting, and files come from Hugging Face's CDN
  "img-src 'self' blob: data: https:",
  "media-src 'self' blob: https:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'"
].join("; ");

/** One SVG sprite with only the icons that are named somewhere in the source. */
function iconSprite() {
  const sources = ["index.html", ...globSync("src/**/*.js")].map((file) => readFileSync(file, "utf8")).join("\n");
  const names = new Set([...sources.matchAll(/["']([a-z0-9]+(?:-[a-z0-9]+)*)["']/g)].map((match) => match[1]));
  const symbols = [...names].sort().filter((name) => existsSync(`${ICONS}/${name}.svg`)).map((name) => {
    const body = readFileSync(`${ICONS}/${name}.svg`, "utf8").replace(/^[\s\S]*?<svg[^>]*>|<\/svg>\s*$/g, "").replace(/\s+/g, " ");
    return `<symbol id="i-${name}" viewBox="0 0 24 24">${body}</symbol>`;
  });
  return `<svg hidden>${symbols.join("")}</svg>`;
}

/** Turns <i data-icon="heart" class="w-4"></i> into an inline SVG and adds the sprite and the CSP. */
function trovePage() {
  let build = false;
  return {
    name: "trove-page",
    configResolved: (config) => { build = config.command === "build"; },
    transformIndexHtml(html) {
      return html
        .replace(/<i data-icon="([a-z0-9-]+)"([^>]*)><\/i>/g, (_, name, attrs) =>
          `<svg aria-hidden="true"${attrs.replace(/class="/, 'class="icon ')}><use href="#i-${name}"></use></svg>`)
        .replace("<!-- icons -->", iconSprite())
        .replace("<!-- csp -->", build ? `<meta http-equiv="Content-Security-Policy" content="${CSP}">` : "");
    }
  };
}

/** Writes sw.js with the exact list of files in this build, so a release is cached completely or not at all. */
function serviceWorker() {
  return {
    name: "trove-service-worker",
    apply: "build",
    enforce: "post",
    generateBundle(_, bundle) {
      const hash = createHash("sha256");
      const files = Object.values(bundle)
        .filter((file) => !/\.woff2?$/.test(file.fileName) || /-latin-wght-normal/.test(file.fileName))
        .map((file) => {
          hash.update(file.fileName).update(file.code ?? file.source);
          return file.fileName;
        });
      const statics = ["theme.js", "manifest.webmanifest", "icons/icon-192x192.png"];
      for (const file of statics) hash.update(readFileSync(`public/${file}`));
      const source = readFileSync("src/sw.js", "utf8");
      const version = hash.update(source).digest("hex").slice(0, 10);
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source: source
          .replace("__VERSION__", version)
          .replace('["__FILES__"]', JSON.stringify([...files, ...statics].filter((file) => file !== "sw.js")))
      });
    }
  };
}

export default defineConfig({
  base: "./",
  build: { target: "es2022", assetsInlineLimit: 0, modulePreload: { polyfill: false } },
  define: {
    // Not a secret. Set the repository variable TROVE_WORKER_URL and new devices only need the API key.
    __WORKER_URL__: JSON.stringify(process.env.TROVE_WORKER_URL || ""),
    __APP_VERSION__: JSON.stringify((process.env.GITHUB_SHA || "dev").slice(0, 7))
  },
  plugins: [trovePage(), serviceWorker()]
});
