const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const source = readFileSync(`${__dirname}/../index.js`, 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace(/let oai_settings = null;[\s\S]*?const EXT_NAME/, 'let oai_settings = null;\nconst EXT_NAME');

function setup(generate) {
    let saved;
    const selector = { value: 'preset', selectedIndex: 0, options: [{ value: 'preset', text: 'Preset' }] };
    const elements = {
        '#settings_preset_openai': selector,
        '#vs-sel-0': selector,
        '#vs-sel-1': selector,
        '#vs-input': { value: 'Test input' },
        '#vs-start': {},
        '#vs-stop': { style: {} },
    };
    const sandbox = {
        extension_settings: {},
        saveSettingsDebounced() { saved = structuredClone(sandbox.extension_settings); },
        getContext: () => ({ name2: 'Test character', getTokenCount: () => 2 }),
        generateQuietPrompt: generate,
        structuredClone, AbortController, performance,
        console: { log() {}, error() {} },
        window: { fetch() {} },
        jQuery() {},
        document: {
            querySelector: selector => elements[selector] || null,
            createElement: () => ({ classList: { add() {}, remove() {} }, remove() {} }),
            documentElement: { appendChild() {} },
        },
        requestAnimationFrame: fn => fn(),
        setTimeout: fn => fn(),
    };
    vm.createContext(sandbox);
    vm.runInContext(`${source}\nglobalThis.api = { saveToHistory, getSettings, startComparison, abortGeneration, togglePanel, isResultSaved, currentResult: () => activeResult };`, sandbox);
    return { ...sandbox.api, saved: () => saved, elements, sandbox };
}

test('completed comparisons stay in memory until explicitly saved', async () => {
    let calls = 0;
    const env = setup(async () => {
        calls++;
        if (calls === 2) assert.equal(env.currentResult().results[0].response, 'Output 1');
        return `Output ${calls}`;
    });
    await env.startComparison();
    assert.equal(env.saved().Versus.history.length, 0);
    assert.deepEqual(Array.from(env.currentResult().results, r => r.response), ['Output 1', 'Output 2']);
    env.saveToHistory(env.currentResult());
    assert.equal(env.saved().Versus.history.length, 1);
    assert.equal(env.saved().Versus.lastInput, 'Test input');
});

test('second-slot failures and cancellation retain the first result without archiving it', async () => {
    for (const cancel of [false, true]) {
        let calls = 0;
        const env = setup(async () => {
            if (++calls === 1) return 'Completed output';
            if (cancel) env.abortGeneration();
            throw new Error('Interrupted');
        });
        await env.startComparison();
        assert.equal(env.saved().Versus.history.length, 0);
        assert.equal(env.currentResult().results.length, 1);
        assert.equal(env.currentResult().results[0].response, 'Completed output');
    }
});

test('legacy records update in place and serialize original, translation, and view state', () => {
    const env = setup();
    const legacy = { results: [{ response: 'Original' }] };
    env.getSettings().history.push(legacy);
    env.saveToHistory(legacy);
    legacy.results[0].translation = '번역문';
    legacy.results[0].showTranslation = true;
    env.saveToHistory(legacy);
    const snapshot = JSON.parse(JSON.stringify(env.saved()));
    assert.equal(snapshot.Versus.history.length, 1);
    assert.ok(snapshot.Versus.history[0].id);
    assert.deepEqual(snapshot.Versus.history[0].results[0], { response: 'Original', translation: '번역문', showTranslation: true });
});

test('keep the most recent 50 comparisons and update by stable identity', () => {
    const env = setup();
    for (let i = 0; i < 55; i++) env.saveToHistory({ userInput: String(i), results: [] });
    const history = env.getSettings().history;
    assert.equal(history.length, 50);
    assert.equal(history[0].userInput, '5');
    const copy = structuredClone(history[49]);
    copy.results.push({ response: 'Updated' });
    env.saveToHistory(copy);
    assert.equal(env.getSettings().history.length, 50);
    assert.equal(env.saved().Versus.history[49].results[0].response, 'Updated');
});


test('working changes do not mutate saved snapshots until Save is pressed again', () => {
    const env = setup();
    const data = { results: [{ response: 'Original' }] };
    env.saveToHistory(data);
    assert.equal(env.isResultSaved(data), true);
    data.results[0].translation = '번역';
    assert.equal(env.getSettings().history[0].results[0].translation, undefined);
    assert.equal(env.isResultSaved(data), false);
    env.saveToHistory(data);
    assert.equal(env.getSettings().history.length, 1);
    assert.equal(env.isResultSaved(data), true);
});

test('closing and reopening preserves the exact screen, input, selections and scroll', () => {
    const env = setup();
    const panel = { style: {}, scrollTop: 123, innerHTML: 'Existing result screen' };
    env.elements['#vs-panel'] = panel;
    env.elements['#vs-backdrop'] = { style: {} };
    env.togglePanel();
    panel.scrollTop = 123;
    env.elements['#vs-sel-0'].value = 'unsaved-selection';
    env.elements['#vs-input'].value = 'Unsubmitted input';
    env.togglePanel();
    panel.scrollTop = 0;
    env.togglePanel();
    assert.equal(panel.innerHTML, 'Existing result screen');
    assert.equal(panel.scrollTop, 123);
    assert.equal(env.elements['#vs-sel-0'].value, 'unsaved-selection');
    assert.equal(env.elements['#vs-input'].value, 'Unsubmitted input');
    assert.equal(env.saved(), undefined);
});
