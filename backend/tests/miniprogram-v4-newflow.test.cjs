// 小程序新版三方流程（R01–R05/R07）页面级隔离验证：
// - R01 登录页同页合并微信与验证码入口、资料门禁（验机+邮箱）与回跳；「我的身份」读取/修改/验机；
// - R02/R03 加盟付款页负责人下单、mock 支付到「已付款，待总部确认」、款项核对申请与总管理员确认/审批；
// - R04 新增网点首次提交仅需名称+地址（点位/照片可选）；
// - R05 学员报名目录、提交与负责人审批；R07 首页与集团页固定展示 service-1..6 已发布内容。
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),randomUUID=require('node:crypto').randomUUID;
const root=path.resolve(__dirname,'../../miniprogram');
const {page,harness}=require('./miniprogram-v3.test.cjs');

function read(file){return require('node:fs').readFileSync(path.join(root,file),'utf8');}

async function importPartner(h,{organization='隔离付款主体',mobile='13900007701'}={}){
 const managerLogin=await h.api.login('manager');const managerToken=managerLogin.token;
 await h.api.request('/api/franchise/plan','POST',{amountCents:1280000,reason:'隔离验收统一加盟费'},{Authorization:'Bearer '+managerToken});
 const preview=await h.api.request('/api/franchise/import/preview','POST',{reason:'隔离导入付款主体',
  rows:[{organization,managerName:'付款负责人',mobile}]},{Authorization:'Bearer '+managerToken});
 const commit=await h.api.request('/api/franchise/import/commit','POST',{id:preview.id},{Authorization:'Bearer '+managerToken});
 const send=await h.api.request('/api/auth/sms/send','POST',{mobile});
 const smsSession=await h.api.request('/api/auth/sms/verify','POST',{challengeId:send.challengeId,code:send.devCode,mobile});
 return {managerToken,managerSession:managerLogin,orgId:commit.rows[0].organizationId,smsSession};
}

test('加盟付款页：短信负责人在模拟渠道原单换支付尝试，锁价届满后核清再按现价建单',()=>harness(async({app,api,storage})=>{
 const {managerToken,smsSession}=await importPartner({api});
 storage.set('jyyc.session',smsSession);
 await api.updateIdentityProfile({email:'ide-payment@example.test'});
 const view=page('franchise');
 await view.onShow();
 assert.equal(view.data.canCreate,true);
 await view.createOrder();
 const original=view.data.rows[0],tapOrder={currentTarget:{dataset:{id:original.id}}};
 await view.payOrder(tapOrder);
 assert.equal(view.data.error,'');
 const first=view.data.mockPay.paymentId;
 await api.request('/api/franchise/plan','POST',{amountCents:1580000,reason:'核对锁价边界'},{Authorization:'Bearer '+managerToken});
 const expired=new Date(Date.now()-1000).toISOString();
 app.store.db.prepare('UPDATE franchisePaymentOrders SET expires_at=? WHERE payment_id=?').run(expired,first);
 view.closeMockPay();
 await view.payOrder(tapOrder);
 assert.equal(view.data.error,'');
 const second=view.data.mockPay.paymentId;
 assert.notEqual(first,second);
 await view.reloadOrders();
 assert.equal(view.data.rows[0].id,original.id);
 assert.equal(view.data.rows[0].amountCents,1280000);
 assert.equal(view.data.rows[0].lockedUntil,original.lockedUntil);
 app.store.db.prepare("UPDATE franchiseOrders SET data=json_set(data,'$.lockedUntil',?) WHERE id=?").run(expired,original.id);
 app.store.db.prepare('UPDATE franchisePaymentOrders SET expires_at=? WHERE payment_id=?').run(expired,second);
 view.closeMockPay();
 await view.reloadOrders();
 assert.equal(view.data.canCreate,false);
 assert.equal(view.data.rows[0].needsClose,true);
 await view.closeExpiredPay(tapOrder);
 assert.equal(view.data.error,'');
 assert.equal(view.data.canCreate,true);
 await view.createOrder();
 const current=view.data.rows.find(row=>row.canPay);
 assert.ok(current);
 assert.notEqual(current.id,original.id);
 assert.equal(current.amountCents,1580000);
}));

test('加盟费写入响应未送达时复用原意图键，模拟弹窗提交其支付尝试 ID',()=>harness(async({api})=>{
 const seen=[];
 wx.request=options=>{
  seen.push({key:options.header['Idempotency-Key'],body:options.data});
  if(seen.length===1||seen.length===3)return options.fail({errMsg:'request:fail timeout'});
  options.success({statusCode:200,data:{data:{}}});
 };
 for(const write of [()=>api.createFranchiseOrder(),()=>api.payFranchiseOrder('original',{simulation:true})]){
  await assert.rejects(write(),{code:'NETWORK'});await write();
 }
 assert.equal(seen[0].key,seen[1].key);
 assert.equal(seen[2].key,seen[3].key);
 assert.notEqual(seen[0].key,seen[2].key);
 await api.simulateFranchisePay('original','cancelled','first-attempt');
 assert.equal(seen[4].body.paymentId,'first-attempt');
}));

test('login page keeps merged wechat and sms entries with single-column verify layout and profile gate',()=>{
 const wxml=read('pages/login/index.wxml');
 assert.match(wxml,/data-mode="wechat" bindtap="wechatLogin"/);
 assert.match(wxml,/data-mode="sms" bindtap="mode"/);
 // 单列验证码布局：手机号独立一行、验证码与发送按钮同一行、主按钮全宽、错误就地显示。
 assert.match(wxml,/id="sms-mobile"[\s\S]{0,400}maxlength="11"/);
 assert.match(wxml,/class="sms-code-row"[\s\S]{0,600}sms-send[\s\S]{0,200}获取验证码/);
 assert.match(wxml,/bindtap="smsLogin"[\s\S]{0,200}验证并登录/);
 assert.match(wxml,/smsMobileError/);
 assert.match(wxml,/smsCodeError/);
 // 资料门禁模式：验机与邮箱就地展示，保留退出/求助/隐私。
 const gate=wxml.slice(wxml.indexOf("mode==='gate'"));
 assert.match(gate,/验证手机号/);
 assert.match(gate,/保存并继续/);
 assert.match(gate,/退出登录/);
 assert.match(gate,/联系总部/);
 assert.match(gate,/隐私保护指引/);
 const js=read('pages/login/index.js');
 assert.match(js,/mobileApprovalRoles=new Set\(\['manager','ops'\]\)/);
 assert.match(js,/api\.verifyIdentityPhone/);
 assert.match(js,/api\.updateIdentityProfile\(\{email\}\)/);
});

test('navigation routes the profile gate and keeps new pages member-only',()=>{
 const nav=require(path.join(root,'utils/navigation.js'));
 assert.equal(nav.profileGateUrl({route:'pages/report/index',query:{outlet:'zz',month:'2026-10'}}),
  '/pages/identity/index?gate=1&next=report%3Foutlet%3Dzz%26month%3D2026-10');
 assert.equal(nav.profileGateUrl({route:'pages/identity/index',query:{}}),'/pages/identity/index?gate=1');
 assert.equal(nav.profileGateUrl({route:'pages/login/index',query:{}}),'/pages/identity/index?gate=1');
 assert.equal(nav.nativeSessionLoginUrl({role:'person'}),'');
 assert.equal(nav.nativeSessionLoginUrl({role:'manager'}),'');
 assert.equal(nav.nativeSessionLoginUrl({role:'ops'}),'');
 assert.equal(nav.nativeSessionLoginUrl({role:'public'}),'');
 assert.equal(nav.nativeSessionLoginUrl({role:'finance'}),'/pages/login/index');
 assert.equal(nav.memberLoginUrl('enroll',{}),'/pages/login/index?next=enroll');
});

test('member with incomplete profile receives the gate error and identity page completes phone then email',()=>harness(async({app,api,storage})=>{
 const {smsSession}=await importPartner({api});
 storage.set('jyyc.session',smsSession);
 // 门禁：资料未补齐的成员请求工作区数据返回 PROFILE_INCOMPLETE。
 await assert.rejects(()=>api.request('/api/context','GET'),{code:'PROFILE_INCOMPLETE'});
 // 模拟微信登录未验机：短信登录本身已完成验机，这里重置资料以覆盖验机流程。
 app.store.db.prepare("UPDATE personProfiles SET data=json_set(data,'$.phoneVerified',0,'$.verifiedMobile',null,'$.email',null) WHERE owner=?").run(smsSession.subject);
 const identityPage=page('identity',{next:'report?outlet=zz&month=2026-10'});
 await identityPage.onShow();
 assert.equal(identityPage.data.identity.complete,false);
 assert.equal(identityPage.data.identity.phoneVerified,false);
 // 验机：发送验证码并回填 mock devCode。
 identityPage.setData({phoneMobile:'13900007701'});
 await identityPage.sendPhoneCode();
 assert.ok(identityPage.data.phoneChallengeId);
 assert.equal(identityPage.data.phoneSmsMode,'mock');
 identityPage.setData({phoneCode:identityPage.data.phoneDevCode});
 await identityPage.verifyPhone();
 assert.equal(identityPage.data.identity.phoneVerified,true);
 assert.equal(identityPage.data.identity.complete,false);
 // 邮箱：格式校验就地显示，补齐后 complete。
 identityPage.setData({emailDraft:'not-an-email'});
 await identityPage.saveEmail();
 assert.match(identityPage.data.error,/邮箱/);
 identityPage.setData({emailDraft:'owner@example.test'});
 await identityPage.saveEmail();
 assert.equal(identityPage.data.identity.complete,true);
 // 门禁解除后可读取工作区数据。
 await api.request('/api/context','GET');
 // 昵称修改与校验。
 identityPage.setData({nicknameDraft:''.padEnd(41,'名')});
 await identityPage.saveNickname();
 assert.match(identityPage.data.error,/昵称/);
 identityPage.setData({nicknameDraft:'隔离负责人'});
 await identityPage.saveNickname();
 assert.equal(identityPage.data.identity.nickname,'隔离负责人');
}));

test('franchise page walks partner payment to pending confirm and manager confirmation opens the workbench',()=>harness(async({api,storage})=>{
 const {managerToken,managerSession,smsSession}=await importPartner({api});
 const managerToken0=managerToken;
 storage.set('jyyc.session',smsSession);
 // 门禁补齐后创建订单（幂等键必填）。
 await api.request('/api/identity/profile','POST',{email:'owner@example.test'});
 const created=await api.request('/api/franchise/orders','POST',{},{'Idempotency-Key':'v4-order-'+randomUUID()});
 assert.equal(created.status,'pending_payment');
 assert.match(created.lockedUntil,/T/);
 const orderId=created.id;
 // mock 支付：pay → simulate success → 已付款，待总部确认。
 const checkout=await api.request('/api/franchise/orders/'+orderId+'/pay','POST',{simulation:true},{'Idempotency-Key':'v4-pay-'+randomUUID()});
 assert.equal(checkout.adapterMode,'mock');
 assert.ok(checkout.paymentId);
 const paid=await api.request('/api/franchise/orders/'+orderId+'/pay/simulate','POST',{outcome:'success'});
 assert.equal(paid.status,'paid_pending_confirm');
 // 同主体重复创建有效订单被拒（A12）。
 await assert.rejects(()=>api.request('/api/franchise/orders','POST',{},{'Idempotency-Key':'v4-order-2-'+randomUUID()}),{code:'CONFLICT'});
 // 从原单发起款项核对申请。
 const reconcile=await api.request('/api/franchise/orders/'+orderId+'/requests','POST',{type:'reconcile',reason:'付款金额需要核对'},{'Idempotency-Key':'v4-rec-'+randomUUID()});
 assert.equal(reconcile.fundRequests.length,1);
 const fundId=reconcile.fundRequests[0].id;
 // 页面：负责人端展示已付款待总部确认与申请记录。
 storage.set('jyyc.session',smsSession);
 const partnerView=page('franchise');await partnerView.onShow();
 assert.equal(partnerView.data.isManager,false);
 assert.equal(partnerView.data.entitlement.opened,false);
 const partnerRow=partnerView.data.rows.find(row=>row.id===orderId);
 assert.equal(partnerRow.statusText,'已付款，待总部确认');
 assert.equal(partnerRow.fundRows[0].typeText,'款项核对');
 // 总管理员审批核对申请并确认到账。
 storage.set('jyyc.session',managerSession);
 const approved=await api.request('/api/franchise/admin/requests/'+fundId+'/review','POST',{decision:'approve',note:'核对通过'});
 assert.equal(approved.fundRequests[0].status,'approved');
 const confirmed=await api.request('/api/franchise/admin/orders/'+orderId+'/confirm','POST',{});
 assert.equal(confirmed.status,'confirmed');
 // 确认后负责人原账号直接进入工作台（账号激活）。
 storage.set('jyyc.session',smsSession);
 const context=await api.request('/api/context','GET');
 assert.equal(context.actor,smsSession.actor);
 const orders=await api.franchiseOrders();
 assert.equal(orders.entitlement.opened,true);
 // 管理员端页面渲染同一原单。
 storage.set('jyyc.session',managerSession);
 const adminView=page('franchise',{section:'admin'});await adminView.onShow();
 assert.equal(adminView.data.isManager,true);
 assert.ok(adminView.data.rows.some(row=>row.id===orderId&&row.statusText==='已确认到账'));
 // 撤权回查（FRANCHISE_REVOKED）：退款成功后个人身份仍可只读回查原单——此处仅验证原单可查。
 storage.set('jyyc.session',smsSession);
 const detail=await api.franchiseOrder(orderId);
 assert.equal(detail.id,orderId);
}));

test('requests newOutlet form accepts name and address without coords or photo',()=>harness(async({api})=>{
 const p=page('requests',{type:'newOutlet'});
 await p.onShow();
 assert.equal(p.data.error,'');
 p.setData({form:{...p.data.form,name:'隔离新版网点',address:'上海市静安区新版地址 1 号'}});
 await p.submit();
 assert.equal(p.data.error,'');
 const row=p.data.state.requests.find(x=>x.type==='newOutlet'&&x.data.name==='隔离新版网点');
 assert.ok(row,'无点位无照片也能提交');
 assert.equal(row.data.locationStatus,'pending');
 assert.equal(row.data.coords,undefined);
 assert.equal(row.data.photo,undefined);
 // 总管理员直审通过后开放招生（approvedAt 落地）。
 const managerToken=(await api.login('manager')).token;
 const approved=await api.request('/api/commands','POST',{command:'review.request',payload:{id:row.id,decision:'approve',note:'直审通过'}},
  {Authorization:'Bearer '+managerToken,'Idempotency-Key':'v4-approve-'+randomUUID()});
 assert.equal(approved.result.data.createdOutletId.startsWith('out-')||typeof approved.result.data.createdOutletId==='string',true);
}));

test('student enrolls from the outlet catalog and partner reviews return-then-approve',()=>harness(async({api,storage,calls})=>{
 // 总部导入主体并开通，建新网点获批后发布课程。
 const {managerToken,managerSession,smsSession:partnerSession}=await importPartner({api});
 storage.set('jyyc.session',partnerSession);
 await api.request('/api/identity/profile','POST',{email:'owner@example.test'});
 const order=await api.request('/api/franchise/orders','POST',{},{'Idempotency-Key':'v5-order-'+randomUUID()});
 await api.request('/api/franchise/orders/'+order.id+'/pay','POST',{simulation:true},{'Idempotency-Key':'v5-pay-'+randomUUID()});
 await api.request('/api/franchise/orders/'+order.id+'/pay/simulate','POST',{outcome:'success'});
 await api.request('/api/franchise/admin/orders/'+order.id+'/confirm','POST',{},{Authorization:'Bearer '+managerToken});
 const submitted=await api.command('request.submit',{type:'newOutlet',data:{name:'报名网点',address:'模拟市报名路1号'}});
 storage.set('jyyc.session',managerSession);
 const outletReview=await api.command('review.request',{id:submitted.result.id,decision:'approve',note:'直审通过'});
 const outletId=outletReview.result.data.createdOutletId;
 assert.ok(outletId,'直审后网点ID落地');
 await api.request('/api/catalog/programs','POST',{name:'隔离项目',reason:'验收目录'},{Authorization:'Bearer '+managerToken}).then(async program=>{
  await api.request('/api/catalog/programs/'+program.id+'/status','POST',{status:'published'},{Authorization:'Bearer '+managerToken});
  const course=await api.request('/api/catalog/courses','POST',{programId:program.id,name:'隔离课程',reason:'验收目录',
   materials:{required:[],optional:[]}},{Authorization:'Bearer '+managerToken});
  await api.request('/api/catalog/courses/'+course.id+'/status','POST',{status:'published',applicableOutlets:[outletId]},{Authorization:'Bearer '+managerToken});
  storage.set('jyyc.session',{programId:program.id,courseId:course.id});
 });
 const {courseId}=storage.get('jyyc.session');
 // 学员经短信登录成为个人身份，补齐邮箱后报名。
 const send=await api.request('/api/auth/sms/send','POST',{mobile:'13500007702'});
 const studentSession=await api.request('/api/auth/sms/verify','POST',{challengeId:send.challengeId,code:send.devCode,mobile:'13500007702'});
 storage.set('jyyc.session',studentSession);
 await api.request('/api/identity/profile','POST',{email:'student@example.test'});
 // 报名页：从网点进入，读取目录并提交（无必传材料）。
 const enroll=page('enroll',{outlet:outletId});
 await enroll.onShow();
 assert.equal(enroll.data.outletId,outletId);
 assert.ok(enroll.data.programGroups.length>=1,'目录含已发布项目');
 const courseRow=enroll.data.programGroups.flatMap(g=>g.courses).find(c=>c.id===courseId);
 assert.ok(courseRow);
 enroll.setData({selectedProgramId:courseRow.programId,selectedCourseId:courseRow.id,selectedCourse:courseRow});
 enroll.setData({'form.name':'隔离学员甲'});
 calls.length=0;
 await enroll.submit();
 assert.equal(enroll.data.error,'');
 assert.ok(calls.some(x=>x.navigate&&x.navigate.startsWith('/pages/enrollments/index?id=')),'提交后跳转报名详情');
 const list=await api.enrollmentList();
 assert.equal(list.scope,'student');
 const enrollment=list.items[0];
 assert.equal(enrollment.status,'pending');
 // 重复提交返回原单（existing:true）。
 const again=await api.submitEnrollment({outletId,programId:courseRow.programId,courseId,name:'隔离学员甲'});
 assert.equal(again.existing,true);
 assert.equal(again.id,enrollment.id);
 // 负责人端：学员申请列表解锁并退回→学员重提→通过。
 storage.set('jyyc.session',partnerSession);
 const partnerList=await api.enrollmentList();
 assert.equal(partnerList.scope,'partner');
 assert.equal(partnerList.firstApprovedOutlet,outletId);
 const returned=await api.enrollmentAction(enrollment.id,'review',{action:'return',note:'请补充期望上课时间'});
 assert.equal(returned.status,'returned');
 // 学员重提（幂等键）后负责人通过。
 storage.set('jyyc.session',studentSession);
 const resubmitted=await api.enrollmentAction(enrollment.id,'resubmit',{note:'已补充时间',materialFileIds:[]},true);
 assert.equal(resubmitted.status,'pending');
 assert.equal(resubmitted.version,2);
 storage.set('jyyc.session',partnerSession);
 // 页面：负责人审批入口通过后关联培训记录。
 const partnerPage=page('enrollments');await partnerPage.onShow();
 assert.equal(partnerPage.data.scope,'partner');
 const row=partnerPage.data.rows.find(item=>item.id===enrollment.id);
 assert.ok(row);
 partnerPage.setData({reviewForm:{id:enrollment.id,action:'approve',note:''}});
 await partnerPage.submitReview();
 assert.equal(partnerPage.data.error,'');
 const approved=await api.enrollmentDetail(enrollment.id);
 assert.equal(approved.status,'approved');
}));

test('home and discover render published services in fixed service-1..6 order with real empty slots',()=>harness(async({api,storage})=>{
 await api.login('manager');
 for(let slot=1;slot<=6;slot++)await api.command('content.service.save',{slot,title:'六项业务'+slot,summary:'摘要'+slot,body:'正文'+slot,published:slot<=2,reason:'验收六项'});
 const visitorSession=await api.visitor();
 storage.set('jyyc.session',visitorSession);
 const home=page('home');await home.onShow();
 assert.deepEqual(home.data.publishedServices.map(x=>x.title),['六项业务1','六项业务2']);
 const discover=page('discover',{section:'services'});await discover.onShow();
 assert.equal(discover.data.error,'');
 assert.deepEqual(discover.data.serviceRows.map(x=>x.slot),[1,2,3,4,5,6]);
 assert.deepEqual(discover.data.serviceRows.filter(x=>x.available).map(x=>x.title),['六项业务1','六项业务2']);
 assert.equal(discover.data.noPublishedServices,false);
}));
