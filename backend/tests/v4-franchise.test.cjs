const {test}=require('node:test');const assert=require('node:assert/strict');const {randomUUID}=require('node:crypto');
let createServer;try{({createServer}=require('../server/index.cjs'));}catch{}
async function setup(){const {createServer}=require('../server/index.cjs');
 const app=createServer({dbPath:':memory:',env:{NODE_ENV:'test',ADAPTER_MODE:'mock'}});await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
 const url='http://127.0.0.1:'+app.server.address().port;
 const req=async(route,{token,body,key,method}={})=>{const r=await fetch(url+route,{method:method||(body?'POST':'GET'),headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{})},body:body?JSON.stringify(body):undefined});const ct=r.headers.get('content-type')||'';return {status:r.status,body:ct.includes('json')?await r.json():await r.text()};};
 const login=async actor=>(await req('/api/auth/dev',{body:{actor}})).body.data.token;
 const command=(token,command,payload,key=randomUUID())=>req('/api/commands',{token,body:{command,payload},key});
 return {app,url,req,login,command,close:async()=>{await new Promise(r=>app.server.close(r));app.store.close();}};
}
async function importedPrincipal(f,mobile='13700000001',organization='新流程主体一',managerName='新负责人一'){
 const manager=await f.login('manager');
 const preview=await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'隔离验收导入',rows:[{organization,managerName,mobile}]}});
 assert.equal(preview.status,200,JSON.stringify(preview.body));
 assert.equal(preview.body.data.errorCount,0,JSON.stringify(preview.body.data.rows));
 const commit=await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.body.data.id}});
 assert.equal(commit.status,200,JSON.stringify(commit.body));
 // 导入负责人用短信登录并补齐邮箱
 const send=(await f.req('/api/auth/sms/send',{body:{mobile}})).body.data;
 const session=(await f.req('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile}})).body.data;
 await f.req('/api/identity/profile',{token:session.token,body:{email:mobile+'@example.com'}});
 return {manager,token:session.token,actor:session.actor,organizationId:commit.body.data.rows[0].organizationId,accountStatus:commit.body.data.rows[0].accountStatus};
}
test('R02: 总部导入主体与负责人，预览重复手机号与主体匹配',async()=>{const f=await setup();try{
 const manager=await f.login('manager');
 const plan=await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1980000,reason:'集团统一加盟费-隔离样例'}});
 assert.equal(plan.status,200);assert.equal(plan.body.data.plan.amountCents,1980000);
 const bad=await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'隔离验收导入',rows:[
  {organization:'主体X',managerName:'张一',mobile:'13700000001'},
  {organization:'主体X',managerName:'张二',mobile:'13700000001'}]}});
 assert.equal(bad.body.data.errorCount,1);
 assert.match(bad.body.data.rows[1].errors[0],/重复/);
 const ok=await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'隔离验收导入',rows:[
  {organization:'新流程主体一',managerName:'新负责人一',mobile:'13700000001'},
  {organization:'新流程主体一',managerName:'新负责人二',mobile:'13700000002'},
  {organization:'新流程主体一',managerName:'新负责人三',mobile:'13700000003'}]}});
 assert.equal(ok.body.data.errorCount,0,JSON.stringify(ok.body.data.rows));
 assert.equal(ok.body.data.rows[0].action,'create_organization');
 assert.deepEqual(ok.body.data.rows.slice(1).map(r=>r.action),['add_principal','add_principal'],'同主体后续负责人按新增人员归属预览');
 const committed=await f.req('/api/franchise/import/commit',{token:manager,body:{id:ok.body.data.id}});
 assert.equal(committed.body.data.createdIds.length,3);
 const orgId=committed.body.data.rows[0].organizationId;
 assert.equal(new Set(committed.body.data.rows.map(r=>r.organizationId)).size,1,'同主体多负责人共用主体档案');
 assert.equal(committed.body.data.rows[0].accountStatus,'pending','导入负责人未确认到账前不开通');
 // 未导入用户不能创建订单；未验证手机号的普通用户可以登录
 const strangerSend=(await f.req('/api/auth/sms/send',{body:{mobile:'13999990000'}})).body.data;
 const stranger=(await f.req('/api/auth/sms/verify',{body:{challengeId:strangerSend.challengeId,code:strangerSend.devCode,mobile:'13999990000'}})).body.data;
 assert.equal(stranger.role,'person');
 await f.req('/api/identity/profile',{token:stranger.token,body:{email:'stranger@example.com'}});
 const strangerOrder=await f.req('/api/franchise/orders',{token:stranger.token,body:{},key:'stranger-order-01'});
 assert.equal(strangerOrder.status,403);
}finally{await f.close();}});
test('R02 A04+补02: 建单锁价24小时，调价不影响旧单，过期后按新价下单',async()=>{const f=await setup();try{
 const manager=await f.login('manager');
 await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1980000,reason:'初始价'}});
 const p1=await importedPrincipal(f,'13700001001','锁价主体','负责人甲');
 const created=await f.req('/api/franchise/orders',{token:p1.token,body:{ownerId:p1.organizationId},key:'order-create-0001'});
 assert.equal(created.status,200,JSON.stringify(created.body));
 assert.equal(created.body.data.amountCents,1980000);
 assert.ok(created.body.data.lockedUntil);
 const replay=await f.req('/api/franchise/orders',{token:p1.token,body:{ownerId:p1.organizationId},key:'order-create-0001'});
 assert.equal(replay.body.data.id,created.body.data.id,'同幂等键重放返回同一订单');
 const changed=await f.req('/api/franchise/plan',{token:manager,body:{amountCents:2500000,reason:'调价-隔离样例'}});
 assert.equal(changed.status,200);
 const detail=await f.req('/api/franchise/orders/'+created.body.data.id,{token:p1.token});
 assert.equal(detail.body.data.amountCents,1980000,'锁价期内旧单金额不变');
 // 到期后重新下单按新价
 f.app.store.db.prepare("UPDATE franchiseOrders SET data=json_set(data,'$.lockedUntil',?) WHERE id=?").run(new Date(Date.now()-1000).toISOString(),created.body.data.id);
 const second=await f.req('/api/franchise/orders',{token:p1.token,body:{ownerId:p1.organizationId},key:'order-create-0002'});
 assert.equal(second.status,200,JSON.stringify(second.body));
 assert.equal(second.body.data.amountCents,2500000,'锁价过期后按当前生效价建新单');
 assert.notEqual(second.body.data.id,created.body.data.id);
}finally{await f.close();}});
test('R02 A03/A12: 两位负责人只产生一笔有效订单；模拟付款后仍待总部确认',async()=>{const f=await setup();try{
 const manager=await f.login('manager');
 await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1980000,reason:'初始价'}});
 const preview=await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'隔离导入两名负责人',rows:[
  {organization:'双人主体',managerName:'负责人一',mobile:'13700002001'},
  {organization:'双人主体',managerName:'负责人二',mobile:'13700002002'}]}});
 const committed=await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.body.data.id}});
 const orgId=committed.body.data.rows[0].organizationId;
 const tokens=[];
 for(const mobile of ['13700002001','13700002002']){
  const send=(await f.req('/api/auth/sms/send',{body:{mobile}})).body.data;
  const session=(await f.req('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile}})).body.data;
  await f.req('/api/identity/profile',{token:session.token,body:{email:mobile+'@example.com'}});
  tokens.push(session.token);
 }
 const first=await f.req('/api/franchise/orders',{token:tokens[0],body:{ownerId:orgId},key:'dual-order-0001'});
 assert.equal(first.status,200);
 const second=await f.req('/api/franchise/orders',{token:tokens[1],body:{ownerId:orgId},key:'dual-order-0002'});
 assert.equal(second.status,200);
 assert.equal(second.body.data.id,first.body.data.id,'两名同主体负责人共享同一笔有效订单');
 assert.equal(second.body.data.existing,true);
 const pay=await f.req('/api/franchise/orders/'+first.body.data.id+'/pay',{token:tokens[0],body:{simulation:true},key:'dual-pay-0001'});
 assert.equal(pay.status,200,JSON.stringify(pay.body));
 const sim=await f.req('/api/franchise/orders/'+first.body.data.id+'/pay/simulate',{token:tokens[0],body:{outcome:'success'}});
 assert.equal(sim.status,200,JSON.stringify(sim.body));
 const queried=await f.req('/api/franchise/orders/'+first.body.data.id+'/pay/query',{token:tokens[1],body:{}});
 assert.equal(queried.status,200);
 const state=JSON.parse(f.app.store.db.prepare('SELECT data FROM franchiseOrders WHERE id=?').get(first.body.data.id).data);
 assert.equal(state.status,'paid_pending_confirm');
 const accountStatus=f.app.store.db.prepare("SELECT json_extract(data,'$.status') s FROM accounts WHERE json_extract(data,'$.mobile')='13700002001'").get().s;
 assert.equal(accountStatus,'pending','支付回调或验机不能提前开通');
 const earlyWorkbench=await f.command(tokens[0],'report.submit',{outlet:'cs',month:'2026-10',revenue:1,orders:1,traffic:1,enroll:null});
 assert.equal(earlyWorkbench.status,403,'未确认到账前服务端拒绝经营写操作');
 const confirm=await f.req('/api/franchise/admin/orders/'+first.body.data.id+'/confirm',{token:manager,body:{}});
 assert.equal(confirm.status,200);
 assert.equal(confirm.body.data.status,'confirmed');
 const status2=f.app.store.db.prepare("SELECT json_extract(data,'$.status') s FROM accounts WHERE json_extract(data,'$.mobile')='13700002001'").get().s;
 assert.equal(status2,'active','确认到账后原账号直接进入工作台');
 const messages=(await f.req('/api/collections/messages',{token:tokens[0]})).body.data;
 assert.ok(messages.items.some(m=>m.title==='加盟到账已确认'),'确认结果通过站内通知告知');
 const after=(await f.req('/api/franchise/orders',{token:tokens[0]})).body.data;
 assert.equal(after.entitlement.opened,true);
}finally{await f.close();}});
test('R03 A05/A22+补03: 原单核对/退款、双端一次审批、兼任回避与撤权',async()=>{const f=await setup();try{
 const manager=await f.login('manager');
 await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1980000,reason:'初始价'}});
 const p1=await importedPrincipal(f,'13700003001','退款主体','负责人甲');
 const order=await f.req('/api/franchise/orders',{token:p1.token,body:{ownerId:p1.organizationId},key:'refund-order-0001'});
 const orderId=order.body.data.id;
 await f.req('/api/franchise/orders/'+orderId+'/pay',{token:p1.token,body:{simulation:true},key:'refund-pay-0001'});
 await f.req('/api/franchise/orders/'+orderId+'/pay/simulate',{token:p1.token,body:{outcome:'success'}});
 const confirm=await f.req('/api/franchise/admin/orders/'+orderId+'/confirm',{token:manager,body:{}});
 assert.equal(confirm.status,200);
 // 付款人从原单发起退款申请
 const request=await f.req('/api/franchise/orders/'+orderId+'/requests',{token:p1.token,body:{type:'refund',amountCents:1980000,reason:'隔离验收退款'},key:'refund-req-0001'});
 assert.equal(request.status,200,JSON.stringify(request.body));
 const pendingId=request.body.data.fundRequests.at(-1).id;
 const duplicate=await f.req('/api/franchise/orders/'+orderId+'/requests',{token:p1.token,body:{type:'reconcile',reason:'重复申请'},key:'refund-req-0002'});
 assert.equal(duplicate.status,409);
 // 兼任回避：总管理员登记与负责人相同手机号后无法审批
 const staffCreated=await f.command(manager,'staff.create',{subject:'dual_manager',name:'兼任管理员',role:'manager',reason:'隔离兼任'});
 assert.equal(staffCreated.status,200);
 const invite=(await f.req('/api/auth/activation',{token:manager,body:{actor:'dual_manager',username:'dual_manager'}})).body.data;
 const staffSession=(await f.req('/api/auth/activate',{body:{token:invite.token,password:'Avoidance-Test-123!'}})).body.data;
 await f.req('/api/identity/phone/send',{token:staffSession.token,body:{mobile:'13700003001'}});
 const avoidSession=(await f.req('/api/auth/dev',{body:{actor:'dual_manager'}})).body.data;
 // 注册手机号用于回避识别
 f.app.store.db.prepare('INSERT OR REPLACE INTO staff_login_mobiles(actor,phone_hash,phone_masked,updated_at) VALUES(?,?,?,?)')
  .run('dual_manager',cryptoHash('13700003001'),'137****0001',new Date().toISOString());
 const avoidReview=await f.req('/api/franchise/admin/requests/'+pendingId+'/review',{token:avoidSession.token,body:{decision:'approve',note:'尝试兼任审批'}});
 assert.equal(avoidReview.status,403);
 assert.equal(avoidReview.body.error.code,'AVOIDANCE_REQUIRED');
 // 另一位有权总管理员审批通过并模拟渠道退款成功
 const approve=await f.req('/api/franchise/admin/requests/'+pendingId+'/review',{token:manager,body:{decision:'approve',note:'隔离批准退款'}});
 assert.equal(approve.status,200,JSON.stringify(approve.body));
 const exec=await f.req('/api/franchise/admin/requests/'+pendingId+'/refund',{token:manager,body:{}});
 assert.equal(exec.status,200,JSON.stringify(exec.body));
 const refundId=exec.body.data.id;
 const sim=await f.req('/api/franchise/admin/refunds/'+refundId+'/simulate',{token:manager,body:{outcome:'success'}});
 assert.equal(sim.status,200,JSON.stringify(sim.body));
 assert.equal(sim.body.data.status,'success');
 const revokedSessions0=f.app.store.db.prepare('SELECT COUNT(*) n FROM sessions WHERE actor=?').get(p1.actor).n;
 assert.equal(revokedSessions0,0,'撤权后旧会话失效');
 f.app.store.db.prepare('UPDATE sms_challenges SET created_at=created_at-61000,expires_at=expires_at+61000').run();
 const freshSend0=(await f.req('/api/auth/sms/send',{body:{mobile:'13700003001'}})).body.data;
 const fresh0=(await f.req('/api/auth/sms/verify',{body:{challengeId:freshSend0.challengeId,code:freshSend0.devCode,mobile:'13700003001'}})).body.data;
 await f.req('/api/identity/profile',{token:fresh0.token,body:{email:'again@example.com'}});
 const after=await f.req('/api/franchise/orders/'+orderId,{token:fresh0.token});
 assert.equal(after.body.data.refundAmountCents,1980000);
 assert.equal(after.body.data.fundRequests.at(-1).refundStatus,'success');
 // A23 撤权：主体写操作被拒
 const blocked=await f.command(fresh0.token,'report.submit',{outlet:'cs',month:'2026-10',revenue:1,orders:1,traffic:1,enroll:null});
 assert.equal(blocked.status,403);
 assert.equal(blocked.body.error.code,'FRANCHISE_REVOKED');
 const revokedSessions=f.app.store.db.prepare('SELECT COUNT(*) n FROM sessions WHERE actor=?').get(p1.actor).n;
 assert.equal(revokedSessions,1,'仅重新登录后的新会话可用');
 f.app.store.db.prepare('UPDATE sms_challenges SET created_at=created_at-61000,expires_at=expires_at+61000').run();
 const freshSend=(await f.req('/api/auth/sms/send',{body:{mobile:'13700003001'}})).body.data;
 const fresh=(await f.req('/api/auth/sms/verify',{body:{challengeId:freshSend.challengeId,code:freshSend.devCode,mobile:'13700003001'}})).body.data;
 await f.req('/api/identity/profile',{token:fresh.token,body:{email:'again@example.com'}});
 const orders=await f.req('/api/franchise/orders',{token:fresh.token});
 assert.ok(orders.body.data.items.some(o=>o.id===orderId),'原付款单仍可查');
 const org=f.app.store.db.prepare("SELECT json_extract(data,'$.status') s FROM organizations WHERE id=?").get(p1.organizationId).s;
 assert.equal(org,'revoked');
}finally{await f.close();}});
function cryptoHash(mobile){
 const key=require('node:crypto').createHash('sha256').update('jiuying-local-test-only-identity-key').digest();
 return require('node:crypto').createHmac('sha256',key).update(JSON.stringify(['staff-mobile',mobile])).digest('hex');
}
