'use strict';
// 退回整改授权侧复验：同主体个人网点范围、个人运营分派强制、报名改派新经办。
const {test}=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
const PNG='iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWMQt7cQt7dggFAADxICOY+6F6cAAAAASUVORK5CYII=';
async function setup(){
 const {createServer}=require('../server/index.cjs');
 const app=createServer({dbPath:':memory:',env:{NODE_ENV:'test',ADAPTER_MODE:'mock'}});
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
 const url='http://127.0.0.1:'+app.server.address().port;
 const req=async(route,{token,body,key,method}={})=>{
  const r=await fetch(url+route,{method:method||(body?'POST':'GET'),headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{})},body:body?JSON.stringify(body):undefined});
  const ct=r.headers.get('content-type')||'';
  return {status:r.status,body:ct.includes('json')?await r.json():await r.text()};
 };
 const login=async actor=>(await req('/api/auth/dev',{body:{actor}})).body.data.token;
 const command=(token,command,payload,key=randomUUID())=>req('/api/commands',{token,body:{command,payload},key});
 const smsLogin=async mobile=>{const send=(await req('/api/auth/sms/send',{body:{mobile}})).body.data;const session=(await req('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile}})).body.data;await req('/api/identity/profile',{token:session.token,body:{email:mobile+'@example.com'}});return session;};
 return {app,url,req,login,command,smsLogin,close:async()=>{await new Promise(r=>app.server.close(r));app.store.close();}};
}
async function activateStaff(f,manager,actor,username){
 const issued=await f.req('/api/auth/activation',{token:manager,body:{actor,username}});
 assert.equal(issued.status,200,JSON.stringify(issued.body));
 const activated=await f.req('/api/auth/activate',{body:{token:issued.body.data.token,password:'Scope-Password-12345'}});
 assert.equal(activated.status,200,JSON.stringify(activated.body));
 return activated.body.data.token;
}
async function openOrg(f,{organization,principals}){
 const manager=await f.login('manager');
 await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1980000,reason:'授权整改定价'}});
 const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'授权整改导入',rows:principals.map(([managerName,mobile])=>({organization,managerName,mobile}))}})).body.data;
 assert.equal(preview.errorCount,0,JSON.stringify(preview));
 const commit=(await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
 const orgId=commit.rows[0].organizationId;
 const partners=[];
 for(const [name,mobile] of principals)partners.push(await f.smsLogin(mobile));
 const owner=partners[0];
 const order=(await f.req('/api/franchise/orders',{token:owner.token,body:{ownerId:orgId},key:'scope-order-'+randomUUID()})).body.data;
 await f.req('/api/franchise/orders/'+order.id+'/pay',{token:owner.token,body:{simulation:true},key:'scope-pay-'+randomUUID()});
 await f.req('/api/franchise/orders/'+order.id+'/pay/simulate',{token:owner.token,body:{outcome:'success'}});
 const confirmed=await f.req('/api/franchise/admin/orders/'+order.id+'/confirm',{token:manager,body:{}});
 assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));
 return {manager,orgId,partners};
}
async function newOutlet(f,manager,partnerToken,name,address){
 const submitted=await f.command(partnerToken,'request.submit',{type:'newOutlet',data:{name,address}});
 assert.equal(submitted.status,200,JSON.stringify(submitted.body));
 const approved=await f.command(manager,'review.request',{id:submitted.body.data.result.id,decision:'approve',note:'直审通过'});
 assert.equal(approved.status,200,JSON.stringify(approved.body));
 return approved.body.data.result.data.createdOutletId;
}
async function publishCourse(f,manager,name,outletIds){
 const program=(await f.req('/api/catalog/programs',{token:manager,body:{name:name+'项目',reason:'授权整改样例'}})).body.data;
 await f.req('/api/catalog/programs/'+program.id+'/status',{token:manager,body:{status:'published'}});
 const course=(await f.req('/api/catalog/courses',{token:manager,body:{programId:program.id,name:name+'课程',reason:'授权整改样例',materials:{required:[],optional:['其他材料']}}})).body.data;
 await f.req('/api/catalog/courses/'+course.id+'/status',{token:manager,body:{status:'published',applicableOutlets:outletIds}});
 return {program,course};
}
test('B1 同主体两名负责人按个人网点范围看列表/详情/附件/审批，首店获批前锁定',async()=>{
 const f=await setup();
 try{
  const {manager,orgId,partners}=await openOrg(f,{organization:'授权范围主体',principals:[['范围负责人甲','13700001001'],['范围负责人乙','13700001002']]});
  // 首家网点获批前：学员申请入口锁定
  const locked=await f.req('/api/enrollments',{token:partners[0].token});
  assert.equal(locked.status,409);
  assert.equal(locked.body.error.code,'ENROLLMENT_LOCKED');
  const outletA=await newOutlet(f,manager,partners[0].token,'范围授权网点甲','模拟市范围路甲1号');
  const outletB=await newOutlet(f,manager,partners[1].token,'范围授权网点乙','模拟市范围路乙1号');
  // 总部给两名负责人分别授权不同网点
  const accounts=(await f.req('/api/franchise/accounts',{token:manager})).body.data.items.filter(a=>a.ownerId===orgId);
  const accountA=accounts.find(a=>a.managerName==='范围负责人甲'),accountB=accounts.find(a=>a.managerName==='范围负责人乙');
  assert.ok(accountA&&accountB,'同主体两名负责人各自账号');
  assert.equal((await f.req('/api/franchise/admin/accounts/'+accountA.id+'/outlets',{token:manager,body:{outlets:[outletA],reason:'仅负责甲网点'}})).status,200);
  assert.equal((await f.req('/api/franchise/admin/accounts/'+accountB.id+'/outlets',{token:manager,body:{outlets:[outletB],reason:'仅负责乙网点'}})).status,200);
  // 学员在甲网点报名并上传材料
  const {program,course}=await publishCourse(f,manager,'范围授权',[outletA]);
  const student=await f.smsLogin('13500006001');
  const upload=await f.req('/api/enrollment-materials',{token:student.token,body:{name:'范围材料.png',type:'image/png',base64:PNG,purpose:'enrollment-material'}});
  assert.equal(upload.status,201,JSON.stringify(upload.body));
  const submitted=await f.req('/api/enrollments',{token:student.token,body:{outletId:outletA,programId:program.id,courseId:course.id,name:'范围学员',materials:[{requirement:null,fileIds:[upload.body.data.id]}]},key:'scope-enr-'+randomUUID()});
  assert.equal(submitted.status,201,JSON.stringify(submitted.body));
  const enrollmentId=submitted.body.data.id;
  // 列表：甲看得到，乙的范围内没有该报名
  const listA=(await f.req('/api/enrollments',{token:partners[0].token})).body.data;
  assert.ok(listA.items.some(x=>x.id===enrollmentId),'甲负责人列表包含本网点报名');
  assert.equal(listA.firstApprovedOutlet,outletA);
  const listB=(await f.req('/api/enrollments',{token:partners[1].token})).body.data;
  assert.equal(listB.items.some(x=>x.id===enrollmentId),false,'乙负责人列表不含他人授权网点报名');
  // 详情/附件：乙均被拒
  assert.equal((await f.req('/api/enrollments/'+enrollmentId,{token:partners[1].token})).status,404);
  assert.equal((await f.req('/api/files/'+upload.body.data.id,{token:partners[1].token})).status,403);
  const detailA=await f.req('/api/enrollments/'+enrollmentId,{token:partners[0].token});
  assert.equal(detailA.status,200);
  assert.equal((await f.req('/api/files/'+upload.body.data.id,{token:partners[0].token})).status,200);
  // 审批：乙不能办甲网点申请；甲可退回
  const denied=await f.req('/api/enrollments/'+enrollmentId+'/review',{token:partners[1].token,body:{action:'return',note:'越权处理'}});
  assert.equal(denied.status,403);
  assert.match(denied.body.error.message,/获授权网点/);
  const returned=await f.req('/api/enrollments/'+enrollmentId+'/review',{token:partners[0].token,body:{action:'return',note:'请补充清晰材料'}});
  assert.equal(returned.status,200,JSON.stringify(returned.body));
  assert.equal(returned.body.data.status,'returned');
  // 三审：负责人已获个人分派后清空授权，也不能凭经办人身份保留原单/附件/审批。
  const assignedToA=await f.req('/api/enrollments/'+enrollmentId+'/reassign',{token:manager,body:{assigneeSubject:accountA.subject,reason:'先派甲负责人接办'}});
  assert.equal(assignedToA.status,200,JSON.stringify(assignedToA.body));
  assert.equal((await f.req('/api/enrollments/'+enrollmentId,{token:partners[0].token})).status,200);
  // 二审：显式清空个人网点授权后立即失去列表、原单、材料、审批和接办资格。
  const cleared=await f.req('/api/franchise/admin/accounts/'+accountA.id+'/outlets',{token:manager,body:{outlets:[],reason:'二审清空本人网点授权'}});
  assert.equal(cleared.status,200,JSON.stringify(cleared.body));
  assert.deepEqual(cleared.body.data.outletScope,[],'显式空集合保留为空数组');
  const lockedAgain=await f.req('/api/enrollments',{token:partners[0].token});
  assert.equal(lockedAgain.status,409);
  assert.equal(lockedAgain.body.error.code,'ENROLLMENT_LOCKED');
  assert.equal((await f.req('/api/enrollments/'+enrollmentId,{token:partners[0].token})).status,404);
  assert.equal((await f.req('/api/files/'+upload.body.data.id,{token:partners[0].token})).status,403);
  assert.equal((await f.req('/api/enrollments/'+enrollmentId+'/review',{token:partners[0].token,body:{action:'return',note:'清空后越权'}})).status,403);
  assert.equal((await f.req('/api/enrollments/'+enrollmentId+'/reassign',{token:manager,body:{assigneeSubject:accountA.subject,reason:'清空授权后不可接办'}})).status,403);
  // 恢复部分授权后同一原单重新可读；未配置范围的存量账号仍显示 null（沿用主体全部网点）。
  const restored=await f.req('/api/franchise/admin/accounts/'+accountA.id+'/outlets',{token:manager,body:{outlets:[outletA],reason:'恢复甲网点授权'}});
  assert.equal(restored.status,200);
  assert.deepEqual(restored.body.data.outletScope,[outletA]);
  assert.equal((await f.req('/api/enrollments/'+enrollmentId,{token:partners[0].token})).status,200);
  const legacy=(await f.req('/api/franchise/accounts',{token:manager})).body.data.items.find(a=>a.ownerId==='p2');
  assert.equal(legacy.outletScope,null,'未配置范围的存量账号与显式空集合区分');
 }finally{await f.close();}
});
test('B2 个人运营未受派不可审批，受派可办；中途改派后原经办失效',async()=>{
 const f=await setup();
 try{
  const manager=await f.login('manager'),partner=await f.login('partnerA');
  for(const subject of ['scope_ops_a','scope_ops_b'])await f.command(manager,'staff.create',{subject,name:subject,role:'ops',reason:'授权整改运营岗'});
  const opsA=await activateStaff(f,manager,'scope_ops_a','scope.ops.a'),opsB=await activateStaff(f,manager,'scope_ops_b','scope.ops.b');
  const today=f.app.store.settings().today;
  const submitted=await f.command(partner,'request.submit',{type:'statusChange',outlet:'cs',data:{status:'paused',effectiveDate:today,reason:'授权整改暂停'}});
  assert.equal(submitted.status,200,JSON.stringify(submitted.body));
  const requestId=submitted.body.data.result.id;
  const task=(await f.req('/api/collections/businessTasks',{token:manager})).body.data.items.find(x=>x.recordId===requestId&&x.status==='open');
  assert.ok(task,'申请生成待办');
  // 未分派给任何个人时，个人运营不能凭岗位直接办理
  const unassigned=await f.req('/api/commands',{token:opsB,key:'scope-unassigned',body:{command:'review.request',payload:{id:requestId,decision:'approve',note:'未受派尝试'}}});
  assert.equal(unassigned.status,403);
  assert.equal(unassigned.body.error.code,'PENDING_ASSIGNMENT');
  assert.match(unassigned.body.error.message,/未分派给本人/);
  // 分派给甲后，乙仍不可办，甲可办
  const assigned=await f.command(manager,'task.assign',{id:task.id,assigneeRole:'ops',assigneeUserId:'scope_ops_a',note:'派运营甲办理'});
  assert.equal(assigned.status,200,JSON.stringify(assigned.body));
  const stillBlocked=await f.req('/api/commands',{token:opsB,key:'scope-peer',body:{command:'review.request',payload:{id:requestId,decision:'approve',note:'同岗越权尝试'}}});
  assert.equal(stillBlocked.status,403);
  assert.equal(stillBlocked.body.error.code,'FORBIDDEN');
  assert.match(stillBlocked.body.error.message,/其他办理人/);
  const approved=await f.req('/api/commands',{token:opsA,key:'scope-approve',body:{command:'review.request',payload:{id:requestId,decision:'approve',note:'受派办理'}}});
  assert.equal(approved.status,200,JSON.stringify(approved.body));
  assert.equal(approved.body.data.result.status,'approved');
  // 第二单先派甲再改派乙：原经办立即失效，乙可办
  const second=await f.command(partner,'request.submit',{type:'statusChange',outlet:'cs',data:{status:'open',effectiveDate:today,reason:'授权整改恢复'}});
  assert.equal(second.status,200,JSON.stringify(second.body));
  const secondId=second.body.data.result.id;
  const secondTask=(await f.req('/api/collections/businessTasks',{token:manager})).body.data.items.find(x=>x.recordId===secondId&&x.status==='open');
  assert.ok(secondTask);
  await f.command(manager,'task.assign',{id:secondTask.id,assigneeRole:'ops',assigneeUserId:'scope_ops_a',note:'先派运营甲'});
  const handed=await f.command(manager,'task.assign',{id:secondTask.id,assigneeRole:'ops',assigneeUserId:'scope_ops_b',note:'中途改派运营乙'});
  assert.equal(handed.status,200,JSON.stringify(handed.body));
  const originalBlocked=await f.req('/api/commands',{token:opsA,key:'scope-original',body:{command:'review.request',payload:{id:secondId,decision:'approve',note:'原经办尝试'}}});
  assert.equal(originalBlocked.status,403);
  assert.equal(originalBlocked.body.error.code,'FORBIDDEN');
  assert.match(originalBlocked.body.error.message,/其他办理人/);
  const handedDone=await f.req('/api/commands',{token:opsB,key:'scope-handed',body:{command:'review.request',payload:{id:secondId,decision:'approve',note:'改派后办理'}}});
  assert.equal(handedDone.status,200,JSON.stringify(handedDone.body));
 }finally{await f.close();}
});
test('B3 报名改派给已激活运营，任务可见且由新经办完成；原负责人仍可回看',async()=>{
 const f=await setup();
 try{
  const {manager,partners}=await openOrg(f,{organization:'改派报名主体',principals:[['改派负责人','13700002001']]});
  const partner=partners[0];
  const outletId=await newOutlet(f,manager,partner.token,'改派报名网点','模拟市改派路1号');
  const {program,course}=await publishCourse(f,manager,'改派报名',[outletId]);
  const student=await f.smsLogin('13500007001');
  const submitted=await f.req('/api/enrollments',{token:student.token,body:{outletId,programId:program.id,courseId:course.id,name:'改派学员'},key:'reassign-enr-'+randomUUID()});
  assert.equal(submitted.status,201,JSON.stringify(submitted.body));
  const enrollmentId=submitted.body.data.id;
  // 两名运营：一名接办，一名同岗对照
  for(const subject of ['reassign_ops','reassign_peer'])await f.command(manager,'staff.create',{subject,name:subject,role:'ops',reason:'授权整改改派岗'});
  const ops=await activateStaff(f,manager,'reassign_ops','reassign.ops'),peer=await activateStaff(f,manager,'reassign_peer','reassign.peer');
  const reassigned=await f.req('/api/enrollments/'+enrollmentId+'/reassign',{token:manager,body:{assigneeSubject:'reassign_ops',reason:'按运营分工改派'}});
  assert.equal(reassigned.status,200,JSON.stringify(reassigned.body));
  assert.equal(reassigned.body.data.assignee.subject,'reassign_ops');
  assert.equal(reassigned.body.data.assigneeHistory.at(-1).reason,'按运营分工改派');
  // 新经办列表可见；同岗未受派不可见、不可查看详情
  const opsList=(await f.req('/api/enrollments',{token:ops})).body.data;
  assert.equal(opsList.scope,'assignee');
  assert.ok(opsList.items.some(x=>x.id===enrollmentId));
  const peerList=(await f.req('/api/enrollments',{token:peer})).body.data;
  assert.equal(peerList.items.some(x=>x.id===enrollmentId),false);
  assert.equal((await f.req('/api/enrollments/'+enrollmentId,{token:peer})).status,404);
  // 原负责人仍可回看；任务由新经办完成
  assert.equal((await f.req('/api/enrollments/'+enrollmentId,{token:partner.token})).status,200);
  const done=await f.req('/api/enrollments/'+enrollmentId+'/review',{token:ops,body:{action:'approve',note:'改派后核验通过'}});
  assert.equal(done.status,200,JSON.stringify(done.body));
  assert.equal(done.body.data.status,'approved');
  assert.ok(f.app.store.db.prepare('SELECT 1 FROM training_records WHERE enrollment_id=?').get(enrollmentId),'通过后关联培训记录');
  const studentView=(await f.req('/api/enrollments',{token:student.token})).body.data.items.find(x=>x.id===enrollmentId);
  assert.equal(studentView.status,'approved');
  const closedTask=f.app.store.db.prepare("SELECT status FROM businessTasks WHERE json_extract(data,'$.recordId')=? AND json_extract(data,'$.kind')='enrollment_review' ORDER BY rowid DESC LIMIT 1").get(enrollmentId);
  assert.notEqual(closedTask.status,'open','审核完成后报名待办关闭');
 }finally{await f.close();}
});