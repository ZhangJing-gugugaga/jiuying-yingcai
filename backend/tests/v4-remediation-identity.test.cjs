'use strict';
// 退回整改造身份侧复验：短信适配器实际调用、待开通负责人绑定与真实预支付、同主体多负责人资料隔离。
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const keys=crypto.generateKeyPairSync('rsa',{modulusLength:2048}),privateKey=keys.privateKey.export({type:'pkcs8',format:'pem'}),publicKey=keys.publicKey.export({type:'spki',format:'pem'}),dir=path.resolve(__dirname,'../execution/test-databases/pay-crypto');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'remed-private.pem'),privateKey);fs.writeFileSync(path.join(dir,'remed-public.pem'),publicKey);
const baseEnv={NODE_ENV:'test',ADAPTER_MODE:'real',WECHAT_PAY_ENABLED:'1',WECHAT_APP_ID:'wx-remed',WECHAT_MCH_ID:'remed-merchant',WECHAT_API_V3_KEY:'01234567890123456789012345678901',WECHAT_CERT_SERIAL:'REMEDSERIAL',WECHAT_PRIVATE_KEY_PATH:path.join(dir,'remed-private.pem'),WECHAT_PAY_PUBLIC_KEY_ID:'PUB_KEY_ID_TEST',WECHAT_PAY_PUBLIC_KEY_PATH:path.join(dir,'remed-public.pem'),WECHAT_PAY_NOTIFY_URL:'https://example.test/api/payments/notify',WECHAT_AUTH_MODE:'real',WECHAT_APP_SECRET:'test-only',SMS_PROVIDER:'mock'};
function signed(body,seconds=Math.floor(Date.now()/1000)){const nonce=crypto.randomBytes(12).toString('hex');return {'wechatpay-serial':'PUB_KEY_ID_TEST','wechatpay-timestamp':String(seconds),'wechatpay-nonce':nonce,'wechatpay-signature':crypto.sign('RSA-SHA256',Buffer.from(seconds+'\n'+nonce+'\n'+body+'\n'),privateKey).toString('base64')};}
function notification(data){const nonce=crypto.randomBytes(9).toString('base64'),aad='transaction',cipher=crypto.createCipheriv('aes-256-gcm',Buffer.from(baseEnv.WECHAT_API_V3_KEY),Buffer.from(nonce));cipher.setAAD(Buffer.from(aad));const ciphertext=Buffer.concat([cipher.update(JSON.stringify(data)),cipher.final(),cipher.getAuthTag()]).toString('base64');return JSON.stringify({id:'notice-'+randomUUID(),event_type:'TRANSACTION.SUCCESS',resource:{algorithm:'AEAD_AES_256_GCM',nonce,associated_data:aad,ciphertext}});}
async function setup(env=baseEnv,fetcher){
 const {createServer}=require('../server/index.cjs');
 const app=createServer({dbPath:':memory:',env,...(fetcher?{integrationFetch:fetcher}:{})});
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
 const url='http://127.0.0.1:'+app.server.address().port;
 const req=async(route,{token,body,key,headers}={})=>{
  const r=await fetch(url+route,{method:body?'POST':'GET',headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{}),...(headers||{})},body:body?JSON.stringify(body):undefined});
  const ct=r.headers.get('content-type')||'';
  return {status:r.status,body:ct.includes('json')?await r.json():await r.text()};
 };
 const {authentication}=require('../server/auth.cjs');
 const auth=authentication(app.store,env);
 const identity=require('../server/identity.cjs').identityService(app.store,auth,env);
 return {app,url,req,auth,identity,close:async()=>{await new Promise(r=>app.server.close(r));app.store.close();}};
}
function sessionFor(f,actor){f.identity.ensureDevProfile(actor);return f.auth.session(actor).token;}
test('P1-A1 短信适配器对未报名册手机号也真实调用，并记录投递模式',async()=>{
 const calls=[];
 const fetcher=async(url,options)=>{calls.push({url:String(url),body:options?.body});return new Response(JSON.stringify({Response:{SendStatusSet:[{Code:'Ok'}],RequestId:'x'}}),{status:200});};
 const f=await setup({...baseEnv,SMS_PROVIDER:'tencent',SMS_SECRET_ID:'id',SMS_SECRET_KEY:'key',SMS_SDK_APP_ID:'1400',SMS_TEMPLATE_ID:'1',SMS_SIGN_NAME:'九盈'},fetcher);
 try{
  const send=await f.req('/api/auth/sms/send',{body:{mobile:'13911112222'}});
  assert.equal(send.status,200,send.body.error?.message);
  assert.equal(send.body.data.mode,'real','未报名册号码同样走正式短信适配器');
  assert.equal(calls.length,1,'短信适配器被实际调用');
  assert.match(calls[0].body,/13911112222/);
  const verified=await f.req('/api/auth/sms/verify',{body:{challengeId:send.body.data.challengeId,code:'000000',mobile:'13911112222'}});
  assert.equal(verified.status,401,'未知验证码被拒绝');
 }finally{await f.close();}
});
test('P1-A2 待开通新负责人可绑定微信并完成真实预支付到「已付款待确认」',async()=>{
 let prepayBody=null;
 const fetcher=async(url,options)=>{
  const u=new URL(url);
  if(u.hostname==='api.weixin.qq.com')return new Response(JSON.stringify({openid:'remed-openid'}),{status:200});
  prepayBody=JSON.parse(options.body);
  const raw='{"prepay_id":"remed-prepay"}';
  return new Response(raw,{headers:signed(raw)});
 };
 const f=await setup(baseEnv,fetcher);
 try{
  const manager=sessionFor(f,'manager');
  const plan=await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1280000,reason:'整改验证定价'}});
  assert.equal(plan.status,200);
  const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'整改验证导入',rows:[{organization:'整改待开通主体',managerName:'待开通负责人',mobile:'13911113333'}]}})).body.data;
  const commit=(await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
  const orgId=commit.rows[0].organizationId;
  const send=(await f.req('/api/auth/sms/send',{body:{mobile:'13911113333'}})).body.data;
  const login=(await f.req('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile:'13911113333'}})).body.data;
  assert.match(login.subject,/^pacc:/);
  await f.req('/api/identity/profile',{token:login.token,body:{email:'pending@example.test'}});
  // 待开通状态绑定微信：模板消息绑定不再要求账号已开通。
  const bind=await f.req('/api/auth/wechat/bind',{token:login.token,body:{code:'remed-bind-code'}});
  assert.equal(bind.status,200,JSON.stringify(bind.body));
  const order=(await f.req('/api/franchise/orders',{token:login.token,body:{ownerId:orgId},key:'remed-order-'+randomUUID()})).body.data;
  const prepay=await f.req('/api/franchise/orders/'+order.id+'/pay',{token:login.token,body:{simulation:false},key:'remed-pay-'+randomUUID()});
  assert.equal(prepay.status,200,JSON.stringify(prepay.body));
  assert.ok(prepay.body.data.requestPayment?.paySign,'真实渠道返回支付参数');
  assert.equal(prepayBody.amount.total,1280000,'预支付金额为订单整数分');
  assert.equal(prepayBody.notify_url,'https://example.test/api/payments/notify','统一回调入口');
  // 渠道通知经统一入口入账到加盟订单（非服务费账单）。
  const raw=notification({appid:baseEnv.WECHAT_APP_ID,mchid:baseEnv.WECHAT_MCH_ID,out_trade_no:prepayBody.out_trade_no,transaction_id:'remed-transaction',trade_state:'SUCCESS',trade_type:'JSAPI',amount:{total:1280000,currency:'CNY'},payer:{openid:'remed-openid'},success_time:new Date().toISOString()});
  const notifyRes=await fetch(f.url+'/api/payments/notify',{method:'POST',headers:{'Content-Type':'application/json',...signed(raw)},body:raw});
  const notify={status:notifyRes.status};await notifyRes.text();
  assert.equal(notify.status,204,JSON.stringify(notify.body));
  const detail=(await f.req('/api/franchise/orders/'+order.id,{token:login.token})).body.data;
  assert.equal(detail.status,'paid_pending_confirm','统一回调把加盟订单推到待总部确认');
 }finally{await f.close();}
});
test('P1-A3 同主体两名负责人资料互不覆盖，换号只改本人账号并保留各自历史',async()=>{
 const f=await setup({NODE_ENV:'test',ADAPTER_MODE:'mock'});
 try{
  const manager=sessionFor(f,'manager');
  const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'整改双人导入',rows:[
   {organization:'整改双人主体',managerName:'负责人甲',mobile:'13911114441'},
   {organization:'整改双人主体',managerName:'负责人乙',mobile:'13911114442'}]}})).body.data;
  await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}});
  const login=async mobile=>{const sent=await f.req('/api/auth/sms/send',{body:{mobile}});assert.equal(sent.status,200,mobile+':'+JSON.stringify(sent.body).slice(0,160));const s=sent.body.data;const verified=await f.req('/api/auth/sms/verify',{body:{challengeId:s.challengeId,code:s.devCode,mobile}});assert.equal(verified.status,200,mobile+':'+JSON.stringify(verified.body).slice(0,160));return verified.body.data;};
  const a=await login('13911114441'),b=await login('13911114442');
  assert.notEqual(a.subject,b.subject,'同主体负责人各自 subject');
  await f.req('/api/identity/profile',{token:a.token,body:{email:'jia@example.test',nickname:'甲昵称'}});
  await f.req('/api/identity/profile',{token:b.token,body:{email:'yi@example.test',nickname:'乙昵称'}});
  const beforeB=JSON.parse(f.app.store.db.prepare("SELECT data FROM accounts WHERE json_extract(data,'$.mobile')='13911114442'").get().data);
  // 甲短信换号
  const send=await f.req('/api/identity/phone/send',{token:a.token,body:{mobile:'13911114443'}});
  const changed=await f.req('/api/identity/phone/verify',{token:a.token,body:{challengeId:send.body.data.challengeId,code:send.body.data.devCode,mobile:'13911114443'}});
  assert.equal(changed.status,200);
  assert.equal(changed.body.data.mobileChanged,true,'换号发生在本账号');
  assert.ok(changed.body.data.token,'换号后换发会话');
  const afterB=JSON.parse(f.app.store.db.prepare("SELECT data FROM accounts WHERE json_extract(data,'$.mobile')='13911114442'").get().data);
  assert.equal(afterB.id,beforeB.id);
  assert.equal(afterB.managerName,'负责人乙');
  assert.equal(afterB.bindingVersion,beforeB.bindingVersion,'另一负责人绑定版本未变');
  assert.equal(afterB.ownerHistory,undefined,'另一负责人无被写入的换号历史');
  const aRow=JSON.parse(f.app.store.db.prepare("SELECT data FROM accounts WHERE json_extract(data,'$.mobile')='13911114443'").get().data);
  assert.equal(aRow.ownerHistory.length,1,'换号历史只写入本人行');
  // 乙登录后资料仍为自己（跳过60秒重发窗口）
  f.app.store.db.prepare('UPDATE sms_challenges SET created_at=created_at-61000,expires_at=expires_at+61000').run();
  const bAgain=await login('13911114442');
  const bIdentity=(await f.req('/api/identity',{token:bAgain.token})).body.data;
  assert.equal(bIdentity.nickname,'乙昵称');
  assert.equal(bIdentity.email,'yi@example.test');
  assert.equal(bIdentity.phoneVerified,true);
  assert.equal(bIdentity.partner.ownerId,aRow.owner,'同一主体');
 }finally{await f.close();}
});