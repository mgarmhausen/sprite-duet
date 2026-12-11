import {defineConfig} from '@playwright/test';

const port = process.env.SPRITE_DUET_TEST_PORT || '4173';
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
    testDir: './test/browser',
    timeout: 60000,
    expect: {timeout: 15000},
    fullyParallel: false,
    workers: 1,
    // Multi-browser timing can occasionally be off on shared CI runners; one retry keeps a single slow run from failing CI.
    retries: process.env.CI ? 1 : 0,
    forbidOnly: !!process.env.CI,
    use: {
        baseURL,
        channel: 'chrome',
        locale: 'en-US',
        viewport: {width: 1440, height: 1000},
        screenshot: 'only-on-failure',
        trace: 'retain-on-failure'
    },
    reporter: process.env.CI ? [['list'], ['github']] : 'list',
    webServer: {
        command: 'node server/index.mjs',
        url: `${baseURL}/api/health`,
        // Every test creates rooms from the same address, so lift the per-address limit.
        env: {PORT: port, ROOMS_PER_ADDRESS: '10000'},
        // Locally, reuse a running dev server. In CI, always test the checked-out code.
        reuseExistingServer: !process.env.CI,
        timeout: 15000
    }
});
