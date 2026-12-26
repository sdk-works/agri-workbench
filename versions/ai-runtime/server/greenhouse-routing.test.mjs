import test from 'node:test';
import assert from 'node:assert/strict';
import {createUpstreamProvider} from './greenhouse-upstream.mjs';
for (const endpoint of ['summary','series']) test(endpoint+' rejects a response belonging to another greenhouse',async()=>{
 const p=createUpstreamProvider({GREENHOUSE_UPSTREAM_BASE:'https://test.invalid',GREENHOUSE_UPSTREAM_TOKEN:'TEST-ONLY'}, {fetchImpl:async()=>new Response(JSON.stringify({greenhouse_id:'OTHER',readings:[],points:[]}),{headers:{'content-type':'application/json'}})});
 await assert.rejects(()=>endpoint==='summary'?p.summary('GH-1'):p.series('GH-1',['air_temperature']),/棚区与请求不一致/);
});
