const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// Exercise the real bridge handlers without opening a browser or contacting AI.
const background = fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8').replace(/\r\n/g, '\n');
function handler(name) {
    const match = new RegExp(`^(?:async )?function ${name}\\(`, 'm').exec(background);
    assert.ok(match, `Missing handler ${name}`);
    return background.slice(match.index, background.indexOf('\n}\n', match.index) + 2);
}
function fixture() {
    const messages = [], removed = [], prompts = [], closed = new Set();
    const context = vm.createContext({
        pendingAgentChats: new Map(), agentExecutor: {isClosed: id => closed.has(id)},
        sendToDesktop: message => messages.push(message),
        sleep: async () => {}, waitForTabLoad: async () => {},
        chrome: {storage: {local: {get: async () => ({aiPlatform: 'chatgpt'})}},
            tabs: {create: async options => ({id: 11, ...options}),
                remove: async id => removed.push(id),
                sendMessage: async (id, message) => prompts.push({id, message})}},
        AutonionSchema: {extractJSON() { throw new Error('Reasoning must not become an executable plan'); }},
    });
    for (const name of ['handleAgentChat', 'cancelAgentChats', 'handleChatbotResponse']) {
        vm.runInContext(handler(name), context);
    }
    return {context, messages, removed, prompts, closed};
}

test('browser chatbot supplies reasoning to the desktop without executing a plan', async () => {
    const f = fixture();
    let created;
    f.context.chrome.tabs.create = async options => { created = options; return {id: 11}; };
    await f.context.handleAgentChat({run_id: 'run', request_id: 'agent-chat-one', prompt: '{}'});
    assert.equal(created.active, false);
    assert.equal(f.prompts[0].message.transactionId, 'agent-chat-one');
    await f.context.handleChatbotResponse('{"done":true}', 'agent-chat-one');
    assert.equal(f.messages[0].type, 'agent_chat_result');
    assert.equal(f.messages[0].content, '{"done":true}');
    assert.deepEqual(f.removed, [11]);
});

test('cancellation during helper tab creation cannot inject a later prompt', async () => {
    const f = fixture();
    let release, signal;
    const creating = new Promise(resolve => { signal = resolve; });
    f.context.chrome.tabs.create = () => { signal(); return new Promise(resolve => { release = resolve; }); };
    const work = f.context.handleAgentChat({run_id: 'run', request_id: 'agent-chat-one', prompt: '{}'});
    await creating;
    f.context.cancelAgentChats('run');
    release({id: 11});
    await work;
    assert.equal(f.prompts.length, 0);
    assert.deepEqual(f.removed, [11]);
});

test('late or closed-run chatbot responses are discarded', async () => {
    const f = fixture();
    await f.context.handleChatbotResponse('{"steps":[]}', 'agent-chat-late');
    f.context.pendingAgentChats.set('agent-chat-one', {runId: 'run', tabId: 11});
    f.closed.add('run');
    await f.context.handleChatbotResponse('{"done":true}', 'agent-chat-one');
    assert.equal(f.messages.length, 0);
    assert.deepEqual(f.removed, [11]);
});
