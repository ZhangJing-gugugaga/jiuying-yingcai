'use strict';
// 退回整改资金侧复验：同一 notify_url 双用途入账、退款查询授权分层、锁价与已付阻断。
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const keys=crypto.generateKeyPairSync('rsa',{modulusLength:2048}),privateKey=keys.privateKey.export({type:'pkcs8',format:'pem'}),publicKey=keys.publicKey.export({type:'spki',format:'pem'}),dir=path.resolve(__dirname,'../execution/test-databases/pay-crypto');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'funds-private.pem'),privateKey);fs.writeFileSync(path.join(dir,'funds-public.pem'),publicKey);
const env={NODE_ENV:'test',ADAPTER_MODE:'real',WECHAT_PAY_ENABLED:'1',WECHAT_APP_ID:'wx-funds',WECHAT_MCH_ID:'funds-merchant',WECHAT_API_V3_KEY:'01234567890123456789012345678901',WECHAT_CERT_SERIAL:'FUNDSERIAL',WECHAT_PRIVATE_KEY_PATH:path.join(dir,'funds-private.pem'),WECHAT_PAY_PUBLIC_KEY_ID:'PUB_KEY_ID_TEST',WECHAT_PAY_PUBLIC_KEY_PATH:path.join(dir,'funds-public.pem'),WECHAT_PAY_NOTIFY_URL:'https://example.test/api/payments/notify',WECHAT_AUTH_MODE:'real',WECHAT_APP_SECRET:'test-only',SMS_PROVIDER:'mock'};
env.PAYMENT_MERCHANT_MAPPINGS=JSON.stringify({'基金测试主体':{wechat:{merchantId:env.WECHAT_MCH_ID,appId:env.WECHAT_APP_ID}}});
function signed(body,seconds=Math.floor(Date.now()/1000)){const nonce=crypto.randomBytes(12).toString('hex');return {'wechatpay-serial':'PUB_KEY_ID_TEST','wechatpay-timestamp':String(seconds),'wechatpay-nonce':nonce,'wechatpay-signature':crypto.sign('RSA-SHA256',Buffer.from(seconds+'\n'+nonce+'\n'+body+'\n'),privateKey).toString('base64')};}
function notification(data){const nonce=crypto.randomBytes(9).toString('base64'),aad='transaction',cipher=crypto.createCipheriv('aes-256-gcm',Buffer.from(env.WECHAT_API_V3_KEY),Buffer.from(nonce));cipher.setAAD(Buffer.from(aad));const ciphertext=Buffer.concat([cipher.update(JSON.stringify(data)),cipher.final(),cipher.getAuthTag()]).toString('base64');return JSON.stringify({id:'notice-'+randomUUID(),event_type:'TRANSACTION.SUCCESS',resource:{algorithm:'AEAD_AES_256_GCM',nonce,associated_data:aad,ciphertext}});}
function attachTestContracts(store){
 const state=store.load();
 for(const bill of state.bills){
  const id='agreement-test-'+bill.id;
  bill.agreementId=id;bill.collectionEntity='基金测试主体';bill.currency='CNY';
  state.agreements.push({id,owner:bill.owner,outlet:bill.outlet,status:'active',priceSnapshot:{collectionEntity:bill.collectionEntity}});
 }
 store.transaction(()=>store.save(state));
}
async function setup(openai='funds-openid',envOverrides={},gateway){
 const cfg={...env,...envOverrides};
 const {createServer}=require('../server/index.cjs');
 let lastPrepay=null;
 const fetcher=async(url,options)=>{
  const u=new URL(url);
  if(u.hostname==='api.weixin.qq.com'){const code=u.searchParams.get('js_code')||'';return new Response(JSON.stringify({openid:code.includes('bill')?openai:'funds-openid-b'}),{status:200});}
  if(gateway&&u.pathname!=='/v3/pay/transactions/jsapi'){
   const raw=JSON.stringify(gateway(u.pathname,options.method));
   return new Response(raw,{headers:signed(raw)});
  }
  lastPrepay=JSON.parse(options.body);
  const raw=JSON.stringify({prepay_id:'funds-prepay-'+randomUUID()});
  return new Response(raw,{headers:signed(raw)});
 };
 const app=createServer({dbPath:':memory:',env:cfg,integrationFetch:fetcher});
 attachTestContracts(app.store);
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
 const url='http://127.0.0.1:'+app.server.address().port;
 const req=async(route,{token,body,key,headers,raw}={})=>{
  const r=await fetch(url+route,{method:body||raw?'POST':'GET',headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{}),...(raw?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{}),...(headers||{})},body:raw??(body?JSON.stringify(body):undefined)});
  const ct=r.headers.get('content-type')||'';
  return {status:r.status,body:ct.includes('json')?await r.json():await r.text()};
 };
 const {authentication}=require('../server/auth.cjs');
 const auth=authentication(app.store,env);
 const identity=require('../server/identity.cjs').identityService(app.store,auth,env);
 const token=actor=>{identity.ensureDevProfile(actor);return auth.session(actor).token;};
 return {app,url,req,auth,identity,token,lastPrepay:()=>lastPrepay,close:async()=>{await new Promise(r=>app.server.close(r));app.store.close();}};
}
test('P1-A5 同一 notify_url 分别承接服务费与加盟费通知，各回原单且只记一次',async()=>{
 const f=await setup();
 try{
  const manager=f.token('manager'),partner=f.token('partnerA');
  // 服务费：绑定微信 → 真实预支付
  const bindBill=await f.req('/api/auth/wechat/bind',{token:partner,body:{code:'bill-code'}});
  assert.equal(bindBill.status,200,JSON.stringify(bindBill.body));
  const bills=(await f.req('/api/collections/bills?status=unpaid',{token:partner})).body.data.items;
  const prepayBill=await f.req('/api/payments/prepay',{token:partner,body:{billId:bills[0].id},key:'funds-bill-'+randomUUID()});
  assert.equal(prepayBill.status,200,JSON.stringify(prepayBill.body));
  const billTrade=f.lastPrepay();
  // 加盟费：导入待开通主体 → 绑定微信 → 真实预支付
  await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1280000,reason:'整改双用途定价'}});
  const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'整改双用途导入',rows:[{organization:'整改双用途主体',managerName:'双用途负责人',mobile:'13922223333'}]}})).body.data;
  const commit=(await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
  const send=(await f.req('/api/auth/sms/send',{body:{mobile:'13922223333'}})).body.data;
  const login=(await f.req('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile:'13922223333'}})).body.data;
  await f.req('/api/identity/profile',{token:login.token,body:{email:'dual@example.test'}});
  const bindF=await f.req('/api/auth/wechat/bind',{token:login.token,body:{code:'franchise-code'}});
  assert.equal(bindF.status,200,JSON.stringify(bindF.body));
  const order=(await f.req('/api/franchise/orders',{token:login.token,body:{ownerId:commit.rows[0].organizationId},key:'funds-forder-'+randomUUID()})).body.data;
  const prepayF=await f.req('/api/franchise/orders/'+order.id+'/pay',{token:login.token,body:{simulation:false},key:'funds-fpay-'+randomUUID()});
  assert.equal(prepayF.status,200,JSON.stringify(prepayF.body));
  const franchiseTrade=f.lastPrepay();
  assert.equal(franchiseTrade.notify_url,'https://example.test/api/payments/notify','两类预支付共用同一回调入口');
  assert.notEqual(franchiseTrade.out_trade_no,billTrade.out_trade_no);
  // 服务费通知 → 服务费实收 +1，加盟单不动
  const billRaw=notification({appid:env.WECHAT_APP_ID,mchid:env.WECHAT_MCH_ID,out_trade_no:billTrade.out_trade_no,transaction_id:'bill-txn',trade_state:'SUCCESS',trade_type:'JSAPI',amount:{total:billTrade.amount.total,currency:'CNY'},payer:{openid:'funds-openid'},success_time:new Date().toISOString()});
  const billNotify=await f.req('/api/payments/notify',{raw:billRaw,headers:signed(billRaw)});
  assert.equal(billNotify.status,204,JSON.stringify(billNotify.body));
  assert.equal(f.app.store.db.prepare('SELECT COUNT(*) n FROM receipts').get().n,1);
  assert.equal(f.app.store.db.prepare("SELECT COUNT(*) n FROM franchiseOrders WHERE status='paid_pending_confirm'").get().n,0);
  // 加盟费通知 → 加盟单待确认，服务费实收仍 1
  const franchiseData={appid:env.WECHAT_APP_ID,mchid:env.WECHAT_MCH_ID,out_trade_no:franchiseTrade.out_trade_no,transaction_id:'franchise-txn',trade_state:'SUCCESS',trade_type:'JSAPI',amount:{total:1280000,currency:'CNY'},payer:{openid:'funds-openid-b'},success_time:new Date().toISOString()};
  const franchiseRaw=notification(franchiseData);
  const franchiseNotify=await f.req('/api/payments/notify',{raw:franchiseRaw,headers:signed(franchiseRaw)});
  assert.equal(franchiseNotify.status,204,JSON.stringify(franchiseNotify.body));
  assert.equal(f.app.store.db.prepare("SELECT status FROM franchiseOrders WHERE id=?").get(order.id).status,'paid_pending_confirm');
  assert.equal(f.app.store.db.prepare('SELECT COUNT(*) n FROM receipts').get().n,1,'加盟通知未串入服务费实收');
  // 重复投递均只记一次
  const replay=await f.req('/api/payments/notify',{raw:franchiseRaw,headers:signed(franchiseRaw)});
  assert.equal(replay.status,204,JSON.stringify(replay.body));
  assert.equal(f.app.store.db.prepare('SELECT COUNT(*) n FROM receipts').get().n,1);
  assert.equal(f.app.store.db.prepare("SELECT COUNT(*) n FROM franchiseOrders WHERE status='paid_pending_confirm'").get().n,1);
 }finally{await f.close();}
});
test('P1-A4 已付款未确认时不能再建新单；锁价到期未付且渠道未明时禁止并发第二笔',async()=>{
 const f=await setup('funds-openid',{ADAPTER_MODE:'mock'});
 try{
  const manager=f.token('manager');
  await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1280000,reason:'整改锁价定价'}});
  const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'整改锁价导入',rows:[{organization:'整改锁价主体',managerName:'锁价负责人',mobile:'13922224444'}]}})).body.data;
  const commit=(await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
  const send=(await f.req('/api/auth/sms/send',{body:{mobile:'13922224444'}})).body.data;
  const login=(await f.req('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile:'13922224444'}})).body.data;
  await f.req('/api/identity/profile',{token:login.token,body:{email:'lock@example.test'}});
  const orgId=commit.rows[0].organizationId;
  const order=(await f.req('/api/franchise/orders',{token:login.token,body:{ownerId:orgId},key:'lock-order-'+randomUUID()})).body.data;
  const lockPay=await f.req('/api/franchise/orders/'+order.id+'/pay',{token:login.token,body:{simulation:true},key:'lock-pay-'+randomUUID()});
  assert.equal(lockPay.status,200,JSON.stringify(lockPay.body));
  // 锁价有效期内重复下单返回原单，不产生第二笔实付。
  const same=await f.req('/api/franchise/orders',{token:login.token,body:{ownerId:orgId},key:'lock-order2-'+randomUUID()});
  assert.equal(same.status,200);
  assert.equal(same.body.data.id,order.id);
  assert.equal(same.body.data.existing,true);
  // 锁价到期但渠道结果未明：禁止另建新单，必须先查单/关闭原支付。
  f.app.store.db.prepare("UPDATE franchiseOrders SET data=json_set(data,'$.lockedUntil',?) WHERE id=?").run(new Date(Date.now()-60000).toISOString(),order.id);
  const blocked=await f.req('/api/franchise/orders',{token:login.token,body:{ownerId:orgId},key:'lock-order3-'+randomUUID()});
  assert.equal(blocked.status,409);
  assert.equal(blocked.body.error.code,'PAYMENT_IN_PROGRESS');
  // 已付待确认后同样不能新建
  await f.req('/api/franchise/orders/'+order.id+'/pay/simulate',{token:login.token,body:{outcome:'success'}});
  const blocked2=await f.req('/api/franchise/orders',{token:login.token,body:{ownerId:orgId},key:'lock-order3-'+randomUUID()});
  assert.equal(blocked2.status,409);
  assert.equal(blocked2.body.error.code,'CONFLICT');
  assert.match(blocked2.body.error.message,/待总部确认/);
  assert.equal(f.app.store.db.prepare('SELECT COUNT(*) n FROM franchiseOrders WHERE owner=?').get(orgId).n,1,'同主体始终只有一笔有效订单');
 }finally{await f.close();}
});
test('P1-A6 退款查询按角色与款项归属分层，付款人只读不触发渠道查询',async()=>{
 const f=await setup('funds-openid',{ADAPTER_MODE:'mock'});
 try{
  const manager=f.token('manager'),finance=f.token('finance');
  await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1280000,reason:'整改退款查询定价'}});
  const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'整改退款查询导入',rows:[{organization:'整改退款主体',managerName:'退款负责人',mobile:'13922225555'}]}})).body.data;
  const commit=(await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
  const orgId=commit.rows[0].organizationId;
  const send=(await f.req('/api/auth/sms/send',{body:{mobile:'13922225555'}})).body.data;
  const login=(await f.req('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile:'13922225555'}})).body.data;
  await f.req('/api/identity/profile',{token:login.token,body:{email:'refund@example.test'}});
  const order=(await f.req('/api/franchise/orders',{token:login.token,body:{ownerId:orgId},key:'rq-order-'+randomUUID()})).body.data;
  const rqPay=await f.req('/api/franchise/orders/'+order.id+'/pay',{token:login.token,body:{simulation:true},key:'rq-pay-'+randomUUID()});
  assert.equal(rqPay.status,200,JSON.stringify(rqPay.body));
  const rqSim=await f.req('/api/franchise/orders/'+order.id+'/pay/simulate',{token:login.token,body:{outcome:'success'}});
  assert.equal(rqSim.status,200,JSON.stringify(rqSim.body));
  const confirmed=await f.req('/api/franchise/admin/orders/'+order.id+'/confirm',{token:manager,body:{}});
  assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));
  const request=await f.req('/api/franchise/orders/'+order.id+'/requests',{token:login.token,body:{type:'refund',amountCents:640000,reason:'整改退款查询'},key:'rq-req-'+randomUUID()});
  assert.equal(request.status,200,JSON.stringify(request.body));
  const fundId=request.body.data.fundRequests.at(-1).id;
  const reviewed=await f.req('/api/franchise/admin/requests/'+fundId+'/review',{token:manager,body:{decision:'approve',note:'同意'}});
  assert.equal(reviewed.status,200,JSON.stringify(reviewed.body));
  const exec=await f.req('/api/franchise/admin/requests/'+fundId+'/refund',{token:manager,body:{}});
  assert.equal(exec.status,200,JSON.stringify(exec.body));
  const refundId=exec.body.data.id;
  // 付款人：只读回查，不触发渠道查询/状态写入
  const beforeAttempts=f.app.store.db.prepare('SELECT query_attempts FROM franchiseRefundOrders WHERE id=?').get(refundId).query_attempts;
  const ownerView=await f.req('/api/franchise/admin/refunds/'+refundId,{token:login.token});
  assert.equal(ownerView.status,200,'付款人可回查本人原退款单');
  assert.equal(ownerView.body.data.status,exec.body.data.status);
  assert.equal(f.app.store.db.prepare('SELECT query_attempts FROM franchiseRefundOrders WHERE id=?').get(refundId).query_attempts,beforeAttempts,'只读不触发渠道查询');
  // 同岗无关人员（另一主体）无法查看
  const otherOwner=(await f.req('/api/auth/sms/send',{body:{mobile:'13922226666'}})).body.data;
  const otherLogin=(await f.req('/api/auth/sms/verify',{body:{challengeId:otherOwner.challengeId,code:otherOwner.devCode,mobile:'13922226666'}})).body.data;
  await f.req('/api/identity/profile',{token:otherLogin.token,body:{email:'other@example.test'}});
  assert.equal((await f.req('/api/franchise/admin/refunds/'+refundId,{token:otherLogin.token})).status,404);
  // 总部角色：财务可查；财务不可绕过对象范围以外的主体（本单 allowed）
  assert.equal((await f.req('/api/franchise/admin/refunds/'+refundId,{token:finance})).status,200);
  assert.equal((await f.req('/api/franchise/admin/refunds/'+refundId,{token:manager})).status,200);
 }finally{await f.close();}
});

test('P1 补02 二审：迟到成功后未决异常阻断建单与预支付，总部核销后恢复',async()=>{
 const f=await setup('funds-openid',{ADAPTER_MODE:'mock'});
 try{
  const manager=f.token('manager');
  await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1280000,reason:'异常处置定价'}});
  const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'异常处置导入',rows:[
   {organization:'异常处置主体',managerName:'异常负责人甲',mobile:'13922227771'},
   {organization:'异常处置主体',managerName:'异常负责人乙',mobile:'13922227772'}]}})).body.data;
  const commit=(await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
  const orgId=commit.rows[0].organizationId;
  const login=async mobile=>{const sent=(await f.req('/api/auth/sms/send',{body:{mobile}})).body.data;const ok=(await f.req('/api/auth/sms/verify',{body:{challengeId:sent.challengeId,code:sent.devCode,mobile}})).body.data;await f.req('/api/identity/profile',{token:ok.token,body:{email:mobile+'@example.test'}});return ok;};
  const a=await login('13922227771'),b=await login('13922227772');
  const orderA=(await f.req('/api/franchise/orders',{token:a.token,body:{ownerId:orgId},key:'exc-a-'+randomUUID()})).body.data;
  await f.req('/api/franchise/orders/'+orderA.id+'/pay',{token:a.token,body:{simulation:true},key:'exc-a-pay-'+randomUUID()});
  f.app.store.db.prepare('UPDATE franchisePaymentOrders SET expires_at=? WHERE order_id=?').run(new Date(Date.now()-60000).toISOString(),orderA.id);
  f.app.store.db.prepare("UPDATE franchiseOrders SET data=json_set(data,'$.lockedUntil',?) WHERE id=?").run(new Date(Date.now()-1).toISOString(),orderA.id);
  const closed=await f.req('/api/franchise/orders/'+orderA.id+'/pay/cancel',{token:a.token,body:{}});
  assert.equal(closed.status,200,JSON.stringify(closed.body));
  const orderB=(await f.req('/api/franchise/orders',{token:a.token,body:{ownerId:orgId},key:'exc-b-'+randomUUID()})).body.data;
  assert.notEqual(orderB.id,orderA.id,'关单后可另建新单');
  await f.req('/api/franchise/orders/'+orderB.id+'/pay',{token:a.token,body:{simulation:true},key:'exc-b-pay-'+randomUUID()});
  // 旧单关闭后收到迟到成功：登记待核对，不自动入账
  const late=await f.req('/api/franchise/orders/'+orderA.id+'/pay/simulate',{token:a.token,body:{outcome:'success'}});
  assert.equal(late.status,200,JSON.stringify(late.body));
  assert.equal(late.body.data.reconciliationRequired,true);
  const exception=f.app.store.db.prepare("SELECT * FROM franchise_payment_exceptions WHERE order_id=? AND status='open'").get(orderA.id);
  assert.ok(exception,'迟到成功登记 open 异常');
  // 两位负责人都能看到待核对，且都不能新建或继续支付
  for(const session of [a,b]){
   const list=(await f.req('/api/franchise/orders',{token:session.token})).body.data;
   assert.equal(list.items.find(x=>x.id===orderA.id).reconciliationRequired,true);
   assert.equal(list.items.find(x=>x.id===orderA.id).ownerReconciliationRequired,true);
   const blocked=(await f.req('/api/franchise/orders',{token:session.token,body:{ownerId:orgId},key:'exc-create-'+randomUUID()}));
   assert.equal(blocked.status,409);
   assert.equal(blocked.body.error.code,'PAYMENT_RECONCILIATION_REQUIRED');
  }
  const blockedPay=await f.req('/api/franchise/orders/'+orderB.id+'/pay',{token:b.token,body:{simulation:true},key:'exc-b-pay2-'+randomUUID()});
  assert.equal(blockedPay.status,409);
  assert.equal(blockedPay.body.error.code,'PAYMENT_RECONCILIATION_REQUIRED');
  // 总部读取异常并留痕核销
  const listed=(await f.req('/api/franchise/admin/payment-exceptions?status=open',{token:manager})).body.data.items;
  const item=listed.find(x=>x.id===exception.id);
  assert.ok(item);
  assert.equal(item.orderId,orderA.id);
  assert.equal(item.transactionId,exception.provider_transaction);
  const action='/api/franchise/admin/payment-exceptions/'+exception.id;
  const resolve=decision=>f.req(action+'/resolve',{token:manager,body:{decision,note:'核实原交易去向'}});
  assert.equal((await resolve('credited')).body.error.code,'PAYMENT_IN_PROGRESS','兄弟单渠道仍在途时不能作废补记');
  assert.equal((await resolve('refunded')).body.error.code,'REFUND_UNVERIFIED');
  assert.equal((await resolve('dismissed')).body.error.code,'DISPOSITION_UNVERIFIED');
  const refund=async()=> (await f.req(action+'/refund',{token:manager,body:{}})).body.data;
  const first=await refund();
  assert.equal((await refund()).id,first.id,'重复发起复用退款号');
  assert.equal((await resolve('refunded')).body.error.code,'REFUND_UNVERIFIED');
  const simulate=(id,outcome)=>f.req('/api/franchise/admin/refunds/'+id+'/simulate',{token:manager,body:{outcome}});
  await simulate(first.id,'failed');
  assert.equal((await resolve('refunded')).body.error.code,'REFUND_UNVERIFIED');
  const second=await refund();
  assert.notEqual(second.id,first.id);
  assert.equal((await simulate(second.id,'success')).status,200);
  assert.equal((await simulate(second.id,'success')).status,200);
  const resolved=await resolve('refunded');
  assert.equal(resolved.body.data.resolutionEvidence.refundId,second.id);
  assert.equal(resolved.body.data.refund.amountCents,1280000);
  assert.ok(resolved.body.data.resolutionEvidence.providerRefundId);
  assert.equal((await f.req('/api/franchise/orders/'+orderA.id,{token:a.token})).body.data.exceptionRefundAmountCents,1280000);
  console.log('EVIDENCE_EXCEPTION_REFUND',JSON.stringify(resolved.body.data.resolutionEvidence));
  assert.equal(resolved.status,200,JSON.stringify(resolved.body));
  assert.equal(resolved.body.data.status,'resolved');
  assert.equal(f.app.store.db.prepare("SELECT COUNT(*) n FROM audit WHERE json_extract(data,'$.command')=?").get('franchise.payment.exception_resolved').n,1,'核销写入审计');
  // 核销后恢复支付/建单
  const restoredPay=await f.req('/api/franchise/orders/'+orderB.id+'/pay',{token:a.token,body:{simulation:true},key:'exc-b-pay2-'+randomUUID()});
  assert.equal(restoredPay.status,200,JSON.stringify(restoredPay.body));
  const restoredCreate=await f.req('/api/franchise/orders',{token:b.token,body:{ownerId:orgId},key:'exc-create2-'+randomUUID()});
  assert.equal(restoredCreate.status,200,JSON.stringify(restoredCreate.body));
 }finally{await f.close();}
});

test('三审：已补记入原单恢复原订单到账，兼任总管理员回避核销',async()=>{
 const f=await setup('funds-openid',{ADAPTER_MODE:'mock'});
 try{
  const manager=f.token('manager');
  await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1280000,reason:'补记定价'}});
  const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'补记导入',rows:[{organization:'补记主体',managerName:'补记负责人',mobile:'13922229991'}]}})).body.data;
  const commit=(await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
  const send=(await f.req('/api/auth/sms/send',{body:{mobile:'13922229991'}})).body.data;
  const partner=(await f.req('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile:'13922229991'}})).body.data;
  await f.req('/api/identity/profile',{token:partner.token,body:{email:'credit@example.test'}});
  const order=(await f.req('/api/franchise/orders',{token:partner.token,body:{ownerId:commit.rows[0].organizationId},key:'credit-order-'+randomUUID()})).body.data;
  await f.req('/api/franchise/orders/'+order.id+'/pay',{token:partner.token,body:{simulation:true},key:'credit-pay-'+randomUUID()});
  f.app.store.db.prepare('UPDATE franchisePaymentOrders SET expires_at=? WHERE order_id=?').run(new Date(Date.now()-60000).toISOString(),order.id);
  f.app.store.db.prepare("UPDATE franchiseOrders SET data=json_set(data,'$.lockedUntil',?) WHERE id=?").run(new Date(Date.now()-1).toISOString(),order.id);
  await f.req('/api/franchise/orders/'+order.id+'/pay/cancel',{token:partner.token,body:{}});
  const sibling=(await f.req('/api/franchise/orders',{token:partner.token,body:{ownerId:commit.rows[0].organizationId},key:'credit-order2-'+randomUUID()})).body.data;
  assert.notEqual(sibling.id,order.id);
  const late=await f.req('/api/franchise/orders/'+order.id+'/pay/simulate',{token:partner.token,body:{outcome:'success'}});
  assert.equal(late.body.data.reconciliationRequired,true);
  const exception=f.app.store.db.prepare("SELECT * FROM franchise_payment_exceptions WHERE order_id=? AND status='open'").get(order.id);
  // 兼任负责人：经理资料验机号码与主体负责人相同时必须回避
  const managerProfile=JSON.parse(f.app.store.db.prepare('SELECT data FROM personProfiles WHERE owner=?').get('manager').data);
  managerProfile.verifiedMobile='13922229991';
  f.app.store.db.prepare('UPDATE personProfiles SET data=? WHERE owner=?').run(JSON.stringify(managerProfile),'manager');
  const avoided=await f.req('/api/franchise/admin/payment-exceptions/'+exception.id+'/resolve',{token:manager,body:{decision:'credited',note:'兼任尝试补记'}});
  assert.equal(avoided.status,403);
  assert.equal(avoided.body.error.code,'AVOIDANCE_REQUIRED');
  managerProfile.verifiedMobile=null;
  f.app.store.db.prepare('UPDATE personProfiles SET data=? WHERE owner=?').run(JSON.stringify(managerProfile),'manager');
  const credited=await f.req('/api/franchise/admin/payment-exceptions/'+exception.id+'/resolve',{token:manager,body:{decision:'credited',note:'渠道成功，补记原单'}});
  assert.equal(credited.status,200,JSON.stringify(credited.body));
  const restored=JSON.parse(f.app.store.db.prepare('SELECT data FROM franchiseOrders WHERE id=?').get(order.id).data);
  assert.equal(restored.status,'paid_pending_confirm','补记后原订单回到已付款待确认');
  assert.ok(restored.paidAt,'补记后到账时间非空');
  assert.equal(restored.externalReference,exception.provider_transaction);
  assert.equal(restored.amountCents,1280000,'原订单整数分不变');
  assert.equal(f.app.store.db.prepare("SELECT COUNT(*) n FROM franchise_payment_exceptions WHERE order_id=? AND status='open'").get(order.id).n,0);
  assert.equal(JSON.parse(f.app.store.db.prepare('SELECT data FROM franchiseOrders WHERE id=?').get(sibling.id).data).status,'voided','补记原单后同主体其他待付单作废');
  const confirmed=await f.req('/api/franchise/admin/orders/'+order.id+'/confirm',{token:manager,body:{}});
  assert.equal(confirmed.status,200,JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.data.status,'confirmed','补记后可按原单确认到账');
  assert.equal(f.app.store.db.prepare("SELECT COUNT(*) n FROM audit WHERE json_extract(data,'$.command')='franchise.payment.exception_credited'").get().n,1);
  console.log('EVIDENCE_CREDIT',JSON.stringify({orderId:order.id,exceptionId:exception.id,amountCents:restored.amountCents,status:restored.status,paidAt:restored.paidAt,externalReference:restored.externalReference,confirmedStatus:confirmed.body.data.status}));
 }finally{await f.close();}
});

test('历史已退声明经原渠道签名查证，金额不符与处理中保留异常，核实时不再退款',async()=>{
 let tradeNo,closed=false,refundState='PROCESSING',amount=1280000;
 const calls=[];
 const f=await setup('funds-openid',{},(path,method)=>{
  calls.push([method,path]);
  if(path.endsWith('/close')){closed=true;return {};}
  if(path.includes('/transactions/'))return {out_trade_no:tradeNo,trade_state:closed?'CLOSED':'NOTPAY',mchid:env.WECHAT_MCH_ID,appid:env.WECHAT_APP_ID};
  return {out_trade_no:tradeNo,out_refund_no:'legacy-reference',refund_id:'signed-refund-id',status:refundState,mchid:env.WECHAT_MCH_ID,amount:{refund:amount,currency:'CNY'}};
 });
 try{
  const manager=f.token('manager');
  await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1280000,reason:'原渠道查证'}});
  const mobile='13922226691';
  const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'历史退款验证',rows:[{organization:'旧退款主体',managerName:'负责人',mobile}]}})).body.data;
  await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}});
  const sent=(await f.req('/api/auth/sms/send',{body:{mobile}})).body.data;
  const token=(await f.req('/api/auth/sms/verify',{body:{challengeId:sent.challengeId,code:sent.devCode,mobile}})).body.data.token;
  await f.req('/api/identity/profile',{token,body:{email:'legacy@example.test'}});
  await f.req('/api/auth/wechat/bind',{token,body:{code:'franchise-code'}});
  const order=(await f.req('/api/franchise/orders',{token,body:{},key:'legacy-order'})).body.data;
  const url='/api/franchise/orders/'+order.id+'/pay';
  const pay=(await f.req(url,{token,body:{},key:'legacy-prepay'})).body.data;
  tradeNo=f.lastPrepay().out_trade_no;
  f.app.store.db.prepare('UPDATE franchisePaymentOrders SET expires_at=? WHERE payment_id=?').run(new Date(0).toISOString(),pay.paymentId);
  assert.equal((await f.req(url+'/cancel',{token,body:{paymentId:pay.paymentId}})).status,200);
  const replacement=await f.req(url,{token,body:{},key:'legacy-second-checkout'});
  assert.equal(replacement.status,200,JSON.stringify(replacement.body));
  const currentTrade=f.lastPrepay().out_trade_no;
  assert.notEqual(currentTrade,tradeNo);
  const current=notification({appid:env.WECHAT_APP_ID,mchid:env.WECHAT_MCH_ID,out_trade_no:currentTrade,transaction_id:'valid-second-payment',trade_state:'SUCCESS',trade_type:'JSAPI',amount:{total:1280000,currency:'CNY'},payer:{openid:'funds-openid-b'}});
  assert.equal((await f.req('/api/payments/notify',{raw:current,headers:signed(current)})).status,204);
  assert.equal((await f.req('/api/franchise/admin/orders/'+order.id+'/confirm',{token:manager,body:{}})).status,200);
  const raw=notification({appid:env.WECHAT_APP_ID,mchid:env.WECHAT_MCH_ID,out_trade_no:tradeNo,transaction_id:'late-signed-id',trade_state:'SUCCESS',trade_type:'JSAPI',amount:{total:1280000,currency:'CNY'},payer:{openid:'funds-openid-b'}});
  assert.equal((await f.req('/api/payments/notify',{raw,headers:signed(raw)})).status,204);
  const id=f.app.store.db.prepare('SELECT id FROM franchise_payment_exceptions WHERE payment_id=?').get(pay.paymentId).id;
  f.app.store.db.prepare('UPDATE franchise_payment_exceptions SET resolution_evidence=? WHERE id=?').run(JSON.stringify({legacyResolution:'refunded:待查凭据'}),id);
  const action='/api/franchise/admin/payment-exceptions/'+id;
  const verify=body=>f.req(action+'/refund',{token:manager,body});
  assert.equal((await verify({})).body.error.code,'REFUND_REFERENCE_REQUIRED');
  const ref={refundId:'legacy-reference'};
  assert.equal((await verify(ref)).body.error.code,'REFUND_UNVERIFIED');
  refundState='SUCCESS';amount--;
  assert.equal((await verify(ref)).body.error.code,'REFUND_UNVERIFIED');
  amount++;
  assert.equal((await verify(ref)).body.data.providerRefundId,'signed-refund-id');
  const result=await f.req(action+'/resolve',{token:manager,body:{decision:'refunded',note:'原渠道凭据核实'}});
  assert.equal(result.body.data.resolutionEvidence.transactionId,'late-signed-id');
  assert.equal(result.body.data.resolutionEvidence.refundId,ref.refundId);
  assert.equal(calls.filter(([method,path])=>method==='POST'&&path.includes('refund')).length,0);
  const final=(await f.req('/api/franchise/orders/'+order.id,{token})).body.data;
  assert.deepEqual([final.status,final.paymentId,final.refundAmountCents,final.exceptionRefundAmountCents],
   ['confirmed',replacement.body.data.paymentId,0,1280000]);
  assert.equal((await f.req('/api/franchise/orders',{token})).body.data.entitlement.opened,true);
 }finally{await f.close();}
});
