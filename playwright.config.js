import {defineConfig} from '@playwright/test';

const port = process.env.SPRITE_DUET_TEST_PORT || '4173';
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
    testDir: './test/browser',
    timeout: 60000,
    expect: {timeout: 15000},
    fullyParallel: false,
    workers: 1,
    use: {
        baseURL,
        channel: 'chrome',
        locale: 'de-DE',
        viewport: {width: 1440, height: 1000},
        screenshot: 'only-on-failure',
        trace: 'retain-on-failure'
    },
    reporter: 'list',
    webServer: {
        command: 'node server/index.mjs',
        url: `${baseURL}/api/health`,
        env: {PORT: port},
        reuseExistingServer: true,
        timeout: 15000
    }
});
