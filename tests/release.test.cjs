const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// The release script passes an extracted archive. Normal test runs use the checkout.
const root = process.env.AUTONION_PACKAGE_ROOT || path.join(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const manifest = JSON.parse(read('manifest.json'));

test('the shipped worker registers Flow Builder and answers an Agent request', async () => {
    const sent = [];
    let socket;
    class Socket {
        static OPEN = 1;
        readyState = Socket.OPEN;
        constructor() { socket = this; }
        send(value) { sent.push(JSON.parse(value)); }
    }
    const event = {addListener() {}};
    const tab = {id: 7, windowId: 5, title: 'Fixture', url: 'https://example.test/'};
    const storage = {flowBrowserId: 'test-browser'};
    const chrome = {
        storage: {local: {
            get: async (name, callback) => { callback?.(storage); return storage; },
            set: async data => Object.assign(storage, data),
        }},
        runtime: {getManifest: () => manifest, sendMessage: async () => {}, onMessage: event},
        alarms: {onAlarm: event, create() {}},
        tabs: {onUpdated: event, onRemoved: event, onActivated: event, query: async () => [tab]},
    };
    const load = file => vm.runInContext(read(file), context, {filename: file});
    const context = vm.createContext({
        chrome, WebSocket: Socket, navigator: {userAgent: 'Chrome'},
        importScripts: (...files) => files.forEach(load),
        setInterval() {}, clearInterval() {},
    });
    load(manifest.background.service_worker);
    await new Promise(resolve => setImmediate(resolve));
    await socket.onopen();
    const hello = sent.find(m => m.type === 'extension_hello');
    assert.equal(hello.extensionVersion, manifest.version);
    assert.equal(hello.flowBrowserProtocolVersion, 1);
    assert.equal(hello.browserId, storage.flowBrowserId);
    const request = {
        type: 'flow_browser_request', operation: 'tabs', requestId: 'test-1',
        target: {browserId: hello.browserId}, parameters: {},
    };
    socket.onmessage({data: JSON.stringify(request)});
    await new Promise(resolve => setImmediate(resolve));
    const reply = sent.find(m => m.type === 'flow_browser_response');
    assert.equal(reply.requestId, request.requestId);
    assert.equal(reply.error, undefined);
    assert.deepEqual(reply.data.tabs, [{tabId: 7, windowId: 5, title: tab.title, url: tab.url}]);
});

test('extension contains its popup, icons and content scripts', () => {
    const files = [manifest.action.default_popup, 'popup.js', 'popup.css',
        ...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon),
        ...manifest.content_scripts.flatMap(entry => entry.js)];
    for (const file of files) assert.ok(fs.statSync(path.join(root, file)).size > 0, file);
});
