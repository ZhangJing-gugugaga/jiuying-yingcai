'use strict';
// 二审专项：普通学员微信入口与手机号归并；同主体两名负责人的微信绑定与付款人身份。
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const keys=crypto.generateKeyPairSync('rsa',{modulusLength:2048}),privateKey=keys.privateKey.export({type:'pkcs8',format:'pem'}),publicKey=keys.publicKey.export({type:'spki',format:'pem'}),dir=path.resolve(__dirname,'../execution/test-databases/pay-crypto');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'wxid-private.pem'),privateKey);fs.writeFileSync(path.join(dir,'wxid-public.pem'),publicKey);
const baseEnv={NODE_ENV:'test',ADAPTER_MODE:'real',WECHAT_AUTH_MODE:'real',WECHAT_APP_ID:'wx-identity',WECHAT_APP_SECRET:'identity-secret',WECHAT_PAY_ENABLED:'1',WECHAT_MCH_ID:'identity-merchant',WECHAT_API_V3_KEY:'01234567890123456789012345678901',WECHAT_CERT_SERIAL:'IDSERIAL',WECHAT_PRIVATE_KEY_PATH:path.join(dir,'wxid-private.pem'),WECHAT_PAY_PUBLIC_KEY_ID:'PUB_KEY_ID_TEST',WECHAT_PAY_PUBLIC_KEY_PATH:path.join(dir,'wxid-public.pem'),WECHAT_PAY_NOTIFY_URL:'https://example.test/api/payments/notify',SMS_PROVIDER:'mock'};
function signed(body,seconds=Math.floor(Date.now()/1000)){const nonce=crypto.randomBytes(12).toString('hex');return {'wechatpay-serial':'PUB_KEY_ID_TEST','wechatpay-timestamp':String(seconds),'wechatpay-nonce':nonce,'wechatpay-signature':crypto.sign('RSA-SHA256',Buffer.from(seconds+'\n'+nonce+'\n'+body+'\n'),privateKey).toString('base64')};}
async function setup(){
 const {createServer}=require('../server/index.cjs');
 const prepays=[];
 const fetcher=async(url,options)=>{
  const u=new URL(url);
  if(u.hostname==='api.weixin.qq.com'){
   const code=u.searchParams.get('js_code')||'';
   return new Response(JSON.stringify({openid:'openid-'+code,session_key:'session'}),{status:200});
  }
  const body=JSON.parse(options.body||'{}');
  prepays.push(body);
  const raw=JSON.stringify({prepay_id:'wxid-prepay-'+randomUUID()});
  return new Response(raw,{headers:signed(raw)});
 };
 const app=createServer({dbPath:':memory:',env:baseEnv,integrationFetch:fetcher});
 await new Promise(r=>app.server.listen(0,'127.0.0.1',r));
 const url='http://127.0.0.1:'+app.server.address().port;
 const req=async(route,{token,body,key,method}={})=>{const r=await fetch(url+route,{method:method||(body?'POST':'GET'),headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{})},body:body?JSON.stringify(body):undefined});const ct=r.headers.get('content-type')||'';return {status:r.status,body:ct.includes('json')?await r.json():await r.text()};};
 const login=async actor=>(await req('/api/auth/dev',{body:{actor}})).body.data.token;
 const auth=require('../server/auth.cjs').authentication(app.store,baseEnv);
 const identity=require('../server/identity.cjs').identityService(app.store,auth,baseEnv);
 const managerToken=()=>{identity.ensureDevProfile('manager');return auth.session('manager').token;};
 const sms=async mobile=>{const send=(await req('/api/auth/sms/send',{body:{mobile}})).body.data;const ok=(await req('/api/auth/sms/verify',{body:{challengeId:send.challengeId,code:send.devCode,mobile}})).body.data;await req('/api/identity/profile',{token:ok.token,body:{email:mobile+'@example.test'}});return ok;};
 return {app,req,login,sms,managerToken,prepays,close:async()=>{await new Promise(r=>app.server.close(r));app.store.close();}};
}
test('A01 学员短信登录后可绑定微信，并由微信入口认回同一账号',async()=>{
 const f=await setup();
 try{
  const student=await f.sms('13500003331');
  const bound=await f.req('/api/auth/wechat/bind',{token:student.token,body:{code:'stu-one'}});
  assert.equal(bound.status,200,JSON.stringify(bound.body));
  assert.equal(bound.body.data.person,true);
  const wx=await f.req('/api/auth/wechat',{body:{code:'stu-one'}});
  assert.equal(wx.status,200,JSON.stringify(wx.body));
  assert.equal(wx.body.data.subject,student.subject);
  assert.equal(wx.body.data.actor,student.actor);
  const identity=(await f.req('/api/identity',{token:wx.body.data.token})).body.data;
  assert.equal(identity.email,'13500003331@example.test');
  assert.equal(identity.phoneVerified,true);
  const rows=f.app.store.db.prepare("SELECT actor,subject FROM identity_bindings WHERE provider='wechat'").all();
  assert.equal(rows.length,1);
  assert.equal(rows[0].actor,student.actor);
  assert.equal(rows[0].subject,student.subject);
 }finally{await f.close();}
});
test('A01 微信先登录后验证已有短信手机号时归并到原账号并保留资料与报名',async()=>{
 const f=await setup();
 try{
  const existing=await f.sms('13500004441');
  const wx=await f.req('/api/auth/wechat',{body:{code:'stu-merge'}});
  assert.equal(wx.status,200,JSON.stringify(wx.body));
  assert.equal(wx.body.data.personCreated,true);
  const temp=wx.body.data;
  assert.notEqual(temp.subject,existing.subject);
  await f.req('/api/identity/profile',{token:temp.token,body:{email:'merge-new@example.test',nickname:'微信先登录'}});
  const send=(await f.req('/api/identity/phone/send',{token:temp.token,body:{mobile:'13500004441'}})).body.data;
  const verified=await f.req('/api/identity/phone/verify',{token:temp.token,body:{challengeId:send.challengeId,code:send.devCode,mobile:'13500004441'}});
  assert.equal(verified.status,200,JSON.stringify(verified.body));
  assert.equal(verified.body.data.merged,true);
  assert.ok(verified.body.data.token);
  const identity=(await f.req('/api/identity',{token:verified.body.data.token})).body.data;
  assert.equal(identity.principal,existing.actor);
  assert.equal(identity.email,'13500004441@example.test','原账号资料保留');
  assert.equal(identity.nickname,'微信先登录','微信侧补充的空字段合并到原账号');
  const wxAgain=await f.req('/api/auth/wechat',{body:{code:'stu-merge'}});
  assert.equal(wxAgain.status,200,JSON.stringify(wxAgain.body));
  assert.equal(wxAgain.body.data.subject,existing.subject,'后续微信登录回到原账号');
  assert.equal(f.app.store.db.prepare('SELECT COUNT(*) n FROM identity_bindings').get().n,1,'临时微信绑定已迁移');
 }finally{await f.close();}
});
test('A03 同主体两名负责人各自绑定微信并各自付款，换绑不影响另一人',async()=>{
 const f=await setup();
 try{
  const manager=f.managerToken();
  await f.req('/api/franchise/plan',{token:manager,body:{amountCents:1280000,reason:'微信身份定价'}});
  const preview=(await f.req('/api/franchise/import/preview',{token:manager,body:{reason:'微信身份导入',rows:[
   {organization:'微信身份主体',managerName:'微信负责人甲',mobile:'13922228881'},
   {organization:'微信身份主体',managerName:'微信负责人乙',mobile:'13922228882'}]}})).body.data;
  const commit=(await f.req('/api/franchise/import/commit',{token:manager,body:{id:preview.id}})).body.data;
  const orgId=commit.rows[0].organizationId;
  const a=await f.sms('13922228881'),b=await f.sms('13922228882');
  assert.notEqual(a.subject,b.subject);
  assert.equal((await f.req('/api/auth/wechat/bind',{token:a.token,body:{code:'partner-a'}})).status,200);
  assert.deepEqual((await f.req('/api/auth/bindings',{token:b.token})).body.data,{wechatBound:false,smsMobileMasked:'139****8882'});
  assert.equal((await f.req('/api/auth/bindings',{token:a.token})).body.data.wechatBound,true);
  assert.equal((await f.req('/api/auth/wechat/bind',{token:b.token,body:{code:'partner-b'}})).status,200);
  let rows=f.app.store.db.prepare("SELECT actor,subject FROM identity_bindings WHERE provider='wechat' ORDER BY subject").all();
  assert.equal(rows.length,2,'同一 actor 可按 subject 保留两份绑定');
  assert.equal(rows[0].actor,rows[1].actor);
  assert.notEqual(rows[0].subject,rows[1].subject);
  const wxA=await f.req('/api/auth/wechat',{body:{code:'partner-a'}});
  const wxB=await f.req('/api/auth/wechat',{body:{code:'partner-b'}});
  assert.equal(wxA.body.data.subject,a.subject);
  assert.equal(wxB.body.data.subject,b.subject);
  // 甲换绑后，乙的绑定与微信登录仍有效
  assert.equal((await f.req('/api/auth/wechat/bind',{token:a.token,body:{code:'partner-a2'}})).status,200);
  rows=f.app.store.db.prepare("SELECT actor,subject FROM identity_bindings WHERE provider='wechat' ORDER BY subject").all();
  assert.equal(rows.length,2);
  assert.equal((await f.req('/api/auth/wechat',{body:{code:'partner-b'}})).body.data.subject,b.subject);
  const changed=await f.req('/api/auth/wechat',{body:{code:'partner-a2'}});
  assert.equal(changed.body.data.subject,a.subject);
  // 两笔预支付分别使用本人 openid，并记录本人账号绑定版本
  const order=(await f.req('/api/franchise/orders',{token:a.token,body:{ownerId:orgId},key:'wx-order-a-'+randomUUID()})).body.data;
  const prepayA=await f.req('/api/franchise/orders/'+order.id+'/pay',{token:a.token,body:{simulation:false},key:'wx-pay-a-'+randomUUID()});
  assert.equal(prepayA.status,200,JSON.stringify(prepayA.body));
  assert.equal(f.prepays.at(-1).payer.openid,'openid-partner-a2','甲付款使用其当前微信');
  const accountA=JSON.parse(f.app.store.db.prepare("SELECT data FROM accounts WHERE json_extract(data,'$.mobile')='13922228881'").get().data);
  assert.equal(f.app.store.db.prepare('SELECT binding_version FROM franchisePaymentOrders WHERE order_id=?').get(order.id).binding_version,accountA.bindingVersion);
  // 测试前提：把甲的在途支付置为已关闭，另建新单由乙付款
  f.app.store.db.prepare("UPDATE franchisePaymentOrders SET status='cancelled' WHERE order_id=?").run(order.id);
  f.app.store.db.prepare("UPDATE franchiseOrders SET status='cancelled',data=json_set(data,'$.status','cancelled') WHERE id=?").run(order.id);
  const order2=(await f.req('/api/franchise/orders',{token:b.token,body:{ownerId:orgId},key:'wx-order-b-'+randomUUID()})).body.data;
  const prepayB=await f.req('/api/franchise/orders/'+order2.id+'/pay',{token:b.token,body:{simulation:false},key:'wx-pay-b-'+randomUUID()});
  assert.equal(prepayB.status,200,JSON.stringify(prepayB.body));
  assert.equal(f.prepays.at(-1).payer.openid,'openid-partner-b','乙付款使用本人微信');
  const accountB=JSON.parse(f.app.store.db.prepare("SELECT data FROM accounts WHERE json_extract(data,'$.mobile')='13922228882'").get().data);
  assert.equal(f.app.store.db.prepare('SELECT binding_version FROM franchisePaymentOrders WHERE order_id=?').get(order2.id).binding_version,accountB.bindingVersion);
 }finally{await f.close();}
});

test('A02/A07 二审：已建档学员换号到他人号码被拒，原账号与报名保留',async()=>{
 const f=await setup();
 try{
  const a=await f.sms('13500005551'),b=await f.sms('13500005552');
  const at=new Date().toISOString();
  f.app.store.db.prepare('INSERT INTO enrollments(id,owner,outlet,status,month,version,current,amount_cents,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
   .run('enr-established',a.actor,'cs','pending',null,1,0,null,JSON.stringify({id:'enr-established',owner:a.actor,outlet:'cs',status:'pending',version:1}),at);
  const send=(await f.req('/api/identity/phone/send',{token:a.token,body:{mobile:'13500005552'}})).body.data;
  const changed=await f.req('/api/identity/phone/verify',{token:a.token,body:{challengeId:send.challengeId,code:send.devCode,mobile:'13500005552'}});
  assert.equal(changed.status,409);
  assert.equal(changed.body.error.code,'DUPLICATE');
  const profile=JSON.parse(f.app.store.db.prepare('SELECT data FROM personProfiles WHERE owner=?').get(a.actor).data);
  assert.equal(profile.verifiedMobile,'13500005551','原账号手机号不变');
  assert.equal(f.app.store.db.prepare('SELECT status FROM users WHERE actor=?').get(a.actor).status,'active','原账号未被停用');
  assert.equal(f.app.store.db.prepare('SELECT owner FROM enrollments WHERE id=?').get('enr-established').owner,a.actor,'报名仍归原账号');
  assert.equal((await f.req('/api/identity',{token:a.token})).status,200,'原会话仍有效');
 }finally{await f.close();}
});

test('旧资料仍为 login 的已验机个人即使零报名，换到已占号码仍保留原账号和会话',async()=>{
 const f=await setup();
 try{
  const old=await f.sms('13500005561');
  await f.sms('13500005562');
  f.app.store.db.prepare("UPDATE personProfiles SET data=json_set(data,'$.source','login') WHERE owner=?").run(old.actor);
  const original=(await f.req('/api/identity',{token:old.token})).body.data;
  const send=(await f.req('/api/identity/phone/send',{token:old.token,body:{mobile:'13500005562'}})).body.data;
  const verify=await f.req('/api/identity/phone/verify',{token:old.token,body:{mobile:'13500005562',challengeId:send.challengeId,code:send.devCode}});
  assert.equal(verify.status,409);
  assert.equal(verify.body.error.code,'DUPLICATE');
  const result=await f.req('/api/identity',{token:old.token});
  assert.equal(result.status,200);
  assert.equal(result.body.data.email,original.email);
  assert.equal(result.body.data.phoneMasked,original.phoneMasked);
  assert.equal(f.app.store.db.prepare('SELECT COUNT(*) n FROM enrollments WHERE owner=?').get(old.actor).n,0);
 }finally{await f.close();}
});
