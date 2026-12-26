// Shared by the service worker and the isolated Node regression suite.
var AgentExecution = (() => {
    const actions = new Set(['open_url', 'click_element', 'type_into', 'press_key', 'wait', 'scroll_to', 'play_media']);
    function validate(step) {
        if (!step || !actions.has(step.action)) throw new Error('Unsupported browser action');
        const p = step.params;
        if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('Invalid action parameters');
        if (['click_element', 'type_into', 'scroll_to'].includes(step.action) && !/^el_\d+$/.test(p.target_id || '')) {
            throw new Error('A current snapshot target_id is required');
        }
        if (step.action === 'open_url') {
            const url = new URL(p.url);
            if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP(S) navigation is supported');
        }
        if (step.action === 'type_into' && (typeof p.text !== 'string' ||
            (p.pressEnter != null && typeof p.pressEnter !== 'boolean'))) throw new Error('Invalid typing parameters');
        if (step.action === 'wait' && (!Number.isInteger(p.ms) || p.ms < 0 || p.ms > 5000)) throw new Error('Invalid wait duration');
        if (step.action === 'press_key' && !['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(p.key)) {
            throw new Error('Unsupported browser key');
        }
    }

    function capturePage() {
        const snapshotId = crypto.randomUUID();
        const elements = [];
        const targets = new Map();
        const selector = 'a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="textbox"],[contenteditable="true"],video,audio,[tabindex]';
        for (const el of document.querySelectorAll(selector)) {
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            if (!rect.width || !rect.height || style.visibility === 'hidden' || style.display === 'none') continue;
            const id = `el_${elements.length}`;
            const entry = {id, tag: el.tagName.toLowerCase(), text: (el.innerText || el.textContent || '').trim().slice(0, 160),
                ariaLabel: el.getAttribute('aria-label'), role: el.getAttribute('role'),
                placeholder: el.getAttribute('placeholder'), href: el.getAttribute('href'),
                value: 'value' in el ? String(el.value).slice(0, 300) : null,
                disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true'};
            elements.push(entry);
            targets.set(id, {element: el, text: entry.text, href: entry.href});
            if (elements.length >= 100) break;
        }
        window.__autonionAgentSnapshot = {snapshotId, targets};
        return {snapshotId, url: location.href, title: document.title, readyState: document.readyState,
            capturedAt: Date.now(), text: (document.body?.innerText || '').slice(0, 6000), elements,
            media: [...document.querySelectorAll('video,audio')].map(v => ({paused: v.paused, ended: v.ended, currentTime: v.currentTime}))};
    }

    // IDs are bound to the original node and document, not reinterpreted as a
    // selector after another page/snapshot has replaced them.
    async function interact(snapshotId, step) {
        const snapshot = window.__autonionAgentSnapshot;
        if (!snapshotId || snapshot?.snapshotId !== snapshotId) throw new Error('Stale browser snapshot');
        const p = step.params;
        if (step.action === 'play_media') {
            const media = document.querySelector('video,audio');
            if (!media) throw new Error('No playable media found');
            await media.play();
            if (media.paused || media.ended) throw new Error('Playback could not be verified');
            return {playing: true};
        }
        if (step.action === 'press_key') return {ready: true};
        const target = snapshot.targets.get(p.target_id);
        const el = target?.element;
        if (!el?.isConnected || (el.innerText || el.textContent || '').trim().slice(0, 160) !== target.text ||
            el.getAttribute('href') !== target.href) throw new Error('Target changed; observe the page again');
        const style = getComputedStyle(el);
        if (el.disabled || el.getAttribute('aria-disabled') === 'true' || style.visibility === 'hidden' || style.display === 'none') {
            throw new Error('Target is disabled or invisible');
        }
        el.scrollIntoView({block: 'center', behavior: 'instant'});
        const rect = el.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (!rect.width || !rect.height || (hit !== el && !el.contains(hit))) throw new Error('Target is obscured');
        if (step.action === 'scroll_to') return {scrolled: true};
        if (step.action === 'click_element') { el.click(); return {dispatched: true}; }
        if (step.action === 'type_into') {
            if (el.readOnly) throw new Error('Target is read-only');
            el.focus();
            if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
                const prototype = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, p.text);
            } else if (el.isContentEditable) {
                el.textContent = p.text;
            } else throw new Error('Target is not editable');
            el.dispatchEvent(new Event('input', {bubbles: true}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
            const value = el.isContentEditable ? el.textContent : el.value;
            if (value !== p.text) throw new Error('Typed value could not be verified');
            return {value};
        }
        throw new Error('Unsupported page interaction');
    }

    function create({chrome, send, log = () => {}, sleep = ms => new Promise(r => setTimeout(r, ms))}) {
        const runs = new Map();
        const closed = new Set();
        function check(run) { if (run.cancelled || closed.has(run.id)) throw new Error('Execution cancelled'); }
        function close(id) {
            const run = runs.get(id);
            if (run) run.cancelled = true;
            runs.delete(id);
            closed.add(id);
            if (closed.size > 1000) closed.delete(closed.values().next().value);
        }
        async function snapshot(run) {
            check(run);
            if (!run.tabId) throw new Error('No observable browser tab');
            const results = await chrome.scripting.executeScript({target: {tabId: run.tabId}, func: capturePage});
            check(run);
            const value = results[0]?.result;
            if (!value?.snapshotId) throw new Error('No browser snapshot returned');
            run.snapshotId = value.snapshotId;
            return value;
        }
        async function capture(payload) {
            const id = payload.run_id || payload.transaction_id || payload.transactionId;
            const base = {type: 'dom_snapshot', source: 'extension', transaction_id: payload.transaction_id || id};
            try {
                if (!id || closed.has(id)) throw new Error('Execution is closed');
                let run = runs.get(id);
                if (!run) {
                    if (runs.size >= 100) throw new Error('Too many active browser executions');
                    run = {id, tabId: payload.tab_id || null, cancelled: false, lastIndex: -1};
                    runs.set(id, run);
                    if (!run.tabId) {
                        const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
                        check(run);
                        run.tabId = tab?.id || null;
                    }
                }
                if (payload.tab_id && run.tabId && payload.tab_id !== run.tabId) throw new Error('Run tab identity mismatch');
                const value = await snapshot(run);
                send({...base, status: 'success', tab_id: run.tabId, snapshot: value});
            } catch (error) { send({...base, status: 'error', message: error.message}); }
        }
        async function pressKey(run, key) {
            check(run);
            const target = {tabId: run.tabId};
            const codes = {Enter: 13, Tab: 9, Escape: 27, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39};
            await chrome.debugger.attach(target, '1.3');
            let pressed = false;
            try {
                check(run);
                await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {
                    type: 'keyDown', key, code: key, windowsVirtualKeyCode: codes[key],
                    ...(key === 'Enter' ? {text: '\r'} : {}),
                });
                pressed = true;
            } finally {
                // Release already-dispatched input even when cancellation arrives.
                try {
                    if (pressed) await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', {type: 'keyUp', key, code: key, windowsVirtualKeyCode: codes[key]});
                } finally { await chrome.debugger.detach(target); }
            }
            check(run);
        }
        async function step(payload) {
            const id = payload.run_id || payload.transaction_id;
            const run = runs.get(id);
            const base = {type: 'step_result', source: 'extension', transaction_id: payload.transaction_id || id,
                step_index: payload.step_index, action: payload.step?.action};
            let acquired = false;
            try {
                if (!run || closed.has(id)) throw new Error('Execution is not active; capture a page first');
                check(run);
                validate(payload.step);
                if (run.busy || !Number.isInteger(payload.step_index) || payload.step_index <= run.lastIndex) throw new Error('Duplicate or out-of-order step');
                if (payload.tab_id && payload.tab_id !== run.tabId) throw new Error('Run tab identity mismatch');
                const action = payload.step;
                if (action.action !== 'open_url' && (!run.tabId || payload.snapshot_id !== run.snapshotId)) throw new Error('Current snapshot required');
                run.busy = true;
                acquired = true;
                run.lastIndex = payload.step_index;
                send({type: 'execution_status', source: 'extension', transaction_id: base.transaction_id,
                    status: 'step', message: `Executing: ${action.action}`});
                check(run);
                if (action.action === 'open_url') {
                    const url = action.params.url;
                    const tab = run.tabId
                        ? await chrome.tabs.update(run.tabId, {url})
                        : await chrome.tabs.create({url, active: true});
                    check(run);
                    run.tabId = tab.id;
                    // Wait for document readiness on the bound tab, with a deadline.
                    for (let attempt = 0; attempt < 60; attempt++) {
                        const current = await chrome.tabs.get(run.tabId);
                        check(run);
                        if (current.status === 'complete') break;
                        if (attempt === 59) throw new Error('Navigation timed out');
                        await sleep(200);
                        check(run);
                    }
                } else if (action.action === 'wait') {
                    await sleep(action.params.ms);
                } else {
                    check(run);
                    const results = await chrome.scripting.executeScript({target: {tabId: run.tabId}, func: interact,
                        args: [payload.snapshot_id, action]});
                    check(run);
                    if (!results[0]?.result) throw new Error('Action returned no result');
                    if (action.action === 'press_key' || (action.action === 'type_into' && action.params.pressEnter)) {
                        await pressKey(run, action.action === 'press_key' ? action.params.key : 'Enter');
                    }
                }
                check(run);
                // An executed action is not a claim that the user's goal is done.
                send({...base, status: 'executed', tab_id: run.tabId});
            } catch (error) {
                log(`[Agentic] ${error.message}`);
                send({...base, status: run?.cancelled || closed.has(id) ? 'cancelled' : 'error',
                    tab_id: run?.tabId, message: error.message});
            } finally { if (acquired) run.busy = false; }
        }
        return {capture, step, cancel: close, finish: close, isClosed: id => closed.has(id),
            cancelAll() { for (const id of [...runs.keys()]) close(id); }};
    }
    return {create, validate, capturePage, interact};
})();
if (typeof module !== 'undefined') module.exports = AgentExecution;
