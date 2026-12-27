import { afterAll, describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MASKED_PASSWORD, maskObservation } from '../../src/agent/mask.ts';
import { isReservedSecret } from '../../src/reserved-secrets.ts';
import {
  _resetSecrets,
  expandForCheck,
  literalSecretIn,
  loadSecrets,
  readSecretFile,
  redact,
  redactDeep,
  SecretBindingError,
} from '../../src/secrets.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redaction-'));
const values = { MAIL: 'qa+1@example.test', PW: 'pa"s\\s w*rd', PW_LONG: 'pa"s\\s w*rd-extended', PIN: '960' };
for (const [name, value] of Object.entries(values)) fs.writeFileSync(path.join(dir, name), `${value}\n`);
fs.writeFileSync(path.join(dir, 'ANTHROPIC_API_KEY'), 'x');

const load = () => loadSecrets(Object.keys(values), dir);
load();
afterAll(() => {
  _resetSecrets();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('redact', () => {
  it('replaces the longest of overlapping values', () => {
    assert.equal(redact(`<${values.PW_LONG}> <${values.PW}>`), '<{{secret:PW_LONG}}> <{{secret:PW}}>');
  });
  it('matches URL-encoded, form-encoded and JSON-escaped forms', () => {
    for (const form of [
      encodeURIComponent(values.PW),
      encodeURIComponent(values.PW).toLowerCase(),
      encodeURI(values.PW),
      new URLSearchParams({ v: values.PW }).toString().slice(2),
      JSON.stringify(values.PW).slice(1, -1),
    ]) {
      assert.equal(redact(`a=${form}&b`), 'a={{secret:PW}}&b', form);
    }
    assert.equal(redact('?email=qa%2B1%40example.test'), '?email={{secret:MAIL}}');
  });
});

describe('redactDeep', () => {
  it('redacts string leaves only, keeping numbers, keys and non-plain values', () => {
    const png = Buffer.from('960');
    const out = redactDeep({ x: 960, list: ['pin 960', null], nested: { 960: values.PW }, png });
    assert.deepEqual(out, { x: 960, list: ['pin {{secret:PIN}}', null], nested: { 960: '{{secret:PW}}' }, png });
    assert.equal(out.png, png);
  });
});

describe('literal secrets', () => {
  it('finds a value typed as plain text but accepts placeholders', () => {
    assert.equal(literalSecretIn(`x${values.MAIL}y`), 'MAIL');
    assert.equal(literalSecretIn('{{secret:MAIL}} and {{secret:PW}}'), null);
  });
  it('expandForCheck restores loaded values and leaves unknown placeholders', () => {
    assert.equal(expandForCheck('Hi {{secret:MAIL}} {{secret:NOPE}}'), `Hi ${values.MAIL} {{secret:NOPE}}`);
  });
});

describe('reserved and malformed secret names', () => {
  it('knows the platform keys', () => {
    for (const n of ['OPENAI_API_KEY', 'RUNNER_TOKEN', 'UI_TOKEN']) assert.ok(isReservedSecret(n), n);
    for (const n of ['TEST_USER_EMAIL', 'MY_RUNNER_TOKEN', 'API_KEY_HINT']) assert.ok(!isReservedSecret(n), n);
  });
  it('an unusable secret file is explained with the path on the host', () => {
    fs.writeFileSync(path.join(dir, 'BLANK'), ' \n');
    fs.mkdirSync(path.join(dir, 'FOLDER'));
    assert.throws(() => readSecretFile('NOPE', dir), /^Error: secrets\/NOPE is missing/);
    assert.throws(() => readSecretFile('BLANK', dir), /^Error: secrets\/BLANK is empty/);
    assert.throws(() => readSecretFile('FOLDER', dir), /EISDIR/);
  });
  it('loadSecrets refuses them even when the file exists', () => {
    assert.throws(() => loadSecrets(['ANTHROPIC_API_KEY'], dir), /platform key/);
    assert.throws(() => loadSecrets(['../PW'], dir), SecretBindingError);
    load();
  });
});

describe('maskObservation', () => {
  const observe = (aria_snapshot?: string) => ({
    step_id: 's1',
    url: `http://a/?u=${encodeURIComponent(values.MAIL)}`,
    title: values.MAIL,
    aria_snapshot,
  });
  it('redacts url, title, dialog and snapshot', () => {
    const o = maskObservation({
      ...observe(`- textbox "Password" [ref=e2]: ${JSON.stringify(values.PW)}`),
      dialog: { type: 'alert', message: `Hello ${values.MAIL}`, default_value: values.MAIL },
    });
    assert.ok(!/qa|pa\\"s/.test(JSON.stringify(o)), JSON.stringify(o));
    assert.equal(o.dialog?.message, 'Hello {{secret:MAIL}}');
  });
  it('hides password values that are not known secrets, in every way Playwright renders them', () => {
    const lines = [
      '- textbox "Password" [active] [ref=e2]: half-typ',
      `- 'textbox "Pass: word" [ref=e3]': half-typ`,
      '- textbox "Password" [ref=e4]:',
      '  - /placeholder: secret',
      '  - text: half-typ',
      '- textbox "Pin" [ref=e5]: "12"',
      '- heading "half-typ again" [level=1] [ref=e6]',
    ];
    const out = maskObservation(observe(lines.join('\n')), ['half-typ', '12', '']).aria_snapshot?.split('\n');
    const hidden = `"${MASKED_PASSWORD}"`;
    assert.deepEqual(out, [
      `- textbox "Password" [active] [ref=e2]: ${hidden}`,
      `- 'textbox "Pass: word" [ref=e3]': ${hidden}`,
      lines[2],
      lines[3],
      `  - text: ${hidden}`,
      `- textbox "Pin" [ref=e5]: ${hidden}`,
      lines[6],
    ]);
  });
  it('leaves an observation without a snapshot alone', () => {
    assert.ok(!('aria_snapshot' in maskObservation({ step_id: 's1', url: 'u', title: 't' }, ['x'])));
  });
});
