'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { analyze, canonicalizeArgs } = require('../tracebudget.js');

const rootDir = path.join(__dirname, '..');
const samplesDir = path.join(rootDir, 'samples');
const expected = JSON.parse(fs.readFileSync(path.join(samplesDir, 'expected.json'), 'utf8'));

const readA = (tokens, extra) => JSON.stringify(Object.assign({
  kind: 'read', tenant: 'T1', session: 'S1', op: 'lookup',
  args: { id: 'A', version: 2 }, revision: 'r1', digest: 'd1',
  success: true, cacheable: true, inputTokens: tokens
}, extra || {}));

/* --- Every bundled sample must match samples/expected.json exactly. --- */

for (const [name, want] of Object.entries(expected)) {
  test(`sample "${name}" expects ${want} avoidable input tokens`, () => {
    const text = fs.readFileSync(path.join(samplesDir, name + '.jsonl'), 'utf8');
    const report = analyze(text);
    assert.equal(report.totals.avoidableTokens, want, `avoidableTokens for ${name}`);
    assert.ok(report.totals.avoidableTokens <= report.totals.observedReadTokens,
      'estimate can never exceed observed read tokens');
    assert.equal(
      report.totals.avoidableTokens,
      report.rows.reduce((sum, r) => sum + r.avoidableTokens, 0),
      'row-level and total estimates must agree'
    );
  });
}

/* --- The acceptance case from the README, spelled out. --- */

test('acceptance case: only the second read qualifies (90 of 290 read tokens)', () => {
  const text = fs.readFileSync(path.join(samplesDir, 'baseline.jsonl'), 'utf8');
  const report = analyze(text);
  const t = report.totals;

  assert.equal(t.observedReadTokens, 290);
  assert.equal(t.avoidableTokens, 90);
  assert.equal(t.avoidableCalls, 1);
  assert.equal(t.readCalls, 3);
  assert.equal(t.writeCalls, 1);
  assert.equal(t.unsafeRepeats, 0);
  assert.equal(t.malformedLines, 0);

  const avoidable = report.rows.filter(r => r.decision === 'read-avoidable');
  assert.equal(avoidable.length, 1);
  assert.equal(avoidable[0].line, 2, 'only the second read (90 tokens) is avoidable');
  assert.equal(avoidable[0].avoidableTokens, 90);
  assert.equal(report.rows[3].decision, 'read-anchor',
    'the read after the write must start a new cache entry');
});

test('changing tenant, digest or revision reduces the estimate to zero', () => {
  for (const name of ['changed-tenant', 'changed-digest', 'changed-revision']) {
    const text = fs.readFileSync(path.join(samplesDir, name + '.jsonl'), 'utf8');
    assert.equal(analyze(text).totals.avoidableTokens, 0, name);
  }
});

/* --- Rule details. --- */

test('a write for another tenant does not clear this tenant cache', () => {
  const report = analyze(fs.readFileSync(path.join(samplesDir, 'unrelated-write.jsonl'), 'utf8'));
  assert.equal(report.totals.avoidableTokens, 90);
});

test('argument key order does not change the cache key', () => {
  assert.equal(
    canonicalizeArgs({ id: 'A', version: 2, nested: { b: 1, a: [2, { z: 1, y: 2 }] } }),
    canonicalizeArgs({ nested: { a: [2, { y: 2, z: 1 }], b: 1 }, version: 2, id: 'A' })
  );
  assert.notEqual(canonicalizeArgs({ id: 'A' }), canonicalizeArgs({ id: 'B' }));
});

test('a failed write also clears the tenant cache', () => {
  const text = [
    readA(120),
    JSON.stringify({ kind: 'write', tenant: 'T1', session: 'S1', op: 'edit', args: { id: 'A' }, success: false, inputTokens: 5 }),
    readA(90)
  ].join('\n');
  const report = analyze(text);
  assert.equal(report.totals.avoidableTokens, 0);
  const write = report.rows.find(r => r.decision === 'write');
  assert.ok(write.explanation.includes('Failed write'), 'explanation states the write failed');
});

test('the tool never suggests suppressing writes', () => {
  for (const name of ['baseline', 'after-write', 'writes-only', 'unrelated-write']) {
    const text = fs.readFileSync(path.join(samplesDir, name + '.jsonl'), 'utf8');
    for (const row of analyze(text).rows) {
      if (row.decision === 'write') {
        assert.ok(
          row.explanation.includes('never suggests skipping or suppressing a write'),
          `write explanation on line ${row.line} of ${name} must rule out suppression`
        );
      }
    }
  }
});

test('empty and blank-line traces analyze to zero', () => {
  for (const text of ['', '\n\n  \n', '   ']) {
    const report = analyze(text);
    assert.equal(report.rows.length, 0);
    assert.equal(report.totals.avoidableTokens, 0);
    assert.equal(report.totals.malformedLines, 0);
  }
});

test('blank lines between events are ignored, not malformed', () => {
  const text = fs.readFileSync(path.join(samplesDir, 'baseline.jsonl'), 'utf8');
  const report = analyze(text.split('\n').join('\n\n'));
  assert.equal(report.totals.avoidableTokens, 90);
  assert.equal(report.totals.malformedLines, 0);
  assert.equal(report.rows.length, 4);
});

/* --- Malformed events: fail closed. --- */

test('a malformed line discards all cache state (it could have been a write)', () => {
  const text = [
    readA(120),
    '{"kind":"read", "tenant": "T1", "session"', // truncated JSON
    readA(80)
  ].join('\n');
  const report = analyze(text);
  assert.equal(report.totals.malformedLines, 1);
  assert.equal(report.totals.avoidableTokens, 0, 'fail closed: the malformed line could have been a write');
  assert.equal(report.rows[2].decision, 'read-anchor');
  assert.ok(report.rows[1].explanation.includes('Malformed event'));
});

test('schema-invalid events are malformed and excluded from observed totals', () => {
  const badEvents = [
    '{"kind":"read","tenant":"T1","session":"S1","op":"lookup","args":["not","an","object"],"revision":"r1","digest":"d1","success":true,"cacheable":true,"inputTokens":10}',
    '{"kind":"delete","tenant":"T1","session":"S1","op":"lookup","args":{},"success":true,"inputTokens":10}',
    '{"kind":"read","tenant":"T1","session":"S1","op":"lookup","args":{},"revision":"r1","digest":"d1","success":"yes","cacheable":true,"inputTokens":10}',
    '{"kind":"read","tenant":"T1","session":"S1","op":"lookup","args":{},"revision":"r1","digest":"d1","success":true,"cacheable":true,"inputTokens":"120"}',
    '"just a string"',
    '42'
  ];
  for (const bad of badEvents) {
    const report = analyze(readA(120) + '\n' + bad + '\n' + readA(90));
    assert.equal(report.totals.malformedLines, 1, `expected malformed: ${bad}`);
    assert.equal(report.totals.avoidableTokens, 0, `fail closed after: ${bad}`);
    assert.equal(report.totals.observedReadTokens, 210, 'malformed tokens excluded: ' + bad);
  }
});

/* --- The page must render untrusted trace strings as text, never as HTML. --- */

const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
const engineJs = fs.readFileSync(path.join(rootDir, 'tracebudget.js'), 'utf8');

test('index.html and tracebudget.js contain no HTML injection sinks', () => {
  for (const banned of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write']) {
    assert.ok(!indexHtml.includes(banned), `index.html must not use ${banned}`);
    assert.ok(!engineJs.includes(banned), `tracebudget.js must not use ${banned}`);
  }
});

test('index.html makes no network requests and pulls in no external resources', () => {
  for (const banned of ['https:', 'http:', 'fetch(', 'XMLHttpRequest', 'WebSocket', '<link', '<iframe', '@import']) {
    assert.ok(!indexHtml.includes(banned), `index.html must not reference ${banned}`);
  }
});

test('the page renders untrusted strings via textContent only (functional DOM test)', () => {
  const match = /<script id="app-ui">([\s\S]*?)<\/script>/.exec(indexHtml);
  assert.ok(match, 'index.html must contain the app-ui script');

  const recordedTexts = [];
  let innerHTMLUsed = false;

  function makeNode(tag) {
    const node = {
      tagName: tag,
      children: [],
      _text: '',
      _cls: '',
      set className(v) { this._cls = String(v); },
      get className() { return this._cls; },
      set textContent(v) { recordedTexts.push(String(v)); this._text = String(v); this.children = []; },
      get textContent() { return this._text; },
      set innerHTML(v) { innerHTMLUsed = true; throw new Error('innerHTML was used with: ' + v); },
      get firstChild() { return this.children[0] || null; },
      setAttribute() {},
      appendChild(c) { this.children.push(c); return c; },
      removeChild(c) { this.children = this.children.filter(x => x !== c); return c; },
      addEventListener() {}
    };
    return node;
  }

  const context = {
    window: {},
    document: { createElement: makeNode },
    console
  };
  vm.createContext(context);
  vm.runInContext(match[1], context);
  assert.equal(typeof context.window.TraceUI.renderReport, 'function', 'UI must expose renderReport');

  const payload = '<img src=x onerror="throw new Error(\'pwned\')"><script>window.__pwned = 1<\/script>&amp;';
  const malicious = [
    readA(120, { tenant: payload }),                       // anchor, untrusted tenant
    readA(90, { tenant: payload, digest: payload }),       // same key, changed digest -> unsafe repeat
    readA(80, { tenant: payload, digest: payload }),       // same key, matching digest -> avoidable
    JSON.stringify({ kind: 'write', tenant: payload, session: 'S1', op: 'edit', args: { id: 'A' }, success: true, inputTokens: 20 })
  ].join('\n');
  const report = analyze(malicious);
  assert.equal(report.totals.unsafeRepeats, 1); // the payload digest differs — proves payload flowed through
  assert.ok(report.rows.some(r => r.explanation.includes(payload)));

  const container = makeNode('main');
  context.window.TraceUI.renderReport(report, container);

  assert.equal(innerHTMLUsed, false, 'no HTML string path may be used');
  assert.ok(recordedTexts.some(t => t.includes(payload)),
    'the untrusted payload must be present as plain text (rendered inert), not dropped or parsed as HTML');
  assert.ok(recordedTexts.some(t => t.includes('Estimated avoidable input tokens')));
});

/* --- Layout and bundled sample picker. --- */

test('index.html embeds every sample from samples/ inline (works from file://)', () => {
  const match = /<script type="application\/json" id="bundled-samples">([\s\S]*?)<\/script>/.exec(indexHtml);
  assert.ok(match, 'index.html must contain inline bundled sample data');
  const embedded = JSON.parse(match[1]);
  const files = fs.readdirSync(samplesDir)
    .filter(f => f.endsWith('.jsonl'))
    .map(f => f.slice(0, -'.jsonl'.length))
    .sort();
  assert.deepEqual(Object.keys(embedded).sort(), files,
    'inline samples must match the bundled samples directory');
  for (const name of files) {
    assert.equal(embedded[name], fs.readFileSync(path.join(samplesDir, name + '.jsonl'), 'utf8'),
      `inline sample "${name}" must match samples/${name}.jsonl`);
  }
  for (const name of ['baseline', 'after-write', 'changed-digest']) {
    assert.ok(Object.prototype.hasOwnProperty.call(embedded, name), `must embed ${name}`);
  }
});

test('per-call explanation renders on a full-width second row under the compact columns', () => {
  const match = /<script id="app-ui">([\s\S]*?)<\/script>/.exec(indexHtml);
  assert.ok(match);
  function makeNode(tag) {
    const node = {
      tagName: tag,
      children: [],
      _text: '',
      _cls: '',
      attrs: {},
      set className(v) { this._cls = String(v); },
      get className() { return this._cls; },
      set textContent(v) { this._text = String(v); this.children = []; },
      get textContent() { return this._text; },
      set innerHTML(v) { throw new Error('innerHTML was used'); },
      get firstChild() { return this.children[0] || null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k]; },
      appendChild(c) { this.children.push(c); return c; },
      removeChild(c) { this.children = this.children.filter(x => x !== c); return c; },
      addEventListener() {}
    };
    return node;
  }
  const context = { window: {}, document: { createElement: makeNode }, console };
  vm.createContext(context);
  vm.runInContext(match[1], context);

  const report = analyze([
    readA(120),
    readA(90),
    JSON.stringify({ kind: 'write', tenant: 'T1', session: 'S1', op: 'edit', args: { id: 'A' }, success: true, inputTokens: 20 })
  ].join('\n'));
  const container = makeNode('main');
  context.window.TraceUI.renderReport(report, container);

  function findAll(node, tag, out) {
    out = out || [];
    if (node.tagName === tag) out.push(node);
    (node.children || []).forEach(c => findAll(c, tag, out));
    return out;
  }
  const tbody = findAll(container, 'tbody')[0];
  assert.ok(tbody, 'table body must exist');
  assert.equal(tbody.children.length, report.rows.length * 2,
    'each call row must be followed by an explanation row');

  report.rows.forEach((row, i) => {
    const callRow = tbody.children[i * 2];
    const whyRow = tbody.children[i * 2 + 1];
    assert.equal(callRow.className, 'call-row');
    assert.equal(callRow.children.length, 12, 'compact call row keeps all 12 columns');
    assert.ok(!callRow.children.some(c => c.className === 'why'),
      'explanation must not sit in a narrow table column');
    assert.equal(whyRow.className, 'why-row');
    assert.equal(whyRow.children.length, 1);
    const whyCell = whyRow.children[0];
    assert.equal(whyCell.className, 'why');
    assert.equal(whyCell.getAttribute('colspan'), '12', 'explanation spans the full table width');
    assert.equal(whyCell.textContent, row.explanation);
  });
});

test('layout CSS keeps the table compact and responsive without page-level horizontal scroll', () => {
  assert.ok(!/min-width:\s*980px/.test(indexHtml), 'table must not force a 980px minimum width');
  assert.ok(!/td\.why\s*\{[^}]*min-width/.test(indexHtml), 'explanation column must not have a min-width');
  assert.ok(/@media \(max-width: 720px\)[\s\S]*?\.hide-md\s*\{\s*display:\s*none/.test(indexHtml),
    'secondary columns must hide on medium/narrow viewports');
  assert.ok(/@media \(max-width: 480px\)[\s\S]*?\.hide-sm\s*\{\s*display:\s*none/.test(indexHtml),
    'remaining secondary columns must hide on very narrow viewports');
  assert.ok(/\.controls\s*\{[^}]*max-width:\s*1100px/.test(indexHtml),
    'controls must align with the card content width');
  assert.ok(/#dropzone\s*\{[^}]*max-width:\s*1100px/.test(indexHtml),
    'drop zone must align with the card content width');
});

test('sample picker lists embedded samples and switching loads each case', () => {
  const match = /<script id="app-ui">([\s\S]*?)<\/script>/.exec(indexHtml);
  const samplesMatch = /<script type="application\/json" id="bundled-samples">([\s\S]*?)<\/script>/.exec(indexHtml);
  assert.ok(match && samplesMatch);
  const embedded = JSON.parse(samplesMatch[1]);

  function makeNode(tag, id) {
    const node = {
      tagName: tag,
      id: id || '',
      children: [],
      _text: '',
      _cls: '',
      attrs: {},
      listeners: {},
      value: '',
      set className(v) { this._cls = String(v); },
      get className() { return this._cls; },
      set textContent(v) { this._text = String(v); this.children = []; },
      get textContent() { return this._text; },
      set innerHTML(v) { throw new Error('innerHTML was used'); },
      get firstChild() { return this.children[0] || null; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      appendChild(c) { this.children.push(c); return c; },
      removeChild(c) { this.children = this.children.filter(x => x !== c); return c; },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
      dispatch(type, ev) { (this.listeners[type] || []).forEach(fn => fn(ev || {})); },
      click() { this.dispatch('click', {}); }
    };
    return node;
  }

  const byId = {};
  for (const [id, tag] of [
    ['app', 'main'], ['file-name', 'span'], ['bundled-samples', 'script'],
    ['sample-select', 'select'], ['load-sample', 'button'], ['choose-file', 'button'],
    ['file-input', 'input'], ['dropzone', 'div']
  ]) {
    byId[id] = makeNode(tag, id);
  }
  byId['bundled-samples'].textContent = JSON.stringify(embedded);
  byId['sample-select'].value = '';

  const context = {
    window: { addEventListener() {} },
    document: {
      createElement: tag => makeNode(tag),
      getElementById: id => byId[id] || null
    },
    TraceBudget: require('../tracebudget.js'),
    console
  };
  vm.createContext(context);
  vm.runInContext(match[1], context);

  const select = byId['sample-select'];
  const optionValues = select.children.map(o => o.value);
  assert.deepEqual(optionValues.sort(), Object.keys(embedded).sort(),
    'picker must list every bundled sample');
  assert.ok(optionValues.includes('baseline'));
  assert.ok(optionValues.includes('after-write'));
  assert.ok(optionValues.includes('changed-digest'));
  assert.equal(select.value, 'baseline');
  assert.equal(byId['file-name'].textContent, 'bundled sample: baseline');

  function collectText(node, out) {
    out = out || [];
    if (node._text) out.push(node._text);
    (node.children || []).forEach(c => collectText(c, out));
    return out;
  }

  assert.ok(collectText(byId.app).includes('Avoidable repeat'),
    'baseline must show the avoidable repeat decision');

  select.value = 'changed-digest';
  select.dispatch('change', {});
  assert.equal(byId['file-name'].textContent, 'bundled sample: changed-digest');
  const changedTexts = collectText(byId.app);
  assert.ok(changedTexts.includes('Unsafe repeat'),
    'changed-digest must show an unsafe repeat');
  assert.ok(!changedTexts.includes('Avoidable repeat'),
    'changed-digest must not show any avoidable repeat');

  select.value = 'after-write';
  byId['load-sample'].click();
  assert.equal(byId['file-name'].textContent, 'bundled sample: after-write');
  const afterTexts = collectText(byId.app);
  assert.ok(afterTexts.includes('Write kept'), 'after-write must show the kept write');
  assert.ok(!afterTexts.includes('Avoidable repeat'),
    'after-write must not show any avoidable repeat');
});
