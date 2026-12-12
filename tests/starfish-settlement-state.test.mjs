import assert from 'node:assert/strict';
import { settlementStillCurrent } from '../starfish-leader/settlement-state.mjs';
import { calldata, hexOf } from '../starfish-leader/abi.mjs';

const word = n => '0x' + BigInt(n).toString(16).padStart(64, '0');
const selector = name => hexOf(calldata('TacitBlocksV2', name, []));
const parent = word(0xab);
function check(overrides, calls = []) {
  const replies = { head: '0x64', state: word(5), height: word(5), ...overrides };
  const rpc = {
    urls: ['primary'],
    async ask(url, method, params) {
      assert.equal(url, 'primary');
      let field = 'head';
      if (method === 'eth_blockNumber') {
        assert.deepEqual(params, []);
      } else {
        assert.equal(method, 'eth_call');
        field = params[0].data === selector('state') ? 'state' : 'height';
        assert.deepEqual(params, [{ to: 'chain', data: selector(field) }, '0x64']);
      }
      calls.push(field);
      if (replies[field] instanceof Error) throw replies[field];
      return replies[field];
    },
  };
  return settlementStillCurrent(rpc, 'chain', 5, parent);
}

for (const state of [parent, parent.replace('ab', 'AB'), word(3)]) {
  for (const height of [3, 4, 5, 6]) {
    const calls = [];
    const same = state.toLowerCase() === parent;
    assert.equal(await check({ height: word(height), state }, calls), same || height < 5);
    assert.deepEqual(calls, same ? ['head', 'state'] : ['head', 'state', 'height']);
  }
}
for (const field of ['head', 'state', 'height']) {
  await assert.rejects(check({ [field]: Error('offline') }), /offline/);
  for (const bad of [null, undefined, '0x', '0x01', 'junk', {}, false, [field === 'head' ? '0x64' : word(5)]]) {
    await assert.rejects(check({ [field]: bad }), new RegExp('invalid settlement ' + field));
  }
}
await assert.rejects(check({ height: word(1n << 64n) }), /invalid settlement height/);

// Restart at the fallback's own head even if the first endpoint failed at height.
for (const failed of ['head', 'state', 'height', 'malformed', 'none', 'all']) {
  const trace = [];
  const rpc = {
    urls: ['primary', 'secondary'],
    async ask(url, method, params, options) {
      const primary = url === 'primary';
      const tag = primary ? '0x64' : '0x65';
      const field = method === 'eth_blockNumber' ? 'head' : params[0].data === selector('state') ? 'state' : 'height';
      trace.push([url, field, options.tries, options.timeoutMs, params[1]]);
      if (failed === 'all' || (primary && failed === field)) throw Error(url + ' offline');
      if (field === 'head') return tag;
      if (field === 'state') return word(7);
      if (primary && failed === 'malformed') return '0x';
      return word(primary ? 4 : 5);
    },
  };
  const result = settlementStillCurrent(rpc, 'chain', 5, parent);
  if (failed === 'all') await assert.rejects(result, /secondary offline/);
  else assert.equal(await result, failed === 'none');
  const fields = ['head', 'state', 'height'];
  const first = { head: 1, state: 2, all: 1 }[failed] ?? 3;
  const second = failed === 'none' ? 0 : failed === 'all' ? 1 : 3;
  assert.deepEqual(trace.map(([url, field]) => [url, field]), [
    ...fields.slice(0, first).map(f => ['primary', f]),
    ...fields.slice(0, second).map(f => ['secondary', f]),
  ]);
  for (const [url, field, tries, timeout, tag] of trace) {
    assert.equal(tries, 0);
    assert.ok(timeout > 0 && timeout <= 5000);
    if (field !== 'head') assert.equal(tag, url === 'primary' ? '0x64' : '0x65');
  }
}

// A well-formed but falsely advanced first answer still wins. No quorum is attempted.
const seen = [];
const ahead = {
  urls: ['primary', 'secondary'],
  async ask(url, method, params) {
    seen.push(url);
    if (method === 'eth_blockNumber') return '0x64';
    if (url === 'secondary') return parent;
    return params[0].data === selector('state') ? word(7) : word(100);
  },
};
assert.equal(await settlementStillCurrent(ahead, 'chain', 5, parent), false);
assert.deepEqual(seen, ['primary', 'primary', 'primary']);
console.log('settlement state: 12 decisions, 25 malformed responses, 3 read failures, 6 endpoint cases and false advance passed');
