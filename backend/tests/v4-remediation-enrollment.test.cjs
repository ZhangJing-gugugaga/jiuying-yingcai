'use strict';
// 退回整改报名侧复验：停业作废已通过报名且保留培训、逐项材料与已验手机号随单、同名学员培训不复用。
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
async function publishCourse(f,manager,name,outletIds,materials={required:[],optional:[]}){
 const program=(await f.req('/api/catalog/programs',{token:manager,body:{name:name+'项目',reason:'整改复验样例'}})).body.data;
 await f.req('/api/catalog/programs/'+program.id+'/status',{token:manager,body:{status:'published'}});
 const course=(await f.req('/api/catalog/courses',{token:manager,body:{programId:program.id,name:name+'课程',reason:'整改复验样例',materials}})).body.data;
 await f.req('/api/catalog/courses/'+course.id+'/status',{token:manager,body:{status:'published',applicableOutlets:outletIds}});
 return {program,course};
}
async function upload(f,student,name){const r=await f.req('/api/enrollment-materials',{token:student.token,body:{name,type:'image/png',base64:PNG,purpose:'enrollment-material'}});assert.equal(r.status,201,JSON.stringify(r.body));return r.body.data.id;}
test('C1 停业作废已通过报名并保留培训记录与作废通知',async()=>{
 const f=await setup();
 try{
  const manager=await f.login('manager'),partner=await f.login('partnerA');
  const {program,course}=await publishCourse(f,manager,'停业复验',['zz']);
  const student=await f.smsLogin('13500008001');
  const submitted=await f.req('/api/enrollments',{token:student.token,body:{outletId:'zz',programId:program.id,courseId:course.id,name:'停业学员'},key:'void-enr-'+randomUUID()});
  assert.equal(submitted.status,201,JSON.stringify(submitted.body));
  const enrollmentId=submitted.body.data.id;
  const approved=await f.req('/api/enrollments/'+enrollmentId+'/review',{token:partner,body:{action:'approve',note:'通过后停业验证'}});
  assert.equal(approved.status,200,JSON.stringify(approved.body));
  const training=f.app.store.db.prepare('SELECT id,enrollment_id FROM training_records WHERE enrollment_id=?').get(enrollmentId);
  assert.ok(training,'通过后已关联培训记录');
  // 停业：已通过报名也须作废，但既有培训记录保留
  const paused=await f.command(manager,'outlet.status',{outlet:'zz',status:'closed',effectiveDate:f.app.store.settings().today,reason:'整改复验结业'});
  assert.equal(paused.status,200,JSON.stringify(paused.body));
  const voided=JSON.parse(f.app.store.db.prepare('SELECT data FROM enrollments WHERE id=?').get(enrollmentId).data);
  assert.equal(voided.status,'voided','已通过报名在停业后作废');
  assert.match(voided.history.at(-1).note,/关闭/,'作废原因写入历史');
  assert.ok(f.app.store.db.prepare('SELECT 1 FROM training_records WHERE id=? AND enrollment_id=?').get(training.id,enrollmentId),'培训记录保留且仍关联原报名');
  const messages=(await f.req('/api/collections/messages',{token:student.token})).body.data;
  assert.ok(messages.items.some(m=>m.title==='报名已作废'&&m.recordId===enrollmentId),'学员收到作废通知');
  const again=await f.req('/api/enrollments',{token:student.token,body:{outletId:'zz',programId:program.id,courseId:course.id,name:'停业学员'},key:'void-enr2-'+randomUUID()});
  assert.equal(again.status,409,'关闭网点不再接收新报名');
 }finally{await f.close();}
});
test('C2 两项必传一项选传逐项映射；已验手机号随单保存；补件可更正姓名',async()=>{
 const f=await setup();
 try{
  const manager=await f.login('manager'),partner=await f.login('partnerA');
  const {program,course}=await publishCourse(f,manager,'材料复验',['cs'],{required:['身份证明材料','学历证明'],optional:['健康证明']});
  const student=await f.smsLogin('13500009001');
  const idCard=await upload(f,student,'身份证明.png'),diploma=await upload(f,student,'学历证明.png'),health=await upload(f,student,'健康证明.png');
  const base={outletId:'cs',programId:program.id,courseId:course.id,name:'材料学员'};
  // 缺一项必传
  const missing=await f.req('/api/enrollments',{token:student.token,body:{...base,materials:[{requirement:'身份证明材料',fileIds:[idCard]}]},key:'mat-miss-'+randomUUID()});
  assert.equal(missing.status,409);
  assert.match(missing.body.error.message,/学历证明/);
  // 只传选传
  const optionalOnly=await f.req('/api/enrollments',{token:student.token,body:{...base,materials:[{requirement:'健康证明',fileIds:[health]}]},key:'mat-opt-'+randomUUID()});
  assert.equal(optionalOnly.status,409);
  assert.match(optionalOnly.body.error.message,/身份证明材料/);
  // 完整提交：逐项 requirement 保留，手机号取自已验证资料
  const complete=await f.req('/api/enrollments',{token:student.token,body:{...base,materials:[{requirement:'身份证明材料',fileIds:[idCard]},{requirement:'学历证明',fileIds:[diploma]},{requirement:'健康证明',fileIds:[health]}]},key:'mat-full-'+randomUUID()});
  assert.equal(complete.status,201,JSON.stringify(complete.body));
  const enrollmentId=complete.body.data.id;
  assert.equal(complete.body.data.phone,'13500009001','报名单存已验手机号');
  const byRequirement=Object.fromEntries(complete.body.data.materials.map(m=>[m.requirement,m.id]));
  assert.equal(byRequirement['身份证明材料'],idCard);
  assert.equal(byRequirement['学历证明'],diploma);
  assert.equal(byRequirement['健康证明'],health);
  // 退回后补件改姓名，保留修改前记录并按项重传
  const returned=await f.req('/api/enrollments/'+enrollmentId+'/review',{token:partner,body:{action:'return',note:'姓名有误，请更正并补清晰学历证明'}});
  assert.equal(returned.status,200);
  const diploma2=await upload(f,student,'学历证明清晰版.png');
  const resubmitted=await f.req('/api/enrollments/'+enrollmentId+'/resubmit',{token:student.token,body:{name:'材料学员更正',materials:[{requirement:'身份证明材料',fileIds:[idCard]},{requirement:'学历证明',fileIds:[diploma2]},{requirement:'健康证明',fileIds:[health]}],note:'按退回意见更正'},key:'mat-resub-'+randomUUID()});
  assert.equal(resubmitted.status,200,JSON.stringify(resubmitted.body));
  assert.equal(resubmitted.body.data.name,'材料学员更正');
  assert.equal(resubmitted.body.data.phone,'13500009001','补件后手机号保持已验证号码');
  const lastHistory=resubmitted.body.data.history.at(-1);
  assert.equal(lastHistory.nameBefore,'材料学员','保留姓名修改前值');
  assert.equal(resubmitted.body.data.materials.find(m=>m.requirement==='学历证明').id,diploma2,'补件按材料项替换');
 }finally{await f.close();}
});
test('C3 同名学员各建独立培训记录，重复审批不改写既有记录',async()=>{
 const f=await setup();
 try{
  const manager=await f.login('manager'),partner=await f.login('partnerA');
  const {program,course}=await publishCourse(f,manager,'同名复验',['cs']);
  const first=await f.smsLogin('13500010001'),second=await f.smsLogin('13500010002');
  const enr=[];
  for(const student of [first,second]){
   const r=await f.req('/api/enrollments',{token:student.token,body:{outletId:'cs',programId:program.id,courseId:course.id,name:'同名学员'},key:'same-name-'+randomUUID()});
   assert.equal(r.status,201,JSON.stringify(r.body));
   enr.push(r.body.data.id);
  }
  for(const id of enr){
   const approved=await f.req('/api/enrollments/'+id+'/review',{token:partner,body:{action:'approve',note:'同名分别通过'}});
   assert.equal(approved.status,200,JSON.stringify(approved.body));
  }
  const rows=f.app.store.db.prepare('SELECT id,enrollment_id,learner_key FROM training_records WHERE enrollment_id IN (?,?) ORDER BY enrollment_id').all(...enr);
  assert.equal(rows.length,2,'两名同名学员各自一条培训记录');
  assert.equal(new Set(rows.map(r=>r.id)).size,2);
  assert.equal(new Set(rows.map(r=>r.learner_key)).size,2,'同名学员培训键不合并');
  for(const id of enr){
   const secondTime=await f.req('/api/enrollments/'+id+'/review',{token:partner,body:{action:'approve'}});
   assert.equal(secondTime.status,409,'同一报名不可重复审批');
  }
  assert.equal(f.app.store.db.prepare('SELECT COUNT(*) n FROM training_records WHERE enrollment_id IN (?,?)').get(...enr).n,2,'重复审批未新增或改写培训记录');
 }finally{await f.close();}
});

test('C2 二审：课程新增必传项随原单返回，补件同键重试返回同一版本',async()=>{
 const f=await setup();
 try{
  const manager=await f.login('manager'),partner=await f.login('partnerA');
  const {program,course}=await publishCourse(f,manager,'补件复验',['cs'],{required:['身份证明材料'],optional:[]});
  const student=await f.smsLogin('13500012001');
  const idCard=await upload(f,student,'身份证明.png');
  const submitted=await f.req('/api/enrollments',{token:student.token,body:{outletId:'cs',programId:program.id,courseId:course.id,name:'补件学员',materials:[{requirement:'身份证明材料',fileIds:[idCard]}]},key:'c2b-sub-'+randomUUID()});
  assert.equal(submitted.status,201,JSON.stringify(submitted.body));
  const enrollmentId=submitted.body.data.id;
  assert.equal((await f.req('/api/enrollments/'+enrollmentId+'/review',{token:partner,body:{action:'return',note:'请补学历证明'}})).status,200);
  // 退回期间课程新增必传项（模拟总部配置变更）
  const courseRow=JSON.parse(f.app.store.db.prepare('SELECT data FROM courses WHERE id=?').get(course.id).data);
  courseRow.materials={required:['身份证明材料','学历证明'],optional:[]};
  f.app.store.db.prepare('UPDATE courses SET data=? WHERE id=?').run(JSON.stringify(courseRow),course.id);
  const detail=(await f.req('/api/enrollments/'+enrollmentId,{token:student.token})).body.data;
  assert.equal(detail.materialsChanged,true);
  assert.deepEqual(detail.currentMaterials.required,['身份证明材料','学历证明']);
  const diploma=await upload(f,student,'学历证明.png');
  const key='c2b-resub-'+randomUUID();
  const payload={name:'补件学员',materials:[{requirement:'身份证明材料',fileIds:[idCard]},{requirement:'学历证明',fileIds:[diploma]}]};
  const first=await f.req('/api/enrollments/'+enrollmentId+'/resubmit',{token:student.token,body:payload,key});
  assert.equal(first.status,200,JSON.stringify(first.body));
  assert.equal(first.body.data.version,2);
  assert.equal(first.body.data.materialsNotice,'课程材料配置已更新，请核对本次上传清单');
  // 成功响应丢失后的同键重试：状态已推进仍返回同一版本
  const retry=await f.req('/api/enrollments/'+enrollmentId+'/resubmit',{token:student.token,body:payload,key});
  assert.equal(retry.status,200,JSON.stringify(retry.body));
  assert.equal(retry.body.data.version,2);
  assert.equal(f.app.store.db.prepare('SELECT version FROM enrollments WHERE id=?').get(enrollmentId).version,2);
  const remapped={...payload,materials:[{requirement:'学历证明',fileIds:[idCard]},{requirement:'身份证明材料',fileIds:[diploma]}]};
  assert.equal((await f.req('/api/enrollments/'+enrollmentId+'/resubmit',{token:student.token,body:remapped,key})).body.error.code,'IDEMPOTENCY_CONFLICT');
  // 改姓名但沿用旧键须冲突；退回后用新键提交新版本
  const conflict=await f.req('/api/enrollments/'+enrollmentId+'/resubmit',{token:student.token,body:{...payload,name:'补件学员改名'},key});
  assert.equal(conflict.status,409);
  assert.equal(conflict.body.error.code,'IDEMPOTENCY_CONFLICT');
  await f.req('/api/enrollments/'+enrollmentId+'/review',{token:partner,body:{action:'return',note:'姓名再核对'}});
  assert.equal((await f.req('/api/enrollments/'+enrollmentId+'/resubmit',{token:student.token,body:{...payload,expectedVersion:1},key:'stale-'+randomUUID()})).body.error.code,'VERSION_CONFLICT');
  const third=await f.req('/api/enrollments/'+enrollmentId+'/resubmit',{token:student.token,body:{...payload,name:'补件学员改名'},key:'c2b-resub2-'+randomUUID()});
  assert.equal(third.status,200,JSON.stringify(third.body));
  assert.equal(third.body.data.version,3);
  const finalMaterials=f.app.store.db.prepare('SELECT file_id FROM enrollment_files WHERE enrollment_id=?').all(enrollmentId).map(r=>r.file_id);
  assert.ok(finalMaterials.includes(idCard)&&finalMaterials.includes(diploma));
 }finally{await f.close();}
});
