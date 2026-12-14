import assert from 'node:assert/strict';
import test from 'node:test';
import { runWorkerStep } from '../../src/worker-step.js';

test('failed steps preserve errors but never log provider messages or unsafe codes', async (context) => {
  const log = context.mock.method(console, 'error', () => {});
  const failure = Object.assign(new Error('Bearer private-token'), { code: 'secret=private-token' });
  await assert.rejects(runWorkerStep('intake work', async () => { throw failure; }), error => error === failure);
  assert.equal(JSON.parse(String(log.mock.calls[0].arguments[1])).code, 'unknown');
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /private-token/);
  const coded = Object.assign(new Error('private response body'), { code: 9 });
  await assert.rejects(runWorkerStep('source cleanup', async () => { throw coded; }), error => error === coded);
  assert.equal(JSON.parse(String(log.mock.calls[1].arguments[1])).code, '9');
  const throwingCode = Object.defineProperty(new Error('secret'), 'code', { get() { throw Error('secret'); } });
  await assert.rejects(runWorkerStep('generation work', async () => { throw throwingCode; }), error => error === throwingCode);
});
