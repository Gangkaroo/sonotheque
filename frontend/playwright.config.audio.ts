import { defineConfig, devices } from '@playwright/test'

const baseURL = 'http://127.0.0.1:18082'

export default defineConfig({
  testDir: './e2e',
  testMatch: 'audio-transition.spec.ts',
  outputDir: './test-results/audio-transition',
  workers: 1,
  use: { baseURL },
  webServer: {
    command: 'node node_modules/vite/bin/vite.js build --outDir test-results/audio-build'
      + ' && node node_modules/vite/bin/vite.js preview --outDir test-results/audio-build --host 127.0.0.1 --port 18082 --strictPort',
    url: baseURL,
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
  ],
})
