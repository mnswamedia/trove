import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  timeout: 30000,
  retries: process.env.CI ? 1 : 0,
  workers: 2,
  reporter: process.env.CI ? "github" : "list",
  use: { baseURL: "http://localhost:4173/trove/", channel: "chrome", trace: "retain-on-failure" },
  projects: [
    { name: "phone", use: { ...devices["Pixel 7"], channel: "chrome" } },
    { name: "desktop", use: { viewport: { width: 1200, height: 800 } } }
  ],
  webServer: { command: "npx vite build --logLevel warn && npx vite preview --base /trove/ --port 4173 --strictPort", url: "http://localhost:4173/trove/", reuseExistingServer: !process.env.CI }
});
