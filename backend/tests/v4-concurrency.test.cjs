const {test}=require('node:test');const assert=require('node:assert/strict');const {randomUUID}=require('node:crypto');
let createServer;try{({createServer}=require('../server/index.cjs'));}catch{}
async function setup(){const {createServer}=require('../server/index.cjs');
 const app=createServer({dbPath:':memory:',env:{NODE_ENV:'test',ADAPTER_MODE:'mock'}});await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
 const url='http://127.0.0.1:'+app.server.address().port;
 const req=async(route,{token,body,key,method,headers}={})=>{const r=await fetch(url+route,{method:method||(body?'POST':'GET'),headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{}),...(headers||{})},body:body?JSON.stringify(body):undefined});const ct=r.headers.get('content-type')||'';return {status:r.status,body:ct.includes('json')?await r.json():await r.text()};};
 const login=async actor=>(await req('/api/auth/dev',{body:{actor}})).body.data.token;
 const command=(token,command,payload,key=randomUUID())=>req('/api/commands',{token,body:{command,payload},key});
 return {app,url,req,login,command,close:async()=>{await new Promise(r=>app.server.close(r));app.store.close();}};
}
async function fundedOrder(f,{orgName='并发主体',mobile='13610000001'}={}){
 const manager=await f.login('manager');
 await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1980000,reason:'初始价'}});
 const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'并发验收导入',rows:[{organization:orgName,managerName:'并发负责人',mobile}]}})).body.data;
 const commit=(await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
 const orgId=commit.rows[0].organizationId;
 const send=(await f.req('/api/auth/sms/send',{body:{mobile}})).body.data;
 const session=(await f.req('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile}})).body.data;
 await f.req('/api/identity/profile',{token:session.token,body:{email:mobile+'@example.com'}});
 const order=(await f.req('/api/franchise/orders',{token:session.token,body:{ownerId:orgId},key:'co-'+randomUUID()+'x'})).body.data;
 await f.req('/api/franchise/orders/'+order.id+'/pay',{token:session.token,body:{simulation:true},key:'cp-'+randomUUID()+'x'});
 await f.req('/api/franchise/orders/'+order.id+'/pay/simulate',{token:session.token,body:{outcome:'success'}});
 await f.req('/api/franchise/admin/orders/'+order.id+'/confirm',{token:manager,body:{}});
 return {manager,session,orgId,orderId:order.id};
}
test('A12/补02: 同主体两位负责人并发付款只有一笔有效收费；迟到回调作废其他待付单',async()=>{const f=await setup();try{
 const manager=await f.login('manager');
 await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1980000,reason:'初始价'}});
 const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'双负责人并发',rows:[
  {organization:'并发双人主体',managerName:'负责人一',mobile:'13610001001'},
  {organization:'并发双人主体',managerName:'负责人二',mobile:'13610001002'}]}})).body.data;
 const commit=(await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
 const orgId=commit.rows[0].organizationId;
 const tokens=[];
 for(const mobile of ['13610001001','13610001002']){
  const send=(await f.req('/api/auth/sms/send',{body:{mobile}})).body.data;
  const session=(await f.req('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile}})).body.data;
  await f.req('/api/identity/profile',{token:session.token,body:{email:mobile+'@example.com'}});
  tokens.push(session.token);
 }
 const order=(await f.req('/api/franchise/orders',{token:tokens[0],body:{ownerId:orgId},key:'dual-pay-0001'})).body.data;
 const pay1=f.req('/api/franchise/orders/'+order.id+'/pay',{token:tokens[0],body:{simulation:true},key:'pay-a-0001'});
 const pay2=f.req('/api/franchise/orders/'+order.id+'/pay',{token:tokens[1],body:{simulation:true},key:'pay-b-0001'});
 const [r1,r2]=await Promise.all([pay1,pay2]);
 const okBodies=[r1,r2].filter(r=>r.status===200);
 assert.equal(okBodies.length,1,'两个不同付款身份并发，只有发起该笔支付者可以拿到付款参数');
 assert.equal([r1,r2].find(r=>r.status===409).body.error.code,'PAY_OWNERSHIP_CHANGED');
 const paymentIds=new Set(okBodies.map(r=>r.body.data.paymentId));
 assert.equal(paymentIds.size,1,'同主体同一笔在途支付');
 // 补02：锁价过期但渠道结果未明 → 禁止另建新单，必须先查单并关闭明确未付。
 f.app.store.db.prepare("UPDATE franchiseOrders SET data=json_set(data,'$.lockedUntil',?) WHERE id=?").run(new Date(Date.now()-1000).toISOString(),order.id);
 const blockedNew=await f.req('/api/franchise/orders',{token:tokens[0],body:{ownerId:orgId},key:'dual-pay-0003'});
 assert.equal(blockedNew.status,409);
 assert.equal(blockedNew.body.error.code,'PAYMENT_IN_PROGRESS','渠道结果未明时不能另建新单');
 // 查单仍待支付 → 只能在支付窗口后关闭，关闭后才能按现价重开。
 const query1=await f.req('/api/franchise/orders/'+order.id+'/pay/query',{token:tokens[0],body:{}});
 assert.equal(query1.status,200);
 const reopenedEarly=await f.req('/api/franchise/orders',{token:tokens[0],body:{ownerId:orgId},key:'dual-pay-0004'});
 assert.equal(reopenedEarly.status,409,'支付窗口未结束不可重开');
 f.app.store.db.prepare("UPDATE franchisePaymentOrders SET expires_at=? WHERE order_id=?").run(new Date(Date.now()-1000).toISOString(),order.id);
 const closed=await f.req('/api/franchise/orders/'+order.id+'/pay/cancel',{token:tokens[0],body:{}});
 assert.equal(closed.status,200,JSON.stringify(closed.body));
 assert.equal(JSON.parse(f.app.store.db.prepare('SELECT data FROM franchiseOrders WHERE id=?').get(order.id).data).status,'cancelled');
 const expiredRes=await f.req('/api/franchise/orders',{token:tokens[0],body:{ownerId:orgId},key:'dual-pay-0005'});
 assert.equal(expiredRes.status,200,JSON.stringify(expiredRes.body));
 const expired=expiredRes.body.data;
 assert.notEqual(expired.id,order.id,'旧交易明确未付关闭后按现价新建订单');
 assert.equal(expired.existing,false,'过期后不返回旧单');
 // 已关闭原单收到迟到成功：登记资金异常，不自动入账、不影响新单。
 const late=await f.req('/api/franchise/orders/'+order.id+'/pay/simulate',{token:tokens[0],body:{outcome:'success'}});
 assert.equal(late.status,200,JSON.stringify(late.body));
 assert.equal(late.body.data.reconciliationRequired,true,'迟到成功登记异常');
 const exception=f.app.store.db.prepare("SELECT reason,status FROM franchise_payment_exceptions WHERE order_id=?").get(order.id);
 assert.equal(exception.reason,'late_success_after_close');
 assert.equal(exception.status,'open');
 const lateState=JSON.parse(f.app.store.db.prepare('SELECT data FROM franchiseOrders WHERE id=?').get(order.id).data);
 assert.equal(lateState.status,'cancelled','迟到成功不自动恢复已关闭原单');
 const newState=JSON.parse(f.app.store.db.prepare('SELECT data FROM franchiseOrders WHERE id=?').get(expired.id).data);
 assert.equal(newState.status,'pending_payment','新单保持待付款，待总部核对');
 assert.equal(f.app.store.db.prepare("SELECT COUNT(*) n FROM franchiseOrders WHERE owner=? AND status IN ('pending_payment','paid_pending_confirm')").get(orgId).n,1,'同主体仅一笔有效订单');
}finally{await f.close();}});
test('A05: 两端并发审批同一退款申请仅一次生效，刷新后读到同一结果',async()=>{const f=await setup();try{
 const {manager,session,orderId}=await fundedOrder(f,{orgName:'并发审批主体',mobile:'13610002001'});
 const request=(await f.req('/api/franchise/orders/'+orderId+'/requests',{token:session.token,body:{type:'refund',amountCents:990000,reason:'部分退款并发验收'},key:'cr-'+randomUUID()+'x'})).body.data;
 const fundId=request.fundRequests.at(-1).id;
 // manager 小程序身份与 Web 身份并发审批（不同幂等键）
 const miniManager=await f.login('manager');
 const webManager=await f.login('manager');
 const review1=f.req('/api/franchise/admin/requests/'+fundId+'/review',{token:miniManager,body:{decision:'approve',note:'小程序端审批'}});
 const review2=f.req('/api/franchise/admin/requests/'+fundId+'/review',{token:webManager,body:{decision:'approve',note:'Web端审批'}});
 const [a,b]=await Promise.all([review1,review2]);
 const statuses=[a.status,b.status].sort();
 assert.deepEqual(statuses,[200,409],'并发审批仅一次生效');
 const fresh=await f.req('/api/franchise/orders/'+orderId,{token:session.token});
 const fund=fresh.body.data.fundRequests.find(r=>r.id===fundId);
 assert.equal(fund.status,'approved');
 assert.equal(fund.reviewedBy,'manager');
 // 审批后退款执行：mock 渠道成功 → 部分退款撤权
 const exec=await f.req('/api/franchise/admin/requests/'+fundId+'/refund',{token:manager,body:{}});
 assert.equal(exec.status,200);
 const refundId=exec.body.data.id;
 const sim=await f.req('/api/franchise/admin/refunds/'+refundId+'/simulate',{token:manager,body:{outcome:'success'}});
 assert.equal(sim.body.data.status,'success');
 const org=f.app.store.db.prepare("SELECT json_extract(data,'$.status') s FROM organizations WHERE id=?").get(f.app.store.db.prepare('SELECT owner FROM franchiseOrders WHERE id=?').get(orderId).owner).s;
 assert.equal(org,'revoked','部分退款成功同样撤权（补01）');
}finally{await f.close();}});
test('幂等键纪律：相同负载重试沿用原键返回原单，改负载用同键 409，改键新建',async()=>{const f=await setup();try{
 const manager=await f.login('manager');
 await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1980000,reason:'初始价'}});
 const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'幂等主体导入',rows:[{organization:'幂等主体',managerName:'幂等负责人',mobile:'13610003001'}]}})).body.data;
 const commit=(await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
 const orgId=commit.rows[0].organizationId;
 const send=(await f.req('/api/auth/sms/send',{body:{mobile:'13610003001'}})).body.data;
 const session=(await f.req('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile:'13610003001'}})).body.data;
 await f.req('/api/identity/profile',{token:session.token,body:{email:'13610003001@example.com'}});
 const key='idem-00000001';
 const first=await f.req('/api/franchise/orders',{token:session.token,body:{ownerId:orgId},key});
 const second=await f.req('/api/franchise/orders',{token:session.token,body:{ownerId:orgId},key});
 assert.equal(first.body.data.id,second.body.data.id,'重试沿用原键返回同一订单');
 const conflict=await f.req('/api/franchise/orders',{token:session.token,body:{ownerId:orgId,extra:1},key});
 assert.equal(conflict.status,409,'同键不同负载 409');
 // 过期后新键新建
 f.app.store.db.prepare("UPDATE franchiseOrders SET data=json_set(data,'$.lockedUntil',?) WHERE id=?").run(new Date(Date.now()-1000).toISOString(),first.body.data.id);
 f.app.store.db.prepare("UPDATE franchiseOrders SET status='voided',data=json_set(data,'$.status','voided') WHERE id=?").run(first.body.data.id);
 const third=await f.req('/api/franchise/orders',{token:session.token,body:{ownerId:orgId},key:'idem-00000002'});
 assert.notEqual(third.body.data.id,first.body.data.id,'改键按当时价格新建订单');
 assert.equal(third.body.data.amountCents,1980000);
}finally{await f.close();}});
