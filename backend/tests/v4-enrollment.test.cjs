const {test}=require('node:test');const assert=require('node:assert/strict');const {randomUUID}=require('node:crypto');
let createServer;try{({createServer}=require('../server/index.cjs'));}catch{}
const PNG='iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWMQt7cQt7dggFAADxICOY+6F6cAAAAASUVORK5CYII=';
async function setup(){const {createServer}=require('../server/index.cjs');
 const app=createServer({dbPath:':memory:',env:{NODE_ENV:'test',ADAPTER_MODE:'mock'}});await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
 const url='http://127.0.0.1:'+app.server.address().port;
 const req=async(route,{token,body,key,method}={})=>{const r=await fetch(url+route,{method:method||(body?'POST':'GET'),headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{})},body:body?JSON.stringify(body):undefined});const ct=r.headers.get('content-type')||'';return {status:r.status,body:ct.includes('json')?await r.json():await r.text()};};
 const login=async actor=>(await req('/api/auth/dev',{body:{actor}})).body.data.token;
 const command=(token,command,payload,key=randomUUID())=>req('/api/commands',{token,body:{command,payload},key});
 const smsLogin=async mobile=>{const send=(await req('/api/auth/sms/send',{body:{mobile}})).body.data;const session=(await req('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile}})).body.data;await req('/api/identity/profile',{token:session.token,body:{email:mobile+'@example.com'}});return session;};
 return {app,url,req,login,command,smsLogin,close:async()=>{await new Promise(r=>app.server.close(r));app.store.close();}};
}
async function openedFranchise(f){
 const manager=await f.login('manager');
 await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1980000,reason:'初始价'}});
 const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'隔离导入报名主体',rows:[{organization:'报名主体',managerName:'报名负责人',mobile:'13600001001'}]}})).body.data;
 const commit=(await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
 const orgId=commit.rows[0].organizationId;
 const session=await f.smsLogin('13600001001');
 const order=(await f.req('/api/franchise/orders',{token:session.token,body:{ownerId:orgId},key:'enr-order-'+randomUUID()})).body.data;
 await f.req('/api/franchise/orders/'+order.id+'/pay',{token:session.token,body:{simulation:true},key:'enr-pay-'+randomUUID()});
 await f.req('/api/franchise/orders/'+order.id+'/pay/simulate',{token:session.token,body:{outcome:'success'}});
 await f.req('/api/franchise/admin/orders/'+order.id+'/confirm',{token:manager,body:{}});
 return {manager,partner:session,orgId};
}
test('R04 A06: 纯地址提交新网点，总管理员直审获批并开放招生',async()=>{const f=await setup();try{
 const {manager,partner}=await openedFranchise(f);
 const submitted=await f.command(partner.token,'request.submit',{type:'newOutlet',data:{name:'新建网点一',address:'模拟市模拟路99号',note:'地图无准确结果，先交地址'}});
 assert.equal(submitted.status,200,JSON.stringify(submitted.body));
 const requestId=submitted.body.data.result.id;
 // 一级管理员无权审批新增网点单
 const ops=await f.login('ops');
 const opsAttempt=await f.command(ops,'review.request',{id:requestId,decision:'approve'});
 assert.equal(opsAttempt.status,403,'新增网点单由总管理员直审');
 const approved=await f.command(manager,'review.request',{id:requestId,decision:'approve',note:'直审通过'});
 assert.equal(approved.status,200,JSON.stringify(approved.body));
 const outletId=approved.body.data.result.data.createdOutletId;
 const outlet=JSON.parse(f.app.store.db.prepare('SELECT data FROM outlets WHERE id=?').get(outletId).data);
 assert.equal(outlet.approvedAt,approved.body.data.state.today);
 assert.equal(outlet.status,'preparing');
 // 获批即开放招生：学员可看到该网点可报名（无课=空态）
 const student=await f.smsLogin('13500002001');
 const catalog=await f.req('/api/catalog?outlet='+outletId,{token:student.token});
 assert.equal(catalog.status,200);
 assert.deepEqual(catalog.body.data.courses,[]);
 // 获批前 partner 学员申请入口未解锁：先看首店获批前的列表
 const beforeUnlock=(await f.req('/api/enrollments',{token:partner.token})).body.data;
 assert.equal(beforeUnlock.firstApprovedOutlet,outletId,'首家获批网点已解锁学员申请');
}finally{await f.close();}});
test('R04: 历史网点原记录补审沿用网点ID；迁址待审暂停新报名',async()=>{const f=await setup();try{
 const {manager,partner}=await openedFranchise(f);
 // 历史网点：导入批建立后未审批（approvedAt 由迁移回填，这里构造一个未获批网点）
 f.app.store.db.prepare("UPDATE outlets SET data=json_remove(data,'$.approvedAt') WHERE id='cs'").run();
 const recheck=await f.command(manager,'request.submit',{type:'outletRecheck',data:{outletId:'cs',name:'长沙示范网点A',note:'历史网点原记录补审'}});
 assert.equal(recheck.status,200,JSON.stringify(recheck.body));
 const recheckId=recheck.body.data.result.id;
 const approved=await f.command(manager,'review.request',{id:recheckId,decision:'approve',note:'补审通过'});
 assert.equal(approved.status,200,JSON.stringify(approved.body));
 const cs=JSON.parse(f.app.store.db.prepare('SELECT data FROM outlets WHERE id=?').get('cs').data);
 assert.equal(cs.approvedAt,approved.body.data.state.today,'历史网点原ID补审通过');
 // 迁址：由 cs 所属主体（历史主体）发起，待审期间暂停新报名
 const p1login=await f.login('partnerA');
 const lc=await f.command(p1login,'request.submit',{type:'locationChange',outlet:'cs',data:{address:'模拟市新地址2号',reason:'迁址-隔离样例'}});
 assert.equal(lc.status,200,JSON.stringify(lc.body));
 const student=await f.smsLogin('13500003001');
 const blocked=await f.command(student.token,'request.submit',{type:'newOutlet',data:{}});
 assert.notEqual(blocked.status,200);
 const enrollmentTry=await f.req('/api/enrollments',{token:student.token,body:{outletId:'cs',programId:'none',courseId:'none',name:'学员'},key:'mig-enr-'+randomUUID()});
 assert.equal(enrollmentTry.status,409,'迁址待审网点暂停新报名');
}finally{await f.close();}});
test('R05 A07/A16: 学员报名、退回补件重提、通过关联唯一培训记录',async()=>{const f=await setup();try{
 const {manager,partner}=await openedFranchise(f);
 // 本主体新建网点并直审获批
 const outletReq=await f.command(partner.token,'request.submit',{type:'newOutlet',data:{name:'报名测试网点',address:'模拟市报名路1号'}});
 assert.equal(outletReq.status,200,JSON.stringify(outletReq.body));
 const outletApproved=await f.command(manager,'review.request',{id:outletReq.body.data.result.id,decision:'approve',note:'直审通过'});
 assert.equal(outletApproved.status,200);
 const outletId=outletApproved.body.data.result.data.createdOutletId;
 const program=(await f.req('/api/catalog/programs',{token:manager,body:{name:'民航人才培养项目',reason:'隔离样例'}})).body.data;
 await f.req('/api/catalog/programs/'+program.id+'/status',{token:manager,body:{status:'published'}});
 const course=(await f.req('/api/catalog/courses',{token:manager,body:{programId:program.id,name:'维修基础课',reason:'隔离样例',materials:{required:['身份证明材料','学历证明'],optional:['健康证明']}}})).body.data;
 await f.req('/api/catalog/courses/'+course.id+'/status',{token:manager,body:{status:'published',applicableOutlets:[outletId]}});
 const student=await f.smsLogin('13500004001');
 // 缺必传材料被拒
 const missing=await f.req('/api/enrollments',{token:student.token,body:{outletId:outletId,programId:program.id,courseId:course.id,name:'学员甲'},key:'enr-miss-'+randomUUID()});
 const optionalOnlyUpload=await f.req('/api/enrollment-materials',{token:student.token,body:{name:'健康证明.png',type:'image/png',base64:PNG,purpose:'enrollment-material'}});
 const optionalOnly=await f.req('/api/enrollments',{token:student.token,body:{outletId:outletId,programId:program.id,courseId:course.id,name:'学员甲',materials:[{requirement:'健康证明',fileIds:[optionalOnlyUpload.body.data.id]}]},key:'enr-opt-'+randomUUID()});
 assert.equal(optionalOnly.status,409,'只传选传材料不满足必传');
 assert.match(optionalOnly.body.error.message,/身份证明材料/);
 assert.equal(missing.status,409);
 assert.match(missing.body.error.message,/身份证明材料/);
 // 上传材料并报名
 const upload=await f.req('/api/enrollment-materials',{token:student.token,body:{name:'材料.png',type:'image/png',base64:PNG,purpose:'enrollment-material'}});
 assert.equal(upload.status,201,JSON.stringify(upload.body));
 const upload2=await f.req('/api/enrollment-materials',{token:student.token,body:{name:'学历证明.png',type:'image/png',base64:PNG,purpose:'enrollment-material'}});
 const submitted=await f.req('/api/enrollments',{token:student.token,body:{outletId:outletId,programId:program.id,courseId:course.id,name:'学员甲',note:'首提交',materials:[{requirement:'身份证明材料',fileIds:[upload.body.data.id]},{requirement:'学历证明',fileIds:[upload2.body.data.id]},{requirement:'健康证明',fileIds:[optionalOnlyUpload.body.data.id]}]},key:'enr-sub-'+randomUUID()});
 assert.equal(submitted.status,201,JSON.stringify(submitted.body));
 const enrollmentId=submitted.body.data.id;
 assert.equal(submitted.body.data.status,'pending');
 // 重复提交回到原申请
 const repeat=await f.req('/api/enrollments',{token:student.token,body:{outletId:outletId,programId:program.id,courseId:course.id,name:'学员甲',materials:[{requirement:'身份证明材料',fileIds:[upload.body.data.id]},{requirement:'学历证明',fileIds:[upload2.body.data.id]}]},key:'enr-sub2-'+randomUUID()});
 assert.equal(repeat.status,200);
 assert.equal(repeat.body.data.id,enrollmentId);
 assert.equal(repeat.body.data.existing,true);
 // 未授权负责人不可读取
 const strangerPartner=await f.login('partnerB');
 const strangerRead=await f.req('/api/enrollments/'+enrollmentId,{token:strangerPartner});
 assert.equal(strangerRead.status,404,'无权网点负责人无法读取该申请');
 const strangerFile=await f.req('/api/files/'+upload.body.data.id,{token:strangerPartner});
 assert.equal(strangerFile.status,403,'未授权人不可读附件');
 // 授权负责人退回并写明材料要求
 const returned=await f.req('/api/enrollments/'+enrollmentId+'/review',{token:partner.token,body:{action:'return',note:'请补齐身份证明材料的清晰版本'}});
 assert.equal(returned.status,200);
 assert.equal(returned.body.data.status,'returned');
 // 材料配置变更后重提提示核对
 await f.req('/api/catalog/courses/'+course.id+'/status',{token:manager,body:{status:'published',applicableOutlets:[outletId]}});
 const uploadV2=await f.req('/api/enrollment-materials',{token:student.token,body:{name:'材料V2.png',type:'image/png',base64:PNG,purpose:'enrollment-material'}});
 const resubmitted=await f.req('/api/enrollments/'+enrollmentId+'/resubmit',{token:student.token,body:{name:'学员甲改名',materials:[{requirement:'身份证明材料',fileIds:[uploadV2.body.data.id]},{requirement:'学历证明',fileIds:[upload2.body.data.id]}],resubmitNote:'已更换清晰材料'},key:'enr-resub-'+randomUUID()});
 assert.equal(resubmitted.status,200,JSON.stringify(resubmitted.body));
 assert.equal(resubmitted.body.data.version,2);
 assert.equal(resubmitted.body.data.name,'学员甲改名','补件可更正姓名');
 assert.ok(resubmitted.body.data.history.at(-1).nameBefore,'保留姓名修改前记录');
 assert.equal(resubmitted.body.data.status,'pending');
 // 审批通过 → 关联一条培训记录
 const approved=await f.req('/api/enrollments/'+enrollmentId+'/review',{token:partner.token,body:{action:'approve',note:'通过'}});
 assert.equal(approved.status,200);
 const trainingRow=f.app.store.db.prepare('SELECT id,enrollment_id FROM training_records WHERE enrollment_id=?').get(enrollmentId);
 assert.ok(trainingRow,'通过后关联培训记录');
 // 重复审批不可能：状态已 approved
 const second=await f.req('/api/enrollments/'+enrollmentId+'/review',{token:partner.token,body:{action:'approve'}});
 assert.equal(second.status,409,'同一申请只处理一次');
 assert.equal(f.app.store.db.prepare('SELECT COUNT(*) n FROM training_records WHERE enrollment_id=?').get(enrollmentId).n,1,'培训关联唯一');
 // 学员查看我的报名
 const mine=await f.req('/api/enrollments',{token:student.token});
 assert.ok(mine.body.data.items.some(x=>x.id===enrollmentId&&x.status==='approved'));
 // 审批后取消申请交负责人处理
 const cancelReq=await f.req('/api/enrollments/'+enrollmentId+'/cancel',{token:student.token,body:{reason:'计划变化'}});
 assert.equal(cancelReq.status,200);
 const cancelHandled=await f.req('/api/enrollments/'+enrollmentId+'/review',{token:partner.token,body:{action:'cancelApprove',note:'同意取消'}});
 assert.equal(cancelHandled.status,200);
 assert.equal(cancelHandled.body.data.status,'cancelled');
 assert.ok(f.app.store.db.prepare('SELECT 1 FROM training_records WHERE id=?').get(trainingRow.id),'既有培训记录保留');
}finally{await f.close();}});
test('R04 A08/A20: 网点停业后不再接收报名，已有报名作废且通知学员',async()=>{const f=await setup();try{
 const {manager,partner}=await openedFranchise(f);
 const program=(await f.req('/api/catalog/programs',{token:manager,body:{name:'停业验证项目',reason:'隔离样例'}})).body.data;
 await f.req('/api/catalog/programs/'+program.id+'/status',{token:manager,body:{status:'published'}});
 const course=(await f.req('/api/catalog/courses',{token:manager,body:{programId:program.id,name:'停业课',reason:'隔离样例'}})).body.data;
 await f.req('/api/catalog/courses/'+course.id+'/status',{token:manager,body:{status:'published',applicableOutlets:['zz']}});
 const student=await f.smsLogin('13500005001');
 const submitted=await f.req('/api/enrollments',{token:student.token,body:{outletId:'zz',programId:program.id,courseId:course.id,name:'学员乙'},key:'enr-void-'+randomUUID()});
 assert.equal(submitted.status,201,JSON.stringify(submitted.body));
 const enrollmentId=submitted.body.data.id;
 // 暂停营业
 const paused=await f.command(manager,'outlet.status',{outlet:'zz',status:'paused',effectiveDate:f.app.store.settings().today,reason:'隔离停业'});
 assert.equal(paused.status,200,JSON.stringify(paused.body));
 const voided=JSON.parse(f.app.store.db.prepare('SELECT data FROM enrollments WHERE id=?').get(enrollmentId).data);
 assert.equal(voided.status,'voided','已有报名转为作废');
 const messages=(await f.req('/api/collections/messages',{token:student.token})).body.data;
 assert.ok(messages.items.some(m=>m.title==='报名已作废'),'学员收到作废通知');
 const again=await f.req('/api/enrollments',{token:student.token,body:{outletId:'zz',programId:program.id,courseId:course.id,name:'学员乙'},key:'enr-void2-'+randomUUID()});
 assert.equal(again.status,409,'暂停后不再接收新报名');
}finally{await f.close();}});
