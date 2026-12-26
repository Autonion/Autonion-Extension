const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {create, capturePage, interact} = require('../utils/agent-execution.js');

function fixture(options = {}) {
    const messages = [], dispatches = [];
    let clickCount = 0, queries = 0;
    const element = {
        isConnected: true, disabled: !!options.disabled, textContent: 'New chat',
        getAttribute: () => null, scrollIntoView() {}, contains: () => false,
        getBoundingClientRect: () => ({width: 100, height: 30, left: 0, top: 0}),
        click() { clickCount++; },
    };
    const context = vm.createContext({
        window: {__autonionAgentSnapshot: {snapshotId: 's1', targets: new Map([['el_1', {element, text: 'New chat', href: null}]])}},
        document: {elementFromPoint: () => element},
        getComputedStyle: () => ({visibility: 'visible', display: 'block'}),
    });
    const chrome = {
        tabs: {
            query: async () => { queries++; return [{id: queries === 1 ? 7 : 9}]; },
            update: async (id) => ({id}), create: async () => ({id: 11}),
            get: async id => ({id, status: 'complete'}),
        },
        scripting: {executeScript: async ({target, func, args}) => {
            dispatches.push({tabId: target.tabId, kind: func === capturePage ? 'observe' : 'action'});
            if (func === capturePage) return [{result: {snapshotId: 's1', url: 'https://example.test', readyState: 'complete', elements: []}}];
            if (options.actionGate) await options.actionGate;
            const value = await vm.runInContext(`(${interact.toString()})`, context)(...args);
            return [{result: value}];
        }},
    };
    const executor = create({chrome, send: value => messages.push(value), sleep: async () => {}});
    const payload = {transaction_id: 'run', run_id: 'run', step_index: 0, tab_id: 7, snapshot_id: 's1',
        step: {action: 'click_element', params: {target_id: 'el_1'}}};
    return {executor, payload, messages, dispatches, element, context, clicks: () => clickCount};
}

test('unsupported actions return error without dispatch', async () => {
    const f = fixture();
    await f.executor.capture({run_id: 'run'});
    await f.executor.step({...f.payload, step: {action: 'unsupported', params: {}}});
    assert.equal(f.messages.at(-1).status, 'error');
    assert.equal(f.clicks(), 0);
});
test('cancelled runs cannot dispatch or be reopened by late capture', async () => {
    const f = fixture();
    await f.executor.capture({run_id: 'run'});
    f.executor.cancel('run');
    await f.executor.step(f.payload);
    assert.equal(f.messages.at(-1).status, 'cancelled');
    await f.executor.capture({run_id: 'run'});
    assert.equal(f.messages.at(-1).status, 'error');
    assert.equal(f.clicks(), 0);
});
test('disabled target is rejected before click', async () => {
    const f = fixture({disabled: true});
    await f.executor.capture({run_id: 'run'});
    await f.executor.step(f.payload);
    assert.equal(f.messages.at(-1).status, 'error');
    assert.match(f.messages.at(-1).message, /disabled/);
    assert.equal(f.clicks(), 0);
});
test('action and subsequent observation stay on the bound tab', async () => {
    const f = fixture();
    await f.executor.capture({run_id: 'run'});
    await f.executor.step(f.payload);
    await f.executor.capture({run_id: 'run', tab_id: 7});
    assert.deepEqual(f.dispatches.map(d => d.tabId), [7, 7, 7]);
    assert.equal(f.clicks(), 1);
    assert.equal(f.messages.find(m => m.type === 'step_result').status, 'executed');
});
test('changed document snapshot and detached targets reject stale actions', async () => {
    const f = fixture();
    await f.executor.capture({run_id: 'run'});
    f.context.window.__autonionAgentSnapshot.snapshotId = 'replacement';
    await f.executor.step(f.payload);
    assert.match(f.messages.at(-1).message, /Stale/);
    assert.equal(f.clicks(), 0);
});
test('late in-flight result is cancelled and never becomes success', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const f = fixture({actionGate: gate});
    await f.executor.capture({run_id: 'run'});
    const work = f.executor.step(f.payload);
    await Promise.resolve();
    f.executor.cancel('run');
    release();
    await work;
    assert.equal(f.messages.at(-1).status, 'cancelled');
});
test('a duplicate rejection cannot unlock another in-flight step', async () => {
    let release;
    const f = fixture({actionGate: new Promise(resolve => { release = resolve; })});
    await f.executor.capture({run_id: 'run'});
    const first = f.executor.step(f.payload);
    await Promise.resolve();
    await f.executor.step(f.payload);
    await f.executor.step({...f.payload, step_index: 1});
    assert.equal(f.dispatches.filter(d => d.kind === 'action').length, 1);
    release();
    await first;
    assert.equal(f.clicks(), 1);
});
