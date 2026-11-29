'use strict';
// 二审专项：补件页移除旧件同步分组、退回期间新增必传项从原单补齐并提交。
const {test}=require('node:test'),assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
const {page,harness}=require('./miniprogram-v3.test.cjs');
const PNG='iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWMQt7cQt7dggFAADxICOY+6F6cAAAAASUVORK5CYII=';
test('C2 二审页面：退回期间新增必传项可见，移除旧件同步分组并提交新清单',()=>harness(async({app,storage})=>{
 const base=require('../../miniprogram/config').apiBase;
 const post=async(route,body,token,key)=>{const r=await fetch(base+route,{method:'POST',headers:{...(token?{Authorization:'Bearer '+token}:{}),'Content-Type':'application/json',...(key?{'Idempotency-Key':key}:{})},body:JSON.stringify(body)});return {status:r.status,body:await r.json()};};
 const get=async(route,token)=>(await fetch(base+route,{headers:{Authorization:'Bearer '+token}})).json();
 const manager=(await post('/api/auth/dev',{actor:'manager'})).body.data.token;
 const programResponse=await post('/api/catalog/programs',{name:'补件页面复验项目',reason:'隔离'},manager);
 const program=programResponse.body.data;
 await post('/api/catalog/programs/'+program.id+'/status',{status:'published'},manager);
 const courseResponse=await post('/api/catalog/courses',{programId:program.id,name:'补件页面复验课程',materials:{required:['身份证明材料'],optional:[]},reason:'隔离'},manager);
 const course=courseResponse.body.data;
 await post('/api/catalog/courses/'+course.id+'/status',{status:'published',applicableOutlets:['cs']},manager);
 const send=(await post('/api/auth/sms/send',{mobile:'13500013001'})).body.data;
 const student=(await post('/api/auth/sms/verify',{challengeId:send.challengeId,code:send.devCode,mobile:'13500013001'})).body.data;
 await post('/api/identity/profile',{email:'resubmit-page@example.test'},student.token);
 const upload=async name=>(await post('/api/enrollment-materials',{name,type:'image/png',base64:PNG,purpose:'enrollment-material'},student.token)).body.data;
 const idCard=await upload('身份证明.png');
 const enrollmentResponse=await post('/api/enrollments',{outletId:'cs',programId:program.id,courseId:course.id,name:'补件页面学员',materials:[{requirement:'身份证明材料',fileIds:[idCard.id]}]},student.token,'c2b-ui-'+randomUUID());
 const submitted=enrollmentResponse.body.data;
 const partner=(await post('/api/auth/dev',{actor:'partnerA'})).body.data.token;
 assert.equal((await post('/api/enrollments/'+submitted.id+'/review',{action:'return',note:'请补学历证明'},partner)).status,200);
 // 退回期间总部课程新增必传项
 const materialChange=await post('/api/catalog/courses/'+course.id+'/materials',{
  materials:{required:['身份证明材料','学历证明'],optional:[]},reason:'补足学历证明'
 },manager);
 assert.equal(materialChange.status,200,JSON.stringify(materialChange.body));
 storage.set('jyyc.session',student);
 const pageView=page('enrollments');
 await pageView.onShow();
 const row=pageView.data.rows.find(x=>x.id===submitted.id);
 assert.ok(row,'退回原单出现在我的报名');
 assert.equal(row.canResubmit,true);
 pageView.openResubmitForm({currentTarget:{dataset:{id:submitted.id}}});
 const form=pageView.data.resubmitForm;
 assert.equal(form.materialGroups.length,2,'页面按当前课程显示两项必传');
 assert.deepEqual(form.materialGroups.map(g=>g.requirement),['身份证明材料','学历证明']);
 assert.equal(form.materialGroups[0].files.length,1,'旧材料归入原清单项');
 assert.equal(form.materialGroups[1].files.length,0,'新增必传项为空待补');
 assert.match(form.materialsNotice,/课程材料清单已更新/);
 // 移除旧件：展示列表与分组必须同时移除
 pageView.removeResubmitMaterial({currentTarget:{dataset:{id:idCard.id}}});
 assert.equal(pageView.data.resubmitForm.materialGroups[0].files.some(x=>x.id===idCard.id),false,'移除后分组不再保留旧件');
 const select=requirement=>({currentTarget:{dataset:{requirement}}});
 let pickPDF;
 global.wx.chooseMessageFile=options=>{pickPDF=options;};
 let imageCalls=0;
 global.wx.chooseMedia=options=>{imageCalls++;options.success({tempFiles:[{tempFilePath:'/tmp/材料.png',size:100}]});};
 const pdf=Buffer.from('%PDF-1.4\n% Certificate\n%%EOF\n').toString('base64');
 global.wx.getFileSystemManager=()=>({readFile:options=>options.success({data:options.filePath.endsWith('.pdf')?pdf:PNG})});
 const cancelled=pageView.chooseResubmitFile(select('学历证明'));
 await pageView.chooseResubmitMaterial(select('身份证明材料'));
 assert.equal(imageCalls,0,'打开文件选择器期间不能切换目标');
 pickPDF.fail({errMsg:'chooseMessageFile:fail cancel'});
 await cancelled;
 assert.equal(pageView.data.error,'');
 const picked=pageView.chooseResubmitFile(select('身份证明材料'));
 pickPDF.success({tempFiles:[{path:'/tmp/proof.pdf',name:'proof.pdf',size:100}]});
 await picked;
 await pageView.chooseResubmitMaterial(select('学历证明'));
 assert.equal(imageCalls,1);
 const [idGroup,diplomaGroup]=pageView.data.resubmitForm.materialGroups;
 const idCard2=idGroup.files[0],diploma=diplomaGroup.files[0];
 assert.ok(idCard2.id&&diploma.id);
 const requests=[];
 const forward=wx.request;
 wx.request=options=>{
  if(!options.url.endsWith('/resubmit'))return forward(options);
  requests.push(options.header['Idempotency-Key']);
  return forward({...options,success:response=>{
   assert.equal(response.statusCode,200,JSON.stringify(response.data));
   if(requests.length===1)options.fail({errMsg:'request:fail timeout'});
   else options.success(response);
  }});
 };
 await pageView.submitResubmit();
 assert.match(pageView.data.error,/超时/);
 const committed=await get('/api/enrollments/'+submitted.id,student.token);
 assert.equal(committed.data.version,2,'服务端已写入V2，首次成功回包丢失');
 await pageView.submitResubmit();
 assert.equal(requests.length,2);
 assert.equal(requests[0],requests[1]);
 assert.equal(pageView.data.error,'');
 const finalDetail=await get('/api/enrollments/'+submitted.id,student.token);
 assert.equal(finalDetail.data.version,2);
 assert.equal(finalDetail.data.status,'pending');
 assert.equal(finalDetail.data.history.filter(item=>item.version===2).length,1);
 assert.ok(finalDetail.data.history.some(item=>item.version===1));
 const requirements=finalDetail.data.materials.map(item=>item.requirement).sort();
 assert.deepEqual(requirements,['学历证明','身份证明材料']);
 assert.equal(finalDetail.data.materials.some(item=>item.id===idCard.id),false,'已移除旧件不在本次清单');
 assert.deepEqual(finalDetail.data.materials.map(item=>item.id).sort(),[idCard2.id,diploma.id].sort(),'服务端入库文件与页面选择逐项一致');
 assert.equal(finalDetail.data.materials.find(item=>item.requirement==='学历证明').id,diploma.id);
 assert.equal(finalDetail.data.materials.find(item=>item.requirement==='身份证明材料').id,idCard2.id,'指定材料替换为新文件');
 assert.equal(finalDetail.data.materials.find(item=>item.id===idCard2.id).type,'application/pdf');
 console.log('EVIDENCE_RESUBMIT',JSON.stringify({enrollmentId:submitted.id,version:finalDetail.data.version,retryKeys:requests,removedFileId:idCard.id,materials:finalDetail.data.materials.map(item=>({requirement:item.requirement,fileId:item.id,type:item.type}))}));
}));

test('补件首次结果未明：改姓名和文件分组均换键，同轮不变负载沿用键',()=>harness(async({api})=>{
 const keys=[];
 wx.request=options=>{keys.push(options.header['Idempotency-Key']);options.fail({errMsg:'request:fail timeout'});};
 const payload={name:'小林',expectedVersion:1,materials:[{requirement:'原分组',fileIds:['sample']}]};
 async function retry(p){await assert.rejects(api.enrollmentAction('enrollment-id','resubmit',p,true),{code:'NETWORK'});}
 await retry(payload);
 await retry({...payload,name:'小李'});
 const changed={...payload,name:'小李',materials:[{requirement:'新分组',fileIds:['sample']}]};
 await retry(changed);
 const apiModule=require.resolve('../../miniprogram/utils/api');
 const cached=require.cache[apiModule];
 delete require.cache[apiModule];
 try{
  await assert.rejects(require(apiModule).enrollmentAction('enrollment-id','resubmit',changed,true),{code:'NETWORK'});
 }finally{
  require.cache[apiModule]=cached;
 }
 assert.equal(new Set(keys).size,3);
 assert.equal(keys[2],keys[3]);
}));

test('报名与补件按名称分开选传项，原清单和无标签旧件保留归属',()=>{
 const current={required:['证件'],optional:['证书','经历']};
 const initial=page('enroll').materialGroupsFor({materials:current});
 assert.deepEqual(initial.map(g=>g.requirement),['证件','证书','经历']);
 const p=page('enrollments');
 p.setData({rows:[{id:'original',canResubmit:true,currentMaterials:current,materials:[
  {id:'a',requirement:'证书'},{id:'b',requirement:'经历'},{id:'c',requirement:'原来的选传项'},{id:'d',requirement:null}
 ]}]});
 p.openResubmitForm({currentTarget:{dataset:{id:'original'}}});
 assert.deepEqual(p.data.resubmitForm.materialGroups.map(g=>[g.requirement,g.files.map(f=>f.id)]),[
  ['证件',[]],['证书',['a']],['经历',['b']],['原来的选传项',['c']],[null,['d']]
 ]);
});
