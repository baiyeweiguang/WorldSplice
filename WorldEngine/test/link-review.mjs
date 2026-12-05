import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposable, writeFile, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {referenceLinks, pendingBrief, pendingDescription, linkReview, confirmReview} from '../../WorldAgent/pi/packages/coding-agent/src/extensions/world-init/link-review.ts';

const a='https://example.org/a_(b)?q=1#last', b='https://example.com/b';
test('parse Markdown and Chinese punctuation, preserve path, query and fragment, deduplicate',()=>{
  assert.deepEqual(referenceLinks('看[最后]('+a+')，和'+b+'。 '+a),[a,b]);
  assert.deepEqual(referenceLinks('建一间书房，留出窗边'),[]);
  assert.equal(pendingDescription(pendingBrief(a).replaceAll('\n','\r\n')),a);
});
function session(cwd) {
  const hooks={};
  linkReview({getAllTools:()=>[{name:'fetch_content'}],on:(key,fn)=>{hooks[key]=fn}});
  return {
    start:()=>hooks.before_agent_start({systemPrompt:'original'}, {cwd}),
    blocked:(toolName,input={})=>!!hooks.tool_call({toolName,input},{cwd})?.block,
    result:(toolName,input={},answer,isError=false)=>hooks.tool_result({toolName,input,isError,content:[],details:{answers:[{answer,question:input.questions?.[0].prompt}]}},{cwd})
  };
}
test('both links must be attempted, confirmation gates document then scene',async()=>{
  await using dir=await mkdtempDisposable(join(tmpdir(),'review-'));
  const path=join(dir.path,'WORLD.md'), desc=a+' '+b, initial=pendingBrief(desc);
  const draft={questions:[{prompt:'# 新世界\n\n确认的场景',options:[confirmReview,'暂缓']}]};
  await writeFile(path,initial);
  const s=session(dir.path);
  assert.match((await s.start()).systemPrompt,/^original.*fetch_content/s);
  for (const name of ['ask_user','write','edit','world_patch','powershell']) assert.ok(s.blocked(name));
  await s.result('web_search',{query:a}); assert.ok(s.blocked('ask_user'));
  await s.result('fetch_content',{url:a.split('#')[0]}); assert.ok(s.blocked('ask_user'));
  await s.result('fetch_content',{urls:[b]},null,true); assert.ok(!s.blocked('ask_user'));
  for (const answer of [null,'暂缓','换个布局']) {
    await s.result('ask_user',draft,answer); assert.ok(s.blocked('write',draft));
  }
  assert.equal(await readFile(path,'utf8'),initial);
  assert.ok(s.blocked('ask_user',{questions:[{prompt:'继续吗？',options:[confirmReview,'暂缓']}]}));
  assert.ok(!s.blocked('ask_user',draft));
  await s.result('ask_user',draft,confirmReview,true); assert.ok(s.blocked('world_patch'));
  const resumed=session(dir.path); await resumed.start(); assert.ok(resumed.blocked('ask_user',draft));
  await resumed.result('fetch_content',{urls:[a,b]});
  await s.result('ask_user',draft,confirmReview);
  assert.ok(!s.blocked('world_patch'));
  const saved=draft.questions[0].prompt+'\n\n## 用户原始描述\n\n'+desc+'\n';
  assert.equal(await readFile(path,'utf8'),saved);
  const stale=await resumed.result('ask_user',draft,confirmReview);
  assert.ok(stale.isError);assert.ok(resumed.blocked('world_patch'));
  assert.equal(await readFile(path,'utf8'),saved);
});
test('ordinary or already confirmed worlds retain normal tools even with URLs in their docs',async()=>{
  await using dir=await mkdtempDisposable(join(tmpdir(),'ordinary-'));
  await writeFile(join(dir.path,'WORLD.md'),'# 书房\n'+a);
  const s=session(dir.path);
  assert.equal(await s.start(),undefined);
  for(const name of ['ask_user','write','world_patch'])assert.ok(!s.blocked(name));
});