'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {analyze,buildRequest,parseReply}=require('../ai');
const config={endpoint:'https://example.org/v1',model:'sample',key:'test-secret',protocol:'chat'};
const summary={asof:'2026-01-01',factors:{mom5:{},trend:{}}};
const result={analysis:'示例',mixes:[{mom5:40,trend:-60}]};
const text=JSON.stringify(result);

for(const [protocol,suffix,reply] of [
  ['chat','/chat/completions',{choices:[{message:{content:text}}]}],
  ['responses','/responses',{output:[{content:[{type:'output_text',text}]}]}],
  ['messages','/messages',{content:[{type:'text',text}]}],
  ['gemini','/models/sample:generateContent',{candidates:[{content:{parts:[{text}]}}]}],
]){
  test('AI adapter '+protocol,async()=>{
    let seen;
    const actual=await analyze({...config,protocol},summary,async(url,opt)=>{
      seen={url,opt};
      return new Response(JSON.stringify(reply));
    });
    assert.equal(seen.url.href,config.endpoint+suffix);
    assert.equal(seen.opt.redirect,'error');
    assert.ok(!seen.opt.body.includes(config.key));
    assert.ok(seen.opt.body.includes(summary.asof));
    assert.deepEqual(actual,result);
  });
}
test('AI rejects remote plaintext, credentials in URLs and invalid weights',()=>{
  for(const endpoint of ['http://example.org','https://x:y@example.org','https://example.org?key=unsafe','file:///tmp']){
    assert.throws(()=>buildRequest({...config,endpoint},summary));
  }
  for(const mix of [{bad:1,mom5:1},{trend:0,mom5:1},{trend:110,mom5:1},{trend:1.1,mom5:1}]){
    assert.throws(()=>parseReply({choices:[{message:{content:JSON.stringify({analysis:'',mixes:[mix]})}}]},summary.factors));
  }
  assert.ok(buildRequest({...config,key:'',endpoint:'http://127.0.0.1:8000/v1'},summary));
});
test('AI errors do not return provider bodies or keys',async()=>{
  const response=await analyze(config,summary,async()=>new Response(config.key,{status:401}));
  assert.match(response.error,/401/);
  assert.ok(!response.error.includes(config.key));
});

test('mining uses restricted specifications and stock analysis is text only',()=>{
  const parse=(specs,task='mine')=>parseReply({choices:[{message:{
    content:JSON.stringify({analysis:'ok',specs})}}]}, {},task);
  assert.deepEqual(parse([{op:'flow',n:12}]).specs,[{op:'flow',n:12}]);
  for (const bad of [[{op:'future',n:10}],[{op:'volume',n:0}],[{op:'volume',n:5,raw:'x'}],[]]){
    assert.throws(()=>parse(bad));
  }
  assert.deepEqual(parse(null,'stock'),{analysis:'ok'});
});
