import { extension_settings, getContext } from '../../../extensions.js';
import { saveSettingsDebounced, generateQuietPrompt, chat, addOneMessage, saveChatDebounced } from '../../../../script.js';

let oai_settings = null;
(async () => {
    try {
        const mod = await import('../../../openai.js');
        oai_settings = mod.oai_settings;
        console.log('[Versus] oai_settings loaded:', !!oai_settings);
    } catch (e) {
        console.log('[Versus] oai_settings import failed:', e);
    }
})();

const EXT_NAME = 'Versus';
const LABELS = ['A', 'B', 'C', 'D', 'E'];
const MAX_SLOTS = 5;
const MIN_SLOTS = 2;

const DEFAULT_SETTINGS = {
    history: [],
    slotCount: 2,
    lastSlots: [],
};

let isGenerating = false;
let panelOpen = false;
let abortRequested = false;
let currentAbort = null;
let origFetch = null;
let slotCount = 2;
let activeResult = null;
let panelScrollTop = 0;
let workPanel = null;
let historyPanel = null;
let historyOpen = false;
let workScrollTop = 0;
const resultViews = new WeakMap();
const pendingTranslations = new Set();
const slotPromptOverrides = {}; // { 0: { 'main': true, 'jailbreak': false }, ... }

// ── Prompt Manager helpers ──

// ── Prompt Manager helpers (oai_settings data only, zero DOM) ──

function getPromptEntries() {
    if (!oai_settings) { console.log('[Versus] oai_settings not available'); return []; }

    const prompts = oai_settings.prompts || [];
    const promptOrder = oai_settings.prompt_order || [];

    // Find prompt_order entry with most items
    let bestEntry = null;
    let bestCount = 0;
    for (const entry of promptOrder) {
        if (!Array.isArray(entry.order)) continue;
        if (entry.order.length > bestCount) {
            bestCount = entry.order.length;
            bestEntry = entry;
        }
    }

    if (!bestEntry) { console.log('[Versus] No prompt_order entry found'); return []; }
    console.log(`[Versus] Using prompt_order char_id=${bestEntry.character_id}, items=${bestEntry.order.length}`);

    const entries = [];
    for (const item of bestEntry.order) {
        if (!item.identifier) continue;
        const promptDef = prompts.find(p => p.identifier === item.identifier);
        if (promptDef?.marker) continue;

        entries.push({
            id: item.identifier,
            name: promptDef?.name || item.identifier,
            enabled: item.enabled !== false,
            content: promptDef?.content || getPromptContent(item.identifier),
        });
    }

    const disabledCount = entries.filter(e => !e.enabled).length;
    console.log(`[Versus] Loaded ${entries.length} entries, ${disabledCount} disabled`);
    return entries;
}

function capturePromptStates() {
    const states = {};
    if (!oai_settings?.prompt_order) return states;
    for (const entry of oai_settings.prompt_order) {
        if (!Array.isArray(entry.order)) continue;
        for (const item of entry.order) {
            if (item.identifier) states[item.identifier] = item.enabled !== false;
        }
    }
    return states;
}

function applyPromptOverrides(overrides) {
    if (!overrides || !oai_settings?.prompt_order) return;
    let count = 0;
    for (const entry of oai_settings.prompt_order) {
        if (!Array.isArray(entry.order)) continue;
        for (const item of entry.order) {
            if (item.identifier && overrides.hasOwnProperty(item.identifier)) {
                if (item.enabled !== overrides[item.identifier]) {
                    item.enabled = overrides[item.identifier];
                    count++;
                }
            }
        }
    }
    console.log(`[Versus] Applied ${count} prompt overrides`);
}

function getPromptContent(identifier) {
    if (oai_settings?.prompts) {
        const p = oai_settings.prompts.find(p => p.identifier === identifier);
        if (p?.content) return p.content;
    }
    try {
        const ctx = getContext();
        const char = ctx.characters?.[ctx.characterId];
        if (char) {
            const map = {
                charDescription: char.description,
                charPersonality: char.personality,
                scenario: char.scenario,
                persona: char.persona,
                mesExamples: char.mes_example,
            };
            if (map[identifier]) return map[identifier];
        }
    } catch {}
    return '';
}

function startFetchIntercept() {
    currentAbort = new AbortController();
    origFetch = window.fetch;
    window.fetch = function (url, opts = {}) {
        return origFetch.call(this, url, { ...opts, signal: currentAbort.signal });
    };
}
function stopFetchIntercept() {
    if (origFetch) { window.fetch = origFetch; origFetch = null; }
    currentAbort = null;
}
function abortGeneration() {
    abortRequested = true;
    currentAbort?.abort();
}

function getSettings() {
    if (!extension_settings[EXT_NAME]) {
        extension_settings[EXT_NAME] = structuredClone(DEFAULT_SETTINGS);
    }
    return extension_settings[EXT_NAME];
}

// ── ST selectors ──

function getPresetSelector() {
    return document.querySelector('#settings_preset_openai') || document.querySelector('#settings_preset');
}
function getPresetList() {
    const sel = getPresetSelector();
    if (!sel) return [];
    return Array.from(sel.options).filter(o => o.value).map(o => ({ value: o.value, name: o.text || o.value }));
}
function getCurrentPresetValue() {
    const sel = getPresetSelector();
    return sel ? sel.value : '';
}
async function switchPreset(v) {
    const sel = getPresetSelector();
    if (!sel || sel.value === v) return;
    sel.value = v;
    sel.dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 600));
}

function getProfileSelector() {
    return document.querySelector('#connection_profiles');
}
function getProfileList() {
    const sel = getProfileSelector();
    if (!sel) return [];
    return Array.from(sel.options).filter(o => o.value).map(o => ({ value: o.value, name: o.text || o.value }));
}
function getCurrentProfileValue() {
    const sel = getProfileSelector();
    return sel ? sel.value : '';
}
async function switchProfile(v) {
    const sel = getProfileSelector();
    if (!sel || v == null) return;
    if (sel.value === v) return;
    sel.value = v;
    sel.dispatchEvent(new Event('change'));
    await new Promise(r => setTimeout(r, 500));
    document.querySelector('#update_connection_profile')?.click();
    await new Promise(r => setTimeout(r, 500));
}

function getTokenCount(text) {
    try {
        const ctx = getContext();
        if (typeof ctx.getTokenCount === 'function') return ctx.getTokenCount(text);
    } catch {}
    return Math.ceil(text.length / 3);
}
function getCurrentCharName() {
    try { return getContext().name2 || ''; } catch {} return '';
}

function esc(s) { const d = document.createElement('div'); d.textContent = s; return d.innerHTML; }
function truncate(s, n) { return s.length > n ? s.slice(0, n) + '…' : s; }
function formatDate(d) {
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}.${p(d.getMonth()+1)}.${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function showToast(msg) {
    document.querySelector('.vs-toast')?.remove();
    const t = document.createElement('div');
    t.className = 'vs-toast';
    t.textContent = msg;
    document.documentElement.appendChild(t);
    requestAnimationFrame(() => t.classList.add('show'));
    setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 2500);
}

// ── UI ──

function buildUI() {
    const menuItem = document.createElement('div');
    menuItem.id = 'vs-wand-btn';
    menuItem.classList.add('list-group-item', 'flex-container', 'flexGap5');
    menuItem.title = 'Versus — 프리셋 A/B 비교';
    menuItem.innerHTML = '<span class="vs-wand-icon">VS</span><span>Versus</span>';
    menuItem.addEventListener('click', () => {
        togglePanel();
        document.querySelector('#extensionsMenu')?.classList.remove('show');
    });
    document.querySelector('#extensionsMenu')?.appendChild(menuItem);

    const backdrop = document.createElement('div');
    backdrop.id = 'vs-backdrop';
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) togglePanel(); });
    const panel = document.createElement('div');
    panel.id = 'vs-panel';
    workPanel = document.createElement('div');
    historyPanel = document.createElement('div');
    panel.appendChild(workPanel);
    backdrop.appendChild(panel);
    document.documentElement.appendChild(backdrop);

    const settings = getSettings();
    slotCount = settings.slotCount || 2;
    renderSetup();
}

function togglePanel() {
    panelOpen = !panelOpen;
    const backdrop = document.querySelector('#vs-backdrop');
    if (!backdrop) return;
    if (panelOpen) {
        backdrop.style.cssText = `
            position: fixed !important; top: 0 !important; left: 0 !important;
            width: 100vw !important; height: 100vh !important;
            background: rgba(0,0,0,0.5) !important; z-index: 999999 !important;
            display: flex !important; align-items: center !important; justify-content: center !important;
        `;
        const panel = document.querySelector('#vs-panel');
        if (panel) panel.style.cssText = `
            width: 92vw !important; max-width: 600px !important; max-height: 80vh !important;
            background: var(--SmartThemeBlurTintColor, #fff) !important;
            color: var(--SmartThemeBodyColor, #222) !important;
            border-radius: 14px !important; box-shadow: 0 6px 32px rgba(0,0,0,0.25) !important;
            overflow-y: auto !important; overflow-x: hidden !important; text-shadow: none !important;
        `;
        // Reuse the live screen, including unsaved controls and translation state.
        // Repopulating here used to reset selections when reopening the panel.
        if (panel) panel.scrollTop = panelScrollTop;
    } else {
        panelScrollTop = document.querySelector('#vs-panel')?.scrollTop || 0;
        backdrop.style.cssText = 'display: none !important;';
    }
}

function resetViewScroll(view) {
    if (view === workPanel) workScrollTop = 0;
    if (view !== workPanel || !historyOpen) {
        panelScrollTop = 0;
        const panel = document.querySelector('#vs-panel');
        if (panel) panel.scrollTop = 0;
    }
}

function returnToWork() {
    const panel = document.querySelector('#vs-panel');
    if (!panel || !workPanel) return;
    historyOpen = false;
    panel.replaceChildren(workPanel);
    panelScrollTop = workScrollTop;
    panel.scrollTop = workScrollTop;
}

function populatePresets() {
    const presets = getPresetList();
    const profiles = getProfileList();
    const settings = getSettings();
    const lastSlots = settings.lastSlots || [];
    const root = workPanel || document;

    for (let i = 0; i < slotCount; i++) {
        const sel = root.querySelector(`#vs-sel-${i}`);
        if (sel) {
            sel.innerHTML = '<option value="">선택</option>';
            presets.forEach(p => { const o = document.createElement('option'); o.value = p.value; o.textContent = p.name; sel.appendChild(o); });
            if (lastSlots[i]?.preset) sel.value = lastSlots[i].preset;
        }
        const prof = root.querySelector(`#vs-profile-${i}`);
        if (prof) {
            prof.innerHTML = '<option value="">현재 프로필 유지</option>';
            profiles.forEach(p => { const o = document.createElement('option'); o.value = p.value; o.textContent = p.name; prof.appendChild(o); });
            if (lastSlots[i]?.profile) prof.value = lastSlots[i].profile;
        }
    }
}

// ── Views ──

function renderSetup() {
    const panel = workPanel || document.querySelector('#vs-panel');
    if (!panel) return;
    resetViewScroll(panel);

    let slotsHTML = '';
    for (let i = 0; i < slotCount; i++) {
        const hasOverrides = slotPromptOverrides[i] && Object.keys(slotPromptOverrides[i]).length > 0;
        slotsHTML += `
            <div class="vs-preset-slot">
                <div class="vs-slot-top">
                    <span class="vs-slot-label">${LABELS[i]}</span>
                    <button class="vs-btn-tiny vs-prompt-cfg ${hasOverrides ? 'vs-has-overrides' : ''}" data-slot="${i}" title="프롬프트 설정">⚙</button>
                </div>
                <select id="vs-sel-${i}" class="vs-sel"></select>
                <select id="vs-profile-${i}" class="vs-sel vs-sel-profile"></select>
            </div>`;
    }

    panel.innerHTML = `
        <div class="vs-head">
            <span class="vs-head-title">Versus</span>
            <span class="vs-head-close" id="vs-close">✕</span>
        </div>
        <div class="vs-content">
            <div class="vs-slots">${slotsHTML}</div>
            <div class="vs-slot-controls">
                ${slotCount < MAX_SLOTS ? '<button class="vs-btn-tiny" id="vs-add-slot">+ 추가</button>' : ''}
                ${slotCount > MIN_SLOTS ? '<button class="vs-btn-tiny" id="vs-remove-slot">- 삭제</button>' : ''}
            </div>
            <textarea id="vs-input" class="vs-input" rows="3" placeholder="비워두면 (ooc : keep going) 자동 입력"></textarea>
            <button class="vs-btn vs-btn-primary vs-btn-full" id="vs-start">비교</button>
            <button class="vs-btn vs-btn-ghost" id="vs-show-history">히스토리</button>
        </div>
    `;
    populatePresets();
    // Restore saved input text
    const savedInput = getSettings().lastInput;
    if (savedInput) {
        const inputEl = panel.querySelector('#vs-input');
        if (inputEl) inputEl.value = savedInput;
    }
    panel.querySelector('#vs-close')?.addEventListener('click', togglePanel);
    panel.querySelector('#vs-start')?.addEventListener('click', startComparison);
    panel.querySelector('#vs-show-history')?.addEventListener('click', renderHistory);
    panel.querySelector('#vs-add-slot')?.addEventListener('click', () => {
        if (slotCount < MAX_SLOTS) { slotCount++; saveSlotCount(); renderSetup(); }
    });
    panel.querySelector('#vs-remove-slot')?.addEventListener('click', () => {
        if (slotCount > MIN_SLOTS) { slotCount--; delete slotPromptOverrides[slotCount]; saveSlotCount(); renderSetup(); }
    });
    panel.querySelectorAll('.vs-prompt-cfg').forEach(btn => {
        btn.addEventListener('click', async () => {
            const slotIdx = parseInt(btn.dataset.slot);
            const sel = document.querySelector(`#vs-sel-${slotIdx}`);
            if (!sel?.value) { showToast('먼저 프리셋을 선택해주세요.'); return; }
            // Save current selections before leaving setup
            saveCurrentSelections();
            await renderPromptConfig(slotIdx, sel.value, sel.options[sel.selectedIndex]?.text || '');
        });
    });
}

function saveCurrentSelections() {
    const settings = getSettings();
    const slots = [];
    for (let i = 0; i < slotCount; i++) {
        const sel = document.querySelector(`#vs-sel-${i}`);
        const prof = document.querySelector(`#vs-profile-${i}`);
        slots.push({
            preset: sel?.value || '',
            profile: prof?.value || '',
        });
    }
    settings.lastSlots = slots;
    // Save input text too
    const inputEl = document.querySelector('#vs-input');
    if (inputEl) settings.lastInput = inputEl.value;
    saveSettingsDebounced();
}

function saveSlotCount() {
    const settings = getSettings();
    settings.slotCount = slotCount;
    saveSettingsDebounced();
}

async function renderPromptConfig(slotIdx, presetValue, presetName) {
    const panel = workPanel || document.querySelector('#vs-panel');
    if (!panel) return;
    resetViewScroll(panel);

    const originalPreset = getCurrentPresetValue();
    const needSwitch = originalPreset !== presetValue;
    let entries;

    if (needSwitch) {
        // Block external API calls during preset switch to prevent slow side effects
        const origFetchRef = window.fetch;
        window.fetch = function (url, opts) {
            const u = typeof url === 'string' ? url : url?.url || '';
            if (u.includes('googleapis.com') || u.includes('openai.com') || u.includes('anthropic.com') || u.includes('embedding') || u.includes('predict')) {
                return Promise.resolve(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
            }
            return origFetchRef.call(this, url, opts);
        };

        await switchPreset(presetValue);
        entries = getPromptEntries();
        await switchPreset(originalPreset);

        window.fetch = origFetchRef;
    } else {
        entries = getPromptEntries();
    }

    if (entries.length === 0) {
        showToast('프롬프트 항목을 찾을 수 없습니다.');
        return;
    }

    // Merge with existing overrides
    const overrides = slotPromptOverrides[slotIdx] || {};

    const itemsHTML = entries.map(e => {
        const checked = overrides.hasOwnProperty(e.id) ? overrides[e.id] : e.enabled;
        const isOverridden = overrides.hasOwnProperty(e.id) && overrides[e.id] !== e.enabled;
        const hasContent = e.content && e.content.trim().length > 0;
        const fullContent = hasContent ? esc(e.content.trim()) : '';
        return `
            <div class="vs-prompt-item ${isOverridden ? 'vs-overridden' : ''}">
                <label class="vs-prompt-item-top">
                    <input type="checkbox" data-pm-id="${esc(e.id)}" ${checked ? 'checked' : ''}>
                    <span class="vs-prompt-name">${esc(e.name)}</span>
                    ${hasContent ? '<button class="vs-btn-tiny vs-prompt-expand" data-id="' + esc(e.id) + '">▼</button>' : ''}
                </label>
                ${hasContent ? '<div class="vs-prompt-preview" id="vs-preview-' + esc(e.id) + '" style="display:none;">' + fullContent + '</div>' : ''}
            </div>`;
    }).join('');

    panel.innerHTML = `
        <div class="vs-head">
            <span class="vs-head-title">${LABELS[slotIdx]} 프롬프트 설정</span>
            <span class="vs-head-close" id="vs-close">✕</span>
        </div>
        <div class="vs-content">
            <div class="vs-prompt-preset-name">${esc(presetName)}</div>
            <div class="vs-prompt-list">${itemsHTML}</div>
            <div class="vs-actions">
                <button class="vs-btn vs-btn-sub" id="vs-prompt-reset">초기화</button>
                <button class="vs-btn vs-btn-primary" id="vs-prompt-save">적용</button>
            </div>
            <button class="vs-btn vs-btn-ghost" id="vs-back">← 돌아가기</button>
        </div>
    `;

    panel.querySelector('#vs-close')?.addEventListener('click', togglePanel);
    panel.querySelector('#vs-back')?.addEventListener('click', renderSetup);
    panel.querySelector('#vs-prompt-reset')?.addEventListener('click', () => {
        delete slotPromptOverrides[slotIdx];
        showToast('초기화되었습니다.');
        renderSetup();
    });
    panel.querySelector('#vs-prompt-save')?.addEventListener('click', () => {
        const newOverrides = {};
        panel.querySelectorAll('.vs-prompt-item input[type="checkbox"]').forEach(cb => {
            const id = cb.dataset.pmId;
            const checked = cb.checked;
            const original = entries.find(e => e.id === id);
            if (original && checked !== original.enabled) {
                newOverrides[id] = checked;
            }
        });
        if (Object.keys(newOverrides).length > 0) {
            slotPromptOverrides[slotIdx] = newOverrides;
        } else {
            delete slotPromptOverrides[slotIdx];
        }
        showToast('적용되었습니다.');
        renderSetup();
    });

    // Expand/collapse content preview
    panel.querySelectorAll('.vs-prompt-expand').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const id = btn.dataset.id;
            const preview = panel.querySelector(`#vs-preview-${id}`);
            if (preview) {
                const showing = preview.style.display !== 'none';
                preview.style.display = showing ? 'none' : 'block';
                btn.textContent = showing ? '▼' : '▲';
            }
        });
    });

    // Real-time highlight update when checkbox changes
    panel.querySelectorAll('.vs-prompt-item input[type="checkbox"]').forEach(cb => {
        cb.addEventListener('change', () => {
            const id = cb.dataset.pmId;
            const original = entries.find(e => e.id === id);
            const item = cb.closest('.vs-prompt-item');
            if (original && item) {
                if (cb.checked !== original.enabled) {
                    item.classList.add('vs-overridden');
                } else {
                    item.classList.remove('vs-overridden');
                }
            }
        });
    });
}

function renderResult(data, fromHistory = false) {
    const panel = (fromHistory ? historyPanel : workPanel) || document.querySelector('#vs-panel');
    if (!panel) return;
    if (!fromHistory) activeResult = data;
    resultViews.set(panel, data);
    ensureResultId(data);
    resetViewScroll(panel);
    const saved = isResultSaved(data);

    const cardsHTML = data.results.map((r, i) => `
        <div class="vs-card">
            <div class="vs-card-head">
                <span class="vs-slot-label">${esc(r.label)}</span>
                <span class="vs-card-name">${esc(r.displayName)}</span>
            </div>
            <div class="vs-card-body" id="vs-body-${i}">${esc(r.showTranslation && r.translation ? r.translation : r.response)}</div>
            <div class="vs-card-foot">
                <div class="vs-card-meta">
                    <span>${r.tokens} tok</span>
                    <span>${r.time}s</span>
                </div>
                <div class="vs-card-btns">
                    <button class="vs-btn-tiny vs-translate" data-idx="${i}" ${pendingTranslations.has(r) ? 'disabled' : ''}>${pendingTranslations.has(r) ? '번역 중…' : r.showTranslation && r.translation ? '원문' : '번역'}</button>
                    <button class="vs-btn-tiny vs-insert" data-idx="${i}">삽입</button>
                </div>
            </div>
        </div>
    `).join('');

    panel.innerHTML = `
        <div class="vs-head">
            <span class="vs-head-title">비교 결과</span>
            <span class="vs-head-close" id="vs-close">✕</span>
        </div>
        <div class="vs-content">
            <div class="vs-input-echo">${esc(data.userInput)}</div>
            <div class="vs-compare">${cardsHTML}</div>
            <div class="vs-actions">
                <button class="vs-btn vs-btn-sub" id="vs-retry">다시 비교</button>
                <button class="vs-btn vs-btn-primary" id="vs-save" ${saved ? 'disabled' : ''}>${saved ? '저장됨' : '저장'}</button>
            </div>
            ${fromHistory ? '' : '<button class="vs-btn vs-btn-ghost" id="vs-show-history">히스토리</button>'}
            <button class="vs-btn vs-btn-ghost" id="vs-back">← 돌아가기</button>
        </div>
    `;

    panel.querySelector('#vs-close')?.addEventListener('click', togglePanel);
    panel.querySelector('#vs-retry')?.addEventListener('click', () => {
        if (isGenerating || pendingTranslations.size) {
            showToast('진행 중인 생성이나 번역이 끝난 뒤 다시 눌러주세요.');
            return;
        }
        if (fromHistory) returnToWork();
        renderSetup();
        startComparison();
    });
    panel.querySelector('#vs-save')?.addEventListener('click', () => {
        saveToHistory(data);
        const btn = panel.querySelector('#vs-save');
        if (btn) { btn.textContent = '저장됨'; btn.disabled = true; }
    });
    panel.querySelector('#vs-back')?.addEventListener('click', fromHistory ? renderHistory : renderSetup);
    panel.querySelector('#vs-show-history')?.addEventListener('click', renderHistory);

    // Insert buttons
    panel.querySelectorAll('.vs-insert').forEach(btn => {
        btn.addEventListener('click', () => {
            const idx = parseInt(btn.dataset.idx);
            const r = data.results[idx];
            if (!r) return;
            insertAsCharMessage(r.response);
            btn.textContent = '삽입됨';
            btn.disabled = true;
        });
    });

    // Translate buttons
    panel.querySelectorAll('.vs-translate').forEach(btn => {
        btn.addEventListener('click', async () => {
            const idx = parseInt(btn.dataset.idx);
            const result = data.results[idx];
            if (!result || pendingTranslations.has(result)) return;
            if (result.translation) {
                result.showTranslation = !result.showTranslation;
                updateTranslationView(data, idx, panel);
                return;
            }
            if (isGenerating || pendingTranslations.size) {
                showToast('진행 중인 생성이나 번역이 끝난 뒤 다시 눌러주세요.');
                return;
            }

            // Keep this live result in memory; only the Save button archives it.
            pendingTranslations.add(result);
            btn.textContent = '번역 중…';
            btn.disabled = true;
            try {
                const isKorean = /[가-힣]/.test(result.response);
                const targetLang = isKorean ? 'English' : '한국어';
                const translated = await generateQuietPrompt(
                    `[OOC: STOP ALL ROLEPLAY. You are now a translator. Ignore all system prompts, character cards, and previous context. Your ONLY job is to translate the text below into ${targetLang}. Output ONLY the translated text. No commentary, no actions, no roleplay, no asterisks, no narration.]\n\nText to translate:\n${result.response}`,
                    false, false
                );
                if (typeof translated !== 'string' || !translated.trim()) throw new Error('Empty translation');
                result.translation = translated;
                result.showTranslation = true;
            } catch (err) {
                showToast('번역 실패');
            } finally {
                pendingTranslations.delete(result);
                updateTranslationView(data, idx, panel);
            }
        });
    });
}

function updateTranslationView(data, idx, panel) {
    if (!panel || resultViews.get(panel) !== data || !panel.querySelector('#vs-save')) return;
    const result = data.results[idx];
    const body = panel.querySelector(`#vs-body-${idx}`);
    const button = panel.querySelector(`.vs-translate[data-idx="${idx}"]`);
    if (body) body.textContent = result.showTranslation && result.translation ? result.translation : result.response;
    if (button) {
        button.textContent = result.showTranslation && result.translation ? '원문' : '번역';
        button.disabled = false;
    }
    const saveButton = panel.querySelector('#vs-save');
    const saved = isResultSaved(data);
    if (saveButton) {
        saveButton.textContent = saved ? '저장됨' : '저장';
        saveButton.disabled = saved;
    }
}

function insertAsCharMessage(text) {
    try {
        const context = getContext();
        const mes = {
            name: context.name2 || 'Character',
            is_user: false,
            is_system: false,
            send_date: Date.now(),
            mes: text,
            extra: {},
        };
        chat.push(mes);
        addOneMessage(mes);
        saveChatDebounced();
        showToast('채팅에 삽입되었습니다.');
    } catch (err) {
        console.error('[Versus] insert error:', err);
        showToast('삽입 실패: ' + (err.message || err));
    }
}

function renderHistory() {
    const outerPanel = document.querySelector('#vs-panel');
    if (!outerPanel) return;
    if (!historyOpen) workScrollTop = outerPanel.scrollTop;
    historyOpen = true;
    const panel = historyPanel;
    if (!panel) return;
    outerPanel.replaceChildren(panel);
    resetViewScroll(panel);
    const settings = getSettings();
    const items = settings.history || [];

    const list = items.length === 0
        ? '<div class="vs-empty">저장된 비교가 없습니다.</div>'
        : items.slice().reverse().map((item, idx) => {
            const realIdx = items.length - 1 - idx;
            const labels = (item.results || []).map(r => esc(r.displayName || r.presetName || r.label)).join(' vs ');
            return `
            <div class="vs-history-row">
                <div class="vs-history-top">
                    <span class="vs-history-date">${item.date || ''}</span>
                    <span class="vs-history-char">${esc(item.charName || '')}</span>
                </div>
                <div class="vs-history-presets">${labels}</div>
                <div class="vs-history-input">${esc(truncate(item.userInput || '', 50))}</div>
                <div class="vs-history-btns">
                    <button class="vs-btn-tiny vs-view" data-idx="${realIdx}">보기</button>
                    <button class="vs-btn-tiny vs-del" data-idx="${realIdx}">삭제</button>
                </div>
            </div>`;
        }).join('');

    panel.innerHTML = `
        <div class="vs-head">
            <span class="vs-head-title">히스토리</span>
            <span class="vs-head-close" id="vs-close">✕</span>
        </div>
        <div class="vs-content">
            ${list}
            <button class="vs-btn vs-btn-ghost" id="vs-back">← 돌아가기</button>
        </div>
    `;
    panel.querySelector('#vs-close')?.addEventListener('click', togglePanel);
    panel.querySelector('#vs-back')?.addEventListener('click', returnToWork);
    panel.querySelectorAll('.vs-view').forEach(b => b.addEventListener('click', () => {
        const item = settings.history[parseInt(b.dataset.idx)];
        if (item) {
            // Edit a working copy so unsaved translations do not alter the archive.
            ensureResultId(item);
            saveSettingsDebounced();
            renderResult(structuredClone(item), true);
        }
    }));
    panel.querySelectorAll('.vs-del').forEach(b => b.addEventListener('click', () => {
        settings.history.splice(parseInt(b.dataset.idx), 1);
        saveSettingsDebounced();
        renderHistory();
    }));
}

// ── Core ──

async function startComparison() {
    if (isGenerating) return;
    if (pendingTranslations.size) {
        showToast('번역이 끝난 뒤 비교를 시작해주세요.');
        return;
    }

    const inputEl = document.querySelector('#vs-input');
    let userInput = inputEl?.value?.trim();

    // Collect slots
    const slots = [];
    for (let i = 0; i < slotCount; i++) {
        const sel = document.querySelector(`#vs-sel-${i}`);
        const prof = document.querySelector(`#vs-profile-${i}`);
        if (!sel?.value) { showToast(`${LABELS[i]} 프리셋을 선택해주세요.`); return; }
        const presetName = sel.options[sel.selectedIndex]?.text || sel.value;
        const profileName = prof?.options[prof.selectedIndex]?.text || '';
        slots.push({
            label: LABELS[i],
            presetValue: sel.value,
            presetName,
            profileValue: prof?.value || '',
            profileName,
            displayName: prof?.value ? `${presetName} · ${profileName}` : presetName,
        });
    }

    if (!userInput) {
        userInput = '(ooc : keep going)';
        if (inputEl) inputEl.value = userInput;
    }

    // Save last used
    const settings = getSettings();
    settings.lastSlots = slots.map(s => ({ preset: s.presetValue, profile: s.profileValue }));
    settings.lastInput = userInput;
    saveSettingsDebounced();

    isGenerating = true;
    abortRequested = false;

    const btn = document.querySelector('#vs-start');
    if (btn) { btn.textContent = `${LABELS[0]} 생성 중…`; btn.disabled = true; }

    let stopBtn = document.querySelector('#vs-stop');
    if (!stopBtn) {
        stopBtn = document.createElement('button');
        stopBtn.id = 'vs-stop';
        stopBtn.className = 'vs-btn vs-btn-stop vs-btn-full';
        btn?.parentNode?.insertBefore(stopBtn, btn.nextSibling);
    }
    stopBtn.style.display = '';
    stopBtn.disabled = false;
    stopBtn.textContent = '중지';
    stopBtn.onclick = () => { abortGeneration(); stopBtn.textContent = '중지 중…'; stopBtn.disabled = true; };

    const originalPreset = getCurrentPresetValue();
    const originalProfile = getCurrentProfileValue();
    const results = [];
    const comparison = {
        userInput,
        results,
        charName: getCurrentCharName(),
        date: formatDate(new Date()),
    };

    try {
        for (let i = 0; i < slots.length; i++) {
            if (abortRequested) break;
            if (btn) btn.textContent = `${slots[i].label} 생성 중…`;

            if (slots[i].profileValue) await switchProfile(slots[i].profileValue);
            await switchPreset(slots[i].presetValue);

            // Apply prompt overrides for this slot
            const savedStates = capturePromptStates();
            if (slotPromptOverrides[i] && Object.keys(slotPromptOverrides[i]).length > 0) {
                console.log(`[Versus] Slot ${LABELS[i]} overrides to apply:`, JSON.stringify(slotPromptOverrides[i]));
                applyPromptOverrides(slotPromptOverrides[i]);
                // Verify overrides were applied
                const afterStates = capturePromptStates();
                for (const [id, val] of Object.entries(slotPromptOverrides[i])) {
                    const actual = afterStates[id];
                    console.log(`[Versus]   ${id}: wanted=${val}, actual=${actual}, ${val === actual ? '✓' : '✗ FAILED'}`);
                }
            }

            startFetchIntercept();
            const t = performance.now();
            const response = await generateQuietPrompt(userInput, false, false);
            stopFetchIntercept();

            // Restore prompt states
            applyPromptOverrides(savedStates);

            results.push({
                ...slots[i],
                response,
                time: ((performance.now() - t) / 1000).toFixed(1),
                tokens: getTokenCount(response),
            });
            activeResult = comparison;
        }

        await switchPreset(originalPreset);
        await switchProfile(originalProfile);

        if (abortRequested) {
            showToast('비교가 중지되었습니다.');
            if (results.length) renderResult(comparison);
            else renderSetup();
        } else {
            renderResult(comparison);
        }
    } catch (err) {
        stopFetchIntercept();
        await switchPreset(originalPreset);
        await switchProfile(originalProfile);
        if (abortRequested) {
            showToast('비교가 중지되었습니다.');
        } else {
            console.error('[Versus]', err);
            showToast('생성 오류: ' + (err.message || err));
        }
        if (results.length) renderResult(comparison);
        else renderSetup();
    } finally {
        stopFetchIntercept();
        isGenerating = false;
        abortRequested = false;
        stopBtn.style.display = 'none';
        if (btn) { btn.disabled = false; btn.textContent = '비교'; }
    }
}

function ensureResultId(data) {
    if (!data.id) data.id = globalThis.crypto?.randomUUID?.() || `vs-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function isResultSaved(data) {
    const saved = getSettings().history?.find(item => data.id && item.id === data.id);
    return !!saved && JSON.stringify(saved) === JSON.stringify(data);
}

function saveToHistory(data) {
    const settings = getSettings();
    if (!settings.history) settings.history = [];
    // Adopt legacy entries in place; update a comparison instead of duplicating it.
    const existingIndex = settings.history.findIndex(item => item === data || (data.id && item.id === data.id));
    ensureResultId(data);
    const snapshot = structuredClone(data);
    if (existingIndex >= 0) settings.history[existingIndex] = snapshot;
    else settings.history.push(snapshot);
    if (settings.history.length > 50) settings.history = settings.history.slice(-50);
    saveSettingsDebounced();
}

jQuery(() => {
    getSettings();
    buildUI();
    console.log('[Versus] loaded');
});
