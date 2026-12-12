import assert from 'node:assert/strict';
import { settlementStillCurrent } from '../starfish-leader/settlement-state.mjs';
import { calldata, hexOf } from '../starfish-leader/abi.mjs';
const word=n=>'0x'+BigInt(n).toString(16).padStart(64,'0');
const heightSelector=hexOf(calldata('TacitBlocksV2','height',[]));
const stateSelector=hexOf(calldata('TacitBlocksV2','state',[]));
const cases=[
  [4,4,true], [3,3,true], [4,44,true], [5,5,false], [6,6,false], [5,4,true],
];
for(const [h,s,expected] of cases){
  const requests=[];
  const rpc={urls:['primary','secondary'],ask:async(u,m,p)=>{
    requests.push({u,m,p});
    if(m==='eth_blockNumber')return '0x64';
    assert.equal(p[1],'0x64');
    assert.equal(p[0].to,'chain');
    if(p[0].data===heightSelector)return word(h);
    assert.equal(p[0].data,stateSelector);return word(s);
  }};
  assert.equal(await settlementStillCurrent(rpc,'chain',5,word(4)),expected);
  assert.equal(requests.length,3);
  assert.ok(requests.every(x=>x.u==='primary'));
}
for(const bad of [null,undefined,'0x','0x01','junk',{},false]){
 const rpc={urls:['primary'],ask:async(u,m,p)=>m==='eth_blockNumber'?'0x64':
   p[0].data===heightSelector?word(5):bad};
 await assert.rejects(()=>settlementStillCurrent(rpc,'chain',5,word(4)));
}
for(const failed of ['eth_blockNumber',heightSelector,stateSelector]){
 const rpc={urls:['primary'],ask:async(u,m,p)=>{
   if(m===failed||p[0]?.data===failed)throw Error('offline');
   return m==='eth_blockNumber'?'0x64':word(5);
 }};
 await assert.rejects(()=>settlementStillCurrent(rpc,'chain',5,word(4)),/offline/);
}
console.log('settlement state: 6 decisions, 7 malformed responses, 3 read failures passed');
