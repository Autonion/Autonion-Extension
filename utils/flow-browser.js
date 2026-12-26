/* Flow Builder's deterministic DOM bridge. Kept separate from AI execution. */
(function (root) {
    function create({ chrome, send }) {
        const gestures = new Map();
        function cancelAll() {
            for (const state of gestures.values()) state.stopped = true;
        }
        async function swipe(target, options) {
            const {id, mode, direction, distancePx, durationMs} = options;
            if (!id || gestures.has(id) || !['drag', 'touch', 'wheel'].includes(mode) ||
                !['left', 'right', 'up', 'down'].includes(direction) ||
                !Number.isInteger(distancePx) || distancePx < 1 || distancePx > 100000 ||
                !Number.isInteger(durationMs) || durationMs < 100 || durationMs > 5000)
                throw new Error('Invalid Swipe settings.');
            if (target.frameId) throw new Error('Pick a main-page Swipe target. Embedded frames are not supported.');
            const state = {stopped: false};
            gestures.set(id, state);
            let debuggee, attached = false, held = false, completed = false, x, y;
            const check = () => {
                if (state.stopped) throw new Error('Swipe stopped.');
            };
            const onNavigate = (tabId, change) => {
                if (tabId === state.tabId && (change.url || change.status === 'loading')) state.stopped = true;
            };
            const input = (method, args) => chrome.debugger.sendCommand(debuggee, 'Input.' + method, args);
            const mouse = (type, args) => input('dispatchMouseEvent', {type, x, y, ...args});
            const touch = type => input('dispatchTouchEvent', {type,
                touchPoints: ['touchEnd','touchCancel'].includes(type) ? [] : [{x, y, id: 1}]});
            try {
                const tab = await resolveTab(target);
                check();
                if ([...gestures.values()].some(other => other.tabId === tab.id)) throw new Error('Swipe already active in this tab.');
                state.tabId = tab.id;
                chrome.tabs.onUpdated.addListener(onNavigate);
                debuggee = {tabId: tab.id};
                await chrome.debugger.attach(debuggee, '1.3');
                attached = true;
                check();
                const [frame] = await chrome.scripting.executeScript({
                    target: {tabId: tab.id, frameIds: [0]}, func: domOperation,
                    args: ['swipeGeometry', target, options],
                });
                const geometry = frame?.result;
                if (!geometry || geometry.error) throw new Error(geometry?.error || 'Swipe target unavailable.');
                const {x0, y0, dx, dy} = geometry;
                x = x0; y = y0;
                check();
                if (mode === 'touch') {
                    await touch('touchStart');
                    held = true;
                } else if (mode === 'drag') {
                    await mouse('mouseMoved', {});
                    check();
                    await mouse('mousePressed', {button:'left', buttons:1, clickCount:1});
                    held = true;
                }
                const start = performance.now();
                let previous = 0;
                while (previous < 1) {
                    check();
                    await new Promise(resolve => setTimeout(resolve, 12));
                    check();
                    const t = Math.min(1, (performance.now() - start) / durationMs);
                    if (mode === 'wheel') {
                        await mouse('mouseWheel', {deltaX:-dx*(t-previous), deltaY:-dy*(t-previous)});
                    } else {
                        x = x0 + dx*t; y = y0 + dy*t;
                        if (mode === 'touch') await touch('touchMove');
                        else await mouse('mouseMoved', {button:'left', buttons:1});
                    }
                    previous = t;
                }
                check();
                completed = true;
                return {id, status:'dispatched'};
            } finally {
                try {
                    if (held && mode === 'drag') await mouse('mouseReleased', {button:'left', buttons:0, clickCount:1});
                    if (held && mode === 'touch') await touch(completed && !state.stopped ? 'touchEnd' : 'touchCancel');
                } finally {
                    if (attached) await chrome.debugger.detach(debuggee).catch(() => {});
                    chrome.tabs.onUpdated.removeListener(onNavigate);
                    gestures.delete(id);
                }
            }
        }
        async function resolveTab(target) {
            const tabs = await chrome.tabs.query({});
            // Check URL as well as ID: IDs may be reused after a browser restart.
            const byId = tabs.find(t => t.id === target.tabId && t.url === target.url);
            if (byId) return byId;
            const matches = tabs.filter(t => t.url === target.url);
            if (matches.length !== 1) throw new Error('Source/destination tab is closed, changed URL, or ambiguous. Pick the target again.');
            return matches[0];
        }
        async function handle(message) {
            const { requestId, operation, target = {}, parameters = {} } = message;
            try {
                let data;
                if (operation === 'swipe') {
                    data = await swipe(target, parameters);
                } else if (operation === 'cancelSwipe') {
                    const state = gestures.get(parameters.id);
                    if (state) state.stopped = true;
                    data = {status:'cancelled'};
                } else if (operation === 'tabs') {
                    data = { tabs: (await chrome.tabs.query({})).filter(t => /^(https?:|file:)/.test(t.url || ''))
                        .map(t => ({ tabId: t.id, windowId: t.windowId, url: t.url, title: t.title })) };
                } else {
                    const tab = await resolveTab(target);
                    if (operation === 'pick') {
                        await chrome.tabs.update(tab.id, { active: true });
                        await chrome.windows.update(tab.windowId, { focused: true });
                    }
                    if (operation === 'frames') {
                        const results = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true },
                            func: domOperation, args: ['info', {}, {}] });
                        data = { frames: results.filter(r => r.result).map(r => ({ frameId: r.frameId, ...r.result })) };
                    } else {
                        const results = await chrome.scripting.executeScript({
                            target: { tabId: tab.id, frameIds: [target.frameId ?? 0] },
                            func: domOperation, args: [operation, target, parameters],
                        });
                        data = results[0]?.result;
                        if (!data) throw new Error('No response from the selected frame. Check page/file access permissions.');
                        if (data.error) throw new Error(data.error);
                    }
                }
                send({ type: 'flow_browser_response', source: 'extension', requestId, data });
            } catch (error) {
                send({ type: 'flow_browser_response', source: 'extension', requestId, error: error.message || String(error) });
            }
        }
        return { handle, resolveTab, cancelAll };
    }

    // This function is serialized by chrome.scripting; all helpers stay inside it.
    async function domOperation(operation, target = {}, options = {}) {
        try {
            if (operation === 'info') return { url: location.href, title: document.title };
            if (target.frameUrl && location.href !== target.frameUrl) throw new Error('The selected frame has navigated. Pick it again.');
            const isVisible = el => {
                const style = getComputedStyle(el);
                return !el.hidden && style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
            };
            const selectorFor = el => {
                if (el.id && document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) return `#${CSS.escape(el.id)}`;
                for (const attr of ['data-testid', 'name', 'aria-label']) {
                    const value = el.getAttribute(attr);
                    if (value) {
                        const selector = `${el.localName}[${attr}=${CSS.escape(value)}]`;
                        if (document.querySelectorAll(selector).length === 1) return selector;
                    }
                }
                const parts = [];
                for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
                    const siblings = node.parentElement ? [...node.parentElement.children].filter(n => n.localName === node.localName) : [node];
                    parts.unshift(`${node.localName}:nth-of-type(${siblings.indexOf(node) + 1})`);
                    const selector = parts.join(' > ');
                    if (document.querySelectorAll(selector).length === 1) return selector;
                }
                throw new Error('Cannot create a unique selector for this element.');
            };
            const controlText = control => {
                if (control.matches('input[type=checkbox],input[type=radio]')) {
                    return control.indeterminate ? 'mixed' : String(control.checked);
                }
                return control.value;
            };
            const textOf = el => {
                if (el.matches('input,textarea,select')) return controlText(el);
                const copy = el.cloneNode(true);
                const originals = [...el.querySelectorAll('*')];
                [...copy.querySelectorAll('*')].forEach((node, index) => {
                    const original = originals[index];
                    if (!isVisible(original) || original.matches('button,[role=button],svg,script,style,[hidden]')) node.remove();
                    else if (original.matches('input,textarea,select')) node.replaceWith(document.createTextNode(controlText(original)));
                    else if (original.matches('br')) node.replaceWith(' ');
                    else if (/^(block|flex|grid|table|list-item|flow-root)/.test(getComputedStyle(original).display)) {
                        node.before(' ');
                        node.after(' ');
                    }
                });
                return (copy.textContent || '').replace(/\s+/g, ' ').trim();
            };
            // This function is injected into the same isolated world on each
            // request. A selector alone cannot identify a row after a redraw.
            const identities = globalThis.__autonionFlowRowIds ??= new WeakMap();
            const identifyRow = row => {
                const text = textOf(row);
                let saved = identities.get(row);
                if (!saved || saved.text !== text) {
                    saved = { text, id: crypto.getRandomValues(new Uint32Array(4)).join('-') };
                    identities.set(row, saved);
                }
                return { selector: selectorFor(row), id: saved.id };
            };
            const unique = selector => {
                if (!selector) throw new Error('Pick a browser element first.');
                const matches = [...document.querySelectorAll(selector)];
                if (matches.length !== 1) throw new Error(`Target selector matched ${matches.length} elements; expected one. Pick it again.`);
                return matches[0];
            };
            if (operation === 'pick') {
                // One picker per document, with cleanup on cancel/replacement/timeout.
                globalThis.__autonionFlowPickerCancel?.();
                return await new Promise(resolve => {
                    const overlay = document.createElement('div');
                    overlay.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border:3px solid #06b6d4;background:#06b6d422;box-sizing:border-box;';
                    const help = document.createElement('div');
                    help.textContent = 'Autonion: hover an element; ↑ parent / ↓ child; click to select; Esc to cancel';
                    help.style.cssText = 'position:fixed;top:0;left:0;z-index:2147483647;pointer-events:none;background:#111827;color:white;padding:12px;font:14px sans-serif;';
                    document.documentElement.append(overlay, help);
                    let selected, hovered;
                    const render = () => {
                        if (!selected) return;
                        const r = selected.getBoundingClientRect();
                        Object.assign(overlay.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
                    };
                    const finish = result => {
                        clearTimeout(timer);
                        document.removeEventListener('mousemove', move, true);
                        document.removeEventListener('click', click, true);
                        document.removeEventListener('keydown', key, true);
                        overlay.remove(); help.remove();
                        delete globalThis.__autonionFlowPickerCancel;
                        resolve(result);
                    };
                    const move = event => { hovered = event.target; selected = hovered; render(); };
                    const click = event => {
                        event.preventDefault(); event.stopImmediatePropagation();
                        selected ||= event.target;
                        if (selected.getRootNode() !== document) { finish({ error: 'Shadow DOM selection is not supported. Choose an element in the page document.' }); return; }
                        finish({ selector: selectorFor(selected), name: textOf(selected).slice(0, 100), frameUrl: location.href });
                    };
                    const key = event => {
                        if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); finish({ error: 'Selection cancelled' }); }
                        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                            event.preventDefault(); event.stopImmediatePropagation();
                            selected = event.key === 'ArrowUp' ? (selected?.parentElement || selected) : hovered;
                            render();
                        }
                    };
                    const timer = setTimeout(() => finish({ error: 'Element selection timed out' }), 60000);
                    globalThis.__autonionFlowPickerCancel = () => finish({ error: 'Selection replaced' });
                    document.addEventListener('mousemove', move, true);
                    document.addEventListener('click', click, true);
                    document.addEventListener('keydown', key, true);
                });
            }
            const element = unique(target.selector);
            if (operation === 'swipeGeometry') {
                if (target.url !== location.href || !isVisible(element)) throw new Error('Swipe target changed or is hidden.');
                element.scrollIntoView({block:'nearest', inline:'nearest', behavior:'instant'});
                const rect = element.getBoundingClientRect();
                const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
                const right = Math.min(innerWidth, rect.right), bottom = Math.min(innerHeight, rect.bottom);
                const distance = options.distancePx;
                const dx = options.direction === 'left' ? -distance : options.direction === 'right' ? distance : 0;
                const dy = options.direction === 'up' ? -distance : options.direction === 'down' ? distance : 0;
                const wheel = options.mode === 'wheel';
                const x0 = (left + right - (wheel ? 0 : dx)) / 2;
                const y0 = (top + bottom - (wheel ? 0 : dy)) / 2;
                for (const ratio of wheel ? [0] : [0, .5, 1]) {
                    const x = x0 + ratio*dx, y = y0 + ratio*dy;
                    if (x < left || x >= right || y < top || y >= bottom)
                        throw new Error('Swipe exceeds the visible element. Reduce the distance or pick its parent.');
                    if (!element.contains(document.elementFromPoint(x, y))) throw new Error('Swipe target is covered.');
                }
                // A drag starting over an existing text selection enters native
                // drag-and-drop instead of extending a new text selection.
                if (options.mode === 'drag') {
                    const selection = getSelection();
                    if (selection?.rangeCount && !selection.isCollapsed) {
                        const range = selection.getRangeAt(0);
                        if (range.intersectsNode(element) && [...range.getClientRects()].some(r =>
                            r.left <= x0 && x0 <= r.right && r.top <= y0 && y0 <= r.bottom)) {
                            selection.removeAllRanges();
                        }
                    }
                }
                return {x0, y0, dx, dy};
            }
            if (operation === 'extract') {
                const groupSize = Number(options.groupSize ?? 1);
                if (!Number.isInteger(groupSize) || groupSize < 1 || groupSize > 100) throw new Error('Items per record must be between 1 and 100.');
                const keyOf = value => value.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
                const names = options.fieldNames ? options.fieldNames.split(',').map(keyOf) : [];
                if (names.some(n => !n) || new Set(names).size !== names.length) throw new Error('Field names must be nonempty and unique.');
                if (names.some(n => /^column_\d+$/.test(n))) throw new Error('column_N names are reserved; use names such as first_name, last_name, email.');
                const headers = new Map(), columnByCell = new Map();
                let rows, mode = 'repeated children';
                if (options.rowSelector) {
                    rows = [...element.querySelectorAll(options.rowSelector)];
                    mode = 'CSS rows';
                } else if (element.matches('table,tbody,thead,[role=table],[role=grid]')) {
                    rows = [...element.querySelectorAll('tr,[role=row]')].filter(r => r.closest('table,[role=table],[role=grid]') === (element.closest('table,[role=table],[role=grid]') || element));
                    // Calculate logical positions before removing hidden cells or
                    // rows. DOM cellIndex counts physical siblings, ignoring spans.
                    const occupiedUntil = new Map();
                    const dataRows = [];
                    let group;
                    const positive = (value, fallback) => {
                        if (value == null) return fallback;
                        const n = Number(value);
                        if (!Number.isSafeInteger(n) || n < 1) throw new Error('Invalid table column or span.');
                        return n;
                    };
                    rows.forEach((row, index) => {
                        const section = row.closest('thead,tbody,tfoot,[role=rowgroup]');
                        if (section !== group) {
                            occupiedUntil.clear();
                            group = section;
                        }
                        const cells = [...row.children].filter(c =>
                            c.matches('th,td,[role=columnheader],[role=rowheader],[role=cell],[role=gridcell]'));
                        const heading = cells.length && cells.every(c => c.matches('th,[role=columnheader]'));
                        let column = positive(row.getAttribute('aria-colindex'), 1);
                        for (const cell of cells) {
                            while (occupiedUntil.get(column) > index) column++;
                            const start = positive(cell.getAttribute('aria-colindex'), column);
                            const width = positive(cell.getAttribute('aria-colspan'), cell.colSpan || 1);
                            const height = positive(cell.getAttribute('aria-rowspan'), cell.rowSpan === 0 ? rows.length : cell.rowSpan || 1);
                            if (start < column || width > 1000 || !Number.isSafeInteger(start + width)) {
                                throw new Error('Ambiguous table columns. Check cell positions and spans.');
                            }
                            for (let i = start; i < start + width; i++) {
                                if (occupiedUntil.get(i) > index) throw new Error('Overlapping table cells.');
                                occupiedUntil.set(i, index + height);
                            }
                            // A merged cell has no single unambiguous field alias.
                            if (width === 1) {
                                columnByCell.set(cell, start);
                                if (heading) headers.set(start, keyOf(textOf(cell)));
                            }
                            column = start + width;
                        }
                        if (cells.some(c => c.matches('td,[role=cell],[role=gridcell]'))) dataRows.push(row);
                    });
                    rows = dataRows;
                    mode = 'table rows';
                } else {
                    const record = 'li,[role=listitem],article,[role=row]';
                    const candidates = parent => [...parent.children].filter(el => isVisible(el) &&
                        !el.matches('script,style,button,svg,h1,h2,h3,h4,h5,h6,header,footer'));
                    rows = candidates(element);
                    // Cross single-child layout shells, but never split a semantic row
                    // or discard an inline value alongside a wrapped child.
                    while (rows.length === 1 && !rows[0].matches(record)) {
                        const wrapper = rows[0];
                        if ([...wrapper.childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.data.trim())) break;
                        const inner = candidates(wrapper);
                        if (!inner.length) break;
                        rows = inner;
                    }
                    // A majority vote silently drops atypical records. Require an
                    // explicit row selection when generic siblings disagree.
                    const signatures = new Set(rows.map(child => child.matches(record) ? 'record' :
                        [child.tagName, ...candidates(child).map(c => c.tagName)].join('|')));
                    if (signatures.size > 1) {
                        throw new Error('Several repeated groups found. Set a row CSS selector and preview again.');
                    }
                }
                const tableCells = ':scope > td,:scope > th,:scope > [role=cell],:scope > [role=gridcell],:scope > [role=rowheader]';
                // Remove rows made entirely of hidden cells before counting, grouping
                // or numbering records. Visible empty cells are legitimate values.
                rows = rows.filter(row => {
                    if (!isVisible(row)) return false;
                    const cells = [...row.querySelectorAll(options.columnSelector || tableCells)];
                    return cells.length === 0 || cells.some(isVisible);
                });
                if (!rows.length) throw new Error('No data rows found. Pick the containing table/list or set a row CSS selector.');
                if (rows.length > 1000) throw new Error('More than 1000 rows found. Narrow the container or row selector.');
                if (rows.length % groupSize) throw new Error('The number of items is not divisible by items per record; check the row selector.');
                if (options.direction === 'horizontal') rows.sort((a,b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left || a.getBoundingClientRect().top - b.getBoundingClientRect().top);
                if (options.direction === 'vertical') rows.sort((a,b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top || a.getBoundingClientRect().left - b.getBoundingClientRect().left);
                const records = [];
                for (let offset = 0; offset < rows.length; offset += groupSize) {
                    const members = rows.slice(offset, offset + groupSize);
                    const aliases = [];
                    const columns = members.flatMap(row => {
                        let cells = options.columnSelector ? [...row.querySelectorAll(options.columnSelector)] :
                            [...row.querySelectorAll(tableCells)];
                        // Mixed inline text is a single value, not just its nested span.
                        const inlineText = [...row.childNodes].some(n => n.nodeType === Node.TEXT_NODE && n.data.trim());
                        if (!cells.length && !options.columnSelector && !inlineText) cells = [...row.children].filter(el => isVisible(el) && !el.matches('button,[role=button],svg,h1,h2,h3,h4,h5,h6,script,style'));
                        if (options.columnSelector && !cells.length) throw new Error(`Column selector matched no cells in record ${records.length + 1}.`);
                        if (!cells.length) {
                            aliases.push(headers.get(1));
                            return [textOf(row)];
                        }
                        const values = [];
                        cells.forEach(cell => {
                            if (!isVisible(cell)) return;
                            // column_N counts visible fields. Header aliases instead
                            // follow the original table position, including hidden cells.
                            const position = cell.closest('td,th,[role=cell],[role=gridcell],[role=rowheader]');
                            aliases.push(headers.get(columnByCell.get(position)));
                            values.push(textOf(cell));
                        });
                        return values;
                    });
                    if (names.length && names.length !== columns.length) throw new Error(`Record ${records.length + 1} has ${columns.length} columns but ${names.length} field names. Adjust column selector or items per record.`);
                    const fields = Object.create(null);
                    columns.forEach((value, index) => {
                        fields[`column_${index + 1}`] = value;
                        const alias = names[index] || aliases[index];
                        if (alias && !/^column_\d+$/.test(alias) && !Object.hasOwn(fields, alias)) fields[alias] = value;
                    });
                    records.push({ name: columns.join(' | '), value: columns.join(' | '), fields,
                        selector: selectorFor(members[0]), columns,
                        ...(options.clickEachItem ? { members: members.map(identifyRow) } : {}) });
                }
                return { children: records, count: records.length, mode,
                    note: 'Snapshot of currently loaded DOM rows. Virtualized or paginated rows must be loaded before extraction.' };
            }
            const disabled = () => element.matches(':disabled') || element.closest('[aria-disabled="true" i],[inert]');
            if (operation === 'fill') {
                const checkWritable = () => {
                    if (element.matches('input') &&
                        !['text','search','tel','url','email','password','number','date','time','datetime-local','month','week'].includes(element.type)) {
                        throw new Error('Selected input does not accept text.');
                    }
                    if (!element.matches('input,textarea') && !element.isContentEditable) {
                        throw new Error('Selected destination is not an editable text field.');
                    }
                    const readOnly = element.closest('[aria-readonly]')?.getAttribute('aria-readonly');
                    if (!element.isConnected || !isVisible(element) || disabled() || element.readOnly ||
                        readOnly?.trim().toLowerCase() === 'true') {
                        throw new Error('Destination field is hidden, disabled, or read-only.');
                    }
                };
                checkWritable();
                if (options.postAction && options.postAction !== 'none') throw new Error('Browser DOM Type Text does not send post-action keys. Use an explicit Click node for the next action.');
                const append = options.replace === false;
                const text = String(options.text ?? '');
                element.scrollIntoView({ block: 'center', behavior: 'instant' });
                element.focus();
                // Focus handlers may synchronously lock or replace the editor.
                checkWritable();
                const native = element.matches('input,textarea');
                const previous = native ? element.value : element.textContent;
                const value = append ? previous + text : text;
                if (native) {
                    // Chrome sanitizes e.g. invalid numbers to the empty string.
                    // Test the value on a detached control before touching the page.
                    const probe = element.cloneNode(false);
                    probe.value = value;
                    if (probe.value !== value || (element.maxLength >= 0 && value.length > element.maxLength) ||
                        !probe.validity.valid) {
                        throw new Error('The requested value is invalid for this field.');
                    }
                    const prototype = element.matches('textarea') ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, value);
                } else if (append) {
                    element.append(document.createTextNode(text));
                } else {
                    element.textContent = value;
                }
                element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                element.dispatchEvent(new Event('change', { bubbles: true }));
                await new Promise(r => setTimeout(r, 120));
                if (!element.isConnected || (native ? element.value : element.textContent) !== value) throw new Error('The destination did not retain the requested value.');
                return { status: 'verified' };
            }
            if (['click', 'clickRecord', 'double_click', 'right_click'].includes(operation)) {
                const checkTarget = () => {
                    if (!element.isConnected || !isVisible(element) || disabled()) {
                        throw new Error('Selected element is hidden or disabled.');
                    }
                    if (unique(target.selector) !== element) throw new Error('The selected element changed.');
                    if (operation === 'clickRecord') {
                        const members = options.members;
                        if (!Array.isArray(members) || !members.length || members[0].selector !== target.selector) {
                            throw new Error('Missing record identity. Preview the iterator again.');
                        }
                        const container = unique(options.container);
                        for (const member of members) {
                            const row = unique(member.selector);
                            const expected = identities.get(row);
                            if (!container.contains(row) || !isVisible(row) || !expected ||
                                expected.id !== member.id || expected.text !== textOf(row)) {
                                throw new Error('Iterator record changed. Refresh the source before clicking.');
                            }
                        }
                    }
                };
                checkTarget();
                element.scrollIntoView({ block: 'center', behavior: 'instant' });
                checkTarget();
                if (operation === 'right_click') {
                    element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
                } else {
                    element.click();
                    if (operation === 'double_click') {
                        await new Promise(resolve => setTimeout(resolve, 50));
                        checkTarget();
                        element.click();
                        await Promise.resolve();
                        checkTarget();
                        element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }));
                    }
                }
                return { status: 'dispatched' };
            }
            if (operation === 'scroll') {
                const direction = options.direction || 'down';
                if (!['up', 'down', 'left', 'right'].includes(direction)) throw new Error('Invalid scroll direction.');
                if (!isVisible(element)) throw new Error('Selected scroll element is hidden.');
                let requestedPx;
                if (options.distancePx != null) {
                    requestedPx = Number(options.distancePx);
                    if (!Number.isFinite(requestedPx) || requestedPx < 1 || requestedPx > 100000) {
                        throw new Error('Scroll distance must be between 1 and 100000 CSS pixels.');
                    }
                } else {
                    // Keep the distance of existing wheel-count flows until the user edits them.
                    const amount = Number(options.amount);
                    if (!Number.isInteger(amount) || amount < 1 || amount > 20) throw new Error('Scroll amount must be 1–20 wheel clicks.');
                    requestedPx = amount * 120;
                }
                const horizontal = direction === 'left' || direction === 'right';
                const canScroll = el => {
                    const overflow = getComputedStyle(el)[horizontal ? 'overflowX' : 'overflowY'];
                    return /(auto|scroll|overlay)/.test(overflow) && (horizontal ? el.scrollWidth > el.clientWidth : el.scrollHeight > el.clientHeight);
                };
                let scroller = element;
                while (scroller && !canScroll(scroller)) scroller = scroller.parentElement;
                scroller ||= document.scrollingElement;
                if (!scroller) throw new Error('The selected document has no scrolling element.');
                // Keep this container even when it reaches an edge; scrolling an outer
                // page would turn a blocked nested-panel step into a false success.
                const position = () => horizontal ? scroller.scrollLeft : scroller.scrollTop;
                const range = horizontal ? scroller.scrollWidth - scroller.clientWidth : scroller.scrollHeight - scroller.clientHeight;
                const style = getComputedStyle(scroller);
                const flex = style.display.includes('flex');
                const reversed = horizontal
                    ? (style.direction === 'rtl') !== (flex && style.flexDirection === 'row-reverse')
                    : flex && style.flexDirection === 'column-reverse';
                const minimum = reversed ? -range : 0;
                const maximum = reversed ? 0 : range;
                const before = position();
                const sign = direction === 'up' || direction === 'left' ? -1 : 1;
                const delta = requestedPx * sign;
                const available = Math.max(0, sign > 0 ? maximum - before : before - minimum);
                const container = selectorFor(scroller);
                const result = (status, after, reason) => ({
                    status, verified: status === 'verified', requestedPx,
                    before, after, moved: after - before, backend: 'browser_dom',
                    positionUnit: 'css_px', direction, container,
                    ...(reason ? { reason } : {}),
                });
                if (available < 0.5) return result('boundary', before, 'Selected scroll area is already at its boundary.');
                scroller.scrollBy({ left: horizontal ? delta : 0, top: horizontal ? 0 : delta, behavior: 'instant' });
                // Read the settled position, including scroll-snap adjustments and page
                // scroll handlers. Explicit instant behavior overrides CSS smooth scrolling.
                let after = position(), stable = 0, settled = false;
                for (let attempt = 0; attempt < 20; attempt++) {
                    await new Promise(r => setTimeout(r, 30));
                    if (!scroller.isConnected) return result('no_movement', before, 'Selected scroll area was removed before movement could be verified.');
                    const current = position();
                    stable = Math.abs(current - after) < 0.01 ? stable + 1 : 0;
                    after = current;
                    if (attempt >= 3 && stable >= 3) { settled = true; break; }
                }
                const moved = after - before;
                if (moved * sign < -0.5) return result('wrong_direction', after, 'The selected area moved opposite to the requested direction.');
                if (Math.abs(moved) < 0.5) return result('no_movement', after, 'The selected area did not move; the page may have blocked or reset scrolling.');
                if (available + 0.5 < requestedPx) return result('partial', after, 'The selected area reached its boundary before the requested distance.');
                if (!settled) return result('partial', after, 'The selected area did not settle before movement verification timed out.');
                const tolerance = Math.min(Math.max(2, requestedPx * 0.03), requestedPx * 0.1);
                if (Math.abs(moved - delta) > tolerance) {
                    return result('partial', after, 'The page moved a different distance, for example because of scroll snapping or a scroll handler.');
                }
                return result('verified', after);
            }
            throw new Error(`Unsupported Flow Builder operation: ${operation}`);
        } catch (error) { return { error: error.message || String(error) }; }
    }
    root.FlowBrowser = { create, domOperation };
    if (typeof module !== 'undefined') module.exports = root.FlowBrowser;
})(globalThis);
