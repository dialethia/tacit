// A pool v2 spend goes to a relayer, which sends it and pays the gas for the fee the proof binds (its address is in extHash, so a copier
// who lands the transaction itself still pays this relayer). What the page asks the relayer goes through the private route only: the
// relay API's sealed fetch (`globalThis.__tacitRelayFetch`, dapp/private-route.js apiFetch, whose carried paths include /pool-v2/relay/*),
// so the relayer sees a forwarder, not the person. With no route loaded nothing is sent.
//
//   GET  /pool-v2/relay/info?chain=<id>                 -> { relayer, pools: [...] }
//   POST /pool-v2/relay/quote  { chainId, to, asset }   -> { relayer, fee, until }        fee in the asset's units
//   POST /pool-v2/relay/submit { chainId, to, data }    -> { id, txHash }                 data: the call (transact / run / lock / redeem)
//   GET  /pool-v2/relay/status?id=<id>                  -> { state: 'sent' | 'landed' | 'failed', txHash, error? }
const routeFetch = (fetchImpl) => {
  const f = fetchImpl ?? globalThis.__tacitRelayFetch;
  if (typeof f !== 'function') throw new Error('The private route is not loaded, so nothing was sent.');
  return f;
};
const asJson = async (r) => {
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.error) throw new Error(j?.error || `The relayer answered ${r.status}`);
  return j;
};
const post = (fetchImpl, url, body) => routeFetch(fetchImpl)(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(asJson);
const get = (fetchImpl, url) => routeFetch(fetchImpl)(url, { cache: 'no-store' }).then(asJson);

export function makeRelay({ api, chainId, fetchImpl = null }) {
  const base = `${String(api).replace(/\/+$/, '')}/pool-v2/relay`;
  return {
    info: () => get(fetchImpl, `${base}/info?chain=${chainId}`),
    quote: ({ to, asset }) => post(fetchImpl, `${base}/quote`, { chainId, to, asset: String(asset) }),
    submit: ({ to, data }) => post(fetchImpl, `${base}/submit`, { chainId, to, data }),
    status: (id) => get(fetchImpl, `${base}/status?id=${encodeURIComponent(id)}`),
  };
}
