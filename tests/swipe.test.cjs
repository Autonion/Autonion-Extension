const {test} = require('node:test');
const assert = require('node:assert/strict');
const {create} = require('../utils/flow-browser.js');

function fixture() {
    const replies = [], events = [];
    const target = {tabId: 17, url:'https://fixture.test/', frameId:0, selector:'main'};
    const parameters = {id:'gesture', mode:'touch', direction:'left', distancePx:100, durationMs:100};
    const chrome = {
        tabs:{query:async()=>[{id:17,url:target.url}], onUpdated:{addListener(){},removeListener(){}}},
        scripting:{executeScript:async()=>[{result:{x0:150,y0:100,dx:-100,dy:0}}]},
        debugger:{
            attach:async({tabId})=>events.push(['attach',tabId]),
            sendCommand:async(_,method,args)=>events.push([args.type,args]),
            detach:async()=>events.push(['detach'])
        }
    };
    const bridge = create({chrome,send:m=>replies.push(m)});
    const run = (operation='swipe')=>bridge.handle({target,operation,parameters,requestId:operation});
    return {chrome, parameters, target, run, events, replies, bridge};
}

test('touch targets the requested tab and releases at the end', async()=>{
    const f=fixture();
    await f.run();
    assert.deepEqual(f.events[0],['attach',17]);
    assert.equal(f.events[1][0],'touchStart');
    assert.equal(f.events.at(-3)[1].touchPoints[0].x,50);
    assert.equal(f.events.at(-2)[0],'touchEnd');
    assert.equal(f.events.at(-1)[0],'detach');
    assert.equal(f.replies[0].data.id,'gesture');
});

test('stop during lookup prevents all input',async()=>{
    const f=fixture();
    await Promise.all([f.run(),f.run('cancelSwipe')]);
    assert.deepEqual(f.events,[]);
    assert.match(f.replies.find(r=>r.requestId==='swipe').error,/stopped/);
});

test('disconnect cancels touch before detach', async()=>{
    const f=fixture();
    const send=f.chrome.debugger.sendCommand;
    f.chrome.debugger.sendCommand=async(...args)=>{
        await send(...args);
        if(args[2].type==='touchStart') f.bridge.cancelAll();
    };
    await f.run();
    assert.deepEqual(f.events.map(e=>e[0]),['attach','touchStart','touchCancel','detach']);
});

test('release mouse when movement fails, without a second attempt',async()=>{
    const f=fixture();
    f.parameters.mode='drag';
    const send=f.chrome.debugger.sendCommand;
    f.chrome.debugger.sendCommand=async(...args)=>{
        if(args[2].type==='mouseMoved' && args[2].buttons) throw Error('interrupted');
        await send(...args);
    };
    await f.run();
    assert.deepEqual(f.events.map(e=>e[0]),['attach','mouseMoved','mousePressed','mouseReleased','detach']);
    assert.match(f.replies[0].error,/interrupted/);
});

test('refuse unsupported frames and invalid settings before attaching',async()=>{
    const f=fixture();
    f.target.frameId=12;
    await f.run();
    f.target.frameId=0;
    f.parameters.distancePx=-2;
    await f.run();
    assert.deepEqual(f.events,[]);
    assert.ok(f.replies.every(r=>r.error));
});

test('a failed move cancels the gesture before detaching', async () => {
    const f = fixture();
    const send = f.chrome.debugger.sendCommand;
    f.chrome.debugger.sendCommand = async (...args) => {
        await send(...args);
        if (args[2].type === 'touchMove') throw Error('interrupted');
    };
    await f.run();
    assert.deepEqual(f.events.map(e => e[0]), ['attach','touchStart','touchMove','touchCancel','detach']);
    assert.match(f.replies[0].error, /interrupted/);
});
