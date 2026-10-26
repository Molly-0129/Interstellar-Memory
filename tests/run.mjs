import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import * as YAML from 'yaml';
import { KEY, clone, blankState, ensureIds, tag, isStory, memoryOf, hiddenPlan, graceProgress, shouldAuto, DEFAULTS, validateSettings } from '../src/model.js';
import { parseResult } from '../src/schema.js';
import { readExternalMemory } from '../src/external.js';
import { scanTaggedSummaries } from '../src/manual.js';
import { buildRequest, ORDINARY_PROMPT, ARCHIVE_PROMPT } from '../src/prompts.js';
import { MemoryEngine } from '../src/engine.js';
import { TavernAdapter, generationStateFrom, compatibilityIssues } from '../src/adapter.js';

const tests = [];
const test = (name, run) => tests.push({ name, run });
const story = (i, user = i % 2 === 0) => ({ name: user ? '用户' : 'AI', is_user: user, is_system: false, mes: '剧情 ' + i, extra: {} });
const event = (text='抵达港口') => ({ 时间:'翌日', 地点:'港口', 参与人物:['甲'], 事件:text, 关键细节:'蓝色信封', 结果与影响:'收到约定' });
function world() {
    return { 当前时间与场景:'翌日 · 港口', 重要人物:[], 人物关系:[], 信息与秘密:[], 重要物品与资源:[], 地点与环境:[], 未决事务:[] };
}
function ordinary() {
    return { 记忆模式:'普通大总结', 总结范围:{起点:'昨日',截至:'翌日'}, 主要事件时间线:[event()],
        当前世界状态:world(), 重要细节:[] };
}
function archive() {
    return { 记忆模式:'分卷大总结', 整理范围:{起点:'昨日',截至:'翌日'},
        历史卷宗:[{卷号:'1',卷名:'港口往事',时间范围:'昨日',阶段概述:'收到信封',
            关键事件:[{时间:'昨日',地点:'港口',参与人物:['甲'],事件与因果:'因约定来到港口',重要细节:'蓝色信封',长期影响:'承诺持续'}]}],
        当前卷:{卷号:'2',卷名:'新的一天',起始时间:'翌日',事件时间线:[event('继续等待')]},
        当前世界状态:world(),跨卷重要细节:[],整理检查:{待核实事项:[]} };
}
const encode = (document, mode = 'ordinary') => {
    const name = mode === 'ordinary' ? '星间大总结' : '星间卷宗';
    return '<' + name + '>\n' + YAML.stringify(document) + '</' + name + '>';
};
class FakeAdapter {
    constructor(count = 10) {
        this.c = { chat: Array.from({ length: count }, (_, i) => story(i)), chatMetadata: {}, chatId:'one' };
        this.store = new Map(); this.saves=0; this.failAt=0; this.calls=0; this.lastRequest=null;
        this.reply = request => {
            const data=JSON.parse(request.prompt[0].content);
            if(request.systemPrompt===ARCHIVE_PROMPT) return encode(archive(),'archive');
            const document=ordinary();
            if(data.previousSummary?.trim().startsWith('<星间大总结>')) {
                const previous=parseResult(data.previousSummary,'ordinary',YAML).document;
                document.主要事件时间线=[...previous.主要事件时间线,event('本轮新增进展')];
            }
            return encode(document);
        };
    }
    context(){return this.c;}
    capture(){return {key:this.c.chatId,chatId:this.c.chatId,chat:this.c.chat,metadata:this.c.chatMetadata};}
    assertCurrent(h){if(h.key!==this.c.chatId||h.chat!==this.c.chat||h.metadata!==this.c.chatMetadata)throw new Error('聊天已切换');}
    busy(){return false;}
    lock(){return ()=>{};}
    async promptMessages(chat,messages){return messages.map(message=>({message,text:message.mes}));}
    async externalMemory(){return [];}
    async tokens(text){return Math.ceil(text.length/4);}
    capacity(){return 1000000;}
    yaml(){return YAML;}
    async saveVerified(h){this.assertCurrent(h);this.saves++;if(this.saves===this.failAt)throw new Error('模拟保存失败');this.store.set(h.chatId,{chat:clone(h.chat),metadata:clone(h.metadata)});}
    async checkpoint(h,id){const name='checkpoint-'+id;this.store.set(name,{chat:clone(h.chat),metadata:clone(h.metadata)});return name;}
    async read(h,name){return clone(this.store.get(name));}
    async generate(request){this.calls++;this.lastRequest=request;return this.reply(request);}
    async refresh(){}
    notify(){}
}
test('两套默认提示词与用户文本文件逐字一致',async()=>{
    assert.equal(ORDINARY_PROMPT,await fs.readFile(new URL('../docs/ordinary-prompt.txt',import.meta.url),'utf8'));
    assert.equal(ARCHIVE_PROMPT,await fs.readFile(new URL('../docs/archive-prompt.txt',import.meta.url),'utf8'));
    assert.ok(ORDINARY_PROMPT.includes('\\</任务目标>'));assert.ok(ARCHIVE_PROMPT.includes('\\- 时间:'));
});
test('每次只使用选中的完整提示词，无通用提示或 JSON Schema 注入',()=>{
    const request=buildRequest('ordinary',{previousSummary:'',newMessages:[]});
    assert.equal(request.systemPrompt,ORDINARY_PROMPT);assert.equal(request.schema,undefined);
    assert.equal(buildRequest('archive',{}).systemPrompt,ARCHIVE_PROMPT);
    assert.equal(buildRequest('ordinary',{},'自定义原文').systemPrompt,'自定义原文');
});
test('标签 YAML 解析后保留完全一致的原文',()=>{
    const raw=' \r\n'+encode(ordinary())+'\r\n ';
    assert.equal(parseResult(raw,'ordinary',YAML).raw,raw);
});
test('允许世界状态列表位于根或嵌套世界状态中',()=>{
    const flat=ordinary();Object.assign(flat,flat.当前世界状态);flat.当前世界状态=null;
    assert.equal(parseResult(encode(flat),'ordinary',YAML).document.重要人物.length,0);
    assert.ok(parseResult(encode(ordinary()),'ordinary',YAML).document.当前世界状态);
});
test('JSON、错误标签、多个标签和额外解释均拒绝',()=>{
    for(const raw of [JSON.stringify(ordinary()),encode(ordinary())+encode(ordinary()),'说明'+encode(ordinary()),encode(ordinary()).replaceAll('星间大总结','星间卷宗')]) {
        assert.throws(()=>parseResult(raw,'ordinary',YAML));
    }
});
test('YAML 重复键、非法格式和多文档均拒绝',()=>{
    assert.throws(()=>parseResult('<星间大总结>\na: 1\na: 2\n</星间大总结>','ordinary',YAML),/YAML/);
    assert.throws(()=>parseResult('<星间大总结>\na: [\n</星间大总结>','ordinary',YAML),/YAML/);
    assert.throws(()=>parseResult('<星间大总结>\na: 1\n---\nb: 2\n</星间大总结>','ordinary',YAML),/YAML/);
});
test('YAML 别名扩展和危险对象键拒绝',()=>{
    assert.throws(()=>parseResult('<星间大总结>\na: &x [a]\nb: *x\n</星间大总结>','ordinary',YAML));
    assert.throws(()=>parseResult('<星间大总结>\n__proto__: { polluted: true }\n</星间大总结>','ordinary',YAML));
    assert.equal({}.polluted,undefined);
});
test('缺少必要字段或模式不一致拒绝',()=>{
    const missing=ordinary();delete missing.当前世界状态;
    assert.throws(()=>parseResult(encode(missing),'ordinary',YAML));
    const wrong=ordinary();wrong.记忆模式='分卷大总结';
    assert.throws(()=>parseResult(encode(wrong),'ordinary',YAML));
});
test('空普通事件与空分卷归档不替换原记忆',()=>{
    const o=ordinary();o.主要事件时间线=[];assert.throws(()=>parseResult(encode(o),'ordinary',YAML),/没有可用事件/);
    const a=archive();a.历史卷宗=[];assert.throws(()=>parseResult(encode(a,'archive'),'archive',YAML),/未生成/);
});
test('人物秘密的知情范围可为模板文本或文本列表',()=>{
    const o=ordinary();o.当前世界状态.信息与秘密=[{内容:'身份',真实性:'已证实',知情范围:'只有甲'}];
    parseResult(encode(o),'ordinary',YAML);o.当前世界状态.信息与秘密[0].知情范围=['甲'];parseResult(encode(o),'ordinary',YAML);
});
test('自动触发默认关闭且两个阈值必须同时满足',()=>{
    assert.equal(shouldAuto(DEFAULTS,999,999999),false);
    const settings={...DEFAULTS,autoEnabled:true};
    assert.equal(shouldAuto(settings,200,255999),false);assert.equal(shouldAuto(settings,199,256000),false);
    assert.equal(shouldAuto(settings,200,256000),true);
});
test('立即隐藏保留四层并允许接替旧总结',()=>{
    const chat=Array.from({length:8},(_,i)=>story(i));ensureIds(chat);
    chat.splice(2,0,{mes:'旧总结',extra:{[KEY]:{id:'old',kind:'summary'}},is_system:false});
    const covered=Object.fromEntries(chat.filter(isStory).map(m=>[tag(m).id,'hash']));
    const plan=hiddenPlan(chat,covered,['old'],'new');
    assert.equal(plan.retained.length,4);assert.equal(plan.hide.length,5);assert.ok(plan.hide.includes('old'));
});
test('完整模型原文存入聊天和记忆，无程序合并或渲染',async()=>{
    const adapter=new FakeAdapter(8);const raw='\n'+encode(ordinary())+'\n';adapter.reply=()=>raw;
    const engine=new MemoryEngine(adapter);await engine.run();
    assert.equal(adapter.c.chat.at(-1).mes,raw);assert.equal(memoryOf(adapter.c.chat,engine.state()).raw,raw);
    assert.equal(adapter.c.chat.at(-1).mes.includes('<details>'),false);
});
test('第二次总结直接采用模型完整结果，不补入或合并旧事件',async()=>{
    const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);await engine.run();
    const old=adapter.c.chat.at(-1);adapter.c.chat.push(story(8),story(9));
    const replacement=ordinary();replacement.主要事件时间线=[event('模型完整新版本')];const raw=encode(replacement);
    adapter.reply=()=>raw;await engine.run();
    assert.equal(old.is_system,true);assert.equal(adapter.c.chat.at(-1).mes,raw);
    assert.equal(memoryOf(adapter.c.chat,engine.state()).document.主要事件时间线.length,1);
    assert.equal(memoryOf(adapter.c.chat,engine.state()).document.主要事件时间线[0].事件,'模型完整新版本');
});
test('旧总结作为材料原样发送；锁定内容和伏笔同样作为输入',async()=>{
    const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);await engine.run();
    const prior=adapter.c.chat.at(-1).mes;adapter.c.chat.push(story(8),story(9));
    engine.state().settings.lockedText='原话：我会回来';engine.state().settings.foreshadowing='寄件人未知';
    await engine.run();const data=JSON.parse(adapter.lastRequest.prompt[0].content);
    assert.equal(data.previousSummary,prior);assert.equal(data.lockedRecords,'原话：我会回来');
    assert.equal(data.latestForeshadowing,'寄件人未知');assert.equal(data.baseRevision,undefined);
});
test('四层暂留在新增三层后保留，刷新后第四层再隐藏',async()=>{
    const adapter=new FakeAdapter(10);const engine=new MemoryEngine(adapter);await engine.run();
    const summary=adapter.c.chat.at(-1);assert.equal(adapter.c.chat.filter(isStory).length,4);
    adapter.c.chat.push(story(10),story(11),story(12));await engine.tick();assert.ok(engine.state().grace);
    const reopened=new MemoryEngine(adapter);adapter.c.chat.push(story(13));await reopened.tick();
    assert.equal(reopened.state().grace,null);assert.equal(adapter.c.chat.filter(isStory).length,4);assert.equal(summary.is_system,false);
});
test('备选回复变化不增加楼层',()=>{
    const chat=[{mes:'S',extra:{[KEY]:{id:'s',kind:'summary'}}},story(0),story(1),story(2)];
    assert.equal(graceProgress(chat,{summaryId:'s'}),3);chat[2].swipe_id=2;assert.equal(graceProgress(chat,{summaryId:'s'}),3);
});
test('生成失败可恢复且原文不提前隐藏',async()=>{
    const adapter=new FakeAdapter(8);adapter.reply=()=>{throw new Error('断网');};const engine=new MemoryEngine(adapter);
    await assert.rejects(engine.run(),/断网/);assert.equal(adapter.c.chat.some(m=>m.is_system),false);
    await engine.recover();assert.equal(engine.state().pending,null);
});
test('YAML 格式错误时不提交或隐藏原文',async()=>{
    const adapter=new FakeAdapter(8);adapter.reply=()=>'<星间大总结>\na: [\n</星间大总结>';const engine=new MemoryEngine(adapter);
    await assert.rejects(engine.run(),/YAML/);assert.equal(engine.state().revision,0);assert.equal(adapter.c.chat.some(m=>m.is_system),false);
});
test('总结保存失败不隐藏原文',async()=>{
    const adapter=new FakeAdapter(8);adapter.failAt=3;const engine=new MemoryEngine(adapter);
    await assert.rejects(engine.run(),/保存失败/);assert.equal(adapter.c.chat.slice(0,8).some(m=>m.is_system),false);
    await engine.recover();assert.equal(engine.state().pending,null);
});
test('隐藏提交失败恢复原文并保留恢复任务',async()=>{
    const adapter=new FakeAdapter(8);adapter.failAt=4;const engine=new MemoryEngine(adapter);
    await assert.rejects(engine.run(),/保存失败/);assert.equal(adapter.c.chat.slice(0,8).some(m=>m.is_system),false);
    assert.equal(tag(adapter.c.chat.at(-1)).status,'aborted');assert.equal(engine.state().revision,0);
});
test('切换聊天不会写入新聊天',async()=>{
    const adapter=new FakeAdapter(8);const original=adapter.c;
    adapter.reply=()=>{adapter.c={chatId:'two',chat:[story(99)],chatMetadata:{}};return encode(ordinary());};
    const engine=new MemoryEngine(adapter);await assert.rejects(engine.run(),/聊天已切换/);
    assert.equal(adapter.c.chat.length,1);assert.deepEqual(adapter.c.chatMetadata,{});
    assert.equal(original.chat.some(m=>m.is_system),false);
});
test('生成期间编辑来源拒绝提交',async()=>{
    const adapter=new FakeAdapter(8);const reply=adapter.reply;adapter.reply=req=>{adapter.c.chat[0].mes='修改';return reply(req);};
    const engine=new MemoryEngine(adapter);await assert.rejects(engine.run(),/已变化/);assert.equal(adapter.c.chat.some(m=>m.is_system),false);
});
test('保留用户在生成期间自行隐藏的标志',async()=>{
    const adapter=new FakeAdapter(8);const reply=adapter.reply;adapter.reply=req=>{adapter.c.chat[0].is_system=true;return reply(req);};
    const engine=new MemoryEngine(adapter);await assert.rejects(engine.run(),/已变化/);
    assert.equal(adapter.c.chat[0].is_system,true);assert.equal(adapter.c.chat.slice(1).some(m=>m.is_system),false);
});
test('已总结来源改变时暂停延迟隐藏',async()=>{
    const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);await engine.run();
    const id=engine.state().grace.ids[0];adapter.c.chat.find(m=>tag(m)?.id===id).mes='另一版';
    adapter.c.chat.push(...[8,9,10,11].map(i=>story(i)));await engine.tick();
    assert.ok(engine.state().error);assert.equal(adapter.c.chat.find(m=>tag(m)?.id===id).is_system,false);
});
test('延迟隐藏保存失败恢复暂留',async()=>{
    const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);await engine.run();
    const ids=[...engine.state().grace.ids];adapter.failAt=5;adapter.c.chat.push(...[8,9,10,11].map(i=>story(i)));await engine.tick();
    assert.ok(engine.state().grace);assert.ok(engine.state().error);assert.ok(ids.every(id=>!adapter.c.chat.find(m=>tag(m)?.id===id).is_system));
});
test('取消不提交模型结果',async()=>{
    const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);const reply=adapter.reply;
    adapter.reply=req=>{engine.cancel();return reply(req);};await assert.rejects(engine.run(),/取消/);assert.equal(engine.state().revision,0);
});
test('检查点失败不调用模型',async()=>{
    const adapter=new FakeAdapter(8);adapter.checkpoint=()=>{throw new Error('检查点失败');};const engine=new MemoryEngine(adapter);
    await assert.rejects(engine.run(),/检查点失败/);assert.equal(adapter.calls,0);
});
test('自动触发只执行一次普通大总结',async()=>{
    const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);
    engine.state().settings={autoEnabled:true,autoMessages:8,autoTokens:1};
    await engine.tick(false);assert.equal(adapter.calls,0);
    await engine.tick(true);assert.equal(engine.state().revision,1);assert.equal(tag(adapter.c.chat.at(-1)).mode,'ordinary');
    await engine.tick(true);assert.equal(engine.state().revision,1);
});
test('分卷未达到阈值时不调用模型',async()=>{
    const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);await assert.rejects(engine.run('archive'),/尚未解锁/);assert.equal(adapter.calls,0);
});
test('分卷直接保存模型全文，不进行程序压缩或目标容量重试',async()=>{
    const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);await engine.run();
    const old=adapter.c.chat.at(-1);engine.state().settings.archiveTokens=1;const raw=encode(archive(),'archive');adapter.reply=()=>raw;
    await engine.run('archive');assert.equal(adapter.c.chat.at(-1).mes,raw);assert.equal(old.is_system,true);
    assert.equal(adapter.calls,2);assert.equal(memoryOf(adapter.c.chat,engine.state()).raw,raw);
});
test('超出模型窗口时不调用模型或隐藏原文',async()=>{
    const adapter=new FakeAdapter(8);adapter.capacity=()=>10;const engine=new MemoryEngine(adapter);
    await assert.rejects(engine.run(),/超过容量/);assert.equal(adapter.calls,0);assert.equal(adapter.c.chat.some(m=>m.is_system),false);
});
test('撤销保留后续剧情并恢复旧总结',async()=>{
    const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);await engine.run();
    const old=adapter.c.chat.at(-1);adapter.c.chat.push(story(8),story(9));await engine.run();
    adapter.c.chat.push(story(10),story(11));await engine.undo();assert.equal(engine.state().activeId,tag(old).id);assert.equal(old.is_system,false);assert.equal(adapter.c.chat.at(-1).mes,'剧情 11');
});
test('删除来源后要求检查点分支恢复',async()=>{
    const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);await engine.run();adapter.c.chat.splice(0,1);await assert.rejects(engine.undo(),/原消息已删除/);
});
test('重复点击不会创建并行总结',async()=>{
    const adapter=new FakeAdapter(8);const reply=adapter.reply;let started,release;const waiting=new Promise(r=>{started=r;});
    adapter.reply=async req=>{started();await new Promise(r=>{release=r;});return reply(req);};
    const engine=new MemoryEngine(adapter);const task=engine.run();await waiting;await assert.rejects(engine.run(),/等待/);release();await task;assert.equal(engine.state().revision,1);
});
test('未知数据版本和错误设置拒绝覆盖',()=>{
    const adapter=new FakeAdapter(2);adapter.c.chatMetadata[KEY]={schemaVersion:999};assert.throws(()=>new MemoryEngine(adapter).state(),/版本不兼容/);
    assert.throws(()=>validateSettings({...DEFAULTS,autoMessages:-1}));assert.throws(()=>validateSettings({...DEFAULTS,autoEnabled:'true'}));
});
test('服务器保存被吞掉时读回能发现',async()=>{
    const c={chat:[story(0)],chatMetadata:{[KEY]:blankState()},chatId:'one',characters:[{name:'A',avatar:'a.png'}],characterId:0,getRequestHeaders:()=>({}),saveChat:async()=>{}};ensureIds(c.chat);
    const adapter=new TavernAdapter(()=>c,async()=>({ok:true,json:async()=>[{chat_metadata:{}},story(1)]}));
    await assert.rejects(adapter.saveVerified(adapter.capture()),/读回/);
});
test('检查点有独立 integrity 且读回成功',async()=>{
    const c={chat:[story(0)],chatMetadata:{integrity:'parent',[KEY]:blankState()},chatId:'one',characters:[{name:'A',avatar:'a.png'}],characterId:0,getRequestHeaders:()=>({}),saveChat:async()=>{}};ensureIds(c.chat);let sent;
    const adapter=new TavernAdapter(()=>c,async(endpoint,args)=>{if(endpoint.endsWith('/save')){sent=JSON.parse(args.body);return{ok:true};}return{ok:true,json:async()=>clone(sent.chat)};});
    assert.equal(await adapter.checkpoint(adapter.capture(),'op'),'one - INTERSTELLAR op');assert.notEqual(sent.chat[0].chat_metadata.integrity,'parent');assert.equal(c.chatMetadata.integrity,'parent');
});
test('旧版强制 JSON 设置不影响新的 YAML 请求',async()=>{
    let args;const adapter=new TavernAdapter(()=>({generateRaw:async value=>{args=value;return'原文';}}));
    await adapter.generate(buildRequest('ordinary',{}),{...DEFAULTS,structuredOutput:true});
    assert.equal(args.jsonSchema,undefined);assert.equal(args.systemPrompt,ORDINARY_PROMPT);
});
test('入口可作为 ESM 加载',async()=>{
    const before=globalThis.addEventListener;globalThis.addEventListener=()=>{};
    try{await import('../index.js');}finally{globalThis.addEventListener=before;}
});

test('自动迁移精确旧默认提示词，保留用户自定义内容',async()=>{
    const { migratePromptSettings }=await import('../src/prompts.js');
    const source=await fs.readFile(new URL('../src/prompts.js',import.meta.url),'utf8');
    const oldOrdinary=JSON.parse(source.match(/const OLD_ORDINARY = (.*);/)[1]);
    const oldArchive=JSON.parse(source.match(/const OLD_ARCHIVE = (.*);/)[1]);
    const migrated=migratePromptSettings({ordinaryPrompt:oldOrdinary,archivePrompt:oldArchive,structuredOutput:true});
    assert.equal(migrated.ordinaryPrompt,'');assert.equal(migrated.archivePrompt,'');assert.equal(migrated.structuredOutput,undefined);
    assert.equal(migratePromptSettings({ordinaryPrompt:'我的自定义提示词'}).ordinaryPrompt,'我的自定义提示词');
});
test('旧版总结原文可作为新模型输入，升级不改写旧消息',async()=>{
    const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);await engine.run();
    const previous=adapter.c.chat.at(-1);const legacy='<details><summary>旧总结</summary>完整旧历史</details>';
    const {digest}=await import('../src/model.js');
    previous.mes=legacy;tag(previous).renderHash=await digest(legacy);
    tag(previous).memory={schemaVersion:1,revision:1,timeline:[],volumes:[],world:{},details:[]};
    adapter.c.chat.push(story(8),story(9));await engine.run();
    assert.equal(JSON.parse(adapter.lastRequest.prompt[0].content).previousSummary,legacy);
    assert.equal(previous.mes,legacy);assert.equal(previous.is_system,true);assert.equal(engine.state().revision,2);
});
test('原生界面挂载一次，设置没有 JSON 输出或消息皮肤选项',async()=>{
    const before=globalThis.document;
    class Node{
        constructor(name){this.tagName=name;this.children=[];this.listeners={};this.textContent='';this.id='';}
        append(...nodes){for(const node of nodes){node.parent=this;this.children.push(node);}}
        prepend(node){node.parent=this;this.children.unshift(node);}
        setAttribute(name,value){this[name]=value;}
        addEventListener(name,handler){this.listeners[name]=handler;}
        get isConnected(){return this===doc.body||!!this.parent?.isConnected;}
    }
    const walk=node=>[node,...node.children.flatMap(walk)];
    const doc={body:new Node('body'),createElement:name=>new Node(name),getElementById:id=>walk(doc.body).find(n=>n.id===id)};
    const toolbar=new Node('div');toolbar.id='form_sheld';const form=new Node('div');form.id='send_form';toolbar.append(form);const extensions=new Node('div');extensions.id='extensions_settings2';doc.body.append(toolbar,extensions);globalThis.document=doc;
    try{
        const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);const popups=[];
        adapter.c.Popup=class{static show={confirm:async()=>true};constructor(content){this.content=content;popups.push(content);}async show(){doc.body.append(this.content);return true;}};
        adapter.c.POPUP_TYPE={DISPLAY:1};
        const {MemoryUI}=await import('../src/ui.js');const ui=new MemoryUI(engine);ui.mount();ui.mount();assert.equal(toolbar.children.length,1);assert.equal(form.children.length,1);assert.equal(form.children[0].id,'interstellar-memory-dock');assert.equal(extensions.children.length,1);
        await ui.settings();const panel=popups.at(-1);
        assert.ok(!walk(panel).some(n=>n.tagName==='select'||n.textContent.includes('JSON Schema')));
        const save=walk(panel).find(n=>n.textContent==='保存设置');await save.listeners.click();
        assert.equal(engine.state().settings.ordinaryPrompt,ORDINARY_PROMPT);
        assert.equal(engine.state().settings.archivePrompt,ARCHIVE_PROMPT);
        engine.running=true;
        engine.stats=async()=>({count:8,tokens:100,memoryTokens:0,revision:0,error:'',pending:true});
        await ui.open();
        assert.ok(walk(popups.at(-1)).some(n=>n.textContent==='正在整理并等待模型返回，请稍候…'));
        engine.running=false;
        await ui.open();
        assert.ok(walk(popups.at(-1)).some(n=>n.textContent==='上次操作中断，请先恢复。'));
        await ui.refresh();
    }finally{globalThis.document=before;}
});


test('空闲时不受残留生成事件标志影响',()=>{
    const before=globalThis.document;globalThis.document={body:{dataset:{}}};
    try{const adapter=new TavernAdapter(()=>({streamingProcessor:null}));adapter.generating=true;assert.equal(adapter.busy(),false);}
    finally{globalThis.document=before;}
});
test('提示词预演结束后可直接开始普通大总结',async()=>{
    const before=globalThis.document;globalThis.document={body:{dataset:{}}};
    try{
        const adapter=new FakeAdapter(8);
        const status=new TavernAdapter(()=>({streamingProcessor:{isFinished:true,isStopped:false}}));status.generating=true;
        adapter.busy=()=>status.busy();
        const engine=new MemoryEngine(adapter);await engine.run();assert.equal(adapter.calls,1);assert.equal(engine.state().revision,1);
    }finally{globalThis.document=before;}
});
test('真实原生生成、UI 生成和活动流式输出仍会拦截总结',()=>{
    const before=globalThis.document;globalThis.document={body:{dataset:{}}};
    try{
        const context={streamingProcessor:null};const adapter=new TavernAdapter(()=>context);
        adapter.nativeIsGenerating=()=>true;assert.equal(adapter.busy(),true);
        adapter.nativeIsGenerating=()=>false;globalThis.document.body.dataset.generating='true';assert.equal(adapter.busy(),true);
        delete globalThis.document.body.dataset.generating;context.streamingProcessor={isFinished:false,isStopped:false};assert.equal(adapter.busy(),true);
    }finally{globalThis.document=before;}
});
test('已完成或已停止的流式处理器不会造成永久忙碌',()=>{
    const before=globalThis.document;globalThis.document={body:{dataset:{}}};
    try{
        const context={streamingProcessor:{isFinished:true,isStopped:false}};const adapter=new TavernAdapter(()=>context);
        assert.equal(adapter.busy(),false);context.streamingProcessor={isFinished:false,isStopped:true};assert.equal(adapter.busy(),false);
    }finally{globalThis.document=before;}
});
test('总结结束释放自己的 UI 锁，但不清除真实原生生成状态',()=>{
    const before=globalThis.document;let activated=0;
    globalThis.document={body:{dataset:{}},getElementById:()=>null};
    try{
        const adapter=new TavernAdapter(()=>({deactivateSendButtons(){},activateSendButtons(){activated++;},streamingProcessor:null}));
        adapter.nativeIsGenerating=()=>false;adapter.lock()();assert.equal(activated,1);
        adapter.nativeIsGenerating=()=>true;adapter.lock()();assert.equal(activated,1);
    }finally{globalThis.document=before;}
});


test('默认输出上限为 65000，升级旧默认但保留其他自定义值',async()=>{
    const {migratePromptSettings}=await import('../src/prompts.js');
    assert.equal(DEFAULTS.responseTokens,65000);
    assert.equal(migratePromptSettings({responseTokens:16384}).responseTokens,65000);
    assert.equal(migratePromptSettings({responseTokens:32000}).responseTokens,32000);
    let args;const adapter=new TavernAdapter(()=>({generateRaw:async a=>{args=a;return'原文';}}));
    await adapter.generate(buildRequest('ordinary',{}),DEFAULTS);
    assert.equal(args.responseLength,65000);
});


test('普通总结接受提示词中的平铺范围布局，正文完全不变',()=>{
    const doc=ordinary();Object.assign(doc,doc.总结范围);doc.总结范围=null;
    Object.assign(doc,doc.当前世界状态);doc.当前世界状态=null;
    const raw=encode(doc);assert.equal(parseResult(raw,'ordinary',YAML).raw,raw);
});
test('分卷总结接受平铺范围、当前卷和整理检查，不重排内容',()=>{
    const doc=archive();Object.assign(doc,doc.整理范围);doc.整理范围=null;
    Object.assign(doc,doc.当前卷);doc.当前卷=null;Object.assign(doc,doc.整理检查);doc.整理检查=null;
    const raw=encode(doc,'archive');assert.equal(parseResult(raw,'archive',YAML).raw,raw);
});
test('真实流程可提交完整平铺 YAML',async()=>{
    const adapter=new FakeAdapter(8);const doc=ordinary();Object.assign(doc,doc.总结范围);doc.总结范围=null;
    const raw=encode(doc);adapter.reply=()=>raw;const engine=new MemoryEngine(adapter);await engine.run();
    assert.equal(adapter.c.chat.at(-1).mes,raw);assert.equal(engine.state().revision,1);assert.equal(adapter.c.chat.filter(isStory).length,4);
});
test('失败响应原文保留在恢复记录，不隐藏来源',async()=>{
    const adapter=new FakeAdapter(8);const raw='<星间大总结>\na: [\n</星间大总结>';adapter.reply=()=>raw;
    const engine=new MemoryEngine(adapter);await assert.rejects(engine.run(),/YAML/);
    assert.equal(engine.state().pending.responseRaw,raw);assert.equal(adapter.c.chat.some(m=>m.is_system),false);
});

test('1.14 实时生成标志在运行与结束后均立即更新',()=>{
    const core={is_send_press:false};const read=generationStateFrom(core);
    assert.equal(read(),false);core.is_send_press=true;assert.equal(read(),true);
    core.is_send_press=false;assert.equal(read(),false);
});
test('新版优先使用核心 isGenerating，未知核心保留 UI 回退',()=>{
    let busy=false;const read=generationStateFrom({is_send_press:true,isGenerating:()=>busy});
    assert.equal(read(),false);busy=true;assert.equal(read(),true);
    assert.equal(generationStateFrom({}),undefined);
});
test('启动检测准确报告缺失功能而不是只判断版本号',()=>{
    const issues=compatibilityIssues({},{});
    assert.ok(issues.includes('saveChat'));assert.ok(issues.includes('yaml.parseDocument'));
    assert.ok(issues.includes('eventTypes.GENERATION_STOPPED'));
});
for (const version of ['1.14.0','1.15.0','1.16.0','1.17.0','1.18.0','1.19.0']) {
    test(version+' 官方源码具备扩展需要的接口、事件及隐藏语义',async()=>{
        const matrix=JSON.parse(await fs.readFile(new URL('../docs/compatibility-matrix.json',import.meta.url),'utf8'));
        const contract=matrix.versions.find(v=>v.version===version);assert.ok(contract);
        for(const [name,present] of Object.entries({...contract.contextFields,...contract.events})) assert.equal(present,true,name);
        assert.equal(contract.messageArrayPrompt,true);assert.equal(contract.yaml,true);assert.equal(contract.hiddenFilter,true);
    });
}
for (const version of ['1.14.0','1.18.0','1.19.0']) {
    test(version+' 适配器模拟完成检查点、读回、普通总结、延迟隐藏和分卷',async()=>{
        const oldDocument=globalThis.document,oldTavern=globalThis.SillyTavern;
        globalThis.document={body:{dataset:{}},getElementById:()=>null,querySelectorAll:()=>[]};
        globalThis.SillyTavern={libs:{yaml:YAML}};
        try {
            const store=new Map();let renders=0;const sent=[];
            const eventTypes=Object.fromEntries(['APP_READY','CHAT_CHANGED','MESSAGE_SENT','MESSAGE_RECEIVED','MESSAGE_EDITED',
                'MESSAGE_DELETED','MESSAGE_SWIPED','GENERATION_ENDED','GENERATION_STOPPED'].map(key=>[key,key]));
            const c={chat:Array.from({length:8},(_,i)=>story(i)),chatMetadata:{},chatId:'one',characterId:0,
                characters:[{name:'AI',avatar:'ai.png'}],mainApi:'openai',chatCompletionSettings:{openai_max_context:1000000},
                getRequestHeaders:()=>({}),getTokenCountAsync:async text=>Math.ceil(text.length/4),
                saveChat:async()=>{store.set(c.chatId,[{chat_metadata:clone(c.chatMetadata)},...clone(c.chat)]);},
                printMessages:async()=>{renders++;},openCharacterChat:async()=>{},
                eventTypes,eventSource:{on(){},emit(){},removeListener(){}},
                Popup:class{static show={confirm:async()=>true};},POPUP_TYPE:{DISPLAY:1},
                generateRaw:async args=>{sent.push(args);return args.systemPrompt===ARCHIVE_PROMPT?encode(archive(),'archive'):encode(ordinary());}};
            assert.deepEqual(compatibilityIssues(c,{yaml:YAML}),[]);
            const adapter=new TavernAdapter(()=>c,async(endpoint,args)=>{
                const body=JSON.parse(args.body);assert.equal(body.avatar_url,'ai.png');
                if(endpoint==='/api/chats/save') {store.set(body.file_name,clone(body.chat));return{ok:true,json:async()=>version==='1.14.0'?{result:'ok'}:{ok:true}};}
                assert.equal(endpoint,'/api/chats/get');return{ok:true,json:async()=>clone(store.get(body.file_name))};
            },async()=>({getRegexedString:text=>text,regex_placement:{USER_INPUT:1,AI_OUTPUT:2}}));
            const core=version==='1.14.0'?{is_send_press:false}:{isGenerating:()=>false};
            adapter.nativeIsGenerating=generationStateFrom(core);
            const engine=new MemoryEngine(adapter);await engine.run();
            assert.equal(engine.state().revision,1);assert.equal(c.chat.filter(isStory).length,4);
            assert.equal(c.chat.at(-1).mes,encode(ordinary()));assert.ok(store.size>=2);
            assert.equal(sent[0].responseLength,65000);assert.equal(sent[0].systemPrompt,ORDINARY_PROMPT);
            c.chat.push(...[8,9,10,11].map(i=>story(i)));await engine.tick();
            assert.ok(c.chat.slice(0,8).every(m=>m.is_system));
            const previous=c.chat.find(m=>tag(m)?.kind==='summary');assert.equal(previous.is_system,false);
            engine.state().settings.archiveTokens=1;await engine.run('archive');
            assert.equal(previous.is_system,true);assert.equal(c.chat.at(-1).mes,encode(archive(),'archive'));
            assert.equal(c.chat.at(-1).is_system,false);assert.ok(renders>=3);
            assert.ok(store.get('one').at(-1).mes.includes('<星间卷宗>'));
        } finally {globalThis.document=oldDocument;globalThis.SillyTavern=oldTavern;}
    });
}

test('总结默认读取发送正则，设置校验拒绝无效开关',()=>{
    assert.equal(DEFAULTS.usePromptRegex,true);
    assert.throws(()=>validateSettings({...DEFAULTS,usePromptRegex:'true'}));
});
test('原生正则按当前可发送聊天深度和用户/AI 类型执行，不修改原文',async()=>{
    const calls=[];const chat=[story(0),{...story(99),is_system:true},story(1),
        {mes:'完整旧总结',is_user:false,is_system:false,extra:{[KEY]:{kind:'summary'}}},story(2)];
    const before=JSON.stringify(chat);let loads=0;
    const adapter=new TavernAdapter(()=>({}),undefined,async()=>{loads++;return{regex_placement:{USER_INPUT:1,AI_OUTPUT:2},
        getRegexedString:(text,placement,options)=>{calls.push({text,placement,...options});return '处理后 '+text;}};});
    const out=await adapter.promptMessages(chat,[chat[0],chat[2],chat[4]],DEFAULTS);
    assert.deepEqual(calls.map(x=>[x.placement,x.depth,x.isPrompt]),[[1,3,true],[2,2,true],[1,0,true]]);
    assert.ok(out.every(x=>x.text.startsWith('处理后 ')));assert.equal(JSON.stringify(chat),before);
    await adapter.promptMessages(chat,[chat[4]],DEFAULTS);assert.equal(loads,1);
});
test('工具消息按普通聊天支持情况参与正则深度',async()=>{
    const chat=[story(0),{...story(99),is_system:true,extra:{tool_invocations:[]}},story(1)];
    let supported=false;const depths=[];
    const adapter=new TavernAdapter(()=>({isToolCallingSupported:()=>supported}),undefined,async()=>({regex_placement:{USER_INPUT:1,AI_OUTPUT:2},
        getRegexedString:(text,_,opts)=>{depths.push(opts.depth);return text;}}));
    await adapter.promptMessages(chat,[chat[0]],DEFAULTS);supported=true;
    await adapter.promptMessages(chat,[chat[0]],DEFAULTS);assert.deepEqual(depths,[1,2]);
});
test('切换预设后读取当前规则，模块缓存不缓存处理结果',async()=>{
    const chat=[story(0)];let current='预设甲';
    const adapter=new TavernAdapter(()=>({}),undefined,async()=>({regex_placement:{USER_INPUT:1,AI_OUTPUT:2},getRegexedString:()=>current}));
    assert.equal((await adapter.promptMessages(chat,chat,DEFAULTS))[0].text,'预设甲');
    current='预设乙';assert.equal((await adapter.promptMessages(chat,chat,DEFAULTS))[0].text,'预设乙');
});
test('关闭正则按原文读取，不加载引擎；空选区不加载引擎',async()=>{
    const chat=[story(0)];const adapter=new TavernAdapter(()=>({}),undefined,async()=>{throw Error('不得调用');});
    assert.equal((await adapter.promptMessages(chat,chat,{...DEFAULTS,usePromptRegex:false}))[0].text,chat[0].mes);
    assert.deepEqual(await adapter.promptMessages(chat,[],DEFAULTS),[]);
});
test('正则加载失败不默默回退到超长原文',async()=>{
    const chat=[story(0)];const adapter=new TavernAdapter(()=>({}),undefined,async()=>{throw Error('加载失败');});
    await assert.rejects(adapter.promptMessages(chat,chat,DEFAULTS),/无法加载酒馆发送正则/);
});
test('Token 统计与实际模型材料都使用处理后楼层，原文及检查点不变',async()=>{
    const adapter=new FakeAdapter(8);const raw=adapter.c.chat.map(m=>m.mes);
    adapter.promptMessages=async(chat,messages,settings)=>messages.map(message=>({message,text:settings.usePromptRegex?'摘要':message.mes}));
    const engine=new MemoryEngine(adapter);const stats=await engine.stats();
    assert.equal(stats.tokens,await adapter.tokens(adapter.c.chat.map(m=>(m.is_user?'用户':'AI')+': 摘要').join('\n\n')));
    assert.equal(stats.usePromptRegex,true);await engine.run();
    const input=JSON.parse(adapter.lastRequest.prompt[0].content);
    assert.ok(input.newMessages.every(m=>m.text==='摘要'));assert.deepEqual(adapter.c.chat.slice(0,8).map(m=>m.mes),raw);
    const checkpoint=adapter.store.get(engine.state().lastOperation.checkpoint);
    assert.equal(JSON.stringify(checkpoint.chat.map(m=>m.mes)),JSON.stringify(raw));
    assert.equal(engine.state().lastOperation.sourceMode,'prompt-regex');
});
test('自动触发按正则后 Token 判断，原文再长也不提前触发',async()=>{
    const adapter=new FakeAdapter(8);adapter.c.chat.forEach(m=>{m.mes='正文'.repeat(5000);});
    adapter.promptMessages=async(chat,messages)=>messages.map(message=>({message,text:'短摘要'}));
    const engine=new MemoryEngine(adapter);engine.state().settings={autoEnabled:true,autoMessages:8,autoTokens:200};
    await engine.tick(true);assert.equal(adapter.calls,0);assert.equal(engine.state().revision,0);
    engine.state().settings.autoTokens=1;await engine.tick(true);assert.equal(adapter.calls,1);
});
test('正则将所有楼层过滤为空时停止生成且不隐藏',async()=>{
    const adapter=new FakeAdapter(8);adapter.promptMessages=async(chat,messages)=>messages.map(message=>({message,text:''}));
    const engine=new MemoryEngine(adapter);await assert.rejects(engine.run(),/处理后为空/);
    assert.equal(adapter.calls,0);assert.equal(engine.state().revision,0);assert.equal(adapter.c.chat.some(m=>m.is_system),false);
});
test('已有星间记忆和用户锁定材料完整提供，原始输入开关可恢复',async()=>{
    const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);await engine.run();
    const previous=adapter.c.chat.at(-1).mes;adapter.c.chat.push(story(8),story(9));
    engine.state().settings.lockedText='锁定原话';engine.state().settings.usePromptRegex=false;
    adapter.promptMessages=async(chat,messages,settings)=>messages.map(message=>({message,text:settings.usePromptRegex?'正则摘要':message.mes}));
    await engine.run();const input=JSON.parse(adapter.lastRequest.prompt[0].content);
    assert.equal(input.previousSummary,previous);assert.equal(input.lockedRecords,'锁定原话');
    assert.deepEqual(input.newMessages.map(m=>m.text),['剧情 8','剧情 9']);
});
test('处理输入和统计期间修改来源会在生成及保存检查点前中止',async()=>{
    const adapter=new FakeAdapter(8);const originalTokens=adapter.tokens.bind(adapter);
    adapter.tokens=async text=>{if(text.includes('newMessages'))adapter.c.chat[0].mes='期间被编辑';return originalTokens(text);};
    const engine=new MemoryEngine(adapter);await assert.rejects(engine.run(),/已变化/);
    assert.equal(adapter.calls,0);assert.equal(adapter.store.size,0);assert.equal(adapter.c.chat.some(m=>m.is_system),false);
});

test('通用外部记忆读取有效槽、过滤条件和宏，不改动槽位',async()=>{
    const slots={memory:{value:'约定 {{char}}',position:1,depth:99,role:0,filter:async()=>true},
        blocked:{value:'禁止读',position:1,filter:async()=>false},none:{value:'未启用',position:-1}};
    const out=await readExternalMemory({extensionPrompts:slots,substituteParams:s=>s.replace('{{char}}','甲')},{},null);
    assert.equal(out.length,1);assert.equal(out[0].text,'约定 甲');assert.equal(slots.memory.value,'约定 {{char}}');
});
test('柏宝书公开 API 补足旧历史与状态，保留不完整覆盖信息',async()=>{
    const calls=[];const handle={chatId:'one',groupId:null,chat:[story(0),story(1)]};
    const api={apiVersion:1,getSnapshot:()=>({chat:{id:'one',groupId:null},state:{地点:'港口'},coverage:{complete:false,missingAiFloors:[1]}}),
        getHistory:args=>{calls.push(args);return{relativeText:'之前的誓言',coverage:{complete:false,missingAiFloors:[1]}};}};
    const out=await readExternalMemory({},handle,api);assert.equal(out.length,2);
    assert.equal(out[0].text,'之前的誓言');assert.equal(out[0].coverage.complete,false);
    assert.equal(calls[0].before,2);assert.ok(out[1].text.includes('港口'));
});
test('柏宝书标准注入已齐全时不重复读取公开 API',async()=>{
    const c={extensionPrompts:{baibai_book_memory_history:{value:'历史',position:1},baibai_book_memory_state:{value:'状态',position:1}}};
    const out=await readExternalMemory(c,{}, {apiVersion:1,getSnapshot(){throw Error('不应调用');}});assert.equal(out.length,2);
});
test('拒绝读取属于其他聊天的柏宝书记忆',async()=>{
    await assert.rejects(readExternalMemory({}, {chatId:'one'}, {apiVersion:1,getSnapshot:()=>({chat:{id:'two'}})}),/不属于当前聊天/);
});
test('外部记忆进入实际总结材料与容量统计，仍不改写提示词',async()=>{
    const adapter=new FakeAdapter(8);adapter.externalMemory=async()=>[{source:'其他插件',text:'早期承诺'}];
    const engine=new MemoryEngine(adapter);const stats=await engine.stats();assert.ok(stats.externalTokens>0);
    await engine.run();assert.equal(JSON.parse(adapter.lastRequest.prompt[0].content).externalMemory[0].text,'早期承诺');
    assert.equal(adapter.lastRequest.systemPrompt,ORDINARY_PROMPT);
});
test('外部记忆开关关闭时不读取提示槽和公开 API',async()=>{
    const c={};Object.defineProperty(c,'extensionPrompts',{get(){throw Error('不应读取');}});
    const adapter=new TavernAdapter(()=>c);assert.deepEqual(await adapter.externalMemory({...DEFAULTS,includeExternalMemory:false}),[]);
});
test('有效标签可在用户或 AI 消息中检测，空模板、多标签及隐藏消息不接管',()=>{
    const raw=encode(ordinary());const chat=[{...story(0),mes:raw},{...story(1),mes:'说明\n'+raw+'\n结束'},
        {...story(2),mes:'<星间大总结>模板</星间大总结>'},{...story(3),mes:raw+raw},
        {...story(4),mes:raw,is_system:true}];
    const report=scanTaggedSummaries(chat,YAML);assert.equal(report.candidates.length,2);assert.equal(report.invalid.length,2);
    assert.equal(report.candidates[1].raw,raw);
});
async function manualFixture(count=8,user=false,mode='ordinary',wrapper=false) {
    const adapter=new FakeAdapter(count);const raw=encode(mode==='archive'?archive():ordinary(),mode);
    adapter.c.chat.push({...story(count,user),mes:wrapper?'说明\n'+raw+'\n完毕':raw});
    const engine=new MemoryEngine(adapter);return{adapter,engine,raw,index:count};
}
async function adoptFixture(fixture,start=0,end=fixture.index-1) {
    const scan=await fixture.engine.scanManual();return fixture.engine.adoptManual({index:fixture.index,start,end,fingerprint:scan.fingerprint});
}
for(const user of [false,true])test((user?'用户粘贴':'AI 输出')+' 手动总结在原楼接管，不重发、不复制、不改正文',async()=>{
    const f=await manualFixture(8,user,'ordinary',true);const before=f.adapter.c.chat[f.index].mes;
    await adoptFixture(f);assert.equal(f.adapter.calls,0);assert.equal(f.adapter.c.chat.length,9);
    assert.equal(f.adapter.c.chat[f.index].mes,before);assert.equal(f.adapter.c.chat[f.index].is_user,user);
    assert.equal(f.engine.state().revision,1);assert.equal(tag(f.adapter.c.chat[f.index]).memory.raw,f.raw);
    assert.equal(f.adapter.c.chat.filter(isStory).length,4);assert.equal(f.adapter.c.chat[f.index].is_system,false);
    f.adapter.c.chat.push(...[9,10,11,12].map(i=>story(i)));await f.engine.tick();
    assert.ok(f.adapter.c.chat.slice(0,8).every(m=>m.is_system));assert.equal(f.adapter.c.chat[f.index].is_system,false);
});
test('扫描未确认前不改元数据、不隐藏、不调用模型',async()=>{
    const f=await manualFixture();const before=JSON.stringify(f.adapter.c.chat),metadata=JSON.stringify(f.adapter.c.chatMetadata);await f.engine.scanManual();
    assert.equal(JSON.stringify(f.adapter.c.chat),before);assert.equal(JSON.stringify(f.adapter.c.chatMetadata),metadata);assert.equal(f.adapter.saves,0);assert.equal(f.adapter.calls,0);
});
test('手动覆盖范围可修改，仅管理确认范围，摘要后的新消息不被隐藏',async()=>{
    const f=await manualFixture();await adoptFixture(f,2,5);
    f.adapter.c.chat.push(...[9,10,11,12].map(i=>story(i)));await f.engine.tick();
    assert.ok(f.adapter.c.chat.slice(2,6).every(m=>m.is_system));
    assert.ok([0,1,6,7,8,9,10,11,12].every(i=>!f.adapter.c.chat[i].is_system));
});
test('扫描后楼层或正文发生变化时拒绝按旧范围接管',async()=>{
    const f=await manualFixture();const scan=await f.engine.scanManual();f.adapter.c.chat[0].mes='编辑后的正文';
    await assert.rejects(f.engine.adoptManual({index:8,start:0,end:7,fingerprint:scan.fingerprint}),/请重新扫描/);
    assert.equal(f.adapter.saves,0);assert.equal(f.engine.state().revision,0);assert.equal(f.adapter.c.chat.some(m=>m.is_system),false);
});
for(const failAt of [2,3])test('手动接管第 '+failAt+' 次保存失败可恢复，原手动总结不被删改或隐藏',async()=>{
    const f=await manualFixture();f.adapter.failAt=failAt;await assert.rejects(adoptFixture(f),/保存失败/);
    assert.equal(f.engine.state().revision,0);assert.equal(f.adapter.c.chat.some(m=>m.is_system),false);
    assert.equal(tag(f.adapter.c.chat[8]).kind,undefined);assert.ok(f.engine.state().pending);
    await f.engine.recover();assert.equal(f.engine.state().pending,null);assert.equal(f.adapter.c.chat[8].mes,f.raw);
    assert.equal(tag(f.adapter.c.chat[8]).kind,undefined);assert.equal(f.adapter.c.chat[8].is_system,false);
});
test('撤销手动接管保留后续消息及原手动总结，恢复先前隐藏状态',async()=>{
    const f=await manualFixture();await adoptFixture(f);f.adapter.c.chat.push(story(9),story(10));await f.engine.undo();
    assert.equal(f.engine.state().revision,0);assert.equal(f.adapter.c.chat.length,11);
    assert.equal(f.adapter.c.chat[8].mes,f.raw);assert.equal(tag(f.adapter.c.chat[8]).kind,undefined);
    assert.equal(f.adapter.c.chat.some(m=>m.is_system),false);
});
test('已继续聊天四层再接管时直接结束暂留，始终保护总结',async()=>{
    const f=await manualFixture();f.adapter.c.chat.push(...[9,10,11,12].map(i=>story(i)));await adoptFixture(f);
    assert.equal(f.engine.state().grace,null);assert.ok(f.adapter.c.chat.slice(0,8).every(m=>m.is_system));
    assert.ok(f.adapter.c.chat.slice(8).every(m=>!m.is_system));
});
test('手动卷宗可接管为现有记忆，不触发新的模型分卷生成',async()=>{
    const f=await manualFixture(8,false,'archive');await adoptFixture(f);
    assert.equal(tag(f.adapter.c.chat[8]).mode,'archive');assert.equal(f.adapter.calls,0);assert.equal(f.engine.state().revision,1);
});
test('首楼即粘贴总结时可接管，不需要虚构覆盖正文',async()=>{
    const f=await manualFixture(0,true);await adoptFixture(f,0,-1);
    assert.equal(f.engine.state().revision,1);assert.equal(f.adapter.c.chat.length,1);assert.equal(f.engine.state().grace,null);
});
test('手动总结接替旧总结，继承旧覆盖并可被下一次普通总结接替',async()=>{
    const adapter=new FakeAdapter(8);const engine=new MemoryEngine(adapter);await engine.run();const old=adapter.c.chat.at(-1);
    adapter.c.chat.push(story(9),{...story(10,false),mes:encode(ordinary())});
    const f={adapter,engine,index:10};await adoptFixture(f);assert.equal(old.is_system,true);
    const manual=adapter.c.chat[10];adapter.c.chat.push(story(11),story(12));await engine.run();
    assert.equal(manual.is_system,true);assert.equal(engine.state().revision,3);
});
test('手动总结完成后只提示一次，不自动额外发起大总结',async()=>{
    const f=await manualFixture();let notices=0;f.adapter.notify=()=>{notices++;};
    f.engine.state().settings={autoEnabled:true,autoMessages:1,autoTokens:1};
    await f.engine.tick(true);await f.engine.tick(true);assert.equal(notices,1);assert.equal(f.adapter.calls,0);
    assert.equal(f.adapter.c.chat.some(m=>m.is_system),false);
});

test('只有外部历史且无新增正文时也可迁入星间记忆',async()=>{
    const adapter=new FakeAdapter(0);adapter.externalMemory=async()=>[{source:'旧记忆',text:'历史承诺'}];
    const engine=new MemoryEngine(adapter);await engine.run();assert.equal(engine.state().revision,1);
    assert.equal(JSON.parse(adapter.lastRequest.prompt[0].content).newMessages.length,0);
    assert.equal(adapter.c.chat.length,1);assert.equal(engine.state().grace,null);
});
test('手动接管前检查点失败不改变原消息或隐藏状态',async()=>{
    const f=await manualFixture();f.adapter.checkpoint=()=>{throw Error('检查点失败');};
    await assert.rejects(adoptFixture(f),/检查点失败/);assert.equal(f.engine.state().revision,0);
    assert.equal(f.adapter.c.chat.some(m=>m.is_system),false);assert.equal(tag(f.adapter.c.chat[8]).kind,undefined);
});
test('手动接管范围不能越过总结本身，已接管消息不被重复扫描',async()=>{
    const f=await manualFixture();let scan=await f.engine.scanManual();
    await assert.rejects(f.engine.adoptManual({index:8,start:0,end:8,fingerprint:scan.fingerprint}),/覆盖范围/);
    await adoptFixture(f);scan=await f.engine.scanManual();assert.equal(scan.candidates.length,0);
});

export async function runTests() {
    const results=[];
    for(const {name,run} of tests){try{await run();results.push({name,pass:true});}catch(error){results.push({name,pass:false,error:error.stack});}}
    return{total:results.length,passed:results.filter(x=>x.pass).length,results};
}
if(typeof process!=='undefined'&&process.argv[1]?.endsWith('run.mjs')){
    const report=await runTests();for(const result of report.results)console.log((result.pass?'PASS ':'FAIL ')+result.name+(result.error?'\n'+result.error:''));
    console.log(report.passed+'/'+report.total+' passed');if(report.passed!==report.total)process.exitCode=1;
}
