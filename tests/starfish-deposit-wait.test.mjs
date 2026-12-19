// Render the card's activity list against settled rows with a controlled clock.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { JSDOM } from './_jsdom.mjs';
import { settleRows } from '../dapp/starfish/wallet/activity.js';

const source = readFileSync(new URL('../dapp/starfish/card.js', import.meta.url), 'utf8');
const { document } = new JSDOM('<ul id="sfc-acts"></ul>').window;
const list = document.getElementById('sfc-acts');
const S = { root: {}, view: {} };
const at = 1700000000000;
let now = at;
const { paintActs, tickBars } = runInNewContext(source.slice(source.indexOf('const KINDS ='), source.indexOf('function balanceRow(')) +
  ';({ paintActs, tickBars })', {
  S, document, Date: { now: () => now }, setInterval() {}, $: id => document.getElementById(id),
  V2_ASSETS: [{ id: 1, symbol: 'ETH' }], fmt: String, RECOVERY: '/starfish/wallet/#deposit-recovery',
});
const row = { id: 'd', kind: 'deposit', asset: 1, units: '100', at, state: 'open', txHash: '0x' + 'ab'.repeat(32), marks: { body: 'd' } };
const seen = { deposits: new Set() };
const render = (...rows) => { S.view.rows = rows; paintActs(); };
const read = (txStatus, receipt = () => null) => settleRows([row], seen, { txStatus, receipt, now });
const help = () => list.querySelector('[data-help]');
render(...await read(async () => { throw Error('offline'); }));
assert.match(list.textContent, /confirmation not yet seen/);
assert.equal(list.querySelector('i'), null);
assert.equal(list.querySelector('a[target]').href, 'https://etherscan.io/tx/' + row.txHash);
now += 1200000 - 1;
tickBars();
assert.ok(help().hidden);
now++;
tickBars();
assert.ok(!help().hidden);
assert.match(help().textContent, /Check your Ethereum wallet/);
now = at + 70 * 60000;
render(...await read(() => 'mined'));
assert.match(list.textContent, /Mined on Ethereum.*70 min so far/);
assert.match(help().textContent, /Refresh your private balances.*Do not deposit again/);
assert.equal(help().querySelector('a').getAttribute('href'), '/starfish/wallet/');
assert.equal(list.querySelector('i'), null);
render({ ...row, at: null, txHash: null });
assert.equal(list.querySelector('em').textContent, '');
assert.match(help().textContent, /No transaction hash/);
render(...await read(() => 'reverted'));
assert.match(list.textContent, /Nothing was deposited/);
assert.equal(help(), null);
render(...await read(() => 'mined', () => 'refused'));
assert.match(list.textContent, /take it back/);
assert.equal(help(), null);
seen.deposits.add('d');
render(...await read(() => null));
assert.match(list.textContent, /Done/);
assert.equal(help(), null);
render({ ...row, kind: 'send', state: 'waiting', txHash: null });
assert.ok(list.querySelector('[data-t0] i'));
assert.equal(help(), null);
