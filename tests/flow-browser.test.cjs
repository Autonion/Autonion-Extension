const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { create, domOperation } = require('../utils/flow-browser.js');
const { chromium } = require('playwright');

let browser;
before(async () => { browser = await chromium.launch({ channel: process.env.AUTONION_BROWSER_CHANNEL || 'msedge', headless: true }); });
after(async () => { await browser?.close(); });
async function fixture(html) {
    const page = await browser.newPage();
    await page.setContent(html);
    await page.addScriptTag({ content: `globalThis.runFlowDOM = ${domOperation.toString()}` });
    return page;
}
const run = (page, operation, selector, options = {}, extraTarget = {}) =>
    page.evaluate(({ operation, selector, options, extraTarget }) => runFlowDOM(operation, { selector, ...extraTarget }, options),
        { operation, selector, options, extraTarget });

test('table extraction maps headers and excludes headers, hidden rows and copy buttons', async () => {
    const page = await fixture(`<table id="people"><thead><tr><th>First name</th><th>Last name</th><th>Email</th></tr></thead><tbody>
      <tr><td>Arthur<button>Copy</button></td><td>Coleman</td><td>arthur@example.test</td></tr>
      <tr hidden><td>Hidden</td><td>Person</td><td>hidden@example.test</td></tr>
      <tr><td>Oliver</td><td>Bennett</td><td>oliver@example.test</td></tr></tbody></table>`);
    const data = await run(page, 'extract', '#people');
    assert.equal(data.count, 2);
    assert.equal(data.children[0].fields.first_name, 'Arthur');
    assert.equal(data.children[1].fields.email, 'oliver@example.test');
    assert.equal(data.children[0].fields.column_2, 'Coleman');
    await page.close();
});

test('hidden and selectively extracted cells keep original column aliases', async () => {
    const page = await fixture(`<table id="people">
      <tr><th hidden>ID</th><th>Name</th><th>Status</th><th>Email</th></tr>
      <tr><td hidden>7</td><td>Ada</td><td style="display:none">active</td><td>a@example.test</td></tr>
      <tr><td hidden>8</td><td>Sam</td><td>new</td><td>s@example.test</td></tr></table>`);
    const data = await run(page, 'extract', '#people');
    const [ada, sam] = data.children.map(c => c.fields);
    assert.deepEqual(ada, {column_1:'Ada', name:'Ada', column_2:'a@example.test', email:'a@example.test'});
    assert.equal(sam.status, 'new');
    assert.equal(sam.email, 's@example.test');
    const onlyEmail = await run(page, 'extract', '#people', {columnSelector:'td:last-child'});
    assert.equal(onlyEmail.children[0].fields.email, 'a@example.test');
    const named = await run(page, 'extract', '#people', {columnSelector:'td:last-child',fieldNames:'address'});
    assert.equal(named.children[0].fields.address, 'a@example.test');
    await page.close();
});

test('fill can append without changing the default replacement behavior', async () => {
    const page = await fixture('<input id="field" value="first">');
    await run(page,'fill','#field',{text:' second',replace:false});
    assert.equal(await page.locator('#field').inputValue(), 'first second');
    await run(page,'fill','#field',{text:'reset'});
    assert.equal(await page.locator('#field').inputValue(), 'reset');
    await page.close();
});

test('card records and flat first/last/email lists can be mapped without clipboard clicks', async () => {
    const page = await fixture(`<main id="cards"><h1>People</h1>
      <article class="person"><h2>1</h2><div>Arthur<button>Copy</button></div><div>Coleman</div><div>a@example.test</div></article>
      <article class="person"><h2>2</h2><div>Oliver</div><div>Bennett</div><div>o@example.test</div></article></main>
      <section id="flat"><h2>1</h2><div class="value">Arthur</div><div class="value">Coleman</div><div class="value">a@example.test</div>
      <h2>2</h2><div class="value">Oliver</div><div class="value">Bennett</div><div class="value">o@example.test</div></section>`);
    const options = { fieldNames: 'first_name,last_name,email' };
    const cards = await run(page, 'extract', '#cards', options);
    const flat = await run(page, 'extract', '#flat', { ...options, groupSize: 3 });
    assert.equal(cards.count, 2);
    assert.deepEqual(cards.children.map(c => c.fields), flat.children.map(c => c.fields));
    const mismatch = await run(page, 'extract', '#flat', { ...options, groupSize: 4 });
    assert.match(mismatch.error, /not divisible/);
    const badFields = await run(page, 'extract', '#cards', { fieldNames: 'first,last' });
    assert.match(badFields.error, /3 columns but 2/);
    await page.close();
});

test('table row headers remain data and cell input values exclude hidden helper text', async () => {
    const page = await fixture('<table id="rows"><tr><th>Arthur</th><td><input value="Coleman"><span style="display:none">hidden</span></td></tr><tr><th>Oliver</th><td>Bennett</td></tr></table>');
    const data = await run(page, 'extract', '#rows', { fieldNames: 'first_name,last_name' });
    assert.equal(data.count, 2);
    assert.equal(data.children[0].fields.first_name, 'Arthur');
    assert.equal(data.children[0].fields.last_name, 'Coleman');
    await page.close();
});

test('split pages iterate source rows into destination inputs with input/change events', async () => {
    const source = await fixture('<table id="source"><tr><td>Arthur</td><td>Coleman</td><td>a@example.test</td></tr><tr><td>Oliver</td><td>Bennett</td><td>o@example.test</td></tr></table>');
    const destination = await fixture('<input id="first"><input id="last"><input id="email"><script>window.changes=[];document.addEventListener("change", e=>changes.push(e.target.id));</script>');
    const records = await run(source, 'extract', '#source', { fieldNames: 'first_name,last_name,email' });
    for (const record of records.children) {
        for (const [id, field] of [['first', 'first_name'], ['last', 'last_name'], ['email', 'email']]) {
            const result = await run(destination, 'fill', `#${id}`, { text: record.fields[field] });
            assert.equal(result.status, 'verified');
            assert.equal(await destination.locator(`#${id}`).inputValue(), record.fields[field]);
        }
    }
    assert.equal(await destination.evaluate(() => changes.length), 6);
    assert.equal(await source.locator('td').first().textContent(), 'Arthur');
    await source.close(); await destination.close();
});

test('legacy wheel-count scroll retains its distance and reports boundaries', async () => {
    const page = await fixture('<div id="panel" style="width:100px;height:100px;overflow:auto"><div id="inside" style="width:1000px;height:1000px">content</div></div>');
    const down = await run(page, 'scroll', '#inside', { direction: 'down', amount: 3 });
    assert.equal(down.moved, 360);
    assert.equal(down.requestedPx, 360);
    assert.equal(down.status, 'verified');
    assert.equal(await page.evaluate(() => window.scrollY), 0);
    const right = await run(page, 'scroll', '#panel', { direction: 'right', amount: 2 });
    assert.equal(right.moved, 240);
    const partial = await run(page, 'scroll', '#panel', { direction: 'down', amount: 20 });
    assert.equal(partial.status, 'partial');
    assert.equal(partial.verified, false);
    assert.equal((await run(page, 'scroll', '#panel', { direction: 'down', amount: 1 })).status, 'boundary');
    assert.match((await run(page, 'scroll', '#panel', { direction: 'down', amount: 0 })).error, /1–20/);
    await page.close();
});

test('pixel distances exceed 300px and stay inside the selected nested panel in all directions', async () => {
    const page = await fixture('<div id="panel" style="width:250px;height:250px;overflow:auto;scroll-behavior:smooth"><div id="inside" style="width:5000px;height:5000px">content</div></div><div style="height:5000px"></div>');
    for (const [direction, distancePx, expected] of [['down', 450, 450], ['down', 900, 900], ['up', 750, -750], ['right', 900, 900], ['left', 450, -450]]) {
        const result = await run(page, 'scroll', '#inside', { direction, distancePx });
        assert.equal(result.status, 'verified');
        assert.equal(result.verified, true);
        assert.equal(result.backend, 'browser_dom');
        assert.equal(result.positionUnit, 'css_px');
        assert.equal(result.requestedPx, distancePx);
        assert.equal(result.moved, expected);
        assert.equal(result.after - result.before, expected);
        assert.equal(result.container, '#panel');
    }
    assert.equal(await page.evaluate(() => window.scrollY), 0);
    await page.close();
});

test('partial distance and nested boundaries do not scroll the outer page or report success', async () => {
    const page = await fixture('<div id="panel" style="width:200px;height:200px;overflow:auto"><div id="inside" style="height:800px">content</div></div><div style="height:5000px"></div>');
    const first = await run(page, 'scroll', '#inside', { direction: 'down', distancePx: 450 });
    assert.equal(first.status, 'verified');
    const partial = await run(page, 'scroll', '#inside', { direction: 'down', distancePx: 900 });
    assert.equal(partial.status, 'partial');
    assert.equal(partial.verified, false);
    assert.equal(partial.moved, 150);
    assert.equal(partial.requestedPx, 900);
    const boundary = await run(page, 'scroll', '#inside', { direction: 'down', distancePx: 450 });
    assert.equal(boundary.status, 'boundary');
    assert.equal(boundary.verified, false);
    assert.equal(boundary.moved, 0);
    assert.equal(await page.evaluate(() => window.scrollY), 0);
    await page.close();
});

test('right-to-left containers use negative scroll positions without mistaking the start for a boundary', async () => {
    const page = await fixture('<div id="panel" style="direction:rtl;width:200px;height:200px;overflow:auto"><div style="width:2000px;height:100px">content</div></div>');
    const left = await run(page, 'scroll', '#panel', { direction: 'left', distancePx: 900 });
    assert.equal(left.status, 'verified');
    assert.equal(left.moved, -900);
    const right = await run(page, 'scroll', '#panel', { direction: 'right', distancePx: 450 });
    assert.equal(right.status, 'verified');
    assert.equal(right.moved, 450);
    await page.close();
});

test('scroll snap and page handlers cannot turn a short or rejected scroll into verified completion', async () => {
    const page = await fixture('<div id="panel" style="width:200px;height:200px;overflow:auto;scroll-snap-type:y mandatory"><div style="height:400px;scroll-snap-align:start">1</div><div style="height:400px;scroll-snap-align:start">2</div><div style="height:400px;scroll-snap-align:start">3</div><div style="height:400px;scroll-snap-align:start">4</div></div>');
    const snapped = await run(page, 'scroll', '#panel', { direction: 'down', distancePx: 750 });
    assert.equal(snapped.status, 'partial');
    assert.equal(snapped.verified, false);
    assert.equal(snapped.moved, 800);
    await page.evaluate(() => {
        const panel = document.querySelector('#panel');
        panel.style.scrollSnapType = 'none';
        panel.scrollTop = 0;
        panel.addEventListener('scroll', () => { panel.scrollTop = 0; });
    });
    const blocked = await run(page, 'scroll', '#panel', { direction: 'down', distancePx: 450 });
    assert.equal(blocked.status, 'no_movement');
    assert.equal(blocked.verified, false);
    await page.close();
});

test('pixel distance validation and hidden targets fail before moving anything', async () => {
    const page = await fixture('<div id="panel" style="width:200px;height:200px;overflow:auto"><div style="height:3000px">content</div></div><div id="hidden" hidden>hidden</div>');
    for (const distancePx of [0, -20, 100001, 'invalid', Infinity]) {
        assert.match((await run(page, 'scroll', '#panel', { direction: 'down', distancePx })).error, /CSS pixels/);
    }
    assert.match((await run(page, 'scroll', '#hidden', { direction: 'down', distancePx: 450 })).error, /hidden/);
    assert.equal(await page.locator('#panel').evaluate(el => el.scrollTop), 0);
    await page.close();
});

test('small distance tolerance does not approve a doubled movement', async () => {
    const page = await fixture('<div id="panel" style="width:200px;height:200px;overflow:auto"><div style="height:3000px">content</div></div>');
    await page.evaluate(() => {
        const panel = document.querySelector('#panel');
        panel.addEventListener('scroll', () => { panel.scrollTop = 2; }, { once: true });
    });
    const result = await run(page, 'scroll', '#panel', { direction: 'down', distancePx: 1 });
    assert.equal(result.moved, 2);
    assert.equal(result.status, 'partial');
    assert.equal(result.verified, false);
    await page.close();
});

test('opposite movement and a removed scroll container cannot be marked verified', async () => {
    const page = await fixture('<div id="panel" style="width:200px;height:200px;overflow:auto"><div style="height:3000px">content</div></div>');
    await run(page, 'scroll', '#panel', { direction: 'down', distancePx: 450 });
    await page.evaluate(() => {
        const panel = document.querySelector('#panel');
        panel.addEventListener('scroll', () => { panel.scrollTop = 100; }, { once: true });
    });
    const opposite = await run(page, 'scroll', '#panel', { direction: 'down', distancePx: 450 });
    assert.equal(opposite.status, 'wrong_direction');
    assert.equal(opposite.verified, false);
    assert.equal(opposite.moved, -350);
    await page.evaluate(() => {
        const panel = document.querySelector('#panel');
        panel.addEventListener('scroll', () => panel.remove(), { once: true });
    });
    const removed = await run(page, 'scroll', '#panel', { direction: 'down', distancePx: 450 });
    assert.equal(removed.status, 'no_movement');
    assert.equal(removed.verified, false);
    assert.match(removed.reason, /removed/);
    await page.close();
});

test('stale frames, ambiguous selectors, read-only fields and rejected framework updates fail clearly', async () => {
    const page = await fixture('<input readonly id="read"><input class="same"><input class="same"><input id="reject" oninput="this.value=\'reverted\'">');
    assert.match((await run(page, 'fill', '#read', { text: 'x' })).error, /read-only/);
    assert.match((await run(page, 'fill', '.same', { text: 'x' })).error, /matched 2/);
    assert.match((await run(page, 'fill', '#reject', { text: 'x' })).error, /did not retain/);
    assert.match((await run(page, 'extract', 'body', {}, { frameUrl: 'https://old.test' })).error, /navigated/);
    await page.close();
});

test('picker selects a containing element without activating the page control and cancels cleanly', async () => {
    const page = await fixture('<div id="container" style="margin:80px;padding:30px"><button id="copy" onclick="window.clicked=true">Copy</button></div>');
    const pending = run(page, 'pick', '');
    await page.waitForFunction(() => !!globalThis.__autonionFlowPickerCancel);
    await page.locator('#copy').hover();
    await page.keyboard.press('ArrowUp');
    await page.mouse.down(); await page.mouse.up();
    const selected = await pending;
    assert.equal(selected.selector, '#container');
    assert.equal(await page.evaluate(() => !!window.clicked), false);
    const cancelled = run(page, 'pick', '');
    await page.waitForFunction(() => !!globalThis.__autonionFlowPickerCancel);
    await page.keyboard.press('Escape');
    assert.match((await cancelled).error, /cancelled/);
    assert.equal(await page.evaluate(() => !!globalThis.__autonionFlowPickerCancel), false);
    await page.close();
});

test('bridge routes by exact tab/frame and rejects duplicate URL fallback', async () => {
    let tabs = [{ id: 1, windowId: 10, url: 'https://source.test', title: 'Source' }, { id: 2, windowId: 20, url: 'https://dest.test' }];
    const sent = [], injections = [];
    const bridge = create({ chrome: {
        tabs: { query: async () => tabs },
        scripting: { executeScript: async payload => { injections.push(payload); return [{ result: { status: 'verified' } }]; } },
    }, send: msg => sent.push(msg) });
    await bridge.handle({ requestId: 'a', operation: 'fill', target: { tabId: 2, url: 'https://dest.test', frameId: 8 } });
    assert.deepEqual(injections[0].target, { tabId: 2, frameIds: [8] });
    tabs = [{ id: 3, url: 'https://dest.test' }, { id: 4, url: 'https://dest.test' }];
    await bridge.handle({ requestId: 'b', operation: 'fill', target: { tabId: 2, url: 'https://dest.test' } });
    assert.match(sent[1].error, /ambiguous/);
    assert.equal(injections.length, 1);
});

test('one semantic record remains a row and striping never drops records', async () => {
    const page = await fixture('<ul id="a"><li><span>Ada</span><span>Lovelace</span></li></ul>' +
        '<ul id="b"><li class="odd">A</li><li class="even">B</li><li class="odd">C</li></ul>');
    const single = await run(page, 'extract', '#a');
    assert.deepEqual(single.children.map(c => c.columns), [['Ada','Lovelace']]);
    assert.deepEqual((await run(page, 'extract', '#b')).children.map(c => c.name), ['A','B','C']);
    await page.close();
});

test('fieldset and ARIA disabled descendants refuse clicks and writes', async () => {
    const page = await fixture('<fieldset disabled><button>B</button><input value="locked"></fieldset>' +
        '<div aria-disabled="true"><a href="#">link</a></div>');
    for (const op of ['click','double_click','right_click']) {
        for (const target of ['button','a']) assert.match((await run(page, op, target)).error, /disabled/);
    }
    assert.match((await run(page,'fill','input',{text:'changed'})).error, /disabled/);
    assert.equal(await page.inputValue('input'), 'locked');
    await page.close();
});

test('row-reverse scroll coordinates account for text direction', async () => {
    const page = await fixture('<style>div{display:flex;flex-direction:row-reverse;width:120px;overflow:auto}span{flex:none;width:600px}</style>' +
        '<div id="a"><span>A</span></div><div dir="rtl" id="b"><span>B</span></div>');
    for (const [selector,direction,sign] of [['#a','left',-1],['#b','right',1]]) {
        const r = await run(page, 'scroll', selector, {direction, distancePx:50});
        assert.equal(r.status, 'verified');
        assert.ok(Math.abs(r.moved - sign * 50) < 1);
    }
    await page.close();
});

test('read-only editors, including inherited and focus-time locks, reject writes without edit events', async () => {
    const page = await fixture(`
        <div id="locked" contenteditable="true" aria-readonly="true"><span>original</span></div>
        <div role="grid" aria-readonly="TRUE"><div role="gridcell" id="child" contenteditable>child</div>
          <input id="override" aria-readonly="false" value="allowed"></div>
        <input id="input" aria-readonly="true" value="old">
        <textarea id="later" onfocus="this.setAttribute('aria-readonly','true')">before</textarea>
        <input id="native" readonly aria-readonly="false" value="native">`);
    await page.evaluate(() => {
        window.edits = [];
        for (const event of ['input','change']) document.addEventListener(event, e => edits.push([event,e.target.id]));
    });
    for (const selector of ['#locked','#child','#input','#later','#native']) {
        const before = await page.locator(selector).evaluate(el => el.value ?? el.innerHTML);
        for (const replace of [true,false]) {
            assert.match((await run(page, 'fill', selector, {text:'unwanted',replace})).error, /read-only/);
            assert.equal(await page.locator(selector).evaluate(el => el.value ?? el.innerHTML),before);
        }
    }
    assert.deepEqual(await page.evaluate(() => edits), []);
    assert.equal((await run(page,'fill','#override',{text:'ok'})).status,'verified');
    assert.equal(await page.inputValue('#override'),'ok');
    await page.close();
});

test('mixed generic siblings require a row selector instead of discarding a minority', async () => {
    const page = await fixture('<div id="rows"><div>A</div><div>B</div><div>C<span>extra</span></div></div>');
    const auto = await run(page, 'extract', '#rows');
    assert.match(auto.error,/row CSS selector/);
    assert.equal(auto.children,undefined);
    const selected = await run(page,'extract','#rows',{rowSelector:':scope > div'});
    assert.equal(selected.count,3);
    assert.deepEqual(selected.children.map(r=>r.name),['A','B','Cextra']);
    await page.close();
});

test('layout wrappers keep a single nested semantic record intact', async () => {
    const page = await fixture(`<div id="a"><ul><li><span>Solo</span><span>Item</span></li></ul></div>
        <div id="b"><section><div role="list"><div role="listitem"><span>Solo</span><span>Item</span></div></div></section></div>
        <main id="c"><section><article><span>Solo</span><span>Item</span></article></section></main>
        <div id="d"><section><ul><li>A</li><li>B</li></ul></section></div>`);
    for (const id of ['#a','#b','#c']) {
        const result = await run(page,'extract',id,{fieldNames:'first,second'});
        assert.deepEqual(result.children.map(r => r.columns),[['Solo','Item']]);
        assert.equal(result.children[0].fields.second,'Item');
    }
    assert.deepEqual((await run(page,'extract','#d')).children.map(c=>c.name),['A','B']);
    await page.close();
});

test('hidden-only records are excluded before grouping while visible blank fields survive', async () => {
    const page = await fixture(`<table id="items"><tr><td hidden>ignored</td></tr><tr><td>A</td></tr>
        <tr><td style="visibility:hidden">ignored</td></tr><tr><td>B</td></tr></table>
        <table id="empty"><tr><td hidden>hidden</td></tr></table>
        <table id="blank"><tr><td></td><td>valid</td></tr></table>
        <div role="grid" id="grid"><div role="row"><span role="gridcell" hidden>bad</span></div>
          <div role="row"><span role="gridcell">valid</span></div></div>`);
    for (const opts of [{},{rowSelector:'tr'},{rowSelector:'tr',columnSelector:'td'}]) {
        const data=await run(page,'extract','#items',{...opts,groupSize:2});
        assert.deepEqual(data.children.map(c=>c.columns),[['A','B']]);
    }
    assert.match((await run(page,'extract','#empty')).error,/No data rows/);
    assert.deepEqual((await run(page,'extract','#blank')).children[0].columns,['','valid']);
    assert.deepEqual((await run(page,'extract','#grid')).children.map(c=>c.name),['valid']);
    await page.close();
});

test('fill refuses non-text inputs and checks value sanitization before mutation', async t => {
    const page = await fixture(`<input type="checkbox" checked value="original"><input type="radio" value="choice">
      <input type="submit" value="Save"><input type="button" value="Action"><input type="number" min="4" step="2" value="42">
      <input type="date" value="2025-02-28"><input maxlength="3" value="abc"><input id="switch" value="hold" onfocus="this.type='checkbox'">
      <script>window.edits = 0; oninput = onchange = () => edits++</script>`);
    t.after(() => page.close());
    for (const type of ['checkbox','radio','button','submit','number','date']) {
        assert.ok((await run(page,'fill', 'input[type=' + type + ']', {text:'abc!'})).error);
    }
    for (const [selector,text] of [['[maxlength]','longer'],['#switch','X'],['input[type=number]','3'],['input[type=number]','11']]) {
        assert.ok((await run(page,'fill',selector,{text})).error);
    }
    assert.deepEqual(await page.evaluate(() => [edits, ...[...document.querySelectorAll('input')].map(i=>i.value)]),
        [0,'original','choice','Save','Action','42','2025-02-28','abc','hold']);
    assert.equal((await run(page,'fill','input[type=number]',{text:'88'})).status,'verified');
});

test('append reads the value after focus and preserves rich editor children and listeners', async t => {
    const page = await fixture(`<input value="old" onfocus="this.value='updated'">
      <div id="rich" contenteditable><b>First</b><br><a href="#anchor">Second</a></div>`);
    t.after(() => page.close());
    await page.evaluate(() => { window.originalLink = document.querySelector('a'); });
    for (const selector of ['input','#rich']) {
        assert.equal((await run(page,'fill',selector,{text:'<X>',replace:false})).status,'verified');
    }
    assert.equal(await page.locator('input').inputValue(),'updated<X>');
    assert.equal(await page.locator('#rich').innerHTML(),'<b>First</b><br><a href="#anchor">Second</a>&lt;X&gt;');
    assert.ok(await page.evaluate(() => document.querySelector('a') === originalLink));
});

test('table field aliases follow spans, hidden rows and sparse grid coordinates', async t => {
    const page = await fixture(`<table id="prices"><tr><th>Name</th><th>City</th><th>Price</th></tr>
      <tr><td colspan="2">Book London</td><td>10</td></tr>
      <tr hidden><td rowspan="2">Bag</td><td>NY</td><td>15</td></tr>
      <tr><td>Paris</td><td><span>25</span></td></tr></table>
      <div role="grid"><div role="row"><span role="columnheader" aria-colindex="2">Name</span><span role="columnheader" aria-colindex="4">Price</span></div>
      <div role="row"><span role="gridcell" aria-colindex="2">Book</span><span role="gridcell" aria-colindex="4">99</span></div></div>`);
    t.after(() => page.close());
    const table = await run(page,'extract','#prices');
    assert.deepEqual(table.children.map(r=>r.fields), [
        {column_1:'Book London', column_2:'10', price:'10'},
        {column_1:'Paris', city:'Paris', column_2:'25', price:'25'}
    ]);
    const grid = await run(page,'extract','[role=grid]');
    assert.deepEqual(grid.children[0].fields,{column_1:'Book', name:'Book', column_2:'99', price:'99'});
    await page.locator('[role=gridcell]').last().evaluate(el => el.setAttribute('aria-colindex','2'));
    assert.match((await run(page,'extract','[role=grid]')).error,/Ambiguous/);
});

test('guarded record clicks reject shifted, replaced, recycled and detached rows', async t => {
    const page = await fixture(`<ol id="items"><li>A</li><li>B</li><li>C</li></ol>
      <ol id="fixed"><li id="first">First</li><li id="last">Last</li></ol>
      <script>window.hits=[];document.onclick=e=>hits.push(e.target.textContent)</script>`);
    t.after(() => page.close());
    const extract = async container => (await run(page,'extract',container,{clickEachItem:true})).children;
    const click = (container,row) => run(page,'clickRecord',row.selector,{container,members:row.members});
    const rows = await extract('#items');
    assert.equal((await click('#items',rows[0])).status,'dispatched');
    await page.locator('#items li').first().evaluate(el=>el.remove());
    assert.match((await click('#items',rows[1])).error,/record changed/);
    const fixed = await extract('#fixed');
    await page.locator('#first').evaluate(el=>el.remove());
    assert.equal((await click('#fixed',fixed[1])).status,'dispatched');
    await page.locator('#last').evaluate(el=>el.replaceWith(el.cloneNode(true)));
    assert.match((await click('#fixed',fixed[1])).error,/record changed/);
    const fresh = await extract('#fixed');
    await page.locator('#last').evaluate(el=>el.textContent='Recycled');
    assert.match((await click('#fixed',fresh[0])).error,/record changed/);
    assert.ok((await run(page,'clickRecord','#last')).error);
    assert.deepEqual(await page.evaluate(()=>hits),['A','Last']);
});

test('grouped records verify every member before clicking the first', async t => {
    const page = await fixture('<ul><li>First</li><li>Last</li></ul>');
    t.after(() => page.close());
    const {children:[row]}=await run(page,'extract','ul',{groupSize:2,clickEachItem:true});
    await page.locator('li').last().evaluate(el=>el.textContent='New');
    assert.match((await run(page,'clickRecord',row.selector,{container:'ul',members:row.members})).error,/record changed/);
});

test('checkbox and radio state and intentional line breaks survive extraction', async t => {
    const page = await fixture(`<table><tr><th>Address</th><th>Active</th><th>Chosen</th></tr>
      <tr><td>First<br>Last</td><td><input type=checkbox checked></td><td><input type=radio></td></tr>
      <tr><td><div>New</div><div>York</div></td><td><input type=checkbox></td><td><input type=radio checked></td></tr></table>
      <ul><li><input type=checkbox checked><input type=checkbox></li></ul>`);
    t.after(() => page.close());
    const {children}=await run(page,'extract','table');
    assert.deepEqual(children.map(({fields:f})=>[f.address,f.active,f.chosen]),
        [['First Last','true','false'],['New York','false','true']]);
    assert.deepEqual((await run(page,'extract','ul')).children[0].columns,['true','false']);
});

test('a double click stops if the target is replaced or disabled between events', async t => {
    const page = await fixture(`<button id="ok">ok</button><button id="disable" onclick="this.disabled=true">disable</button>
      <button id="swap" onclick="this.replaceWith(this.cloneNode(true))">swap</button>
      <button id="end" onclick="if (++count===2) this.hidden=true">hide</button>
      <script>window.count=0;window.hits=[];document.onclick=e=>hits.push(e.target.id);document.ondblclick=e=>hits.push('double-'+e.target.id)</script>`);
    t.after(() => page.close());
    for (const id of ['disable','swap','end']) assert.ok((await run(page,'double_click','#'+id)).error);
    assert.equal((await run(page,'double_click','#ok')).status,'dispatched');
    assert.deepEqual(await page.evaluate(()=>hits),['disable','swap','end','end','ok','ok','double-ok']);
});

test('record identity survives separate extension requests and rejects a later page change', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.setContent('<ol id="list"><li>A</li><li>B</li><li>C</li></ol><script>window.clicks=[];document.onclick=e=>clicks.push(e.target.textContent)</script>');
    const replies = [];
    const url = page.url();
    const bridge = create({
        chrome: {
            tabs: {query:async()=>[{id:1,url}]},
            scripting: {executeScript:async ({target,func,args})=>{
                assert.deepEqual(target,{tabId:1,frameIds:[0]});
                // Serialize the function afresh on each invocation, as Chrome does.
                const result=await page.evaluate('(' + func.toString() + ')(...' + JSON.stringify(args) + ')');
                return [{result}];
            }},
        },
        send: message => replies.push(JSON.parse(JSON.stringify(message))),
    });
    const request=async (operation,selector,parameters)=>{
        const requestId=String(replies.length);
        await bridge.handle({operation,requestId,target:{tabId:1,url,frameId:0,selector},parameters});
        const reply=replies.at(-1);
        assert.equal(reply.requestId,requestId);
        assert.equal(reply.type,'flow_browser_response');
        return reply;
    };
    const response=await request('extract','#list',{clickEachItem:true,groupSize:1});
    assert.equal(response.error,undefined);
    const [first,second]=response.data.children;
    const click=row=>request('clickRecord',row.selector,{container:'#list',members:row.members});
    assert.equal((await click(first)).data.status,'dispatched');
    await page.locator('li').first().evaluate(el=>el.remove());
    assert.match((await click(second)).error,/record changed/);
    assert.deepEqual(await page.evaluate(()=>clicks),['A']);
});
