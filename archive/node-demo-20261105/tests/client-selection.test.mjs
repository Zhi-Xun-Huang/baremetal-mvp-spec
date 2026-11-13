import {test} from 'node:test'
import assert from 'node:assert/strict'

test('stale failed selections cannot undo the newest node selection, including A-B-A switches', async t => {
  const originalFetch=globalThis.fetch, pending=[]
  globalThis.fetch=(url,options)=>new Promise(resolve=>pending.push({url,options,resolve}))
  t.after(()=>{globalThis.fetch=originalFetch})
  const {demoApi}=await import('../ui/client.ts?selection-test')
  const reply=(item,id)=>item.resolve({ok:true,json:async()=>({machine:{id}})})
  const initial=demoApi.selectNode('A');reply(pending.shift(),'A');await initial
  const oldRead=demoApi.state(),oldRequest=pending.shift()
  const first=demoApi.selectNode('B'),firstRequest=pending.shift()
  // Register rejections before releasing deferred requests.
  const firstRejected=assert.rejects(first,/已切換機器/)
  const oldRejected=assert.rejects(oldRead,/已切換機器/)
  const newest=demoApi.selectNode('A');reply(pending.shift(),'A');await newest
  reply(firstRequest,'B');await firstRejected
  reply(oldRequest,'A');await oldRejected
  const selected=demoApi.state(),last=pending.shift()
  assert.equal(last.options.headers['X-Demo-Node'],'A')
  reply(last,'A');assert.equal((await selected).machine.id,'A')
})
