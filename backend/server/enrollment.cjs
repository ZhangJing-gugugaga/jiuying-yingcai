'use strict';

const crypto=require('node:crypto');
const core=require('../shared/core.cjs');
const {outletEnrollable}=require('../shared/operations.cjs');
const {sanitizeImage}=require('./uploads.cjs');

const uid=prefix=>prefix+'-'+crypto.randomUUID();
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const iso=()=>new Date().toISOString();
const IMAGE_LIMIT=5*1024*1024;
const FILE_TYPES={'image/jpeg':/\.jpe?g$/i,'image/png':/\.png$/i,'image/webp':/\.webp$/i,'application/pdf':/\.pdf$/i};

function text(value,label,max=200){
 core.check(typeof value==='string'&&value.trim().length>0&&value.trim().length<=max,'INPUT',label+'格式无效');
 return value.trim();
}

function enrollmentService(store,env,training){
 const db=store.db;

 function audit(who,command,details={}){
  const at=iso(),id='audit-'+crypto.randomUUID();
  const record={id,actor:who.actor,subject:who.subject,command,status:'completed',requestId:who.requestId||null,
   createdAt:at,executedAt:at,...details};
  db.prepare('INSERT INTO audit(id,owner,outlet,status,data,created_at) VALUES(?,?,?,?,?,?)')
   .run(id,record.owner||null,record.outlet||null,record.status,JSON.stringify(record),at);
  store.sealAudit();
 }
 function notice(owner,title,body,recordId,extra={}){
  const id=uid('msg'),at=iso();
  const message={id,owner,status:'unread',read:false,target:'enrollment',recordId,title,body,createdAt:at,...extra};
  db.prepare('INSERT INTO messages(id,owner,outlet,status,month,version,current,amount_cents,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
   .run(id,owner||null,null,'unread',null,null,0,null,JSON.stringify(message),at);
  return message;
 }
 function row(table,id){
  const record=db.prepare('SELECT data FROM '+table+' WHERE id=?').get(id);
  core.check(record,'NOT_FOUND','记录不存在',404);
  return JSON.parse(record.data);
 }
 function save(table,record){
  db.prepare('INSERT INTO '+table+'(id,owner,outlet,status,month,version,current,amount_cents,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
   +' ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,outlet=excluded.outlet,status=excluded.status,version=excluded.version,amount_cents=excluded.amount_cents,data=excluded.data')
   .run(record.id,record.owner||null,record.outlet||null,record.status,record.month||null,record.version||null,
    record.current?1:0,record.amountCents==null?null:record.amountCents,JSON.stringify(record),record.createdAt||iso());
 }

 function outlet(id){
  const record=db.prepare('SELECT data FROM outlets WHERE id=?').get(id);
  core.check(record,'NOT_FOUND','网点不存在或已关闭',404);
  return JSON.parse(record.data);
 }
 function orgRevoked(owner){
  const record=db.prepare('SELECT data FROM organizations WHERE id=?').get(owner);
  return !!(record&&JSON.parse(record.data).status==='revoked');
 }
 function stateFor(collection,ids){
  const s=store.settings();
  s[collection]=db.prepare(`SELECT data FROM ${collection} WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid`).all(JSON.stringify(ids)).map(r=>JSON.parse(r.data));
  return s;
 }

 // ---- 总部目录：项目与课程 ----
 function programView(p){return {id:p.id,name:p.name,status:p.status,version:p.version,reason:p.reason,createdAt:p.createdAt,updatedAt:p.updatedAt||p.createdAt};}
 function courseView(c,{withOutlets=false}={}){
  return {id:c.id,programId:c.programId,name:c.name,status:c.status,version:c.version,
   materials:c.materials||{required:[],optional:[]},reason:c.reason,createdAt:c.createdAt,updatedAt:c.updatedAt||c.createdAt,
   ...(withOutlets?{applicableOutlets:c.applicableOutlets||[]}:{})};
 }
 function catalog(who,query={}){
  if(who.actor==='manager'){
   return {programs:db.prepare('SELECT data FROM programs ORDER BY rowid DESC LIMIT 200').all().map(r=>programView(JSON.parse(r.data))),
    courses:db.prepare('SELECT data FROM courses ORDER BY rowid DESC LIMIT 500').all().map(r=>courseView(JSON.parse(r.data),{withOutlets:true}))};
  }
  const outletId=query.outlet&&typeof query.outlet==='string'?query.outlet:null;
  if(outletId){
   const o=outlet(outletId);
   core.check(outletEnrollable(o,null),'CONFLICT','该网点当前不可报名',409);
  }
  const programs=db.prepare("SELECT data FROM programs WHERE status='published' ORDER BY rowid").all().map(r=>JSON.parse(r.data));
  const courses=db.prepare("SELECT data FROM courses WHERE status='published' ORDER BY rowid").all().map(r=>JSON.parse(r.data))
   .filter(c=>!outletId||(c.applicableOutlets||[]).includes(outletId));
  return {programs:programs.map(programView),courses:courses.map(c=>courseView(c))};
 }
 function programCreate(who,p){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可维护项目与课程',403);
  const at=iso();
  const program={id:uid('program'),name:text(p.name,'项目名称',80),status:'draft',version:1,reason:text(p.reason,'设立依据'),createdAt:at,updatedAt:at};
  save('programs',program);
  audit(program,'catalog.program.created',who.requestId,who.subject,{programId:program.id});
  return programView(program);
 }
 function programPublish(who,programId,p){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可维护项目与课程',403);
  return store.transaction(()=>{
   const program=row('programs',programId);
   core.check(['draft','published','archived'].includes(p.status),'INPUT','项目状态无效');
   core.check(({draft:['draft','published'],published:['published','archived'],archived:['draft']})[program.status]?.includes(p.status),'TRANSITION','项目状态迁移无效',409);
   program.status=p.status;program.version+=1;program.updatedAt=iso();
   if(p.status==='published')program.publishedAt=iso();
   if(p.status==='archived'){
    for(const course of db.prepare("SELECT data FROM courses WHERE status='published'").all().map(r=>JSON.parse(r.data))){
     if(course.programId===program.id){course.status='archived';course.version+=1;course.updatedAt=iso();save('courses',course);}
    }
   }
   save('programs',program);
   audit(program,'catalog.program.'+p.status,who.requestId,who.subject,{programId:program.id});
   return programView(program);
  });
 }
 function courseCreate(who,p){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可维护项目与课程',403);
  const program=row('programs',p.programId);
  const materials=normalizeMaterials(p.materials);
  const at=iso();
  const course={id:uid('course'),programId:program.id,name:text(p.name,'课程名称',80),status:'draft',version:1,
   materials,reason:text(p.reason,'设立依据'),createdAt:at,updatedAt:at,applicableOutlets:[]};
  save('courses',course);
  audit(course,'catalog.course.created',who.requestId,who.subject,{courseId:course.id,programId:program.id});
  return courseView(course,{withOutlets:true});
 }
 function normalizeMaterials(value){
  const clean=list=>Array.isArray(list)?[...new Set(list.filter(x=>typeof x==='string'&&x.trim().length>0&&x.length<=80).map(x=>x.trim()))]:[];
  const materials={required:clean(value?.required),optional:clean(value?.optional)};
  core.check(materials.required.length<=10&&materials.optional.length<=10,'INPUT','材料清单过多');
  core.check(!materials.required.some(x=>materials.optional.includes(x)),'INPUT','必传与选传材料不能重复');
  return materials;
 }
 function courseMaterials(who,courseId,p){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可维护项目与课程',403);
  return store.transaction(()=>{
   const course=row('courses',courseId);
   const materials=normalizeMaterials(p.materials);
   course.materials=materials;course.version+=1;course.updatedAt=iso();
   save('courses',course);
   audit(course,'catalog.course.materials_changed',who.requestId,who.subject,{courseId:course.id,required:materials.required.length,optional:materials.optional.length});
   return courseView(course,{withOutlets:true});
  });
 }
 function coursePublish(who,courseId,p){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可维护项目与课程',403);
  return store.transaction(()=>{
   const course=row('courses',courseId);
   const program=row('programs',course.programId);
   core.check(program.status==='published','CONFLICT','所属项目未发布，请先发布项目',409);
   core.check(['draft','published','archived'].includes(p.status),'INPUT','课程状态无效');
   core.check(({draft:['draft','published'],published:['published','archived'],archived:['draft']})[course.status]?.includes(p.status),'TRANSITION','课程状态迁移无效',409);
   const outlets=p.applicableOutlets===undefined?course.applicableOutlets||[]:p.applicableOutlets;
   core.check(Array.isArray(outlets)&&outlets.length<=200,'INPUT','适用网点列表无效');
   for(const id of outlets){const o=outlet(id);core.check(o.status!=='closed','INPUT','已关闭网点不能分配课程',409);}
   course.applicableOutlets=[...new Set(outlets)];
   course.status=p.status;course.version+=1;course.updatedAt=iso();
   if(p.status==='published'&&(!course.materials||(!course.materials.required.length&&!course.materials.optional.length)))course.materials=course.materials||{required:[],optional:[]};
   save('courses',course);
   audit(course,'catalog.course.'+p.status,who.requestId,who.subject,{courseId:course.id,outlets:course.applicableOutlets.length});
   return courseView(course,{withOutlets:true});
  });
 }

 // ---- 学员报名 ----
 function enrollmentView(e,{who}={}){
  const o=outletRecord(e.outlet),course=row('courses',e.courseId),program=row('programs',e.programId);
  return {id:e.id,outletId:e.outlet,outletName:o?.name||e.outlet,programId:e.programId,programName:program.name,
   courseId:e.courseId,courseName:course.name,status:e.status,version:e.version,name:e.name,email:e.email,
   phone:e.phone||null,note:e.note||null,materialsSnapshot:e.materialsSnapshot||null,currentMaterials:course.materials||{required:[],optional:[]},materialsChanged:JSON.stringify(course.materials||{})!==JSON.stringify(e.materialsSnapshot||{}),materialsNotice:e.materialsNotice||null,materials:(e.materials||[]).map(m=>({id:m.id,name:m.name,type:m.type,size:m.size,revision:m.revision,requirement:m.requirement||null})),
   createdAt:e.createdAt,updatedAt:e.updatedAt||e.createdAt,
   assignee:e.assignee||null,assigneeHistory:(e.assigneeHistory||[]).map(h=>({from:h.from||null,to:h.to,reason:h.reason||null,at:h.at,by:h.by||null})),
   history:(e.history||[]).map(h=>({version:h.version,status:h.status,note:h.note||null,name:h.name||null,nameBefore:h.nameBefore||null,by:h.by||null,at:h.at,materialsCount:(h.materials||[]).length})),
   ...(e.returnNote?{returnNote:e.returnNote}:{})};
 }
 function accountRowFor(who){
  const owner=core.own(who.actor);
  if(!owner)return null;
  const accounts=db.prepare('SELECT data FROM accounts WHERE owner=?').all(owner).map(r=>JSON.parse(r.data));
  if(!accounts.length)return null;
  return accounts.find(a=>(a.subject||a.actor)===who.subject)||accounts.find(a=>a.actor===who.actor)||null;
 }
 function personalOutletIds(who){
  const owner=core.own(who.actor);
  if(!owner)return [];
  const all=db.prepare('SELECT id FROM outlets WHERE owner=?').all(owner).map(r=>r.id);
  const account=accountRowFor(who);
  const scope=account&&account.outletScope;
  // 未配置范围（null/undefined）沿用主体全部网点；显式数组（含空数组）严格按个人授权。
  if(!Array.isArray(scope))return all;
  return all.filter(id=>scope.includes(id));
 }
 function outletRecord(id){
  const record=db.prepare('SELECT data FROM outlets WHERE id=?').get(id);
  return record?JSON.parse(record.data):null;
 }
 function isStudent(who){return who.role==='person'||core.isPerson(who.actor)||who.actor==='public';}
 function partnerOwner(who){
  const owner=core.own(who.actor);
  if(!owner)return null;
  const accounts=JSON.parse(JSON.stringify(db.prepare('SELECT data FROM accounts WHERE owner=?').all(owner).map(r=>JSON.parse(r.data))));
  const account=accounts.length===1?accounts[0]:accounts.find(a=>(a.subject||a.actor)===who.subject);
  return account&&account.status==='active'&&!orgRevoked(owner)?owner:null;
 }
 function listEnrollments(who,query={}){
  if(who.actor==='manager'){
   const conditions=['1=1'],args=[];
   if(query.status&&query.status!=='all'){conditions.push("json_extract(data,'$.status')=?");args.push(query.status);}
   if(query.outlet){conditions.push('outlet=?');args.push(query.outlet);}
   const rows=db.prepare(`SELECT data FROM enrollments WHERE ${conditions.join(' AND ')} ORDER BY rowid DESC LIMIT 200`).all(...args);
   return {items:rows.map(r=>enrollmentView(JSON.parse(r.data),{who}))};
  }
  const owner=partnerOwner(who);
  if(owner){
   const outletIds=personalOutletIds(who);
   const firstApprovedOutlet=outletIds.find(id=>{const o=outletRecord(id);return o&&(o.approvedAt||o.approvalRequestId);})||null;
   core.check(firstApprovedOutlet,'ENROLLMENT_LOCKED','首家网点获批后开放学员申请，请先提交网点并等待总部审核',409);
   const rows=outletIds.length?db.prepare(`SELECT data FROM enrollments WHERE outlet IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC`).all(JSON.stringify(outletIds)):[];
   return {items:rows.map(r=>enrollmentView(JSON.parse(r.data),{who})),scope:'partner',firstApprovedOutlet};
  }
  // 改派后的总部经办人：只看指派给本人的报名。
  if(who.actor==='ops'&&db.prepare('SELECT 1 FROM staffAccounts WHERE id=? AND status=?').get(who.subject,'active')){
   const rows=db.prepare("SELECT data FROM enrollments WHERE json_extract(data,'$.assignee.subject')=? ORDER BY rowid DESC").all(who.subject);
   return {items:rows.map(r=>enrollmentView(JSON.parse(r.data),{who})),scope:'assignee'};
  }
  const rows=db.prepare("SELECT data FROM enrollments WHERE owner=? ORDER BY rowid DESC").all(who.subject);
  return {items:rows.map(r=>enrollmentView(JSON.parse(r.data),{who})),scope:'student'};
 }
 function enrollmentDetail(who,id){
  const e=row('enrollments',id);
  const owner=partnerOwner(who);
  const permitted=who.actor==='manager'||e.owner===who.subject||(owner&&personalOutletIds(who).includes(e.outlet))||assigneePermitted(who,e);
  core.check(permitted,'NOT_FOUND','报名记录不存在或无权查看',404);
  return enrollmentView(e,{who});
 }

 function checkEnrollable(outletId){
  const o=outlet(outletId);
  const pendingMove=db.prepare("SELECT 1 FROM requests WHERE outlet=? AND json_extract(data,'$.type')='locationChange' AND status IN ('pending','supplement')").get(outletId);
  core.check(!pendingMove&&outletEnrollable(o,null),'CONFLICT','该网点当前不接收新报名',409);
  return o;
 }
 function normalizeSubmissionMaterials(materials,materialFileIds){
  if(Array.isArray(materials)&&materials.length){
   const items=materials.map(item=>({requirement:item&&typeof item.requirement==='string'&&item.requirement.trim()?item.requirement.trim():null,fileIds:Array.isArray(item?.fileIds)?item.fileIds.filter(id=>typeof id==='string'):[]}));
   const fileIds=[...new Set(items.flatMap(item=>item.fileIds))];
   return {items,fileIds};
  }
  const fileIds=Array.isArray(materialFileIds)?[...new Set(materialFileIds)]:[];
  return {items:fileIds.map(fileId=>({requirement:null,fileIds:[fileId]})),fileIds};
 }
 function requireMaterialsCovered(config,spec,isNew){
  const required=config?.required||[];
  const covered=new Set();
  for(const item of spec.items)if(item.requirement&&item.fileIds.length)covered.add(item.requirement);
  const missing=required.filter(label=>!covered.has(label));
  core.check(!missing.length,'CONFLICT','该课程要求必传材料：'+missing.join('、'),409);
 }
 function materialRows(spec,revision){
  const rows=[];let index=1;
  for(const item of spec.items)for(const fileId of item.fileIds){
   rows.push({...fileMeta(fileId,revision),requirement:item.requirement,index:index++});
  }
  return rows;
 }
 function bindFiles(who,enrollmentId,fileIds){
  if(!fileIds.length)return;
  for(const fileId of fileIds){
   const file=db.prepare('SELECT id,subject FROM files WHERE id=?').get(fileId);
   core.check(file&&file.subject===who.subject,'FORBIDDEN','请选择本人上传的报名材料',403);
   const link=db.prepare('SELECT enrollment_id FROM enrollment_files WHERE file_id=?').get(fileId);
   core.check(!link||link.enrollment_id===null||link.enrollment_id===enrollmentId,'ATTACHMENT_IN_USE','材料已随其他报名提交，请重新上传',409);
  }
  db.prepare(`UPDATE enrollment_files SET enrollment_id=? WHERE file_id IN (SELECT value FROM json_each(?)) AND enrollment_id IS NULL`)
   .run(enrollmentId,JSON.stringify(fileIds));
 }
 function submitEnrollment(who,p,key,requestId){
  core.check(isStudent(who),'FORBIDDEN','请以学员个人身份提交报名',403);
  core.check(typeof key==='string'&&key.length>=8&&key.length<=128,'IDEMPOTENCY_KEY','请提供8—128字符幂等键');
  const name=text(p.name,'学员姓名',40);
  const note=p.note==null||p.note===''?null:text(p.note,'报名备注',500);
  const profileRow=db.prepare('SELECT data FROM personProfiles WHERE owner=?').get(who.subject||who.principal)
   ||db.prepare('SELECT data FROM personProfiles WHERE owner=?').get(who.principal);
  const profileData=profileRow&&JSON.parse(profileRow.data);
  core.check(profileData&&profileData.email,'PROFILE_INCOMPLETE','请先补齐邮箱后再报名',403);
  core.check(profileData.phoneVerified===true&&profileData.verifiedMobile,'PROFILE_INCOMPLETE','请先完成手机号验证后再报名',403);
  const email=profileData.email,phone=profileData.verifiedMobile;
  const materialSpec=normalizeSubmissionMaterials(p.materials,p.materialFileIds);
  const materials=materialSpec.fileIds;
  core.check(materials.length<=10,'INPUT','报名材料过多');
  const fingerprint=hash(JSON.stringify({action:'enrollment.submit',outlet:p.outletId,program:p.programId,course:p.courseId,name,note,materials}));
  return store.transaction(()=>{
   const prior=db.prepare('SELECT request_hash,result FROM idempotency WHERE subject=? AND key=?').get(who.subject,key);
   if(prior){
    core.check(prior.request_hash===fingerprint,'IDEMPOTENCY_CONFLICT','同一幂等键不能用于不同请求',409);
    return JSON.parse(prior.result);
   }
   const o=checkEnrollable(p.outletId);
   const course=row('courses',p.courseId);
   const program=row('programs',course.programId);
   core.check(program.id===p.programId,'INPUT','课程与项目不匹配');
   core.check(course.status==='published','CONFLICT','该课程暂未开放报名',409);
   core.check((course.applicableOutlets||[]).includes(o.id),'CONFLICT','该课程未对该网点开放',409);
   const duplicate=db.prepare("SELECT data FROM enrollments WHERE owner=? AND json_extract(data,'$.courseId')=? AND outlet=? AND status IN ('pending','returned','approved','cancel_requested')")
    .get(who.subject,course.id,o.id);
   if(duplicate){
    const result={...enrollmentView(JSON.parse(duplicate.data),{who}),existing:true};
    db.prepare('INSERT INTO idempotency VALUES(?,?,?,?,?)').run(who.subject,key,fingerprint,JSON.stringify(result),iso());
    return result;
   }
   requireMaterialsCovered(course.materials,materialSpec,true);
   const at=iso();
   const enrollment={id:uid('enr'),owner:who.subject,outlet:o.id,programId:program.id,courseId:course.id,status:'pending',
    version:1,name,email,phone,note,materials:[],history:[{version:1,status:'pending',note:'首次提交',name,by:who.subject,at,materials:[]}],
    createdAt:at,updatedAt:at};
   save('enrollments',enrollment);
   bindFiles(who,enrollment.id,materials);
   enrollment.materials=materialRows(materialSpec,1);
   enrollment.history[0].materials=enrollment.materials;
   enrollment.materialsSnapshot=course.materials||{required:[],optional:[]};
   save('enrollments',enrollment);
   // 通知该网点授权负责人
   const ownerRow=db.prepare('SELECT owner FROM outlets WHERE id=?').get(o.id);
   if(ownerRow){
    for(const account of db.prepare('SELECT data FROM accounts WHERE owner=?').all(ownerRow.owner).map(r=>JSON.parse(r.data))){
     if(account.status==='active')notice(account.owner,'收到新的学员报名',o.name+'：'+course.name+'，请进入学员申请处理。',enrollment.id,{enrollmentId:enrollment.id});
    }
   }
   audit(enrollment,'enrollment.submitted',requestId||who.requestId,who.subject,{enrollmentId:enrollment.id,outlet:o.id,course:course.id,materials:materials.length});
   const result=enrollmentView(enrollment,{who});
   db.prepare('INSERT INTO idempotency VALUES(?,?,?,?,?)').run(who.subject,key,fingerprint,JSON.stringify(result),iso());
   return result;
  });
 }
 function fileMeta(fileId,revision){
  const file=db.prepare('SELECT id,name,mime,size FROM files WHERE id=?').get(fileId);
  core.check(file,'NOT_FOUND','报名材料不存在',404);
  return {id:file.id,name:file.name,type:file.mime,size:file.size,revision};
 }

 function withdraw(who,id,requestId){
  return store.transaction(()=>{
   const e=row('enrollments',id);
   core.check(e.owner===who.subject,'FORBIDDEN','仅本人可撤回报名',403);
   core.check(e.status==='pending','TRANSITION','当前状态不可撤回',409);
   const at=iso();
   e.status='withdrawn';e.updatedAt=at;
   e.history=[...(e.history||[]),{version:e.version,status:'withdrawn',note:'审批前撤回',by:who.subject,at,materials:e.materials}];
   save('enrollments',e);
   audit(e,'enrollment.withdrawn',requestId||who.requestId,who.subject,{enrollmentId:e.id});
   return enrollmentView(e,{who});
  });
 }
 function resubmit(who,id,p,key,requestId){
  core.check(typeof key==='string'&&key.length>=8&&key.length<=128,'IDEMPOTENCY_KEY','请提供8—128字符幂等键');
  const materialSpec=normalizeSubmissionMaterials(p.materials,p.materialFileIds);
  const materials=materialSpec.fileIds;
  const note=p.note==null||p.note===''?null:text(p.note,'报名备注',500);
  const nextName=p.name===undefined?null:text(p.name,'学员姓名',40);
  return store.transaction(()=>{
   const e=row('enrollments',id);
   core.check(e.owner===who.subject,'FORBIDDEN','仅本人可重新提交',403);
   const legacyFingerprint=hash(JSON.stringify({action:'enrollment.resubmit',id,materials,note,name:nextName}));
   const submission={action:'enrollment.resubmit',id,items:materialSpec.items,note,name:nextName,
    updatesNote:p.note!==undefined,expectedVersion:p.expectedVersion??null,resubmitNote:p.resubmitNote??null};
   const fingerprint=hash(JSON.stringify(submission));
   // 先认领同键结果：成功响应丢失后的重试即使状态已推进，也返回同一版本。
   const prior=db.prepare('SELECT request_hash,result FROM idempotency WHERE subject=? AND key=?').get(who.subject,key);
   if(prior){
    const previous=JSON.parse(prior.result);
    // Older receipts contain the accepted mapping in the saved response.
    const mapping=materialSpec.items.flatMap(item=>item.fileIds.map(fileId=>[fileId,item.requirement]));
    const oldMapping=(previous.materials||[]).map(file=>[file.id,file.requirement||null]);
    const acceptedNote=previous.history?.findLast(item=>item.version===previous.version&&item.status==='pending')?.note;
    const oldMatch=prior.request_hash===legacyFingerprint&&p.expectedVersion===undefined&&
     acceptedNote===(p.resubmitNote||'按退回意见重新提交')&&JSON.stringify(mapping)===JSON.stringify(oldMapping);
    core.check(prior.request_hash===fingerprint||oldMatch,'IDEMPOTENCY_CONFLICT','同一幂等键不能用于其他请求',409);
    return previous;
   }
   core.check(e.status==='returned','TRANSITION','当前状态不可重新提交',409);
   core.check(p.expectedVersion===undefined||p.expectedVersion===e.version,'VERSION_CONFLICT','报名版本已更新，请刷新原单后再提交',409);
   core.check(materials.length<=10,'INPUT','报名材料过多');
   const currentCourse=row('courses',e.courseId);
   const materialsChanged=JSON.stringify((currentCourse.materials||{}))!==JSON.stringify(e.materialsSnapshot||{});
   requireMaterialsCovered(currentCourse.materials,materialSpec,false);
   if(materialsChanged)e.materialsNotice='课程材料配置已更新，请核对本次上传清单';
   const previousName=e.name;
   if(nextName&&nextName!==e.name)e.name=nextName;
   const at=iso();
   const previousVersion=e.version;
   e.version=previousVersion+1;
   e.status='pending';
   if(note!==null||p.note!==undefined)e.note=note;
   bindFiles(who,e.id,materials);
   e.materials=materialRows(materialSpec,previousVersion+1);
   e.materialsSnapshot=currentCourse.materials||{required:[],optional:[]};
   e.history=[...(e.history||[]),{version:e.version,status:'pending',note:p.resubmitNote||'按退回意见重新提交',name:e.name,nameBefore:previousName,by:who.subject,at,materials:e.materials}];
   e.updatedAt=at;
   save('enrollments',e);
   audit(e,'enrollment.resubmitted',requestId||who.requestId,who.subject,{enrollmentId:e.id,version:e.version,materialsChanged});
   const result=enrollmentView(e,{who});
   db.prepare('INSERT INTO idempotency VALUES(?,?,?,?,?)').run(who.subject,key,fingerprint,JSON.stringify(result),iso());
   return result;
  });
 }

 function assigneePermitted(who,e){
  if(!e.assignee||e.assignee.subject!==who.subject)return false;
  if(e.assignee.role==='ops')return !!db.prepare('SELECT 1 FROM staffAccounts WHERE id=? AND status=?').get(who.subject,'active');
  return !!partnerOwner(who)&&personalOutletIds(who).includes(e.outlet);
 }
 function authorizeReviewer(who,e){
  if(who.actor==='manager')return 'manager';
  if(e.assignee&&e.assignee.subject===who.subject){
   if(e.assignee.role==='ops')return 'assignee';
   const owner=partnerOwner(who);
   core.check(owner&&personalOutletIds(who).includes(e.outlet),'FORBIDDEN','该学员申请不属于本人获授权网点',403);
   return 'partner';
  }
  const owner=partnerOwner(who);
  core.check(owner,'FORBIDDEN','当前身份无权处理学员申请',403);
  const outletRow=outletRecord(e.outlet);
  core.check(outletRow&&outletRow.owner===owner&&personalOutletIds(who).includes(e.outlet),'FORBIDDEN','该学员申请不属于本人获授权网点',403);
  return 'partner';
 }
 function review(who,id,p,requestId){
  return store.transaction(()=>{
   const e=row('enrollments',id);
   const role=authorizeReviewer(who,e);
   core.check(e.status==='pending'||e.status==='cancel_requested','TRANSITION','该申请已处理',409);
   const at=iso();
   if(e.status==='cancel_requested'){
    core.check(p.action==='cancelApprove'||p.action==='cancelReject','INPUT','请选择取消处理方式');
    e.status=p.action==='cancelApprove'?'cancelled':'approved';
    e.history=[...(e.history||[]),{version:e.version,status:e.status,note:p.note||'取消处理',by:who.subject,at,materials:e.materials}];
    e.updatedAt=at;
    save('enrollments',e);
    notice(e.owner,e.status==='cancelled'?'取消申请已通过':'取消申请未通过，报名继续有效','请查看原报名详情。',e.id,{enrollmentId:e.id});
    completeEnrollmentTask(e.id,at);
   audit(e,'enrollment.cancel.'+(p.action==='cancelApprove'?'approved':'rejected'),requestId||who.requestId,who.subject,{enrollmentId:e.id});
    return enrollmentView(e,{who});
   }
   core.check(['return','approve'].includes(p.action),'INPUT','处理方式无效');
   if(p.action==='return'){
    const note=text(p.note,'退回原因',800);
    e.status='returned';e.returnNote=note;
    e.history=[...(e.history||[]),{version:e.version,status:'returned',note,by:who.subject,at,materials:e.materials}];
    notice(e.owner,'学员报名需补充','请查看退回原因并从原单补齐后重新提交。',e.id,{enrollmentId:e.id});
   }else{
    e.status='approved';
    e.history=[...(e.history||[]),{version:e.version,status:'approved',note:p.note||'审核通过',by:who.subject,at,materials:e.materials}];
    linkTraining(e,who,requestId);
    notice(e.owner,'学员报名已通过','已关联培训记录，可在我的报名查看后续安排。',e.id,{enrollmentId:e.id});
   }
   e.updatedAt=at;
   save('enrollments',e);
   completeEnrollmentTask(e.id,at);
   audit(e,'enrollment.'+p.action,requestId||who.requestId,who.subject,{enrollmentId:e.id,by:role});
   return enrollmentView(e,{who});
  });
 }
 function linkTraining(e,who,requestId){
  const existing=db.prepare('SELECT id FROM training_records WHERE enrollment_id=?').get(e.id);
  if(existing)return existing.id;
  const courseId=e.courseId,outletId=e.outlet,ownerRow=outletRecord(e.outlet);
  const learner=e.name;
  // 报名关联记录使用独立身份键：同名不同人不再复用或改写既有培训记录。
  const learnerKey=(learner.normalize('NFKC').replace(/\s+/g,' ').toLowerCase())+'#'+e.id;
  // 目录课程映射为现有培训课程档案，保证培训记录外键与既有入口可用
  const courseRecord=JSON.parse(db.prepare('SELECT data FROM courses WHERE id=?').get(courseId)?.data||'null');
  db.prepare('INSERT OR IGNORE INTO training_courses(id,title,content,status,created_at,updated_at) VALUES(?,?,?,?,?,?)')
   .run(courseId,courseRecord?.name||'培训课程','',courseRecord?.status==='published'?'published':'draft',iso(),iso());
  const id='training-'+crypto.randomUUID(),at=iso();
  db.prepare(`INSERT INTO training_records(id,course_id,outlet_id,owner,learner,learner_key,status,created_at,updated_at,enrollment_id)
   VALUES(?,?,?,?,?,?,'in_progress',?,?,?)`).run(id,courseId,outletId,ownerRow.owner,learner,learnerKey,at,at,e.id);
  audit({id,owner:ownerRow.owner,outlet:outletId},'training.linked_from_enrollment',requestId||who.requestId,who.subject,{enrollmentId:e.id,trainingId:id});
  return id;
 }
 function cancelRequest(who,id,p,requestId){
  return store.transaction(()=>{
   const e=row('enrollments',id);
   core.check(e.owner===who.subject,'FORBIDDEN','仅本人可申请取消',403);
   core.check(e.status==='approved','TRANSITION','已通过的报名才需要申请取消',409);
   const at=iso();
   e.status='cancel_requested';
   e.history=[...(e.history||[]),{version:e.version,status:'cancel_requested',note:p&&p.reason?text(p.reason,'取消原因',300):'学员申请取消',by:who.subject,at,materials:e.materials}];
   e.updatedAt=at;
   save('enrollments',e);
   const outletRow=outletRecord(e.outlet);
   if(outletRow){
    for(const account of db.prepare('SELECT data FROM accounts WHERE owner=?').all(outletRow.owner).map(r=>JSON.parse(r.data))){
     if(account.status==='active')notice(account.owner,'学员申请取消报名',outletRow.name+'：请进入原报名处理。',e.id,{enrollmentId:e.id});
    }
   }
   audit(e,'enrollment.cancel.requested',requestId||who.requestId,who.subject,{enrollmentId:e.id});
   return enrollmentView(e,{who});
  });
 }

 // 停业/关闭后作废已有报名（R04/R05 联动，由命令后置钩子调用）。
 // B3/补01：总部在撤权后把待审报名改派给有权经办人，原 ID 继续办理并留痕。
 function reassignEnrollment(who,id,p){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可改派学员申请',403);
  const e=row('enrollments',id);
  core.check(['pending','returned','cancel_requested'].includes(e.status),'TRANSITION','当前状态不可改派',409);
  const reason=text(p.reason,'改派原因',500);
  const assigneeSubject=text(p.assigneeSubject,'新经办人',120);
  const outletRow=outletRecord(e.outlet);
  core.check(outletRow,'NOT_FOUND','网点不存在',404);
  let role=null,name=null,actor=null;
  const staffRow=db.prepare('SELECT data FROM staffAccounts WHERE id=? AND status=?').get(assigneeSubject,'active');
  if(staffRow){
   const staff=JSON.parse(staffRow.data);
   core.check(staff.role==='ops','FORBIDDEN','仅运营岗位或本主体授权负责人可接办学員申请',403);
   role='ops';name=staff.name;actor=assigneeSubject;
  } else {
   const accounts=db.prepare('SELECT data FROM accounts WHERE owner=?').all(outletRow.owner).map(r=>JSON.parse(r.data));
   const account=accounts.find(a=>(a.subject||a.actor)===assigneeSubject);
   core.check(account,'NOT_FOUND','未找到该经办人账号或岗位',404);
   core.check(account.status==='active','CONFLICT','接办负责人账号未开通',409);
   core.check(!orgRevoked(outletRow.owner),'CONFLICT','该主体已撤权，只能改派给总部运营岗位',409);
   const scope=account.outletScope;
   core.check(!Array.isArray(scope)||scope.includes(e.outlet),'FORBIDDEN','接办负责人未获该网点授权',403);
   role='partner';name=account.managerName;actor=account.actor;
  }
  return store.transaction(()=>{
   const at=iso();
   const assignee={actor,subject:assigneeSubject,role,name};
   e.assignee=assignee;
   e.assigneeHistory=[...(e.assigneeHistory||[]),{from:e.previousAssignee||null,to:assignee,reason,at,by:who.subject||who.actor}];
   e.previousAssignee=assignee;
   e.status='pending';e.updatedAt=at;
   e.history=[...(e.history||[]),{version:e.version,status:'pending',note:'总部改派：'+reason,by:who.subject||who.actor,at,materials:e.materials}];
   save('enrollments',e);
   const taskKey="enrollment_review|"+e.id;
   const existing=db.prepare("SELECT data FROM businessTasks WHERE status IN ('open','in_progress') AND json_extract(data,'$.recordId')=?").get(e.id);
   const task={id:existing?JSON.parse(existing.data).id:'task-'+crypto.randomUUID(),owner:outletRow.owner,outlet:e.outlet,role,month:null,
    target:'enrollment',recordId:e.id,taskKey,kind:'enrollment_review',status:'open',internal:role==='ops',title:'学员申请待办理',
    createdAt:existing?JSON.parse(existing.data).createdAt:at,updatedAt:at,
    ...require('../shared/responsibilities.cjs').metadata({kind:'enrollment_review',role,queue:role==='ops'?'hq':'partner',businessType:'enrollments',businessId:e.id,outlet:e.outlet,owner:outletRow.owner,key:taskKey,scopeKey:e.id,ctx:{requestId:who.requestId}}) };
   require('../shared/responsibilities.cjs').assign(task,{role,userId:assigneeSubject},{actor:who.actor||'manager',subject:who.subject||'manager',at,requestId:who.requestId,note:reason});
   store.save({businessTasks:[task]});
   notice(outletRow.owner,'学员申请已改派','总部已将待办转交'+ (name||assigneeSubject) +' 办理：'+reason,e.id,{enrollmentId:e.id});
   audit(e,'enrollment.reassigned',who.requestId,who.subject,{enrollmentId:e.id,to:assigneeSubject,role,reason});
   return enrollmentView(e,{who});
  });
 }
 function completeEnrollmentTask(enrollmentId,at){
  const row=db.prepare("SELECT data FROM businessTasks WHERE status IN ('open','in_progress') AND json_extract(data,'$.kind')='enrollment_review' AND json_extract(data,'$.recordId')=?").get(enrollmentId);
  if(!row)return;
  const task=JSON.parse(row.data);
  require('../shared/responsibilities.cjs').close(task,at,'business_fact');
  store.save({businessTasks:[task]});
 }
 function voidForOutlet(outletId,reason,requestId){
  const rows=db.prepare("SELECT data FROM enrollments WHERE outlet=? AND status IN ('pending','returned','cancel_requested','approved')").all(outletId);
  for(const raw of rows){
   const e=JSON.parse(raw.data);
   const at=iso();
   e.status='voided';
   e.history=[...(e.history||[]),{version:e.version,status:'voided',note:reason,by:'system',at,materials:e.materials}];
   e.updatedAt=at;
   save('enrollments',e);
   notice(e.owner,'报名已作废',reason+'。保留原申请、培训记录与历史，可回原单查看原因。',e.id,{enrollmentId:e.id});
   audit(e,'enrollment.voided',requestId||null,'system',{enrollmentId:e.id,outlet:outletId,reason});
  }
  return rows.length;
 }

 // ---- 可报名网点（学员报名入口） ----
 function enrollableOutlets(who){
  const rows=db.prepare('SELECT data FROM outlets ORDER BY rowid').all().map(r=>JSON.parse(r.data));
  const pendingMoves=new Set(db.prepare("SELECT outlet FROM requests WHERE json_extract(data,'$.type')='locationChange' AND status IN ('pending','supplement')").all().map(r=>r.outlet));
  const revokedOwners=new Set(db.prepare("SELECT id FROM organizations WHERE json_extract(data,'$.status')='revoked'").all().map(r=>r.id));
  const items=rows.filter(o=>outletEnrollable(o,null)&&!pendingMoves.has(o.id)&&!revokedOwners.has(o.owner))
   .map(o=>({id:o.id,name:o.name,address:o.address||'',city:o.city||'',province:o.province||''}));
  return {items};
 }

 // ---- 材料上传 ----
 async function materialUpload(who,p){
  core.check(p.purpose==='enrollment-material','INPUT','附件用途无效');
  const accepted=typeof p.type==='string'&&Object.hasOwn(FILE_TYPES,p.type)&&FILE_TYPES[p.type];
  core.check(accepted&&typeof p.name==='string'&&p.name.length<=120&&!/[/\\:\u0000-\u001f\u007f]/.test(p.name)&&accepted.test(p.name),
   'INPUT','请选择 PNG、JPEG、WebP 图片或 PDF 文件');
  core.check(typeof p.base64==='string'&&p.base64.length<=7*1024*1024&&/^[A-Za-z0-9+/]+={0,2}$/.test(p.base64),'INPUT','材料内容无效');
  const bytes=Buffer.from(p.base64,'base64');
  core.check(bytes.length>0&&bytes.length<=IMAGE_LIMIT,'INPUT','材料内容无效或超过5MB');
  const isPdf=p.type==='application/pdf';
  const sanitized=isPdf?{name:p.name,bytes,originalDigest:crypto.createHash('sha256').update(bytes).digest('hex'),width:null,height:null,transformVersion:'pdf-passthrough-v1'}
   :await sanitizeImage(bytes,p.type,p.name);
  const id='file-'+crypto.randomUUID();
  store.transaction(()=>{
   db.prepare('INSERT INTO files VALUES(?,?,?,?,?,?,?,?,?)').run(id,who.subject,core.own(who.actor)||null,sanitized.name,p.type,sanitized.bytes.length,
    crypto.createHash('sha256').update(sanitized.bytes).digest('hex'),sanitized.bytes,iso());
   db.prepare('INSERT OR IGNORE INTO file_metadata VALUES(?,?,?,?,?)').run(id,sanitized.originalDigest,sanitized.width,sanitized.height,sanitized.transformVersion);
   db.prepare('INSERT INTO enrollment_files(file_id,enrollment_id) VALUES(?,NULL)').run(id);
  });
  audit({id},'enrollment.material.uploaded',who.requestId,who.subject,{fileId:id});
  return {id,name:sanitized.name,type:p.type,size:sanitized.bytes.length,url:'/api/files/'+id};
 }

 return {catalog,programCreate,programPublish,courseCreate,coursePublish,courseMaterials,listEnrollments,enrollableOutlets,enrollmentDetail,reassignEnrollment,
  submitEnrollment,withdraw,resubmit,review,cancelRequest,voidForOutlet,materialUpload,isStudent};
}

module.exports={enrollmentService};
