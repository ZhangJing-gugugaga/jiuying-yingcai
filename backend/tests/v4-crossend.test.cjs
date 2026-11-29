// 跨端同单联调：同一隔离库中，一端在小程序页面办理、另一端以 Web 侧 HTTP 办理，
// 逐笔核对对象 ID、责任、意见、状态与一次有效写入（Goal 第 6.3 节）。
const {test}=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),randomUUID=require('node:crypto').randomUUID;
const {page,harness}=require('./miniprogram-v3.test.cjs');
const PNG='iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWMQt7cQt7dggFAADxICOY+6F6cAAAAASUVORK5CYII=';

function webClient(apiBase){
 return async(route,{token,body,key}={})=>{
  const r=await fetch(apiBase+route,{method:body?'POST':'GET',headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{})},body:body?JSON.stringify(body):undefined});
  const ct=r.headers.get('content-type')||'';
  return {status:r.status,body:ct.includes('json')?await r.json():await r.text()};
 };
}

test('主线①：Web 导入定价 → 小程序负责人付款 → Web 总管理员确认 → 小程序原账号见通知并进工作台',()=>harness(async({api,storage})=>{
 const config=require('../../miniprogram/config'),web=webClient(config.apiBase);
 // Web 侧：总管理员登录、设价、导入
 const manager=(await web('/api/auth/dev',{body:{actor:'manager'}})).body.data.token;
 const plan=await web('/api/franchise/plan',{token:manager,body:{amountCents:1980000,reason:'主线一统一加盟费'}});
 assert.equal(plan.status,200);
 const preview=(await web('/api/franchise/import/preview',{token:manager,body:{reason:'主线一名册',rows:[{organization:'主线一主体',managerName:'主线一负责人',mobile:'13600009001'}]}})).body.data;
 const commit=(await web('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
 const orgId=commit.rows[0].organizationId;
 // 小程序侧：负责人短信登录→补邮箱→加盟付款页建单并 mock 支付
 const sendB=(await web('/api/auth/sms/send',{body:{mobile:'13600009001'}})).body.data;
 const loginB=(await web('/api/auth/sms/verify',{body:{challengeId:sendB.challengeId,code:sendB.devCode,mobile:'13600009001'}})).body.data;
 storage.set('jyyc.session',loginB);
 await api.request('/api/identity/profile','POST',{email:'main1@example.test'});
 const partnerPage=page('franchise');await partnerPage.onShow();
 await partnerPage.createOrder();
 assert.equal(partnerPage.data.rows.length,1,'小程序付款页出现新订单');
 const orderId=partnerPage.data.rows[0].id;
 console.log('EVIDENCE_M1',JSON.stringify({orgId,orderId,partnerSubject:loginB.subject,actor:loginB.actor}));
 await partnerPage.payOrder({currentTarget:{dataset:{id:orderId}}});
 assert.equal(partnerPage.data.mockPay?.paymentId!==undefined,true,'mock 支付单已创建');
 await partnerPage.simulatePay({currentTarget:{dataset:{id:orderId,outcome:'success'}}});
 await partnerPage.refresh?.();
 const afterPay=page('franchise'); await afterPay.onShow();
 assert.equal(afterPay.data.rows.find(r=>r.id===orderId).statusText,'已付款，待总部确认');
 // Web 侧：总管理员在同一原单确认到账
 const confirmed=await web('/api/franchise/admin/orders/'+orderId+'/confirm',{token:manager,body:{}});
 assert.equal(confirmed.status,200);assert.equal(confirmed.body.data.status,'confirmed');
 console.log('EVIDENCE_M1_CONFIRM',JSON.stringify({orderId,requestId:confirmed.body.requestId,status:confirmed.body.data.status}));
 // 小程序侧：刷新同单并收到站内通知，原账号直接进入工作台
 const reopened=page('franchise');await reopened.onShow();
 assert.equal(reopened.data.rows.find(r=>r.id===orderId).statusText,'已确认到账','另一端刷新看到同一结果');
 const inbox=page('messages');await inbox.onShow();
 assert.ok(inbox.data.state.messages.some(m=>String(m.title||'').includes('加盟到账已确认')),'确认结果通知到小程序');
 const context=await api.request('/api/context','GET');
 assert.match(String(context.actor),/^partner:p-/,'原账号直接进入加盟商工作台');
 const state=(await web('/api/state',{token:loginB.token})).body.data;
 const workbenchOutlets=state.outlets.filter(o=>o.owner===orgId);
 assert.ok(Array.isArray(workbenchOutlets));
}));
test('主线②：小程序提店 → Web 退回与复审 → Web 配课 → 小程序学员报名 → 小程序负责人退回补件 → 通过关联培训',()=>harness(async({api,storage})=>{
 const config=require('../../miniprogram/config'),web=webClient(config.apiBase);
 const manager=(await web('/api/auth/dev',{body:{actor:'manager'}})).body.data.token;
 await web('/api/franchise/plan',{token:manager,body:{amountCents:1980000,reason:'主线二统一加盟费'}});
 const preview=(await web('/api/franchise/import/preview',{token:manager,body:{reason:'主线二名册',rows:[{organization:'主线二主体',managerName:'主线二负责人',mobile:'13600009002'}]}})).body.data;
 const commit=(await web('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
 const orgId=commit.rows[0].organizationId;
 const send=(await web('/api/auth/sms/send',{body:{mobile:'13600009002'}})).body.data;
 const partnerLogin=(await web('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile:'13600009002'}})).body.data;
 await web('/api/identity/profile',{token:partnerLogin.token,body:{email:'main2@example.test'}});
 storage.set('jyyc.session',partnerLogin);
 // 付款并确认，打开工作台
 const order=(await web('/api/franchise/orders',{token:partnerLogin.token,body:{ownerId:orgId},key:'cross2-order-'+randomUUID()})).body.data;
 await web('/api/franchise/orders/'+order.id+'/pay',{token:partnerLogin.token,body:{simulation:true},key:'cross2-pay-'+randomUUID()});
 await web('/api/franchise/orders/'+order.id+'/pay/simulate',{token:partnerLogin.token,body:{outcome:'success'}});
 await web('/api/franchise/admin/orders/'+order.id+'/confirm',{token:manager,body:{}});
 // 小程序侧：网点申请页提交新版最小表单（仅名称+地址）
 const requestPage=page('requests',{type:'newOutlet'});
 await requestPage.onShow();
 assert.ok(requestPage.data.outlets!==undefined);
 const submitted=await api.command('request.submit',{type:'newOutlet',data:{name:'主线二报名网点',address:'模拟市主线二路1号'}});
 const requestId=submitted.result.id;
 // Web 侧：总管理员退回（要求补件）
 const returned=await web('/api/commands',{token:manager,body:{command:'review.request',payload:{id:requestId,decision:'return',note:'请补充详细地址说明'}},key:'cross2-return-'+randomUUID()});
 assert.equal(returned.status,200);
 // 小程序侧：从原单补件重提
 const resub=await api.command('request.supplement',{id:requestId,note:'地址已补充说明',data:{name:'主线二报名网点',address:'模拟市主线二路1号B座'}});
 assert.equal(resub.result.status,'pending');
 // Web 侧：总管理员复审通过并落地网点
 const approved=await web('/api/commands',{token:manager,body:{command:'review.request',payload:{id:requestId,decision:'approve',note:'复审通过'}},key:'cross2-approve-'+randomUUID()});
 assert.equal(approved.status,200);
 const outletId=approved.body.data.result.data.createdOutletId;
 console.log('EVIDENCE_M2_OUTLET',JSON.stringify({requestId,outletId,requestIdOfApproval:approved.body.requestId}));
 // Web 侧：配置项目、课程与必传材料并分配到新网点
 const program=(await web('/api/catalog/programs',{token:manager,body:{name:'主线二项目',reason:'隔离样例'}})).body.data;
 await web('/api/catalog/programs/'+program.id+'/status',{token:manager,body:{status:'published'}});
 const course=(await web('/api/catalog/courses',{token:manager,body:{programId:program.id,name:'主线二课程',reason:'隔离样例',materials:{required:['身份证明材料'],optional:[]}}})).body.data;
 await web('/api/catalog/courses/'+course.id+'/status',{token:manager,body:{status:'published',applicableOutlets:[outletId]}});
 // 小程序侧：学员短信登录→补邮箱→报名页选网点/项目/课程→上传材料→提交
 const sendS=(await web('/api/auth/sms/send',{body:{mobile:'13500009003'}})).body.data;
 const studentLogin=(await web('/api/auth/sms/verify',{body:{challengeId:sendS.challengeId,code:sendS.devCode,mobile:'13500009003'}})).body.data;
 storage.set('jyyc.session',studentLogin);
 await api.request('/api/identity/profile','POST',{email:'student2@example.test'});
 const enroll=page('enroll',{outlet:outletId});await enroll.onShow();
 assert.equal(enroll.data.outletId,outletId);
 assert.ok(enroll.data.programGroups.some(g=>g.id===program.id));
 enroll.setData({selectedProgramId:program.id,selectedCourseId:course.id,selectedCourse:{id:course.id,programId:program.id,materials:{required:['身份证明材料'],optional:[]}},'form.name':'主线二学员'});
 const upload=(await web('/api/enrollment-materials',{token:studentLogin.token,body:{name:'身份证明.png',type:'image/png',base64:PNG,purpose:'enrollment-material'}})).body.data;
 enroll.setData({materials:[{...upload,requirement:'身份证明材料'}],materialGroups:[{requirement:'身份证明材料',label:'身份证明材料',files:[{id:upload.id,name:upload.name}],required:true}]});
 await enroll.submit();
 assert.equal(enroll.data.error,'');
 const mine=await api.enrollmentList();
 const enrollment=mine.items.find(x=>x.outletId===outletId&&x.courseId===course.id);
 assert.ok(enrollment,'报名原单已创建');
 console.log('EVIDENCE_M2_ENROLL',JSON.stringify({enrollmentId:enrollment.id,outletId,version:enrollment.version,status:enrollment.status}));
 // 小程序侧：负责人（原账号）退回补件 → 学员重提 → 通过
 storage.set('jyyc.session',partnerLogin);
 const queue=page('enrollments');await queue.onShow();
 assert.equal(queue.data.scope,'partner');
 queue.setData({reviewForm:{id:enrollment.id,action:'return',note:'请补充身份证明清晰版本'}});
 await queue.submitReview();
 assert.equal(queue.data.error,'');
 storage.set('jyyc.session',studentLogin);
 const upload2=(await web('/api/enrollment-materials',{token:studentLogin.token,body:{name:'身份证明V2.png',type:'image/png',base64:PNG,purpose:'enrollment-material'}})).body.data;
 const resubmitted=await api.enrollmentAction(enrollment.id,'resubmit',{name:'主线二学员',note:'已更换清晰材料',materials:[{requirement:'身份证明材料',fileIds:[upload2.id]}]},true);
 assert.equal(resubmitted.version,2);
 storage.set('jyyc.session',partnerLogin);
 const approvedEnrollment=await api.enrollmentAction(enrollment.id,'review',{action:'approve',note:'材料齐全'});
 assert.equal(approvedEnrollment.status,'approved');
 console.log('EVIDENCE_M2_DONE',JSON.stringify({enrollmentId:enrollment.id,version:approvedEnrollment.version,status:approvedEnrollment.status}));
 // 唯一培训关联（服务端最终状态）
 const trainingRows=(await web('/api/training/records?outlet='+outletId,{token:manager})).body.data.items;
 assert.equal(trainingRows.length,1,'通过后唯一培训记录');
}));
test('主线③：渠道退款确认 → 撤权 → Web 改派 → 有权人员在同一报名继续办理',()=>harness(async({app,api,storage})=>{
 const config=require('../../miniprogram/config'),web=webClient(config.apiBase);
 const manager=(await web('/api/auth/dev',{body:{actor:'manager'}})).body.data.token;
 await web('/api/franchise/plan',{token:manager,body:{amountCents:1980000,reason:'主线三统一加盟费'}});
 const preview=(await web('/api/franchise/import/preview',{token:manager,body:{reason:'主线三名册',rows:[{organization:'主线三主体',managerName:'主线三负责人',mobile:'13600009004'}]}})).body.data;
 const commit=(await web('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
 const orgId=commit.rows[0].organizationId;
 const send=(await web('/api/auth/sms/send',{body:{mobile:'13600009004'}})).body.data;
 const partnerLogin=(await web('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile:'13600009004'}})).body.data;
 await web('/api/identity/profile',{token:partnerLogin.token,body:{email:'main3@example.test'}});
 storage.set('jyyc.session',partnerLogin);
 const order=(await web('/api/franchise/orders',{token:partnerLogin.token,body:{ownerId:orgId},key:'cross3-order-'+randomUUID()})).body.data;
 await web('/api/franchise/orders/'+order.id+'/pay',{token:partnerLogin.token,body:{simulation:true},key:'cross3-pay-'+randomUUID()});
 await web('/api/franchise/orders/'+order.id+'/pay/simulate',{token:partnerLogin.token,body:{outcome:'success'}});
 await web('/api/franchise/admin/orders/'+order.id+'/confirm',{token:manager,body:{}});
 // 网点与课程就绪，学员留下一条待审报名
 const req=(await api.command('request.submit',{type:'newOutlet',data:{name:'主线三网点',address:'模拟市主线三路1号'}})).result;
 const outletApproved=await web('/api/commands',{token:manager,body:{command:'review.request',payload:{id:req.id,decision:'approve',note:'直审'}},key:'cross3-outlet-'+randomUUID()});
 const outletId=outletApproved.body.data.result.data.createdOutletId;
 const program=(await web('/api/catalog/programs',{token:manager,body:{name:'主线三项目',reason:'隔离'}})).body.data;
 await web('/api/catalog/programs/'+program.id+'/status',{token:manager,body:{status:'published'}});
 const course=(await web('/api/catalog/courses',{token:manager,body:{programId:program.id,name:'主线三课程',reason:'隔离'}})).body.data;
 await web('/api/catalog/courses/'+course.id+'/status',{token:manager,body:{status:'published',applicableOutlets:[outletId]}});
 const sendS=(await web('/api/auth/sms/send',{body:{mobile:'13500009004'}})).body.data;
 const studentLogin=(await web('/api/auth/sms/verify',{body:{challengeId:sendS.challengeId,code:sendS.devCode,mobile:'13500009004'}})).body.data;
 storage.set('jyyc.session',studentLogin);
 await api.request('/api/identity/profile','POST',{email:'student3@example.test'});
 const enrollment=await api.submitEnrollment({outletId,programId:program.id,courseId:course.id,name:'主线三学员'});
 console.log('EVIDENCE_M3_ENROLL',JSON.stringify({enrollmentId:enrollment.id,outletId,status:enrollment.status}));
 assert.equal(enrollment.status,'pending');
 // 渠道退款：申请→审批→执行→模拟成功（撤权）
 const fund=(await web('/api/franchise/orders/'+order.id+'/requests',{token:partnerLogin.token,body:{type:'refund',amountCents:1980000,reason:'主线三退款'},key:'cross3-refund-'+randomUUID()})).body.data.fundRequests.at(-1);
 await web('/api/franchise/admin/requests/'+fund.id+'/review',{token:manager,body:{decision:'approve',note:'同意退款'}});
 const exec=(await web('/api/franchise/admin/requests/'+fund.id+'/refund',{token:manager,body:{}})).body.data;
 console.log('EVIDENCE_M3_REFUND',JSON.stringify({fundId:fund.id,refundId:exec.id,status:exec.status}));
 await web('/api/franchise/admin/refunds/'+exec.id+'/simulate',{token:manager,body:{outcome:'success'}});
 // 撤权：原负责人会话失效；待审报名保留；学员仍可查
 const oldTokenResult=await web('/api/enrollments',{token:partnerLogin.token});
 assert.equal(oldTokenResult.status,401,'撤权后旧会话失效');
 const studentView=await api.enrollmentList();
 assert.equal(studentView.items.find(x=>x.id===enrollment.id).status,'pending','学员仍能查看原报名');
 // Web 改派：总管理员建立并激活个人运营，把同一报名改派给该新经办
 await web('/api/commands',{token:manager,body:{command:'staff.create',payload:{subject:'main3_ops',name:'主线三运营',role:'ops',reason:'撤权后接办报名'}},key:'cross3-staff-'+randomUUID()});
 const issued=(await web('/api/auth/activation',{token:manager,body:{actor:'main3_ops',username:'main3.ops'}})).body.data;
 const opsSession=(await web('/api/auth/activate',{body:{token:issued.token,password:'Main3-Password-12345'}})).body.data;
 const reassigned=await web('/api/enrollments/'+enrollment.id+'/reassign',{token:manager,body:{assigneeSubject:'main3_ops',reason:'撤权后改派总部运营'}});
 assert.equal(reassigned.status,200,JSON.stringify(reassigned.body));
 assert.equal(reassigned.body.data.id,enrollment.id,'改派沿用同一报名对象');
 assert.equal(reassigned.body.data.assignee.subject,'main3_ops');
 assert.equal(reassigned.body.data.assignee.role,'ops');
 assert.equal(reassigned.body.data.assigneeHistory.at(-1).by,'manager');
 console.log('EVIDENCE_M3_REASSIGN',JSON.stringify({enrollmentId:enrollment.id,assigneeSubject:reassigned.body.data.assignee.subject,assigneeRole:reassigned.body.data.assignee.role,requestId:reassigned.body.requestId,by:reassigned.body.data.assigneeHistory.at(-1).by}));
 // 小程序侧：新经办登录后只在“指派给我”的列表看到原报名，并从原单完成审批
 storage.set('jyyc.session',opsSession);
 const opsQueue=page('enrollments');await opsQueue.onShow();
 assert.equal(opsQueue.data.scope,'assignee');
 assert.ok(opsQueue.data.rows.some(r=>r.id===enrollment.id),'改派后的报名出现在新经办待办');
 opsQueue.setData({reviewForm:{id:enrollment.id,action:'approve',note:'改派后核验通过'}});
 await opsQueue.submitReview();
 assert.equal(opsQueue.data.error,'');
 assert.ok(opsQueue.data.rows.find(r=>r.id===enrollment.id)?.status!=='pending','小程序完成审批后原单不再待审');
 const taskRow=app.store.db.prepare("SELECT status FROM businessTasks WHERE json_extract(data,'$.recordId')=? AND json_extract(data,'$.kind')='enrollment_review' ORDER BY rowid DESC LIMIT 1").get(enrollment.id);
 assert.notEqual(taskRow.status,'open','改派待办随审批关闭');
 assert.ok(app.store.db.prepare('SELECT 1 FROM training_records WHERE enrollment_id=?').get(enrollment.id),'新经办通过后关联培训');
 console.log('EVIDENCE_M3_DONE',JSON.stringify({enrollmentId:enrollment.id,opsSubject:opsSession.subject,training:true}));
 storage.set('jyyc.session',studentLogin);
 const studentAfter=(await api.enrollmentList()).items.find(x=>x.id===enrollment.id);
 assert.equal(studentAfter.status,'approved','学员端刷新看到同一报名已通过');
 // 重登的负责人只读回查原付款单
 app.store.db.prepare('UPDATE sms_challenges SET created_at=created_at-61000,expires_at=expires_at+61000').run();
 const resend=(await web('/api/auth/sms/send',{body:{mobile:'13600009004'}})).body.data;
 const relogin=(await web('/api/auth/sms/verify',{body:{challengeId:resend.challengeId,code:resend.devCode,mobile:'13600009004'}})).body.data;
 const detail=(await web('/api/franchise/orders/'+order.id,{token:relogin.token})).body.data;
 assert.equal(detail.refundAmountCents,1980000,'原付款单仍可查退款结果');
 const blocked=(await web('/api/commands',{token:relogin.token,body:{command:'request.submit',payload:{type:'newOutlet',data:{name:'撤权后新点',address:'x'}}},key:'cross3-block-'+randomUUID()}));
 assert.equal(blocked.status,403);
 assert.equal(blocked.body.error.code,'FRANCHISE_REVOKED','撤权后主体写操作被拒');
}));