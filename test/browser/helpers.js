import {expect} from '@playwright/test';
import {translate} from '../../public/i18n.js';

const languageOf = locale => locale.toLowerCase().startsWith('de') ? 'de' : 'en';

/** Interface text for a page's language, read from the app's own translations. */
export const text = (locale, key) => translate(languageOf(locale), key);

export async function waitUntilReady(page) {
    await expect.poll(() => page.evaluate(() => !!window.spriteDuet?.client?.ready), {timeout: 45000}).toBe(true);
}

/** Clicks the join button again after a reload. The nickname is remembered for the session. */
export async function rejoin(page, locale = 'en-US') {
    await page.getByRole('button', {name: text(locale, 'join')}).click();
    await waitUntilReady(page);
}

/** Opens a room in a new browser context and joins it with a nickname. */
export async function join(browser, path, name, {viewport = {width: 1440, height: 1000}, locale = 'en-US'} = {}) {
    const context = await browser.newContext({viewport, locale, acceptDownloads: true});
    const page = await context.newPage();
    page.on('pageerror', error => console.log(`[${name}] PAGE ERROR: ${error.message}`));
    page.on('console', message => {if (message.type() === 'error') console.log(`[${name}] ${message.text().slice(0, 350)}`);});
    // Record Content-Security-Policy violations so a test can assert that the editor works under the server's policy.
    await page.addInitScript(() => {
        window.cspViolations = [];
        document.addEventListener('securitypolicyviolation', event => window.cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`));
    });
    await page.goto(path);
    await page.getByLabel(text(locale, 'nickname')).fill(name);
    await page.getByRole('button', {name: text(locale, 'join')}).click();
    await waitUntilReady(page);
    return {page, context};
}
