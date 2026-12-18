// React hook/DOM contract test; real Chromium screenshots are a separate QA step.
import fs from 'node:fs'
import vm from 'node:vm'
import assert from 'node:assert/strict'
let plugin,mounted,current,hook=0,effects=[],uuid=0,failSubmit=true
const cells=new Map(),requests=[],timers=new Map()
const windowEvents = new Map()
const sample={taskId:'task-current',goal:'修复构建并核对产物',cwd:'D:/project',state:'REVIEW_REQUIRED',revision:7,activeRunId:'run-current',history:[{runId:'run-old',attempt:1,outcome:'error',result:{text:'先前失败'}}],run:{runId:'run-current',attempt:2,sessionId:'session-live',outcome:'completed',hostStopReason:'completed',evidenceHash:'evidence-7',verification:{status:'passed',checks:[{kind:'file',path:'dist/app.js',passed:true}],artifacts:[{path:'dist/app.js',bytes:17,hash:'hash'}]},review:{verdict:'approve',summary:'已核对'},result:{text:'构建产物已生成'}}}
sample.acceptance=['主体识别清楚'];sample.qualityProfile='visual'
let task=structuredClone(sample)
const measurement = (value, known, unknown) => ({value,known,unknown})
const coverage = {rate:null,passed:0,assessed:0,unknown:1,unknownRepairs:0,excluded:{pending:0,cancelled:0,unverified:0,missing:1}}
const metrics = {schemaVersion:1,groups:[
 {projectKey:'project-a',cwd:'D:/project',executionMode:'direct',taskCount:2,firstPass:{...coverage,rate:1,passed:1,assessed:1},finalFailures:measurement(0,1,1),repairRounds:measurement(null,0,2),timing:{executionMs:measurement(1250,1,1)},usage:{dsh:{inputTokens:measurement(0,1,1)}}},
 {projectKey:'project-a',cwd:'d:/PROJECT',executionMode:'planned',taskCount:1,firstPass:coverage},
 {projectKey:'project-b',cwd:'D:/other',executionMode:'reviewed',taskCount:1,firstPass:coverage,consultations:{automatic:{count:1,completed:1,failed:0,unknown:0,usage:{inputTokens:measurement(15,1,0)}}}},
],unattributed:{tasks:{missingProject:1,missingMode:2,legacy:3},consultationCoverage:'partial',consultations:{manual:{count:1,completed:1,failed:0,unknown:0}}}}
let metricsOffline = false
let metricsDelay
function holdNextMetrics() {
 let finish
 metricsDelay = new Promise(resolve=>{finish=resolve})
 return finish
}
const React={
 Fragment:'fragment',createElement:(type,props,...children)=>({type,props:props||{},children}),
 useState(value){const data=cells.get(current),i=hook++;if(!(i in data))data[i]=value;return [data[i],next=>{data[i]=typeof next==='function'?next(data[i]):next}]},
 useRef(value){const data=cells.get(current),i=hook++;return data[i]||(data[i]={current:value})},useCallback:fn=>fn,
 useEffect(fn,deps){const data=cells.get(current),i=hook++,prev=data[i];if(!prev||!deps||deps.some((d,j)=>d!==prev.deps[j])){data[i]={deps,cleanup:prev?.cleanup};effects.push(()=>{data[i].cleanup?.();data[i].cleanup=fn()})}},
}
const sandbox={window:{__ModuleLoader__:{load(def){plugin=def.factory(()=>React)}},confirm:()=>true,addEventListener:(name,fn)=>windowEvents.set(name,fn),removeEventListener:name=>windowEvents.delete(name)},document:{createElement:()=>({setAttribute(){},remove(){}}),head:{appendChild(){}}},AbortController,setTimeout,clearTimeout,setInterval:fn=>{const id=timers.size+1;timers.set(id,fn);return id},clearInterval:id=>timers.delete(id),crypto:{randomUUID:()=>`test-key-${++uuid}`},Date,Promise,console,
fetch:async(url,options={})=>{
 const json=(value,status=200)=>({ok:status<400,json:async()=>value})
 if(!options.body)return json({ok:true,projects:[]})
 const body=JSON.parse(options.body);requests.push(body)
 if(body.action==='metrics'){
   assert.equal(url,'/api/dsh-codex-bridge.v2.task-workbench')
   assert.equal(options.credentials,'same-origin')
   assert.deepEqual(Object.keys(body),['action'])
   if (metricsDelay) {
     const delay = metricsDelay
     metricsDelay = null
     if (await delay === 503) return json({ok:false,error:'fixture-offline'},503)
   }
   return metricsOffline ? json({ok:false,error:'fixture-offline'},503) : json({ok:true,value:metrics})
 }
 if(body.action==='consult'){
   assert.equal(url,'/api/dsh-codex-bridge.v2.page')
   return json({ok:true,kind:body.kind,value:{answer:'按旧快照验证'},meta:{inputTokens:12,outputTokens:7}})
 }
 if(body.action==='list')return json({ok:true,value:{tasks:[task],nextCursor:null}})
 if(body.action==='get'){
   if(body.taskId==='task-missing')return json({ok:false,error:'task-not-found'},404)
   if(body.taskId==='task-outside-page')return json({ok:true,value:{...task,taskId:body.taskId,goal:'工作台翻页前也能打开'}})
   return json({ok:true,value:task})
 }
 if(body.action==='events')return json({ok:true,value:{events:[{seq:1,eventId:'e',at:1,type:'run.finished'}]}})
 if(body.action==='diagnose')return json({ok:true,value:{version:'2.0.0-rc.1',hostNode:'v24',store:{status:'healthy'},capabilities:{state:true,controlledVerification:false},liveAcceptance:'not-verified'}})
 if(body.action==='submit'){if(failSubmit){failSubmit=false;throw Error('connection lost')}return json({ok:true,value:task})}
 if(body.action==='review')return json({ok:true,value:{...task,state:body.decision==='accept'?'SUCCEEDED':'REVIEW_REQUIRED'}})
 if(body.action==='answer')return json({ok:true,value:{...task,state:'RUNNING'}})
 if(body.action==='cancel')return json({ok:true,value:{...task,state:'CANCEL_REQUESTED'}})
 if(body.action==='retry'){if(!sandbox.retryFailed){sandbox.retryFailed=true;task={...task,activeRunId:'run-third',run:{...task.run,attempt:3}};throw Error('retry response lost')}return json({ok:true,value:task})}
 if(body.action==='repair_node'){task={...task,workflow:{...task.workflow,repairsUsed:1}};if(!sandbox.repairFailed){sandbox.repairFailed=true;throw Error('repair response lost')}return json({ok:true,value:task})}
  if(body.action==='reconcile')return json({ok:true,value:task})
 if(body.action==='importLegacy')return json({ok:true,value:{imported:1}})
 return json({ok:false,error:'unexpected'},500)
}}
vm.runInNewContext(fs.readFileSync(new URL('../client.js',import.meta.url),'utf8'),sandbox)
plugin.apply({slots:{inject(_,fn){fn()},register(def,fn){if(def.name==='main')mounted=fn;return ()=>{}}},get(name){return this[name]},effect(fn){fn()}})
const root=mounted()
function render(type,props={}){current=type;if(!cells.has(type))cells.set(type,[]);hook=0;effects=[];const tree=type(props);effects.forEach(fn=>fn());return tree}
function walk(node,out=[]){if(Array.isArray(node))node.forEach(n=>walk(n,out));else if(node&&typeof node==='object'){out.push(node);walk(node.children,out)}return out}
const button=(tree,label)=>{const node=walk(tree).find(n=>n.type==='button'&&n.children[0]===label);assert.ok(node,'missing button '+label);return node}
const flush=()=>new Promise(r=>setImmediate(r))
let tree=render(root.type);button(tree,'任务').props.onClick();tree=render(root.type)
const panel=tree.type,props=tree.props
const view=()=>render(panel,props)
tree=view();await flush();tree=view()
assert.equal(requests.filter(r=>['submit','cancel','review','answer','importLegacy','retry'].includes(r.action)).length,0,'mount must be read-only')
walk(tree).find(n=>n.props.className?.includes('cbt-task')).props.onClick();await flush();tree=view();await flush();tree=view()
assert.ok(JSON.stringify(tree).includes('hash'))
assert.ok(JSON.stringify(tree).includes('主体识别清楚'),'criteria must display without a plan')
assert.ok(JSON.stringify(tree).includes('视觉与动画'))
assert.equal(button(tree,'接受当前结果').props.disabled,true)
const check=walk(tree).find(n=>n.type==='input'&&n.props.type==='checkbox');check.props.onChange({target:{checked:true}});tree=view()
button(tree,'接受当前结果').props.onClick();await flush();tree=view()
const review=requests.find(r=>r.action==='review');assert.equal(review.expectedRevision,7);assert.equal(review.evidenceHash,'evidence-7');assert.equal(review.runId,'run-current')
button(tree,'Run 1').props.onClick();tree=view();assert.ok(JSON.stringify(tree).includes('先前失败'));assert.ok(!walk(tree).some(n=>n.type==='button'&&n.children[0]==='接受当前结果'))
button(tree,'当前运行').props.onClick();tree=view()
button(tree,'创建修复 Run').props.onClick();await flush();tree=view();button(tree,'刷新').props.onClick();await flush();tree=view();await flush();tree=view();assert.equal(button(tree,'创建修复 Run').props.disabled,false);button(tree,'创建修复 Run').props.onClick();await flush();tree=view();const retries=requests.filter(r=>r.action==='retry');assert.equal(retries.length,2);assert.equal(retries[0].idempotencyKey,retries[1].idempotencyKey)
button(tree,'新建任务').props.onClick();tree=view()
walk(tree).find(n=>n.type==='select'&&n.children.some(child=>child&&child.props&&child.props.value==='visual')).props.onChange({target:{value:'visual'}});tree=view()
const goal=walk(tree).find(n=>n.type==='textarea'&&n.props.required);goal.props.onChange({target:{value:'幂等提交'}});tree=view()
assert.ok(walk(tree).some(n=>n.type==='input'&&n.props.type==='number'&&n.props.max===7200));walk(tree).find(n=>n.type==='input'&&n.props.placeholder==='例如 max，须获授权').props.onChange({target:{value:'max'}});tree=view();
walk(tree).find(n=>n.type==='form').props.onSubmit({preventDefault(){}});await flush();tree=view();assert.ok(JSON.stringify(tree).includes('test-key-2'))
walk(tree).find(n=>n.type==='form').props.onSubmit({preventDefault(){}});await flush();tree=view()
const submits=requests.filter(r=>r.action==='submit');assert.equal(submits.length,2);assert.equal(submits[0].idempotencyKey,submits[1].idempotencyKey);assert.equal(submits[0].timeoutMs,undefined);assert.equal(submits[0].reasoningEffort,'max');assert.equal(submits[0].executionMode,'direct');assert.equal(submits[0].qualityProfile,'visual');assert.equal(submits[0].review,undefined);assert.equal(submits[0].plan,undefined)
button(tree,'诊断').props.onClick();await flush();tree=view();assert.ok(JSON.stringify(tree).includes('not-verified'))
// Refresh picks up a real question; selected labels and current requestId are sent together.
task={...task,state:'WAITING_INPUT',run:{...task.run,question:{requestId:'latest-question',questions:[{id:'q',question:'选择继续方式',options:[{label:'继续'},{label:'停止'}]}]}}}
button(tree,'刷新').props.onClick();await flush();tree=view();await flush();tree=view()
walk(tree).find(n=>n.type==='input'&&n.props.type==='radio').props.onChange();tree=view()
walk(tree).find(n=>n.type==='form'&&walk(n).some(n=>n.type==='button'&&n.children[0]==='回答并继续')).props.onSubmit({preventDefault(){}});await flush();tree=view()
const answer=requests.find(r=>r.action==='answer');assert.equal(answer.requestId,'latest-question');assert.deepEqual(answer.answers[0].selected,['继续'])
task={...sample,taskId:'workflow-parent',kind:'workflow',state:'WORKFLOW_PAUSED',run:{...sample.run,issue:{message:'alpha需要修复'}},workflow:{phase:'paused',parallelism:2,repairsUsed:0,maxRepairs:1,nodes:[{id:'alpha',goal:'修改A模块',state:'FAILED',childTaskId:'child-alpha',childState:'FAILED',dependsOn:[],writePaths:['src/a'],error:{message:'节点验证失败'}}]}}
button(tree,'刷新').props.onClick();await flush();tree=view();await flush();tree=view()
assert.ok(JSON.stringify(tree).includes('修改A模块'));assert.ok(JSON.stringify(tree).includes('src/a'))
assert.ok(!walk(tree).some(n=>n.type==='button'&&n.children[0]==='创建修复 Run'),'parent must not bypass node repair budget')
button(tree,'修复节点 alpha').props.onClick();await flush();tree=view()
button(tree,'刷新').props.onClick();await flush();tree=view();await flush();tree=view()
assert.equal(button(tree,'修复节点 alpha').props.disabled,false,'uncertain accepted repair must remain replayable at the budget boundary')
button(tree,'修复节点 alpha').props.onClick();await flush();tree=view()
const nodeRepairs=requests.filter(r=>r.action==='repair_node');assert.equal(nodeRepairs.length,2);assert.equal(nodeRepairs[0].idempotencyKey,nodeRepairs[1].idempotencyKey);assert.equal(nodeRepairs[0].nodeId,'alpha')
assert.ok(requests.filter(r=>r.action==='list').every(r=>r.rootsOnly===true))
const lookup = async id => {
  walk(tree).find(n=>n.type==='input'&&n.props.placeholder==='粘贴 Codex 回执里的 taskId').props.onChange({target:{value:id}})
  tree=view()
  walk(tree).find(n=>n.type==='form'&&walk(n).some(n=>n.type==='button'&&n.children[0]==='按编号打开')).props.onSubmit({preventDefault(){}})
  await flush();tree=view()
}
await lookup('task-outside-page')
assert.ok(JSON.stringify(tree).includes('工作台翻页前也能打开'))
await lookup('task-missing')
assert.ok(JSON.stringify(tree).includes('找不到这个任务编号'))
assert.ok(JSON.stringify(tree).includes('工作台翻页前也能打开'),'a bad lookup must preserve the previously selected task')
const metricRequests = () => requests.filter(r=>r.action==='metrics').length
assert.equal(metricRequests(),0,'collapsed metrics are never polled')
const summaryPanel = walk(tree).find(n=>n.type==='details'&&n.props.onToggle)
const exposed = {open:true}
summaryPanel.props.onToggle({target:exposed,currentTarget:exposed})
summaryPanel.props.onToggle({target:exposed,currentTarget:exposed})
await flush();tree=view()
assert.equal(metricRequests(),1,'concurrent reads coalesce')
const rows = () => walk(tree).filter(n=>n.type==='dt'||n.type==='dd').map(n=>n.children[0])
assert.ok(rows().includes('0（已知 1，未知 1）'),'an observation of zero remains visible')
assert.ok(rows().includes('未知（已知 0，未知 2）'))
assert.ok(rows().includes(`${(1.25).toLocaleString()} 秒（已知 1，未知 1）`))
assert.ok(rows().includes(`${(1).toLocaleString(undefined,{style:'percent',maximumFractionDigits:1})}（1 / 1，首轮结论未知 1）`))
assert.ok(walk(tree).some(n=>n.type==='summary'&&n.children[0]==='自动咨询（1 次）'))
assert.ok(walk(tree).some(n=>n.type==='summary'&&n.children[0]==='手动咨询（1 次）'))
assert.equal(walk(tree).filter(n=>n.type==='h3'&&/project/i.test(n.children[0])).length,1,'project key groups path aliases')
const openedPanel = walk(tree).find(n=>n.type==='details'&&n.props.onToggle)
openedPanel.props.onToggle({target:{open:true},currentTarget:exposed})
for (const tick of timers.values()) tick()
await flush();tree=view()
assert.equal(metricRequests(),1,'nested toggles and task polling must not fetch metrics')
metricsOffline = true
button(tree,'刷新统计').props.onClick()
await flush();tree=view()
assert.equal(metricRequests(),2)
assert.ok(JSON.stringify(tree).includes('正在显示上次成功读取的数据'))
assert.ok(rows().includes('0（已知 1，未知 1）'))
metricsOffline = false
windowEvents.get('online')()
await flush();tree=view()
assert.equal(metricRequests(),3)
assert.ok(!JSON.stringify(tree).includes('无法读取协作统计'))
assert.ok(JSON.stringify(tree).includes('工作台翻页前也能打开'))

const reconnectStart = requests.length
let finishMetrics = holdNextMetrics()
button(tree,'刷新统计').props.onClick()
tree=view()
assert.equal(button(tree,'刷新统计').props.disabled,true)
windowEvents.get('online')()
windowEvents.get('online')()
assert.equal(metricRequests(),4,'online events must wait for the in-flight read')
finishMetrics(503)
await flush();tree=view()
assert.equal(metricRequests(),5,'online events during a failed read must queue one retry')
assert.deepEqual(requests.slice(reconnectStart).map(r=>r.action),['metrics','metrics'])
assert.ok(!JSON.stringify(tree).includes('无法读取协作统计'))
assert.equal(button(tree,'刷新统计').props.disabled,false)
assert.ok(rows().includes('0（已知 1，未知 1）'))

finishMetrics = holdNextMetrics()
button(tree,'刷新统计').props.onClick()
windowEvents.get('online')()
exposed.open = false
openedPanel.props.onToggle({target:exposed,currentTarget:exposed})
windowEvents.get('online')()
finishMetrics(503)
await flush();tree=view()
assert.equal(metricRequests(),6,'closing metrics drops the queued recovery')

finishMetrics = holdNextMetrics()
exposed.open = true
openedPanel.props.onToggle({target:exposed,currentTarget:exposed})
windowEvents.get('online')()
button(tree,'返回会话').props.onClick()
tree=render(root.type)
for (const cell of cells.get(panel)) cell?.cleanup?.()
cells.delete(panel)
assert.ok(!windowEvents.has('online'),'unmount removes the recovery listener')
finishMetrics(503)
await flush()
assert.equal(metricRequests(),7,'unmount drops the queued recovery')

button(tree,'专家咨询').props.onClick()
const advisor=render(root.type)
const consultView=()=>render(advisor.type,advisor.props)
tree=consultView()
assert.equal(requests.filter(r=>r.action==='consult').length,0)
walk(tree).find(n=>n.type==='textarea'&&n.props.required).props.onChange({target:{value:'旧规则应该怎么验证？'}})
tree=consultView()
const consult=walk(tree).find(n=>n.type==='form')
consult.props.onSubmit({preventDefault(){}})
consult.props.onSubmit({preventDefault(){}})
await flush();tree=consultView()
assert.equal(requests.filter(r=>r.action==='consult').length,1)
assert.equal(requests.find(r=>r.action==='consult').prompt,'旧规则应该怎么验证？')
assert.equal(walk(tree).find(n=>n.type.name==='ConsultResult').props.value.answer,'按旧快照验证')
console.log('PASS: task workbench state, idempotent submissions, guarded review, question relay, and per-project metrics with read-only reconnect.')
