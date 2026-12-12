// Finding a wallet's notes in pool v2 from its keys and the pool's public events alone, and rebuilding the tree a spend proves against.
//
// A scan reads every Shielded and Transacted log of the pool (one eth_getLogs filter on the pool's address and the two topics: it names
// nothing of the wallet's own) and replays them in chain order:
//   - Shielded(asset, from, leaf, index, units, inner, memo) inserts (leaf, 0). The note is the wallet's when `inner` is one of its numbered
//     deposits (keys.js; deposits 0 .. highest found + GAP are tried) or when the memo opens for its keys to a rho whose inner is `inner`.
//     Its value is the event's units (a shield memo carries none).
//   - Transacted(asset, nf0, nf1, out0, out1, index, memo0, memo1) marks the wallet's notes whose nullifier it names as spent, and inserts
//     (out0, out1) unless both are 0. An output is the wallet's when its memo opens for its keys and h3(LEAF; asset, value, h2(INNER; npk, rho))
//     is the output: a memo that opens to anything else is ignored.
// Spent notes are found from Transacted events only, never by asking the pool's `spent(nf)`, which would name a note to whoever answers.
import { Tree, innerOf, leafOf, nullifierOf } from './model.js';
import { open, rhoOf } from './memo.js';
import { TOPIC, decodeLog } from './abi.js';

export const GAP = 20; // unused deposit numbers tried past the highest one found
export const LOG_STEP = 5_000n; // blocks per eth_getLogs

/** A JSON-RPC caller over a fetch (the page passes a fetch on the private route; tests a plain one). */
export function makeRpc(url, fetchImpl) {
  let id = 0;
  return async (method, params = []) => {
    const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const j = await r.json();
    if (j.error) throw Object.assign(new Error(j.error.message || 'rpc error'), { rpc: j.error });
    return j.result;
  };
}

/** The pool's Shielded and Transacted logs in [from, to], in chain order. */
export async function readLogs(rpc, pool, from, to, step = LOG_STEP) {
  const out = [];
  for (let a = BigInt(from); a <= BigInt(to); a += step) {
    const b = a + step - 1n < BigInt(to) ? a + step - 1n : BigInt(to);
    const logs = await rpc('eth_getLogs', [{ address: pool, fromBlock: '0x' + a.toString(16), toBlock: '0x' + b.toString(16), topics: [[TOPIC.Shielded, TOPIC.Transacted]] }]);
    for (const l of logs) { const e = decodeLog(l); if (e) out.push(e); }
  }
  return out.sort((x, y) => (x.block === y.block ? Number(x.logIndex - y.logIndex) : x.block < y.block ? -1 : 1));
}

/** A wallet's view of one pool: the whole tree, its own notes, the next deposit number. */
export class Scanner {
  constructor(keys, { fromBlock = 0n } = {}) {
    this.keys = keys;
    this.tree = new Tree();
    this.notes = []; // { asset, v, rho, index, leaf, nf, spent, how: 'deposit' | 'memo', deposit? }
    this.byNf = new Map();
    this.nextDeposit = 0; // highest deposit number found, plus one
    this.window = new Map(); // inner -> deposit number, for 0 .. nextDeposit + GAP - 1
    this.block = BigInt(fromBlock) - 1n; // last block applied
    this.widen();
  }
  widen() { for (let k = this.window.size; k < this.nextDeposit + GAP; k++) this.window.set(this.keys.depositInner(k), k); }

  add(note) {
    note.nf = nullifierOf(this.keys.nk, note.leaf, note.index);
    note.spent = false;
    this.notes.push(note);
    this.byNf.set(note.nf, note);
  }

  apply(e) {
    if (e.kind === 'Shielded') {
      if (e.index !== this.tree.next) throw new Error(`pool-v2 scan: a shield at ${e.index}, expected ${this.tree.next}`);
      this.tree.insertPair(e.leaf, 0n);
      let rho = null, how = null, deposit;
      const k = this.window.get(e.inner);
      if (k !== undefined) {
        rho = this.keys.depositRho(k); how = 'deposit'; deposit = k;
        if (k >= this.nextDeposit) { this.nextDeposit = k + 1; this.widen(); }
      } else if (e.memo.length) {
        const o = open(this.keys, e.memo);
        if (o && innerOf(this.keys.npk, rhoOf(o.s)) === e.inner) { rho = rhoOf(o.s); how = 'memo'; }
      }
      if (rho !== null && leafOf(e.asset, e.units, e.inner) === e.leaf) this.add({ asset: e.asset, v: e.units, rho, index: e.index, leaf: e.leaf, how, deposit });
      return;
    }
    if (e.kind === 'Transacted') {
      for (const nf of e.nf) { const n = nf && this.byNf.get(nf); if (n) n.spent = true; }
      if (e.out[0] === 0n && e.out[1] === 0n) return;
      if (e.index !== this.tree.next) throw new Error(`pool-v2 scan: outputs at ${e.index}, expected ${this.tree.next}`);
      this.tree.insertPair(e.out[0], e.out[1]);
      for (let i = 0; i < 2; i++) {
        if (!e.out[i] || !e.memos[i].length) continue;
        const o = open(this.keys, e.memos[i]);
        if (!o) continue;
        const rho = rhoOf(o.s);
        if (leafOf(e.asset, o.value, innerOf(this.keys.npk, rho)) !== e.out[i]) continue;
        this.add({ asset: e.asset, v: o.value, rho, index: e.index + BigInt(i), leaf: e.out[i], how: 'memo' });
      }
    }
  }

  /** Reads and applies the pool's logs up to `to` (default: the latest block). */
  async sync(rpc, pool, to = null) {
    const head = to ?? BigInt(await rpc('eth_blockNumber'));
    if (head <= this.block) return this;
    for (const e of await readLogs(rpc, pool, this.block + 1n, head)) this.apply(e);
    this.block = head;
    return this;
  }

  unspent(asset) { return this.notes.filter((n) => !n.spent && (asset == null || n.asset === BigInt(asset))); }
  balance(asset) { return this.unspent(asset).reduce((a, n) => a + n.v, 0n); }
}
