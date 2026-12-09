const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const source = readFileSync(process.env.VERSUS_SOURCE_FILE || `${__dirname}/../index.js`, 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace(/let oai_settings = null;[\s\S]*?const EXT_NAME/, 'let oai_settings = null;\nconst EXT_NAME');
async function setup() {
    const { parseHTML, HTMLSelectElement } = await import(process.env.VERSUS_DOM_MODULE || 'linkedom/worker');
    // LinkeDOM omits these writable select APIs provided by browsers.
    Object.defineProperties(HTMLSelectElement.prototype, {
        value: { configurable: true, get() { return this.options[this.selectedIndex]?.value || ''; }, set(value) {
            for (const option of this.options) option.toggleAttribute('selected', option.value === value);
        } },
        selectedIndex: { configurable: true, get() { const i = Array.from(this.options).findIndex(o => o.hasAttribute('selected')); return i < 0 ? 0 : i; } },
    });
    const { document, Event } = parseHTML('<html><body><div id="extensionsMenu"></div><select id="settings_preset_openai"><option value="one">One</option></select></body></html>');
    const requests = [];
    const sandbox = {
        document, Event, structuredClone, AbortController, performance,
        extension_settings: { Versus: { history: [], lastSlots: [{ preset: 'one' }, { preset: 'one' }] } },
        saveSettingsDebounced() {}, getContext: () => ({ name2: 'Character', getTokenCount: () => 2 }),
        generateQuietPrompt: () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
        window: { fetch() {} }, chat: [], addOneMessage() {}, saveChatDebounced() {},
        console: { log() {}, error() {} }, requestAnimationFrame: fn => fn(), setTimeout: fn => fn(), jQuery: fn => fn(),
    };
    vm.createContext(sandbox);
    vm.runInContext(`${source}\nglobalThis.api = { getSettings, saveToHistory, renderResult, generating: () => isGenerating, aborted: () => abortRequested };`, sandbox);
    const find = selector => document.querySelector(selector);
    const click = selector => {
        const element = find(selector);
        assert.ok(element, `Missing ${selector}`);
        element.dispatchEvent(new Event('click'));
        // LinkeDOM does not invoke event handler properties.
        if (element.onclick) element.onclick();
    };
    click('#vs-wand-btn');
    return { ...sandbox.api, document, find, click, requests };
}
async function until(predicate) {
    for (let i = 0; i < 50; i++) {
        if (predicate()) return;
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.fail('Expected async state was not reached');
}
async function completeComparison(env) {
    env.click('#vs-start');
    await until(() => env.requests.length === 1);
    env.requests[0].resolve('First output');
    await until(() => env.requests.length === 2);
    env.requests[1].resolve('Second output');
    await until(() => !env.generating());
}
test('history preserves live generation controls; completion does not replace history', async () => {
    const env = await setup();
    env.click('#vs-start');
    await until(() => env.requests.length === 1);
    const start = env.find('#vs-start'), stop = env.find('#vs-stop');
    env.click('#vs-show-history');
    env.click('#vs-back');
    assert.ok(env.find('#vs-start') === start, 'The running start control must survive navigation');
    assert.ok(env.find('#vs-stop') === stop, 'The stop control must survive navigation');
    assert.equal(start.disabled, true);
    assert.match(start.textContent, /생성 중/);
    env.requests[0].resolve('First output');
    await until(() => env.requests.length === 2);
    env.click('#vs-show-history');
    env.requests[1].resolve('Second output');
    await until(() => !env.generating());
    assert.equal(env.find('.vs-head-title').textContent, '히스토리');
    env.click('#vs-back');
    assert.equal(env.find('#vs-body-0').textContent, 'First output');
    assert.equal(env.find('#vs-body-1').textContent, 'Second output');
    assert.equal(env.getSettings().history.length, 0);
});
test('unsaved results and translation survive history and archived-result browsing', async () => {
    const env = await setup();
    env.saveToHistory({ userInput: 'Old', results: [{ label: 'A', displayName: 'Old', response: 'Archived', tokens: 1, time: 1 }] });
    await completeComparison(env);
    env.click('.vs-translate[data-idx="0"]');
    await until(() => env.requests.length === 3);
    env.click('#vs-show-history');
    env.click('.vs-view');
    assert.equal(env.find('#vs-body-0').textContent, 'Archived');
    env.requests[2].resolve('첫 번째 번역');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.find('#vs-body-0').textContent, 'Archived');
    env.click('#vs-back');
    env.click('#vs-back');
    assert.equal(env.find('#vs-body-0').textContent, '첫 번째 번역');
    assert.equal(env.find('#vs-body-1').textContent, 'Second output');
    assert.equal(env.find('.vs-translate[data-idx="0"]').disabled, false);
    assert.equal(env.getSettings().history.length, 1);
    assert.equal(env.getSettings().history[0].results[0].response, 'Archived');
    env.click('#vs-save');
    assert.equal(env.getSettings().history.length, 2);
});
test('stop still targets the running request after a history round trip', async () => {
    const env = await setup();
    env.click('#vs-start');
    await until(() => env.requests.length === 1);
    env.requests[0].resolve('Completed');
    await until(() => env.requests.length === 2);
    env.click('#vs-show-history');
    env.click('#vs-back');
    env.click('#vs-stop');
    assert.equal(env.aborted(), true);
    env.requests[1].reject(new Error('Aborted'));
    await until(() => !env.generating());
    assert.equal(env.find('#vs-body-0').textContent, 'Completed');
    assert.equal(env.getSettings().history.length, 0);
});
test('history preserves unsaved setup and result scroll, including close/reopen', async () => {
    const env = await setup();
    const input = env.find('#vs-input');
    input.value = 'Unsubmitted';
    env.click('#vs-show-history');
    env.click('#vs-close');
    env.click('#vs-wand-btn');
    assert.equal(env.find('.vs-head-title').textContent, '히스토리');
    env.click('#vs-back');
    assert.ok(env.find('#vs-input') === input, 'The original input must survive navigation');
    assert.equal(input.value, 'Unsubmitted');
    await completeComparison(env);
    env.find('#vs-panel').scrollTop = 240;
    env.click('#vs-show-history');
    env.click('#vs-back');
    assert.equal(env.find('#vs-panel').scrollTop, 240);
    assert.equal(env.find('#vs-body-1').textContent, 'Second output');
});
test('failure while browsing history restores usable setup without fake progress', async () => {
    const env = await setup();
    env.click('#vs-start');
    await until(() => env.requests.length === 1);
    env.click('#vs-show-history');
    env.requests[0].reject(new Error('Failed'));
    await until(() => !env.generating());
    assert.equal(env.find('.vs-head-title').textContent, '히스토리');
    env.click('#vs-back');
    assert.equal(env.find('#vs-sel-0').value, 'one');
    assert.notEqual(env.find('#vs-start').disabled, true);
    assert.equal(env.find('#vs-start').textContent, '비교');
});
