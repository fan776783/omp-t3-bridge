'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { createProxyPipeline } = require('../src/proxy');
const { collectLines } = require('./helpers');
const { parseForm } = require('../src/html_form');
const { validate } = require('../src/form_session');

const request = (id, method, fields = {}) => ({ type: 'extension_ui_request', id, method, ...fields });
const response = (id, fields) => ({ type: 'extension_ui_response', id, ...fields });
const allow = (id, fields = {}) => request(id, 'select', {
  title: 'Allow tool: bash\nCommand: echo hello', options: ['Approve', 'Deny'], approval: true, ...fields
});

function fixture(t) {
  const clientOut = new PassThrough(), clientIn = new PassThrough();
  const childOut = new PassThrough(), childIn = new PassThrough();
  const client = collectLines(clientOut), child = collectLines(childIn);
  const pipeline = createProxyPipeline({ clientOut, clientIn, childOut, childIn });
  pipeline.start();
  t.after(() => pipeline.stop());
  const emit = frame => childOut.write(JSON.stringify(frame) + '\n');
  const reply = (id, fields) => clientIn.write(JSON.stringify(response(id, fields)) + '\n');
  const current = () => client.getJson().at(-1);
  return {
    emit, reply, client, child, current, clientIn, childOut,
    form: (html, id = 'f') => emit(request(id, 'form', { html, timeout: 9000, title: 'Test form' })),
    cancel: targetId => emit(request('cancel', 'cancel', { targetId })),
    answer: value => reply(current().id, { value })
  };
}

test('extension dialogs preserve header, recommendation, descriptions, option labels and separate custom answers', t => {
  const f = fixture(t);
  f.emit(request('a', 'ask', { timeout: 30000, questions: [
    { id: 'storage', header: 'Project', question: 'Database?', recommended: 1,
      options: [{ label: 'Cloud' }, { label: 'SQLite', description: 'Local only', preview: '<b>plain</b>' }] },
    { id: 'features', question: 'Features?', options: [{ label: 'A' }, { label: 'B' }], multi: true },
    { id: 'language', question: 'Language?', options: [{ label: 'English' }] },
    { id: 'notes', question: 'Notes?', options: [] }
  ] }));
  assert.equal(f.current().timeout, 30000);
  assert.match(f.current().title, /Project\nDatabase\?[\s\S]*Local only\n<b>plain<\/b>[\s\S]*推荐选项　SQLite/);
  assert.equal(f.current().options[0], 'SQLite');
  f.answer('SQLite');
  assert.doesNotMatch(f.current().title, /SQLite/);
  f.answer('1,3');
  f.answer(' Additional ');
  f.answer('Deutsch');
  f.answer('OK');
  assert.deepEqual(f.child.getJson(), [response('a', { answers: [
    { id: 'storage', selectedOptions: ['SQLite'] },
    { id: 'features', selectedOptions: ['A'], customInput: 'Additional' },
    { id: 'language', selectedOptions: [], customInput: 'Deutsch' },
    { id: 'notes', selectedOptions: [], customInput: 'OK' }
  ] })]);
});

test('extension dialog cancellation discards earlier answers, keeps form order and ignores late replies', t => {
  const f = fixture(t);
  const q = { id: 'q', question: 'Choose', options: [{ label: 'A' }, { label: 'B' }] };
  f.emit(request('a', 'ask', { questions: [q, { ...q, id: 'b' }] }));
  f.form('<input name="test">', 'html');
  f.answer('A');
  const old = f.current().id;
  f.cancel('a');
  f.reply(old, { value: 'B' });
  f.answer('ok');
  assert.deepEqual(f.child.getJson(), [response('html', { data: { test: 'ok' } })]);
  f.emit(request('c', 'ask', { questions: [q] }));
  f.reply(f.current().id, { cancelled: true });
  assert.deepEqual(f.child.getJson().at(-1), response('c', { cancelled: true }));
});

test('malformed and confidential extension dialogs never fall back to plaintext or default answers', t => {
  const f = fixture(t);
  const q = { id: 'db', question: 'private', options: [{ label: 'private' }], recommended: 0 };
  for (const questions of [[], [q, null], [{ ...q, options: [false] }], [q, { ...q, masked: true }]]) {
    f.emit(request('a', 'ask', { questions }));
    assert.deepEqual(f.child.getJson().at(-1), response('a', { cancelled: true }));
  }
  assert.equal(f.child.getJson().length, 4);
  assert.doesNotMatch(JSON.stringify(f.client.getJson()), /private/);
});

test('recommended values stay identifiable by label and context stays local to each question', t => {
  const f = fixture(t);
  f.form('<fieldset aria-describedby="hint"><legend>Storage</legend><p id="hint">Use local data.</p>' +
    '<input type="radio" name="store" value="remote">Cloud<br>' +
    '<input type="radio" name="store" value="lite" checked>SQLite</fieldset>' +
    '<p>Choose a region.</p><label>Region<select name="region">' +
    '<option value="eu">EU</option><option selected value="us">US</option></select></label>' +
    '<span id="a">Your city</span><input aria-labelledby="a" name="city">');
  assert.deepEqual(f.current().options, ['SQLite', 'Cloud', '其他（自行输入）']);
  assert.match(f.current().title, /Storage\nUse local data\.\n默认选项　SQLite/);
  assert.doesNotMatch(f.current().title, /region/i);
  f.answer('SQLite');
  assert.match(f.current().title, /Choose a region\.\n默认选项　US/);
  assert.doesNotMatch(f.current().title, /local data/);
  f.answer('EU');
  assert.match(f.current().title, /Your city/);
  f.answer('York');
  assert.deepEqual(f.child.getJson().at(-1).data, { store: 'lite', region: 'eu', city: 'York' });
});

test('implicit first option is not a recommendation and optional checked groups can be cleared', t => {
  const f = fixture(t);
  f.form('<select name="fruit"><option>Apple</option><option>Pear</option></select>' +
    '<label><input name="scope" type="checkbox" value="a" checked>A</label>' +
    '<label><input name="scope" type="checkbox" value="b" checked>B</label>');
  assert.doesNotMatch(f.current().title, /默认选项/);
  f.answer('Pear');
  assert.match(f.current().title, /默认选项　A、B/);
  f.answer('0');
  assert.deepEqual(f.child.getJson().at(-1).data, { fruit: 'Pear' });
});

test('secret input never degrades to plaintext or echoes its supplied default', t => {
  const f = fixture(t);
  f.form('<input name="first"><input type="password" name="pin" value="example-only">');
  f.form('<input name="otp" autocomplete="one-time-code">', 'otp');
  f.emit(request('secret', 'input', { masked: true, title: 'example-only' }));
  assert.deepEqual(f.child.getJson(), ['f', 'otp', 'secret'].map(id => response(id, { cancelled: true })));
  assert.ok(f.client.getJson().every(item => item.method === 'notify'));
  assert.doesNotMatch(JSON.stringify(f.client.getJson()), /example-only/);
});

test('T3 inline write-in answers work only on fields that support Other', t => {
  const f = fixture(t);
  f.form('<label><input type="radio" name="q" value="sh">Shanghai</label>' +
    '<label><input type="radio" name="q" value="bj">Beijing</label><select name="r"><option>South</option></select>');
  f.answer('Ningbo');
  assert.deepEqual(f.current().options, ['South']);
  f.answer('Not a region');
  assert.match(f.current().title, /有效选项/);
  f.answer('South');
  assert.deepEqual(f.child.getJson().at(-1).data, { q: 'Ningbo', r: 'South' });
});

test('only binary tool approvals are converted, with exact text and original labels', t => {
  const f = fixture(t);
  const command = 'Command: echo first\r\n  echo next\n';
  f.emit(allow('a', { title: 'Allow tool: bash\r\n' + command, timeout: 123 }));
  const first = f.current();
  assert.match(first.id, /^ompt3-appr-/);
  assert.deepEqual(first, request(first.id, 'confirm', { title: 'Allow tool: bash', message: command, timeout: 123 }));
  f.emit(allow('b', { approval: undefined, options: ['Approve Once', 'Deny'] }));
  const second = f.current();
  assert.notEqual(second.id, first.id);
  assert.notEqual(second.message, first.message);
  f.reply(second.id, { confirmed: true });
  f.reply(first.id, { confirmed: false });
  f.reply(first.id, { confirmed: true });
  f.emit(allow('c'));
  f.reply(f.current().id, { confirmed: true });
  assert.deepEqual(f.child.getJson(), [
    response('b', { value: 'Approve Once' }), response('a', { value: 'Deny' }), response('c', { value: 'Approve' })
  ]);
});

test('cancelled or malformed replies can never approve', t => {
  const f = fixture(t);
  const replies = [
    { cancelled: true }, { confirmed: true, cancelled: true }, { confirmed: 'true' }, { value: 'Approve' },
    { confirmed: true, value: 'Deny' }, { confirmed: true, cancelled: 0 }, { confirmed: true, error: 'fail' }, {}
  ];
  for (const [i, answer] of replies.entries()) {
    f.emit(allow(String(i)));
    f.reply(f.current().id, answer);
  }
  assert.deepEqual(f.child.getJson(), replies.map((_, i) => response(String(i), { cancelled: true })));
});

test('grants, non-approval selects and Pi dialogs keep both wire lines unchanged', t => {
  const f = fixture(t);
  for (const [i, fields] of [
    { options: ['Approve', 'Approve bash for this session', 'Deny'] }, { approval: false },
    { title: 'Choose a tool' }, { options: ['Deny', 'Approve'] }, { method: 'input' },
    { method: 'confirm' }, { method: 'editor' }, { title: 'Allow tool: \nno name' }
  ].entries()) {
    const id = 'native' + i;
    const line = '  ' + JSON.stringify(allow(id, fields)) + ' ';
    f.childOut.write(line + '\n');
    assert.equal(f.client.lines.at(-1), line);
    const answer = ' ' + JSON.stringify(response(id, { cancelled: true }));
    f.clientIn.write(answer + '\n' + answer + '\n');
    assert.equal(f.child.lines.at(-1), answer);
    assert.equal(f.child.lines.length, i + 1);
  }
});

test('OMP cancel removes pending native dialogs, approvals and queued forms without replies', t => {
  const f = fixture(t);
  f.emit(request('native', 'input'));
  f.emit(allow('approval'));
  const approvalId = f.current().id;
  for (const name of ['active', 'queued', 'last']) f.form('<input name="' + name + '">', name);
  const first = f.current().id;
  assert.equal(f.client.lines.length, 3);
  for (const id of ['native', 'approval', 'queued', 'active']) f.cancel(id);
  f.reply(first, { value: 'stale' });
  f.reply(approvalId, { confirmed: true });
  f.reply('native', { value: 'stale' });
  f.reply('unknown', { value: 'stale' });
  assert.deepEqual(f.child.getJson(), []);
  assert.equal(f.client.lines.length, 4);
  assert.match(f.current().title, /last/);
  f.answer('ok');
  assert.deepEqual(f.child.getJson(), [response('last', { data: { last: 'ok' } })]);
});

test('one field at a time, forms FIFO, duplicate and late answers ignored even after abort', t => {
  const f = fixture(t);
  f.form('<input name="first"><textarea name="second">Hi</textarea>', 'a');
  f.form('<input name="third">', 'b');
  f.form('<input name="fourth">', 'c');
  const first = f.current();
  assert.match(first.id, /^ompt3-form-/);
  f.answer('你好');
  assert.notEqual(f.current().id, first.id);
  f.reply(first.id, { value: 'stale' });
  assert.equal(f.child.lines.length, 0);
  f.answer('');
  assert.match(f.current().title, /third/);
  f.reply(f.current().id, { cancelled: true });
  const last = f.current().id;
  assert.equal(new Set(f.client.getJson().map(q => q.id)).size, 4);
  assert.ok(f.client.getJson().every(q => q.timeout === 9000));
  f.clientIn.write('{"type":"abort"}\n');
  f.reply(last, { value: 'late' });
  assert.deepEqual(f.child.getJson(), [
    response('a', { data: { first: '你好', second: 'Hi' } }), response('b', { cancelled: true }), { type: 'abort' }
  ]);
});

test('parse5 reads only the first form, ignores inert controls and handles labels and defaults', () => {
  const fields = parseForm(
    '<input name="before"><form><script>throw new Error("inert")</script><style>input {}</style>' +
    '<label for="city">City &amp; district</label><input id="city" name="c" placeholder="Your city" value="北京">' +
    '<input name="c" value="duplicate"><input disabled name="x"><input name=""><input>' +
    '<input type="hidden" name="token"><input type="submit" name="go"><input name="file" type="file">' +
    '<fieldset disabled><input name="disabled"></fieldset><template><input name="inert"></template>' +
    '<button name="ignored">Send</button><input name="b" type="button"><div hidden><input name="h"></div>' +
    '<label>Notes<textarea name="notes">  α\nβ  </textarea></label>' +
    '<select name="region"><optgroup disabled><option>Off</option></optgroup><option disabled>Skip</option>' +
    '<option>  North  \n  America </option><option value="eu">Europe</option></select></form>' +
    '<form><input name="after"></form>');
  assert.deepEqual(fields.map(f => f.name), ['c', 'notes', 'region']);
  assert.equal(fields[0].label, 'City & district');
  assert.equal(fields[0].placeholder, 'Your city');
  assert.equal(fields[0].value, '北京');
  assert.equal(fields[1].label, 'Notes');
  assert.equal(fields[1].value, '  α\nβ  ');
  assert.deepEqual(fields[2].choices, [
    { label: 'North America', value: 'North America', checked: true },
    { label: 'Europe', value: 'eu', checked: false }
  ]);
});

test('single choice disambiguates labels and a one-option multiple select sends a string', t => {
  const f = fixture(t);
  f.form('<select name="a"><option value="x">Same</option><option selected value="y">Same</option></select>' +
    '<select name="b" multiple><option disabled>Off</option><option value="k">Only</option></select>');
  assert.deepEqual(f.current().options, ['Same (y)', 'Same (x)']);
  f.answer('Same (x)');
  assert.deepEqual(f.current().options, ['Only']);
  f.answer('Only');
  assert.deepEqual(f.child.getJson(), [response('f', { data: { a: 'x', b: 'k' } })]);
});

test('group labels, numbered multi-choice, custom answers and checked defaults round trip', t => {
  const f = fixture(t);
  f.form('<fieldset><legend>City</legend><label><input type="radio" name="city" value="x">A</label>' +
    '<label><input type="radio" name="city" value="y">B</label></fieldset>' +
    '<label><input type="checkbox" name="days" value="m">Mon</label>' +
    '<label><input type="checkbox" name="days" value="t">Tue</label>' +
    '<select multiple name="langs"><option selected>JS</option><option>Go</option></select>');
  assert.match(f.current().title, /City/);
  assert.deepEqual(f.current().options, ['A', 'B', '其他（自行输入）']);
  f.answer('其他（自行输入）');
  assert.equal(f.current().method, 'input');
  f.answer('Ningbo');
  assert.match(f.current().title, /1\. Mon[\s\S]*3\. 其他/);
  f.answer('4');
  assert.match(f.current().title, /有效编号/);
  f.answer('1,3,1');
  f.answer('Sunday');
  f.answer('');
  assert.deepEqual(f.child.getJson(), [
    response('f', { data: { city: 'Ningbo', days: ['m', 'Sunday'], langs: ['JS'] } })
  ]);
});

test('explicit Other is preserved, checkbox defaults to on, No omits the field', t => {
  const f = fixture(t);
  f.form('<label><input name="r" type="radio">Yes</label><label><input name="r" type="radio" value="o">Other answer</label>' +
    '<label><input name="check" type="checkbox" checked>Check</label><input name="omit" type="checkbox">');
  assert.deepEqual(f.current().options, ['Yes', 'Other answer']);
  f.answer('Other answer');
  assert.deepEqual(f.current().options, ['Yes', 'No']);
  f.answer('Yes');
  assert.deepEqual(f.current().options, ['No', 'Yes']);
  f.answer('No');
  assert.deepEqual(f.child.getJson(), [response('f', { data: { r: 'o', check: 'on' } })]);
});

test('clickable multi-select pages preserve defaults, toggle by exact label and reject stale clicks', t => {
  const f = fixture(t);
  const rows = Array.from({ length: 10 }, (_, i) =>
    '<option value="item' + i + '"' + (i === 0 ? ' selected' : '') + '>Value' + i + '</option>');
  f.form('<select name="items" multiple required>' + rows.join('') + '</select>');
  const first = f.current();
  assert.ok(first.options.includes('☑ 1. Value0'));
  f.answer('清空选择');
  f.reply(first.id, { value: '确认选择' });
  assert.equal(f.child.lines.length, 0);
  f.answer('确认选择');
  assert.match(f.current().title, /必填/);
  f.answer('☐ 3. Value2');
  f.answer('下一页 →');
  f.answer('☐ 9. Value8');
  f.answer('← 上一页');
  assert.ok(f.current().options.includes('☑ 3. Value2'));
  f.answer('确认选择');
  assert.deepEqual(f.child.getJson(), [response('f', { data: { items: ['item2', 'item8'] } })]);
});

test('select-all excludes Other and the editor preserves multiline prefill', t => {
  const f = fixture(t);
  f.form('<label><input type="checkbox" name="keys" value="a">A</label>' +
    '<label><input type="checkbox" name="keys" value="b">B</label><textarea name="notes">x\ny</textarea>');
  f.answer('全选常规选项');
  f.answer('确认选择');
  assert.equal(f.current().method, 'editor');
  assert.equal(f.current().prefill, 'x\ny');
  f.answer('x\ny\nz');
  assert.deepEqual(f.child.getJson(), [response('f', { data: { keys: ['a','b'], notes: 'x\ny\nz' } })]);
});

test('booldeck returns real booleans, skips unanswered cards and never loads or displays image URLs', t => {
  const f = fixture(t);
  f.form('<p>Review the choices</p><booldeck yes="Ready" no="Wait">' +
    '<card name="a"><p>Build?</p><img src="https://private" alt="Preview"></card>' +
    '<card name="b"><h2>Proceed?</h2><p>Local only</p></card><card name="c">Test</card></booldeck>');
  assert.match(f.current().title, /Build\?[\s\S]*Preview[\s\S]*Review/);
  assert.deepEqual(f.current().options, ['Ready', 'Wait', '跳过']);
  f.answer('Ready');
  assert.match(f.current().title, /Proceed\?\nLocal only/);
  f.answer('Wait');
  f.answer('跳过');
  assert.deepEqual(f.child.getJson(), [response('f', { data: { a: true, b: false } })]);
  assert.doesNotMatch(JSON.stringify(f.client.getJson()), /private/);
  f.form('<booldeck><card name="a">One</card><card name="a">Two</card></booldeck>', 'invalid');
  assert.deepEqual(f.child.getJson().at(-1), response('invalid', { cancelled: true }));
});

test('leap day and numeric increments are checked relative to min without floating point noise', () => {
  const date = { type: 'date', min: '2024-01-12', max: '2025-04-01' };
  assert.equal(validate(date, '2024-02-29'), null);
  for (const value of ['2024-01-01', '2025-05-01', '2025-02-29', '2024-04-31', 'tomorrow']) assert.ok(validate(date, value));
  assert.equal(validate({ type: 'number', min: '0.1', step: '0.1' }, '0.3'), null);
  assert.ok(validate({ type: 'number', min: '1', step: '2' }, '4'));
});

test('missing form, impossible required select, no controls, safe field names and cancellation', t => {
  const f = fixture(t);
  f.form(undefined, 'bad');
  f.form('<select required name="s"><option disabled>none</option></select>', 'impossible');
  f.form('<input type="hidden" name="hidden"><select name="empty"></select>', 'no-input');
  assert.deepEqual(f.current().options, ['Continue']);
  f.answer('Continue');
  f.form('<input name="__proto__" value="default" placeholder="Type">', 'safe');
  assert.equal(f.current().placeholder, 'Type');
  f.answer('');
  f.form('<input name="a"><input name="b">', 'stop');
  f.answer('first');
  f.reply(f.current().id, { cancelled: true });
  assert.deepEqual(f.child.getJson(), [
    response('bad', { cancelled: true }), response('impossible', { cancelled: true }),
    response('no-input', { data: {} }), response('safe', { data: { ['__proto__']: 'default' } }),
    response('stop', { cancelled: true })
  ]);
});

test('two retries per question, validation errors in title, fresh IDs, then cancellation', t => {
  const f = fixture(t);
  f.form('<input name="n" type="number" min="2" max="4" required>');
  for (const [value, hint] of [['', /必填/], ['1', /最小值/]]) {
    const id = f.current().id;
    f.answer(value);
    assert.notEqual(f.current().id, id);
    assert.match(f.current().title, hint);
  }
  f.answer('4.1');
  assert.equal(f.client.lines.length, 3);
  assert.deepEqual(f.child.getJson(), [response('f', { cancelled: true })]);
});

test('numeric, range, length, email, URL and anchored pattern validation', () => {
  for (const [field, good, bad] of [
    [{ type: 'number' }, '1.5e2', '0x20'],
    [{ type: 'range', min: '0', max: '1' }, '0', '-1'],
    [{ minlength: '2' }, 'hi', 'h'], [{ maxlength: '3' }, 'abc', 'abcd'],
    [{ type: 'email' }, 'a@example.org', 'a@'],
    [{ type: 'url' }, 'https://example.org/', 'a path'],
    [{ pattern: 'cat|dog' }, 'cat', 'catfish']
  ]) {
    assert.equal(validate(field, good), null);
    assert.ok(validate(field, bad));
  }
  assert.ok(validate({ required: true }, []));
  assert.ok(validate({ pattern: '(' }, 'unsatisfiable'));
  assert.equal(validate({ type: 'email' }, ''), null);
});
