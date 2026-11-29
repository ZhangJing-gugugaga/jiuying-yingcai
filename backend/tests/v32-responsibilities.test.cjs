'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {openStore}=require('../server/storage.cjs');
const {repository}=require('../server/repository.cjs');
const {authentication}=require('../server/auth.cjs');
const core=require('../shared/core.cjs');

const today='2026-11-18';
const now='2026-11-18T04:00:00.000Z';
const report={outlet:'cs',month:'2026-10',revenue:100,orders:2,traffic:3,enroll:1,note:'经营说明'};
async function withStore(run){
 const store=openStore(':memory:');
 const repo=repository(store,{today:()=>today});
 const session=(actor,subject=actor,at=now)=>({actor,subject,now:at,today});
 const execute=(principal,command,payload)=>store.transaction(()=>{
  const state=repo.commandState(principal,command,payload);
  const result=core.execute(state,principal.actor,command,payload,{...principal,jobScope:state.__jobScope,requestId:'test-'+command});
  store.save(result.state,{before:state});
  return result.result;
 });
 const tasks=(actor,queue,params={})=>repo.taskList(session(actor),{queue,...params});
 const counts=actor=>Object.fromEntries(repo.taskOverview(session(actor)).items.map(x=>[x.queue,x.total]));
 try{await run({store,repo,session,execute,tasks,counts});}finally{store.close();}
}

test('four server counts track one persisted responsibility across report versions and finance',()=>withStore(({store,repo,session,execute,tasks,counts})=>{
 const manager=session('manager'),ops=session('ops'),finance=session('finance'),partner=session('partnerA');
 assert.deepEqual(counts('manager'),{ops:0,finance:0,partner:0,hq:0});
 const v1=execute(partner,'report.submit',report);
 execute(ops,'review.report',{id:v1.id,decision:'approve'});
 execute(partner,'report.correct',{id:v1.id,reason:'修正收入',correctionType:'field',fields:['revenue']});
 const v2=execute(partner,'report.submit',{...report,revenue:105});
 const firstReview=tasks('manager','ops').items[0];
 assert.equal(firstReview.recordId,v2.id);
 assert.equal(firstReview.dueAt,null);
 execute(ops,'review.report',{id:v2.id,decision:'return',note:'重新核实收入'});
 const returned=tasks('manager','partner').items[0];
 assert.equal(repo.detail('businessTasks',returned.id,partner).status,'open');
 assert.throws(()=>repo.taskDetail(session('partnerB'),returned.id),{code:'NOT_FOUND'});
 const message=repo.list('messages',partner).items.find(x=>x.recordId===v2.id&&x.taskId===returned.id);
 assert.ok(message);
 execute(partner,'message.read',{id:message.id});
 assert.equal(tasks('manager','partner').total,1);
 const v3=execute(partner,'report.submit',{...report,revenue:110});
 assert.equal(tasks('manager','partner').total,0);
 const nextReview=tasks('manager','ops').items[0];
 execute(ops,'review.report',{id:v3.id,decision:'approve'});
 const awaitingFinance=tasks('manager','finance').items[0];
 assert.notEqual(awaitingFinance.id,nextReview.id);
 assert.equal(awaitingFinance.recordId,v3.id);
 assert.equal(repo.taskDetail(manager,nextReview.id).status,'resolved');
 assert.equal(tasks('manager','ops').total,0);
 assert.throws(()=>repo.taskDetail(ops,awaitingFinance.id),{code:'NOT_FOUND'});
 assert.throws(()=>execute(ops,'review.report',{id:v3.id,decision:'approve'}),{code:'FORBIDDEN'});
 assert.throws(()=>store.db.prepare("INSERT INTO businessTasks SELECT 'duplicate',owner,outlet,status,month,version,current,amount_cents,data,created_at FROM businessTasks WHERE id=?").run(awaitingFinance.id),/UNIQUE constraint failed/);
 execute(finance,'review.report',{id:v3.id,decision:'approve'});
 assert.deepEqual(counts('manager'),{ops:0,finance:0,partner:0,hq:0});
 assert.equal(repo.reportContext(partner,report).currentApprovedVersion.id,v3.id);
}));

test('regional requests use current review outlet and metric grants on list, detail and mutation',()=>withStore(({repo,session,execute,counts})=>{
 const manager=session('manager'),region=session('regional','regional_tasks');
 execute(manager,'staff.create',{subject:region.subject,name:'区域负责人',role:'regional',grants:{outlets:['cs','zz'],metrics:['orders'],reviewOutlets:['cs']},reason:'区域审核范围'});
 execute(session('partnerA'),'report.submit',report);
 execute(session('partnerA'),'report.submit',{...report,outlet:'zz',enroll:null});
 const queue=repo.taskList(region,{queue:'ops'});
 assert.equal(queue.total,1);
 assert.equal(queue.items[0].outlet,'cs');
 assert.equal(repo.taskList(region,{queue:'ops',outlet:'zz'}).total,0);
 assert.throws(()=>repo.taskList(region,{queue:'finance'}),{code:'FORBIDDEN'});
 assert.equal(counts('manager').ops,2);
 execute(manager,'grant.revoke',{id:region.subject,reason:'离岗撤销'});
 assert.deepEqual(repo.taskOverview(region).items,[]);
 assert.throws(()=>repo.taskDetail(region,queue.items[0].id),{code:'NOT_FOUND'});
 assert.throws(()=>execute(region,'review.report',{id:queue.items[0].recordId,decision:'approve'}),{code:'FORBIDDEN'});
}));

test('headquarters assignments expire former access and preserve transfer history and explicit due time',()=>withStore(async ({store,repo,session,execute,tasks})=>{
 const manager=session('manager'),ops=session('ops','ops_task_assignee'),finance=session('finance','finance_task_assignee');
 const auth=authentication(store,{NODE_ENV:'test'});
 for(const p of [ops,finance]){
  execute(manager,'staff.create',{subject:p.subject,name:p.subject,role:p.actor,reason:'派单测试'});
  const invitation=auth.issueActivation(manager,{actor:p.subject});
  await auth.activate({token:invitation.token,password:'Local-Responsibility-fixture-only'});
 }
 const p={businessType:'outlets',businessId:'cs',title:'核对网点异常',note:'登记待核对事项',dueAt:'2026-11-18T12:00:00+08:00'};
 assert.throws(()=>execute(ops,'task.create',p),{code:'FORBIDDEN'});
 const row=execute(manager,'task.create',p),id=row.id;
 assert.equal(tasks('manager','hq').items[0].assigneeRole,'manager');
 assert.throws(()=>execute(manager,'task.create',p),{code:'DUPLICATE'});
 execute(manager,'task.assign',{id,assigneeRole:'ops',assigneeUserId:ops.subject,note:'交运营复核'});
 assert.equal(repo.taskDetail(ops,id).overdue,false);
 assert.equal(repo.taskDetail({...ops,now:'2026-11-18T04:00:01.000Z'},id).overdue,true);
 assert.throws(()=>repo.taskDetail(session('ops','someone_else'),id),{code:'NOT_FOUND'});
 assert.throws(()=>execute(ops,'task.update',{id,status:'in_progress',assignee:'someone_else',note:'越权转派'}),{code:'FORBIDDEN'});
 execute(manager,'task.assign',{id,assigneeRole:'finance',assigneeUserId:finance.subject,note:'转相应岗位'});
 assert.throws(()=>execute(ops,'task.complete',{id,note:'旧人尝试关闭'}),{code:'FORBIDDEN'});
 assert.throws(()=>repo.assertTaskReplay(ops,'task.complete',{id},{id}),{code:'NOT_FOUND'});
 execute(finance,'task.complete',{id,note:'处理完成'});
 assert.equal(tasks('manager','hq').total,0);
 const closed=repo.taskDetail(manager,id);
 assert.equal(closed.completedAt,now);
 assert.equal(closed.closeReason,'completed');
 assert.deepEqual(closed.transferHistory.map(e=>e.to.role),['ops','finance']);
 assert.throws(()=>store.db.prepare("UPDATE businessTasks SET data=json_remove(data,'$.transferHistory') WHERE id=?").run(id),/immutable/);
}));

test('新版网点申请待办：待审进总部管理层队列，补件回到加盟商，重提后回到管理层',()=>withStore(({repo,session,execute,tasks})=>{
 const partner=session('partnerA'),manager=session('manager');
 const req=execute(partner,'request.submit',{type:'newOutlet',data:{name:'待开点',province:'湖南',city:'长沙',district:'开福区',address:'地址',phone:'0731-1234',opening:'2026-11-01',coords:{lat:28,lng:113,source:'manual',coordinateSystem:'GCJ-02'},photo:{id:'file-fixture'}}});
 const initial=tasks('manager','hq').items[0];
 assert.equal(initial.assigneeRole,'manager');
 assert.equal(initial.recordId,req.id);
 execute(manager,'review.request',{id:req.id,decision:'supplement',note:'补交材料'});
 const supplement=tasks('manager','partner').items[0];
 assert.equal(supplement.recordId,req.id);
 execute(partner,'request.supplement',{id:req.id,note:'已补交'});
 assert.equal(tasks('manager','partner').total,0);
 assert.notEqual(tasks('manager','hq').items[0].id,initial.id);
 execute(manager,'review.request',{id:req.id,decision:'approve',note:'直审通过'});
 assert.equal(tasks('manager','hq').total,0);
}));
