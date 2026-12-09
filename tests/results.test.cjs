const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { chromium } = require('playwright');

const source = readFileSync(`${__dirname}/../index.js`, 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace(/let oai_settings = null;[\s\S]*?const EXT_NAME/, 'let oai_settings = null;\nconst EXT_NAME');
let browser;
before(async () => { browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }); });
after(async () => { await browser?.close(); });

async function setup(settings = {}) {
    const page = await browser.newPage();
    await page.setContent('<div id="extensionsMenu"></div><select id="settings_preset_openai"><option value="one">One</option></select>');
    await page.evaluate(settings => {
        window.extension_settings = settings;
        window.saveSettingsDebounced = () => { window.saved = JSON.parse(JSON.stringify(extension_settings)); };
        window.getContext = () => ({ name2: 'Test character' });
        window.chat = [];
        window.addOneMessage = () => {};
        window.saveChatDebounced = () => {};
        window.calls = [];
        window.generateQuietPrompt = (...args) => {
            calls.push(args);
            return new Promise((resolve, reject) => { window.finish = resolve; window.fail = reject; });
        };
        window.jQuery = fn => fn();
    }, settings);
    await page.addScriptTag({ content: source });
    await page.evaluate(() => {
        togglePanel();
        document.querySelector('#vs-sel-0').value = 'one';
        document.querySelector('#vs-sel-1').value = 'one';
    });
    return page;
}

async function compare(page) {
    await page.click('#vs-start');
    await page.waitForFunction(() => calls.length === 1);
    await page.evaluate(() => finish('First output'));
    await page.waitForFunction(() => calls.length === 2);
    assert.equal(await page.evaluate(() => getSettings().history.length), 0);
    await page.evaluate(() => finish('Second output'));
    await page.waitForSelector('#vs-body-1');
}

test('closing restores the live result; only Save archives it for later', async () => {
    const page = await setup();
    try {
        await compare(page);
        assert.equal(await page.evaluate(() => getSettings().history.length), 0);
        await page.click('.vs-translate[data-idx="0"]');
        await page.click('#vs-close');
        await page.evaluate(() => finish('첫 번째 번역'));
        await page.click('#vs-wand-btn');
        assert.equal(await page.textContent('#vs-body-0'), '첫 번째 번역');
        assert.equal(await page.textContent('#vs-body-1'), 'Second output');

        await page.click('.vs-translate[data-idx="1"]');
        await page.dispatchEvent('#vs-backdrop', 'click');
        await page.click('#vs-wand-btn');
        assert.equal(await page.isDisabled('.vs-translate[data-idx="1"]'), true);
        await page.evaluate(() => finish('두 번째 번역'));
        await page.waitForFunction(() => document.querySelector('#vs-body-1').textContent === '두 번째 번역');
        await page.click('.vs-translate[data-idx="0"]');
        assert.equal(await page.textContent('#vs-body-0'), 'First output');
        await page.click('.vs-insert[data-idx="1"]');
        assert.equal(await page.evaluate(() => chat[0].mes), 'Second output');
        assert.equal(await page.evaluate(() => calls.length), 4);

        assert.equal(await page.evaluate(() => getSettings().history.length), 0);
        await page.click('#vs-save');
        const saved = await page.evaluate(() => window.saved);
        const reloaded = await setup(saved);
        try {
            await reloaded.click('#vs-show-history');
            await reloaded.click('.vs-view');
            assert.equal(await reloaded.textContent('#vs-body-0'), 'First output');
            assert.equal(await reloaded.textContent('#vs-body-1'), '두 번째 번역');
            await reloaded.click('.vs-translate[data-idx="0"]');
            assert.equal(await reloaded.textContent('#vs-body-0'), '첫 번째 번역');
            assert.equal(await reloaded.evaluate(() => calls.length), 0);
            assert.equal(await reloaded.evaluate(() => saved.Versus.history.length), 1);
        } finally { await reloaded.close(); }
    } finally { await page.close(); }
});

test('navigation to a different result is not overwritten by a pending translation', async () => {
    const page = await setup();
    try {
        await compare(page);
        await page.click('.vs-translate[data-idx="0"]');
        await page.evaluate(() => {
            const other = { userInput: 'Other', results: [{ label: 'A', displayName: 'Other', response: 'Other output', time: 1, tokens: 2 }] };
            window.pendingResult = activeResult;
            renderResult(other);
            finish('첫 번째 번역');
        });
        assert.equal(await page.textContent('#vs-body-0'), 'Other output');
        assert.equal(await page.evaluate(() => pendingResult.results[0].translation), '첫 번째 번역');
        assert.equal(await page.evaluate(() => getSettings().history.length), 0);
    } finally { await page.close(); }
});

test('a failed or stopped second generation preserves the first output', async () => {
    for (const stop of [false, true]) {
        const page = await setup();
        try {
            await page.click('#vs-start');
            await page.evaluate(() => finish('First output'));
            await page.waitForFunction(() => calls.length === 2);
            if (stop) await page.click('#vs-stop');
            await page.evaluate(() => fail(new Error('Request interrupted')));
            await page.waitForSelector('#vs-body-0');
            assert.equal(await page.textContent('#vs-body-0'), 'First output');
            assert.equal(await page.evaluate(() => getSettings().history.length), 0);
        } finally { await page.close(); }
    }
});

test('legacy history translates in place and deletion during translation stays deleted', async () => {
    const page = await setup({ Versus: { history: [{ userInput: 'Legacy', results: [{ label: 'A', displayName: 'Legacy', response: 'Legacy output', time: 1, tokens: 2 }] }] } });
    try {
        await page.click('#vs-show-history');
        await page.click('.vs-view');
        await page.click('.vs-translate');
        assert.equal(await page.evaluate(() => saved.Versus.history.length), 1);
        await page.click('#vs-back');
        await page.click('#vs-show-history');
        await page.click('.vs-del');
        await page.evaluate(() => finish('이전 결과 번역'));
        assert.equal(await page.evaluate(() => saved.Versus.history.length), 0);
    } finally { await page.close(); }
});

test('failed translation retains the original and can be retried', async () => {
    const page = await setup();
    try {
        await compare(page);
        await page.click('.vs-translate[data-idx="0"]');
        await page.evaluate(() => fail(new Error('Translation failed')));
        assert.equal(await page.textContent('#vs-body-0'), 'First output');
        assert.equal(await page.isDisabled('.vs-translate[data-idx="0"]'), false);
        await page.click('.vs-translate[data-idx="0"]');
        await page.evaluate(() => finish('재시도 번역'));
        assert.equal(await page.textContent('#vs-body-0'), '재시도 번역');
    } finally { await page.close(); }
});


test('unsaved setup selections and text survive close and reopen without a resume button', async () => {
    const page = await setup();
    try {
        await page.fill('#vs-input', 'Unsubmitted input');
        await page.click('#vs-close');
        await page.click('#vs-wand-btn');
        assert.equal(await page.inputValue('#vs-sel-0'), 'one');
        assert.equal(await page.inputValue('#vs-input'), 'Unsubmitted input');
        assert.equal(await page.locator('#vs-resume').count(), 0);
    } finally { await page.close(); }
});
