'use strict';

const crypto=require('node:crypto');
const core=require('../shared/core.cjs');
const {paymentProviders}=require('./payment-providers.cjs');

const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const iso=()=>new Date().toISOString();
const uid=prefix=>prefix+'-'+crypto.randomUUID();
const MOBILE_PATTERN=/^1[3-9]\d{9}$/;
const LOCK_HOURS=24;
const PAY_WINDOW_MINUTES=30;
const shanghaiDate=at=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(at));
const terminalTrade={CLOSED:'cancelled',PAYERROR:'failed'};

function franchiseService(store,auth,env,external,fetcher){
 const db=store.db;
 const providers=paymentProviders(env,fetcher);
 const inflight=new Set();
 const supplied=env.IDENTITY_ENCRYPTION_KEY?Buffer.from(env.IDENTITY_ENCRYPTION_KEY,'base64'):null;
 const key=supplied||(env.NODE_ENV==='production'?null:crypto.createHash('sha256').update('jiuying-local-test-only-identity-key').digest());
 const phoneHash=number=>crypto.createHmac('sha256',key).update(JSON.stringify(['staff-mobile',number])).digest('hex');

 function row(table,id){
  const record=db.prepare('SELECT data FROM '+table+' WHERE id=?').get(id);
  core.check(record,'NOT_FOUND','业务记录不存在',404);
  return JSON.parse(record.data);
 }
 function save(table,record){
  db.prepare('INSERT INTO '+table+'(id,owner,outlet,status,month,version,current,amount_cents,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)'
   +' ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,outlet=excluded.outlet,status=excluded.status,amount_cents=excluded.amount_cents,data=excluded.data')
   .run(record.id,record.owner||null,record.outlet||null,record.status,record.month||null,record.version||null,record.current?1:0,
    record.amountCents==null?null:record.amountCents,JSON.stringify(record),record.createdAt||iso());
 }
 function audit(record,command,requestId,subject,details={}){
  save('audit',{id:uid('audit'),owner:record.owner||null,outlet:record.outlet||null,status:'completed',command,subject,
   requestId,recordId:record.id,...details,createdAt:iso()});
  store.sealAudit();
 }
 function notice(owner,title,body,recordId,extra={}){
  const id=uid('msg'),at=iso();
  const message={id,owner,status:'unread',read:false,target:'franchise',recordId,title,body,createdAt:at,...extra};
  db.prepare('INSERT INTO messages(id,owner,outlet,status,month,version,current,amount_cents,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
   .run(id,owner||null,null,'unread',null,null,0,null,JSON.stringify(message),at);
  return message;
 }

 function organization(owner){
  const record=db.prepare('SELECT data FROM organizations WHERE id=?').get(owner);
  return record?JSON.parse(record.data):null;
 }
 function accountsOf(owner){
  return db.prepare('SELECT data FROM accounts WHERE owner=? ORDER BY rowid').all(owner).map(r=>JSON.parse(r.data));
 }
 function openReconciliation(owner){
  return db.prepare("SELECT e.id FROM franchise_payment_exceptions e JOIN franchisePaymentOrders p ON p.payment_id=e.payment_id JOIN franchiseOrders o ON o.id=p.order_id WHERE o.owner=? AND e.status='open' LIMIT 1").get(owner)||null;
 }
 function revoked(owner){
  const org=organization(owner);
  return !!(org&&org.status==='revoked');
 }
 function entitlement(owner){
  const org=organization(owner);
  if(!org)return {present:false};
  if(org.status==='revoked')return {present:true,revoked:true,revokedAt:org.revokedAt||null,reason:org.revokeReason||null};
  const confirmed=db.prepare("SELECT COUNT(*) n FROM franchiseOrders WHERE owner=? AND status='confirmed'").get(owner).n;
  const legacyActive=accountsOf(owner).some(a=>a.status==='active'&&!a.imported);
  return {present:true,revoked:false,opened:confirmed>0||legacyActive,pendingImport:confirmed===0&&!legacyActive};
 }

 // 补03 兼任回避：以总管理员个人绑定手机号（或已验证手机号）识别其兼任负责人主体。
 function avoidedOwners(who){
  const found=new Set();
  const registered=who.principal&&db.prepare('SELECT phone_hash FROM staff_login_mobiles WHERE actor=?').get(who.principal);
  const profile=who.principal&&db.prepare("SELECT data FROM personProfiles WHERE owner=? AND json_extract(data,'$.verifiedMobile') IS NOT NULL").get(who.principal);
  const verified=profile&&JSON.parse(profile.data).verifiedMobile;
  const candidates=[registered?.phone_hash,verified?phoneHash(verified):null].filter(Boolean);
  if(!candidates.length)return found;
  for(const account of db.prepare('SELECT data FROM accounts').all().map(r=>JSON.parse(r.data))){
   const digest=phoneHash(account.mobile||'');
   if(candidates.includes(digest))found.add(account.owner);
  }
  return found;
 }
 function checkAvoidance(who,owner){
  if(avoidedOwners(who).has(owner))core.fail('AVOIDANCE_REQUIRED','总管理员兼任该主体负责人，须由另一位有权总管理员办理',403);
 }

 function accountView(a){return {id:a.id,ownerId:a.owner,organization:organization(a.owner)?.name||null,managerName:a.managerName,
  mobile:(a.mobile||"").replace(/^(\d{3})\d{4}(\d{4})$/, "$1****$2"),status:a.status,imported:a.imported===true,
  subject:a.subject||a.actor,outletScope:Array.isArray(a.outletScope)?a.outletScope:null};}
 function listAccounts(who){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可维护负责人账号授权',403);
  return {items:db.prepare('SELECT data FROM accounts ORDER BY rowid').all().map(r=>accountView(JSON.parse(r.data)))};
 }
 function setAccountOutlets(who,accountId,p){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可维护负责人账号授权',403);
  const row=db.prepare('SELECT data FROM accounts WHERE id=?').get(accountId);
  core.check(row,'NOT_FOUND','负责人账号不存在',404);
  const account=JSON.parse(row.data);
  core.check(Array.isArray(p.outlets)&&p.outlets.length<=200,'INPUT','网点授权列表无效');
  const orgOutlets=db.prepare('SELECT id FROM outlets WHERE owner=?').all(account.owner).map(r=>r.id);
  core.check(p.outlets.every(id=>orgOutlets.includes(id)),'INPUT','只能授权本主体名下网点');
  core.check(typeof p.reason==='string'&&p.reason.trim().length>=2&&p.reason.length<=500,'INPUT','请填写授权依据');
  return store.transaction(()=>{
   account.outletScope=[...new Set(p.outlets)];
   db.prepare('UPDATE accounts SET data=?,outlet_scope=? WHERE id=?').run(JSON.stringify(account),JSON.stringify(account.outletScope),accountId);
   audit(account,'franchise.account.outlets_changed',who.requestId,who.subject,{accountId,outlets:account.outletScope,reason:p.reason.trim()});
   return accountView(account);
  });
 }
 function currentPlan(){
  const record=db.prepare("SELECT data FROM franchisePlans WHERE status='published' ORDER BY version DESC LIMIT 1").get();
  return record?JSON.parse(record.data):null;
 }
 function planView(who){
  const plan=currentPlan();
  const result={plan:plan?{id:plan.id,amountCents:plan.amountCents,currency:plan.currency,version:plan.version,effectiveAt:plan.createdAt}:null};
  if(who.actor==='manager')result.versions=db.prepare("SELECT data FROM franchisePlans ORDER BY version DESC LIMIT 20").all().map(r=>{const p=JSON.parse(r.data);return {id:p.id,amountCents:p.amountCents,version:p.version,reason:p.reason,createdBy:p.createdBy,createdAt:p.createdAt};});
  return result;
 }
 function planSave(who,p){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可设置统一加盟费',403);
  core.check(/^\d+$/.test(String(p.amountCents))&&Number(p.amountCents)>0&&Number(p.amountCents)<=1e10,'INPUT','加盟费须为正整数分');
  core.check(typeof p.reason==='string'&&p.reason.trim().length>0&&p.reason.length<=500,'INPUT','请填写调价依据');
  return store.transaction(()=>{
   const previous=currentPlan();
   if(previous)core.check(previous.amountCents!==Number(p.amountCents),'UNCHANGED','加盟费金额未变化');
   const plan={id:uid('fplan'),amountCents:Number(p.amountCents),currency:'CNY',version:(previous?.version||0)+1,
    reason:p.reason.trim(),createdBy:who.subject||who.actor,createdAt:iso(),status:'published'};
   save('franchisePlans',plan);
   audit(plan,'franchise.plan.published',who.requestId,who.subject,{amountCents:plan.amountCents,previousAmountCents:previous?.amountCents||null});
   return planView(who);
  });
 }

 function validateImportRows(rows,seen,orgNames){
  return rows.map((raw,index)=>{
   const errors=[];let data=null;
   try{
    core.check(raw&&typeof raw==='object'&&!Array.isArray(raw),'INPUT','行须为对象');
    const organizationName=typeof raw.organization==='string'?raw.organization.trim():'';
    core.check(organizationName.length>=2&&organizationName.length<=120,'INPUT','加盟主体名称格式无效');
    const managerName=typeof raw.managerName==='string'?raw.managerName.trim():'';
    core.check(managerName.length>=1&&managerName.length<=80,'INPUT','负责人姓名格式无效');
    const mobile=typeof raw.mobile==='string'?raw.mobile.trim():'';
    core.check(MOBILE_PATTERN.test(mobile),'INPUT','手机号格式无效');
    core.check(!seen.has(mobile),'INPUT','手机号在本批内重复');
    seen.add(mobile);
    const existing=db.prepare("SELECT data FROM accounts WHERE json_extract(data,'$.mobile')=?").get(mobile);
    core.check(!existing,'DUPLICATE','该手机号已绑定负责人账号，请核对人员归属');
    const pendingApplication=db.prepare("SELECT 1 FROM onboarding_applications WHERE mobile=? AND status IN ('pending','approved')").get(mobile);
    core.check(!pendingApplication,'DUPLICATE','该手机号存在待处理加盟申请，请总部先核对归属');
    const known=orgNames?orgNames.get(organizationName):undefined;
    const existingOrg=db.prepare("SELECT data FROM organizations WHERE json_extract(data,'$.name')=?").get(organizationName);
    const ownerId=known??(existingOrg?JSON.parse(existingOrg.data).id:null);
    if(orgNames&&!orgNames.has(organizationName))orgNames.set(organizationName,ownerId);
    data={organization:organizationName,managerName,mobile,
     organizationId:ownerId,
     action:ownerId?'add_principal':known!==undefined?'add_principal':'create_organization'};
   }catch(error){errors.push(error.message);data={...raw};}
   return {row:index+1,data,errors};
  });
 }
 function importPreview(who,p){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可导入加盟主体与负责人',403);
  core.check(Array.isArray(p.rows)&&p.rows.length>=1&&p.rows.length<=200,'INPUT','单批须1—200行');
  core.check(typeof p.reason==='string'&&p.reason.trim().length>=2&&p.reason.length<=500,'INPUT','请填写导入依据');
  return store.transaction(()=>{
   const rows=validateImportRows(p.rows,new Set(),new Map());
   const batch={id:uid('fimport'),kind:'franchise',status:'preview',rows,reason:p.reason.trim(),
    validCount:rows.filter(r=>!r.errors.length).length,errorCount:rows.filter(r=>r.errors.length).length,
    createdBy:who.subject||who.actor,createdAt:iso(),createdIds:[]};
   save('franchiseImports',batch);
   audit(batch,'franchise.import.preview',who.requestId,who.subject,{validCount:batch.validCount,errorCount:batch.errorCount});
   return presentImport(batch);
  });
 }
 function presentImport(batch){
  return {id:batch.id,status:batch.status,reason:batch.reason,validCount:batch.validCount,errorCount:batch.errorCount,
   createdAt:batch.createdAt,createdIds:batch.createdIds||[],
   rows:batch.rows.map(r=>({row:r.row,errors:r.errors,organization:r.data?.organization||null,managerName:r.data?.managerName||null,
    mobile:r.data?.mobile||null,organizationId:r.data?.organizationId||null,action:r.data?.action||null,
    accountStatus:r.data?.accountStatus||null}))};
 }
 function importCommit(who,id){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可导入加盟主体与负责人',403);
  return store.transaction(()=>{
   const batch=row('franchiseImports',id);
   if(batch.status==='committed')return presentImport(batch);
   core.check(batch.status==='preview'&&!batch.errorCount,'INPUT','预览存在错误，请修正后重新预览');
   const orgNames=new Map();for(const prior of db.prepare('SELECT data FROM organizations').all().map(r=>JSON.parse(r.data)))orgNames.set(prior.name,prior.id);
   const rows=validateImportRows(batch.rows.map(r=>r.data),new Set(),orgNames);
   core.check(rows.every(r=>!r.errors.length),'CONFLICT','名册已变化，请重新预览核对重复手机号或主体状态',409);
   for(const item of rows){
    const d=item.data;
    let ownerId=orgNames.get(d.organization);
    if(!ownerId){
     ownerId='p-'+crypto.randomUUID();
     const org={id:ownerId,owner:ownerId,outlet:null,status:'active',createdAt:iso(),name:d.organization,imported:true};
     db.prepare('INSERT INTO organizations(id,owner,outlet,status,month,version,current,amount_cents,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(ownerId,ownerId,null,'active',null,null,0,null,JSON.stringify(org),iso());
     orgNames.set(d.organization,ownerId);
    }
    d.organizationId=ownerId;
    const opened=db.prepare("SELECT COUNT(*) n FROM accounts WHERE owner=? AND json_extract(data,'$.status')='active'").get(ownerId).n;
    const confirmed=db.prepare("SELECT COUNT(*) n FROM franchiseOrders WHERE owner=? AND status='confirmed'").get(ownerId).n;
    const accountStatus=opened>0||confirmed>0?'active':'pending';
    const accountId='acc-'+crypto.randomUUID();
    const account={id:accountId,owner:ownerId,outlet:null,status:accountStatus,managerName:d.managerName,subject:'pacc:'+accountId,
     mobile:d.mobile,actor:'partner:'+ownerId,imported:true,bindingVersion:1,sourceImportId:batch.id,createdAt:iso(),trail:[]};
    db.prepare('INSERT INTO accounts(id,owner,outlet,status,month,version,current,amount_cents,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
     .run(account.id,ownerId,null,accountStatus,null,null,0,null,JSON.stringify(account),iso());
    db.prepare('INSERT OR IGNORE INTO users(actor,role,status,binding_version) VALUES(?,?,?,?)').run(account.actor,'partner','active',1);
    item.data.accountStatus=accountStatus;
    batch.createdIds.push(account.id);
   }
   batch.status='committed';batch.committedAt=iso();batch.rows=rows;
   save('franchiseImports',batch);
   audit(batch,'franchise.import.commit',who.requestId,who.subject,{createdIds:batch.createdIds.length});
   return presentImport(batch);
  });
 }
 function imports(who){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可查看导入记录',403);
  return {items:db.prepare('SELECT data FROM franchiseImports ORDER BY rowid DESC LIMIT 50').all().map(r=>presentImport(JSON.parse(r.data)))};
 }

 function orderView(order,{who}={}){
  const org=organization(order.owner);
  return {id:order.id,ownerId:order.owner,organization:org?.name||null,status:order.status,
   amountCents:order.amountCents,currency:order.currency||'CNY',refundAmountCents:order.refundAmountCents||0,exceptionRefundAmountCents:order.exceptionRefundAmountCents||0,
   lockedUntil:order.lockedUntil,createdAt:order.createdAt,paidAt:order.paidAt||null,
   confirmedAt:order.confirmedAt||null,confirmedBy:order.confirmedBy||null,createdBy:order.createdBy||null,
   fundRequests:(order.fundRequests||[]).map(r=>({id:r.id,type:r.type,status:r.status,amountCents:r.amountCents||null,
    reason:r.reason,requestedBy:r.requestedBy,createdAt:r.createdAt,reviewNote:r.reviewNote||null,reviewedBy:r.reviewedBy||null,
    reviewedAt:r.reviewedAt||null,refundOrderId:r.refundOrderId||null,refundStatus:r.refundStatus||null,reference:r.reference||null,managerName:r.managerName||null,refundedOn:r.refundedOn||null})),
   trail:order.trail||[],paymentId:order.paymentId||null,
   paymentStatus:order.paymentId?forPayment(order.paymentId).status:null,
   reconciliationRequired:!!db.prepare("SELECT 1 FROM franchise_payment_exceptions WHERE order_id=? AND status='open'").get(order.id),
   ownerReconciliationRequired:!!openReconciliation(order.owner),
   ...(who?.actor==='manager'||order.owner===core.own(who?.actor)?{supersededBy:order.supersededBy||null}: {})};
 }

 function listOrders(who,query={}){
  if(who.actor==='manager'){
   const conditions=['1=1'],args=[];
   if(query.status&&query.status!=='all'){conditions.push("json_extract(data,'$.status')=?");args.push(query.status);}
   if(query.owner){conditions.push('owner=?');args.push(query.owner);}
   if(query.q){
    core.check(typeof query.q==='string'&&query.q.length<=80,'INPUT','搜索词过长');
    conditions.push("(json_extract(data,'$.id') LIKE ? OR owner IN (SELECT id FROM organizations WHERE json_extract(data,'$.name') LIKE ?))");
    const term='%'+query.q.replace(/[\\%_]/g,'\\$&')+'%';args.push(term,term);
   }
   const rows=db.prepare(`SELECT data FROM franchiseOrders WHERE ${conditions.join(' AND ')} ORDER BY rowid DESC LIMIT 200`).all(...args);
   return {items:rows.map(r=>orderView(JSON.parse(r.data),{who}))};
  }
  const owner=core.own(who.actor);
  if(owner){
   const rows=db.prepare('SELECT data FROM franchiseOrders WHERE owner=? ORDER BY rowid DESC').all(owner);
   return {items:rows.map(r=>orderView(JSON.parse(r.data),{who})),entitlement:entitlement(owner)};
  }
  // 学员/个人身份按已验证手机号回查本人相关主体的原付款单（含撤权后只读查看）。
  const profile=who.principal&&db.prepare("SELECT data FROM personProfiles WHERE owner=?").get(who.principal);
  const verified=profile&&JSON.parse(profile.data).verifiedMobile;
  core.check(verified,'FORBIDDEN','请先完成手机号验证后再查看加盟订单',403);
  const owners=db.prepare("SELECT owner FROM accounts WHERE json_extract(data,'$.mobile')=?").all(verified).map(r=>r.owner);
  const rows=owners.length?db.prepare(`SELECT data FROM franchiseOrders WHERE owner IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC`).all(JSON.stringify(owners)):[];
  return {items:rows.map(r=>orderView(JSON.parse(r.data),{who}))};
 }

 function orderDetail(who,orderId){
  const order=row('franchiseOrders',orderId);
  if(who.actor!=='manager'){
   const owner=core.own(who.actor);
   if(owner!==order.owner){
    const profile=who.principal&&db.prepare("SELECT data FROM personProfiles WHERE owner=?").get(who.principal);
    const verified=profile&&JSON.parse(profile.data).verifiedMobile;
    const linked=verified&&db.prepare("SELECT 1 FROM accounts WHERE owner=? AND json_extract(data,'$.mobile')=?").get(order.owner,verified);
    core.check(linked,'NOT_FOUND','加盟订单不存在或无权查看',404);
   }
  }
  return orderView(order,{who});
 }

 function authorizePrincipal(who,owner){
  core.check(core.own(who.actor)===owner,'FORBIDDEN','无权操作其他加盟主体的订单',403);
  const account=accountsOf(owner).find(a=>a.actor===who.actor&&(a.subject?who.subject===a.subject:who.subject===who.actor));
  core.check(account,'FORBIDDEN','当前账号未获该主体授权',403);
  return account;
 }

 function createOrder(who,p,key,requestId){
  const owner=core.own(who.actor);
  core.check(owner,'FORBIDDEN','仅加盟负责人可创建加盟费订单',403);
  const plan=currentPlan();
  core.check(plan,'CONFIG','尚未设置统一加盟费，请联系总部',409);
  const entitlementInfo=entitlement(owner);
  core.check(entitlementInfo.present,'NOT_FOUND','未找到当前账号的加盟主体',404);
  core.check(!entitlementInfo.revoked,'FRANCHISE_REVOKED','该主体加盟费已退款，加盟权限已收回',403);
  core.check(!entitlementInfo.opened,'CONFLICT','该主体已开通，无需重复付款',409);
  const account=authorizePrincipal(who,owner);
  core.check(!openReconciliation(owner),'PAYMENT_RECONCILIATION_REQUIRED','该主体有渠道交易待总部核对，核清前不能新建加盟费订单',409);
  core.check(typeof key==='string'&&key.length>=8&&key.length<=128,'IDEMPOTENCY_KEY','请提供8—128字符幂等键');
  const fingerprint=hash(JSON.stringify({action:'franchise.order.create',owner,payload:p}));
  return store.transaction(()=>{
   const prior=db.prepare('SELECT request_hash,result FROM idempotency WHERE subject=? AND key=?').get(who.subject,key);
   if(prior){
    core.check(prior.request_hash===fingerprint,'IDEMPOTENCY_CONFLICT','同一幂等键不能用于不同请求',409);
    return JSON.parse(prior.result);
   }
   const now=iso();
   const active=db.prepare("SELECT data FROM franchiseOrders WHERE owner=? AND status='paid_pending_confirm'").get(owner);
   core.check(!active,'CONFLICT','该主体已有一笔待总部确认的加盟订单，请从原订单查看进度',409);
   const locked=db.prepare("SELECT data FROM franchiseOrders WHERE owner=? AND status='pending_payment' AND json_extract(data,'$.lockedUntil')>?").get(owner,now);
   if(locked){
    const result={...orderView(JSON.parse(locked.data),{who}),existing:true};
    db.prepare('INSERT INTO idempotency VALUES(?,?,?,?,?)').run(who.subject,key,fingerprint,JSON.stringify(result),now);
    return result;
   }
   // 补02：旧单锁价过期但渠道结果未明时，不允许另建新单发起支付；须先查单/关闭。
   const inflight=db.prepare("SELECT payment_id FROM franchisePaymentOrders WHERE status IN ('creating','pending') AND order_id IN (SELECT id FROM franchiseOrders WHERE owner=?)").get(owner);
   core.check(!inflight,'PAYMENT_IN_PROGRESS','原订单支付结果尚未明确，请先查询并关闭原支付后再决定是否重新下单',409);
   for(const stale of db.prepare("SELECT data FROM franchiseOrders WHERE owner=? AND status='pending_payment' AND json_extract(data,'$.lockedUntil')<=?").all(owner,now)){
    const expired=JSON.parse(stale.data);
    save('franchiseOrders',{...expired,status:'cancelled',trail:[...(expired.trail||[]),{action:'lock.expired',at:now}]});
   }
   const order={id:uid('forder'),owner,outlet:null,status:'pending_payment',amountCents:plan.amountCents,currency:'CNY',
    planId:plan.id,planVersion:plan.version,lockedUntil:new Date(Date.parse(now)+LOCK_HOURS*3600*1000).toISOString(),
    createdBy:who.subject||who.actor,createdByOwner:owner,managerName:account.managerName||null,createdAt:now,trail:[],refundAmountCents:0};
   save('franchiseOrders',order);
   const message=notice(owner,'加盟费订单已创建','请核对主体与金额，并在有效期内完成微信支付',order.id);
   audit(order,'franchise.order.created',requestId||who.requestId,who.subject,{amountCents:order.amountCents,lockedUntil:order.lockedUntil,messageId:message.id});
   const result={...orderView(order,{who}),existing:false};
   db.prepare('INSERT INTO idempotency VALUES(?,?,?,?,?)').run(who.subject,key,fingerprint,JSON.stringify(result),now);
   return result;
  });
 }

 function payableOrder(who,orderId){
  const order=row('franchiseOrders',orderId);
  const owner=core.own(who.actor);
  core.check(owner===order.owner,'FORBIDDEN','无权支付其他加盟主体的订单',403);
  const account=authorizePrincipal(who,owner);
  core.check(account,'FORBIDDEN','当前账号未获该主体授权',403);
  core.check(!revoked(order.owner),'FRANCHISE_REVOKED','该主体加盟权限已收回',403);
  core.check(!openReconciliation(order.owner),'PAYMENT_RECONCILIATION_REQUIRED','该主体有渠道交易待总部核对，核清前不能继续支付',409);
  core.check(order.status==='pending_payment','CONFLICT','订单当前不可支付',409);
  core.check(order.lockedUntil>iso(),'PAY_EXPIRED','订单锁价有效期已过，请按当前加盟费重新下单',409);
  return {order,account};
 }

 function forPayment(id){
  const order=db.prepare('SELECT * FROM franchisePaymentOrders WHERE payment_id=?').get(id);
  core.check(order,'NOT_FOUND','无渠道支付订单',404);
  return order;
 }
 function orderProvider(order){
  const provider=providers[order.adapter_mode]?.[order.channel];
  core.check(provider,'PAY_CHANNEL','支付渠道不可用',403);
  provider.config?.();
  if(order.adapter_mode==='real'){
   const legacyWeChat=order.channel==='wechat'&&!order.gateway_environment;
   core.check(order.gateway_environment?order.gateway_environment===provider.gatewayEnvironment:env.NODE_ENV!=='production'||legacyWeChat,
    'PAYMENT_ENVIRONMENT_MISMATCH','原订单的支付环境无法确认，请联系总部核对',409);
  }
  return provider;
 }

 async function prepay(who,orderId,p,key,requestId,reauth){
  core.check(typeof key==='string'&&key.length>=8&&key.length<=128,'IDEMPOTENCY_KEY','请求须提供8—128字符幂等键');
  const channel=p.channel??'wechat';
  core.check(['wechat'].includes(channel)&&(p.simulation===undefined||typeof p.simulation==='boolean'),'INPUT','支付渠道或模式无效');
  const mode=p.simulation===true?'mock':'real';
  const provider=providers[mode][channel];
  if(mode==='mock')provider.config();
  const {order,account}=payableOrder(who,orderId);
  const openid=mode==='real'&&channel==='wechat'?external.openid(who):null;
  const payerHash=hash(openid||('account:'+who.subject));
  const expired=db.prepare("SELECT payment_id FROM franchisePaymentOrders WHERE order_id=? AND status IN ('creating','pending') AND expires_at<=?").get(orderId,iso());
  if(expired&&!db.prepare('SELECT 1 FROM franchisePaymentIdempotency WHERE subject=? AND request_key=?').get(who.subject,key)){
   await closePay(who,orderId,requestId,expired.payment_id);
   reauth?.();
  }
  let record;
  store.transaction(()=>{
   const fresh=payableOrder(who,orderId);
   core.check(fresh.account.bindingVersion===account.bindingVersion,'PAY_OWNERSHIP_CHANGED','付款人绑定已变化',409);
   const previous=db.prepare('SELECT * FROM franchisePaymentIdempotency WHERE subject=? AND request_key=?').get(who.subject,key);
   core.check(!previous||previous.order_id===order.id,'IDEMPOTENCY_CONFLICT','同一请求编号不能用于其他订单',409);
   record=previous
    ?db.prepare('SELECT * FROM franchisePaymentOrders WHERE payment_id=?').get(previous.payment_id)
    :db.prepare("SELECT * FROM franchisePaymentOrders WHERE order_id=? AND status IN ('creating','pending','success')").get(order.id);
   if(record){
    core.check(record.channel===channel&&record.adapter_mode===mode,previous?'IDEMPOTENCY_CONFLICT':'PAYMENT_IN_PROGRESS',
     previous?'同一请求编号不能切换支付渠道或模式':'该订单有在途支付，请先查询支付结果',409);
   }else{
    core.check(!db.prepare("SELECT 1 FROM franchisePaymentOrders WHERE order_id=? AND status IN ('creating','pending')").get(order.id),'CONFLICT','该订单已有待确认支付',409);
    const id=uid('fpay'),at=iso(),outTradeNo='FJY'+crypto.randomBytes(15).toString('hex');
    const expiresAt=order.lockedUntil<new Date(Date.now()+PAY_WINDOW_MINUTES*60*1000).toISOString()?order.lockedUntil:new Date(Date.now()+PAY_WINDOW_MINUTES*60*1000).toISOString();
    db.prepare('INSERT INTO franchisePaymentOrders(payment_id,order_id,out_trade_no,channel,adapter_mode,merchant_id,app_id,actor,binding_version,payer_hash,status,amount_cents,prepay_id,provider_transaction,last_error,created_at,expires_at,updated_at,query_attempts,next_query_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
     .run(id,order.id,outTradeNo,channel,mode,provider.merchantId||null,provider.appId||null,who.actor,account.bindingVersion,payerHash,'creating',order.amountCents,null,null,null,at,expiresAt,at,0,null);
    record=db.prepare('SELECT * FROM franchisePaymentOrders WHERE payment_id=?').get(id);
    const updated={...order,paymentId:id};
    updated.trail=[...(order.trail||[]),{actor:who.actor,subject:who.subject,action:'payment.created',at,expiresAt}];
    save('franchiseOrders',updated);
    audit(updated,'franchise.payment.'+mode+'.created',requestId||who.requestId,who.subject,{outTradeNo});
   }
   core.check(record.binding_version===account.bindingVersion&&record.payer_hash===payerHash,'PAY_OWNERSHIP_CHANGED','该次支付归其他付款人或绑定已变化，请查询原支付结果',409);
   db.prepare('INSERT OR IGNORE INTO franchisePaymentIdempotency VALUES(?,?,?,?)').run(who.subject,key,order.id,record.payment_id);
  });
  core.check(['creating','pending'].includes(record.status),'CONFLICT','该支付尝试已结束，请刷新订单',409);
  core.check(record.expires_at>iso(),'PAY_EXPIRED','支付窗口已到期，请查询支付结果后重试',409);
  if(record.prepay_id)return checkoutView(record,provider);
  core.check(!inflight.has(record.payment_id),'PAY_BUSY','支付请求正在处理中，请稍后查单',409);
  inflight.add(record.payment_id);
  try{
   const result=await provider.prepay({outTradeNo:record.out_trade_no,amount:record.amount_cents,openid,
    description:'九盈英才 加盟费',expiresAt:record.expires_at});
   db.prepare("UPDATE franchisePaymentOrders SET prepay_id=?,status=CASE WHEN status='creating' THEN 'pending' ELSE status END,last_error=NULL,updated_at=? WHERE payment_id=?")
    .run(result.prepayId,iso(),record.payment_id);
   reauth?.();
   payableOrder(who,orderId);
   const refreshed=forPayment(record.payment_id);
   core.check(refreshed.status==='pending'&&refreshed.expires_at>iso(),'PAY_EXPIRED','支付尝试已结束，请刷新原单',409);
   return checkoutView(refreshed,provider,result);
  }catch(error){
   db.prepare('UPDATE franchisePaymentOrders SET last_error=?,updated_at=? WHERE payment_id=?').run(error.providerCode||error.code||'INTERNAL',iso(),record.payment_id);
   throw error;
  }finally{
   inflight.delete(record.payment_id);
  }
 }
 function checkoutView(record,provider,response){
  const info={paymentId:record.payment_id,orderId:record.order_id,channel:record.channel,adapterMode:record.adapter_mode,expiresAt:record.expires_at};
  if(record.adapter_mode==='mock')return info;
  return {...info,requestPayment:response?.requestPayment||provider.clientParams(record.prepay_id)};
 }

 function applyTrade(data,requestId,origin,noticeEntry){
  return store.transaction(()=>{
   core.check(typeof data?.out_trade_no==='string','PAY_RESPONSE','支付响应缺少商户订单号',502);
   const record=db.prepare('SELECT * FROM franchisePaymentOrders WHERE out_trade_no=?').get(data.out_trade_no);
   core.check(record&&origin===record.adapter_mode+':'+record.channel,'NOT_FOUND','该渠道无对应支付订单',404);
   const order=row('franchiseOrders',record.order_id);
   orderProvider(record);
   const success=data.trade_state==='SUCCESS';
   const reference=record.adapter_mode==='real'?data.transaction_id:record.adapter_mode+':'+record.channel+':'+data.transaction_id;
   core.check(data.appid===undefined||data.appid===record.app_id,'PAY_MISMATCH','支付响应应用不匹配，须人工核实',409);
   core.check(!success||data.mchid===record.merchant_id&&data.appid===record.app_id&&data.amount?.currency===record.currency,
    'PAY_MISMATCH','支付渠道账户或币种与原单不符',409);
   core.check(!success||record.adapter_mode!=='real'||data.payer?.openid&&hash(data.payer.openid)===record.payer_hash,'PAY_MISMATCH','渠道付款人与该支付尝试不符',409);
   core.check(!success||data.amount?.total===record.amount_cents,'PAY_MISMATCH','支付金额与订单不一致，须人工核对',409);
   if(noticeEntry){
    const seen=db.prepare('SELECT payment_id,body_digest FROM franchise_notifications WHERE id=?').get(noticeEntry.id);
    if(seen){
     core.check(seen.payment_id===record.payment_id&&seen.body_digest===noticeEntry.digest,'PAY_NOTIFICATION_CONFLICT','重复通知内容发生变化',409);
     return {orderId:order.id,status:order.status,replayed:true};
    }
    db.prepare('INSERT INTO franchise_notifications VALUES(?,?,?,?,?)').run(noticeEntry.id,record.payment_id,null,noticeEntry.digest,iso());
   }
   const at=iso();
   if(success){
    if(record.provider_transaction){
     core.check(record.provider_transaction===reference,'PAY_MISMATCH','支付流水发生变化，须核查原交易',409);
     return {orderId:order.id,status:order.status,replayed:true};
    }
    core.check(typeof data.transaction_id==='string'&&data.transaction_id.length>=1&&data.transaction_id.length<=64,'PAY_RESPONSE','支付成功凭证字段不完整',502);
    // 已关闭/失败的原支付尝试收到迟到成功，或已有另一笔有效订单：登记异常，不自动入账。
    const late=!['creating','pending'].includes(record.status);
    const competing=db.prepare("SELECT id FROM franchiseOrders WHERE owner=? AND id<>? AND status IN ('paid_pending_confirm','confirmed')").get(order.owner,order.id);
    if(late||order.status!=='pending_payment'||competing){
     const reason=late?'late_success_after_close':competing?'competing_order_exists':'order_not_payable';
     db.prepare("UPDATE franchisePaymentOrders SET status='reconciliation',provider_transaction=?,updated_at=? WHERE payment_id=?").run(reference,at,record.payment_id);
     db.prepare("INSERT INTO franchise_payment_exceptions(id,payment_id,order_id,provider_transaction,reason,amount_cents,observed_by,request_id,status,created_at) VALUES(?,?,?,?,?,?,?,?, 'open',?)")
      .run(uid('fpex'),record.payment_id,order.id,reference,reason,record.amount_cents,record.actor,requestId||null,at);
     audit(order,'franchise.payment.reconciliation_required',requestId,record.channel+'-provider',{reason,paymentId:record.payment_id});
     notice(order.owner,'加盟费支付待总部核对','渠道记录与原订单状态不一致，总部将核对后退款或补记。',order.id);
     return {orderId:order.id,status:'reconciliation_required',reconciliationRequired:true};
    }
    if(record.status!=='success'){
     db.prepare("UPDATE franchisePaymentOrders SET status='success',provider_transaction=?,last_error=NULL,updated_at=? WHERE payment_id=?")
      .run(record.adapter_mode==='real'?data.transaction_id:record.adapter_mode+':'+record.channel+':'+data.transaction_id,at,record.payment_id);
    }
    {
     const updated={...order,paymentId:record.payment_id,status:'paid_pending_confirm',paidAt:at,externalReference:data.transaction_id,
      trail:[...(order.trail||[]),{actor:record.actor,subject:record.actor,action:'payment.success',at}]};
     const other=db.prepare("SELECT data FROM franchiseOrders WHERE owner=? AND id<>? AND status='pending_payment'").all(order.owner,order.id).map(r=>JSON.parse(r.data));
     updated.supersededIds=other.map(x=>x.id);
     save('franchiseOrders',updated);
     for(const stale of other){
      save('franchiseOrders',{...stale,status:'voided',voidedReason:'原主体加盟订单已付款，本单作废',voidedAt:at});
      audit(stale,'franchise.order.voided',requestId,record.actor,{reason:'late_success_superseded'});
     }
     notice(order.owner,'加盟费付款已核验','已付款，待总部确认到账。确认后工作台自动开放。',order.id);
     audit(updated,'franchise.payment.'+record.adapter_mode+'.verified',requestId,record.channel+'-provider');
    }
    return {orderId:order.id,status:'paid_pending_confirm'};
   }
   if(Object.hasOwn(terminalTrade,data.trade_state)){
    const status=terminalTrade[data.trade_state];
    core.check(record.status===status||['creating','pending'].includes(record.status),'PAY_MISMATCH','已结束订单不能改写结果',409);
    if(record.status!==status){
     db.prepare('UPDATE franchisePaymentOrders SET status=?,last_error=NULL,updated_at=? WHERE payment_id=?').run(status,at,record.payment_id);
     const expired=order.lockedUntil<=at&&order.status==='pending_payment'&&order.paymentId===record.payment_id;
     const updated={...order,...(expired?{status:'cancelled'}:{}),trail:[...(order.trail||[]),{actor:record.actor,subject:record.actor,action:'payment.'+status,at}]};
     save('franchiseOrders',updated);
     audit(updated,'franchise.payment.'+record.adapter_mode+'.'+status,requestId,record.channel+'-provider');
    }
    return {orderId:order.id,status:row('franchiseOrders',order.id).status,paymentStatus:status};
   }
   core.check(['NOTPAY','NOT_FOUND','USERPAYING','REFUND'].includes(data.trade_state),'PAY_RESPONSE','未知支付状态，未修改订单',502);
   return {orderId:order.id,status:order.status};
  });
 }

 async function queryPay(who,orderId,requestId,paymentId){
  const order=row('franchiseOrders',orderId);
  const owner=core.own(who.actor);
  core.check(owner===order.owner||who.actor==='manager','FORBIDDEN','无权查询该订单',403);
  core.check(order.paymentId,'NOT_FOUND','该订单暂无支付尝试',404);
  const record=forPayment(paymentId||order.paymentId),provider=orderProvider(record);
  core.check(record.order_id===orderId,'CONFLICT','支付尝试与订单不匹配',409);
  if(record.adapter_mode==='mock'){
   const state=record.provider_transaction?'SUCCESS':record.status==='cancelled'?'CLOSED':record.status==='failed'?'PAYERROR':'NOTPAY';
   return {...applyTrade(provider.trade(record,state),requestId,'mock:'+record.channel,null),providerTradeState:state};
  }
  const data=await provider.query(record.out_trade_no);
  core.check(data?.out_trade_no===record.out_trade_no,'PAY_MISMATCH','查单返回的交易与原支付尝试不符',409);
  return {...applyTrade(data,requestId,'real:'+record.channel,null),providerTradeState:data.trade_state};
 }

 async function closePay(who,orderId,requestId,paymentId){
  const order=row('franchiseOrders',orderId);
  core.check(core.own(who.actor)===order.owner||who.actor==='manager','FORBIDDEN','无权关闭该支付',403);
  if(who.actor==='manager')checkAvoidance(who,order.owner);
  core.check(order.paymentId,'NOT_FOUND','该订单暂无支付尝试',404);
  const record=forPayment(paymentId||order.paymentId);
  core.check(!inflight.has(record.payment_id),'PAY_BUSY','原支付请求仍在处理，请稍后查单',409);
  const current=await queryPay(who,orderId,requestId,record.payment_id);
  if(current.providerTradeState===undefined||['SUCCESS','CLOSED','PAYERROR'].includes(current.providerTradeState))return current;
  if(record.adapter_mode==='mock'){
   if(!['creating','pending'].includes(record.status))return current;
   core.check(record.expires_at<=iso(),'PAY_NOT_EXPIRED','请在支付窗口到期后再关闭',409);
   return applyTrade(providers.mock[record.channel].trade(record,'CLOSED'),requestId,'mock:'+record.channel,null);
  }
  core.check(record.expires_at<=iso(),'PAY_NOT_EXPIRED','请在支付窗口到期后再关闭',409);
  core.check(['NOTPAY','NOT_FOUND'].includes(current.providerTradeState),'PAY_CLOSE_UNSAFE','订单处理中或已结束，请查单核实',409);
  const provider=orderProvider(record);
  await provider.close(record.out_trade_no);
  const observed=await provider.query(record.out_trade_no);
  core.check(observed?.out_trade_no===record.out_trade_no,'PAY_MISMATCH','关单结果与原支付尝试不符',409);
  return applyTrade(observed,requestId,'real:'+record.channel,null);
 }

 function simulatePay(who,orderId,outcome,requestId,paymentId){
  const order=row('franchiseOrders',orderId);
  const owner=core.own(who.actor);
  core.check(owner===order.owner,'FORBIDDEN','仅本人可操作模拟付款',403);
  core.check(order.paymentId,'NOT_FOUND','该订单暂无支付尝试',404);
  core.check(paymentId===undefined||typeof paymentId==='string'&&paymentId.length<=128,'INPUT','支付尝试编号无效');
  const record=forPayment(paymentId||order.paymentId);
  core.check(record.order_id===order.id,'CONFLICT','支付尝试与原单不匹配',409);
  core.check(record.adapter_mode==='mock','MOCK_DISABLED','仅模拟订单允许此操作',403);
  const states={success:'SUCCESS',failed:'PAYERROR',cancelled:'CLOSED'};
  core.check(Object.hasOwn(states,outcome),'INPUT','模拟结果无效');
  const provider=orderProvider(record);
  const data=provider.trade(record,states[outcome]);
  return applyTrade(data,requestId,'mock:'+record.channel,{id:record.out_trade_no+'-'+outcome,digest:hash(JSON.stringify({...data,success_time:undefined}))});
 }

 function confirm(who,orderId,requestId){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可确认加盟到账',403);
  return store.transaction(()=>{
   const order=row('franchiseOrders',orderId);
   checkAvoidance(who,order.owner);
   core.check(order.status==='paid_pending_confirm','TRANSITION','订单当前不可确认到账',409);
   const at=iso();
   const updated={...order,status:'confirmed',confirmedAt:at,confirmedBy:who.subject||who.actor,
    trail:[...(order.trail||[]),{actor:who.actor,subject:who.subject,action:'confirmed',at}]};
   save('franchiseOrders',updated);
   for(const account of accountsOf(order.owner)){
    if(account.status==='pending'){
     db.prepare("UPDATE accounts SET status='active',data=json_set(data,'$.status','active') WHERE id=?").run(account.id);
    }
    notice(account.owner,'加盟到账已确认','主体已开通，请用原账号进入加盟商工作台。',order.id);
   }
   audit(updated,'franchise.order.confirmed',requestId,who.subject,{amountCents:order.amountCents});
   return orderView(updated,{who});
  });
 }

 function fundRequest(who,orderId,p,key,requestId){
  const order=row('franchiseOrders',orderId);
  const account=authorizePrincipal(who,order.owner);
  core.check(typeof key==='string'&&key.length>=8&&key.length<=128,'IDEMPOTENCY_KEY','请提供8—128字符幂等键');
  core.check(['reconcile','refund'].includes(p.type),'INPUT','申请类型无效');
  core.check(typeof p.reason==='string'&&p.reason.trim().length>=2&&p.reason.length<=800,'INPUT','请填写申请原因');
  const fingerprint=hash(JSON.stringify({action:'franchise.fund.request',orderId,type:p.type,amountCents:p.amountCents??null}));
  return store.transaction(()=>{
   const prior=db.prepare('SELECT request_hash,result FROM idempotency WHERE subject=? AND key=?').get(who.subject,key);
   if(prior){
    core.check(prior.request_hash===fingerprint,'IDEMPOTENCY_CONFLICT','同一幂等键不能用于不同请求',409);
    return JSON.parse(prior.result);
   }
   const fresh=row('franchiseOrders',orderId);
   core.check(fresh.status==='confirmed'||fresh.status==='paid_pending_confirm','CONFLICT','该订单当前不可发起款项申请',409);
   core.check(!(fresh.fundRequests||[]).some(r=>['pending','approved'].includes(r.status)),'DUPLICATE','该订单已有处理中的款项申请，请在原单查看进度',409);
   let amountCents=null;
   if(p.type==='refund'){
    amountCents=p.amountCents;
    core.check(Number.isInteger(amountCents)&&amountCents>0,'INPUT','退款金额须为正整数分');
    const paid=fresh.amountCents,refunded=fresh.refundAmountCents||0;
    core.check(amountCents<=paid-refunded,'CONFLICT','退款金额超过可退余额',409);
   }
   const at=iso();
   const request={id:uid('freq'),orderId,owner:fresh.owner,type:p.type,status:'pending',amountCents,reason:p.reason.trim(),
    requestedBy:who.subject||who.actor,requestedByActor:who.actor,managerName:account.managerName||null,createdAt:at};
   const updated={...fresh,fundRequests:[...(fresh.fundRequests||[]),request],
    trail:[...(fresh.trail||[]),{actor:who.actor,subject:who.subject,action:'fund.request.'+p.type,at}]};
   save('franchiseOrders',updated);
   save('franchiseFundRequests',{...request,outlet:null,month:null,version:null});
   notice(fresh.owner,p.type==='refund'?'退款申请已提交':'款项核对申请已提交','总部将在原订单上审核并登记处理意见。',orderId,{fundRequestId:request.id});
   audit(updated,'franchise.fund.requested',requestId,who.subject,{type:p.type,amountCents,requestId:request.id});
   const result=orderView(updated,{who});
   db.prepare('INSERT INTO idempotency VALUES(?,?,?,?,?)').run(who.subject,key,fingerprint,JSON.stringify(result),iso());
   return result;
  });
 }

 function fundReview(who,fundId,p){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可审核款项核对与退款申请',403);
  return store.transaction(()=>{
   const request=row('franchiseFundRequests',fundId);
   const order=row('franchiseOrders',request.orderId);
   checkAvoidance(who,order.owner);
   core.check(request.status==='pending','TRANSITION','该申请已处理',409);
   core.check(['approve','return'].includes(p.decision),'INPUT','审核动作无效');
   const note=p.decision==='return'?String(p.note||'').trim():p.note==null?'审核通过':String(p.note).trim();
   core.check(note.length>=1&&note.length<=800,'INPUT','请填写审核意见');
   const at=iso();
   request.status=p.decision==='approve'?'approved':'returned';
   request.reviewedBy=who.subject||who.actor;
   request.reviewedAt=at;
   request.reviewNote=note;
   const updated={...order,fundRequests:order.fundRequests.map(r=>r.id===request.id?request:r),
    trail:[...(order.trail||[]),{actor:who.actor,subject:who.subject,action:'fund.review.'+p.decision,at,note}]};
   save('franchiseOrders',updated);
   save('franchiseFundRequests',request);
   notice(order.owner,p.type==='refund'?(request.status==='approved'?'退款申请已通过，等待退款办理':'退款申请已退回'):(request.status==='approved'?'款项核对已通过':'款项核对申请已退回'),'请在原付款单查看处理意见。',order.id,{fundRequestId:request.id});
   audit(updated,'franchise.fund.reviewed',who.requestId,who.subject,{fundRequestId:request.id,decision:p.decision});
   return orderView(updated,{who});
  });
 }

 function refundQueryFor(who,refundId,requestId){
  const refund=forRefund(refundId),order=row('franchiseOrders',refund.order_id);
  if(who.actor==='manager'||who.actor==='finance'){
   checkAvoidance(who,order.owner);
   return refundQueryById(refundId,requestId);
  }
  // 付款人/同主体负责人：只读回查原付款单，不触发渠道查询或状态写入。
  const owner=core.own(who.actor);
  let linked=owner===order.owner;
  if(!linked){
   const profile=who.principal&&db.prepare('SELECT data FROM personProfiles WHERE owner=?').get(who.principal);
   const verified=profile&&JSON.parse(profile.data).verifiedMobile;
   linked=!!verified&&!!db.prepare("SELECT 1 FROM accounts WHERE owner=? AND json_extract(data,'$.mobile')=?").get(order.owner,verified);
  }
  core.check(linked,'NOT_FOUND','退款订单不存在或无权查看',404);
  return refundView(refund);
 }
 function forRefund(id){
  const refund=db.prepare('SELECT * FROM franchiseRefundOrders WHERE id=?').get(id);
  core.check(refund,'NOT_FOUND','退款订单不存在',404);
  return refund;
 }
 function refundView(refund){
  return {id:refund.id,paymentId:refund.payment_id,orderId:refund.order_id,requestId:refund.request_id,
   channel:refund.channel,adapterMode:refund.adapter_mode,amountCents:refund.amount_cents,status:refund.status,
   providerRefundId:refund.provider_refund_id||null,updatedAt:refund.updated_at,
   canRetrySubmission:refund.adapter_mode==='real'&&refund.status==='pending'&&!!refund.last_error,
   manualReview:refund.status==='pending'&&refund.query_attempts>=8};
 }

 async function refundExecute(who,fundRequestId,p,requestId){
  core.check(['manager','finance'].includes(who.actor),'FORBIDDEN','仅总部可办理渠道退款',403);
  const request=row('franchiseFundRequests',fundRequestId);
  const order=row('franchiseOrders',request.orderId);
  checkAvoidance(who,order.owner);
  core.check(request.type==='refund'&&request.status==='approved','CONFLICT','退款申请须经总管理员批准',409);
  const record=order.paymentId&&db.prepare("SELECT * FROM franchisePaymentOrders WHERE payment_id=? AND status='success'").get(order.paymentId);
  core.check(record,'CONFLICT','原支付未核验成功，不能办理渠道退款',409);
  core.check(order.status==='confirmed','CONFLICT','仅已确认到账的订单可办理退款',409);
  return startRefund(record,order,request.amountCents,{requestId:request.id},who,requestId);
 }

 async function startRefund(record,order,amount,link,who,requestId,verified){
  const provider=orderProvider(record);
  let refund=null,created=false;
  store.transaction(()=>{
   const existing=link.exceptionId
    ?db.prepare("SELECT * FROM franchiseRefundOrders WHERE exception_id=? AND status IN ('pending','success')").get(link.exceptionId)
    :db.prepare("SELECT * FROM franchiseRefundOrders WHERE request_id=? AND status IN ('pending','success')").get(link.requestId);
   if(existing){refund=existing;return;}
   const id=verified?.id||'FR'+crypto.randomBytes(15).toString('hex'),at=iso();
   db.prepare('INSERT INTO franchiseRefundOrders(id,payment_id,order_id,request_id,exception_id,channel,adapter_mode,currency,merchant_id,app_id,amount_cents,status,provider_refund_id,last_error,created_at,updated_at,query_attempts,next_query_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id,record.payment_id,record.order_id,link.requestId||null,link.exceptionId||null,record.channel,record.adapter_mode,record.currency||'CNY',record.merchant_id||null,record.app_id||null,amount,'pending',null,null,at,at,0,null);
   refund=forRefund(id);
   created=true;
   audit(order,'franchise.refund.created',requestId,who.subject,{refundId:id,amountCents:refund.amount_cents,adapterMode:record.adapter_mode});
  });
  if(verified)return applyRefund(refund.id,verified,requestId);
  if(record.adapter_mode==='mock'||refund.status==='success')return refundView(refund);
  // An uncertain network response must reuse the same merchant refund number.
  if(!created&&!refund.last_error)return refundView(refund);
  if(inflight.has(refund.id))return refundView(refund);
  inflight.add(refund.id);
  try{
   await provider.refund(record.out_trade_no,refund.id,refund.amount_cents,record.amount_cents);
   return await refundQueryById(refund.id,requestId);
  }catch(error){
   db.prepare("UPDATE franchiseRefundOrders SET last_error=?,updated_at=? WHERE id=? AND status='pending'").run(error.providerCode||error.code||'INTERNAL',iso(),refund.id);
   throw error;
  }finally{
   inflight.delete(refund.id);
  }
 }

 function revokeOrg(owner,{reason,requestId,actor,refundAmountCents}){
  const at=iso();
  const org=organization(owner);
  if(!org||org.status==='revoked')return;
  const updated={...org,status:'revoked',revokedAt:at,revokeReason:reason||null,revokedBy:actor||null,refundAmountCents:refundAmountCents??org.refundAmountCents??null};
  db.prepare('UPDATE organizations SET status=?,data=? WHERE id=?').run('revoked',JSON.stringify(updated),owner);
  for(const account of accountsOf(owner)){
   db.prepare("UPDATE accounts SET data=json_set(data,'$.status','active') WHERE id=?").run(account.id);
   auth.revoke(account.actor);
   notice(account.owner,'加盟权限已收回','加盟费退款已由渠道核实成功，该主体的工作台与办理权限已收回。原付款单仍可查看。',null);
  }
  for(const outlet of db.prepare('SELECT data FROM outlets WHERE owner=?').all(owner).map(r=>JSON.parse(r.data))){
   db.prepare("UPDATE outlets SET data=json_set(data,'$.enrollmentSuspendedReason',?) WHERE id=?").run('加盟费退款后暂停新报名',outlet.id);
  }
  audit({id:owner,owner},'franchise.org.revoked',requestId,actor,{reason,refundAmountCents});
 }

 function applyRefund(refundId,data,requestId,noticeEntry){
  return store.transaction(()=>{
   const refund=forRefund(refundId);
   const record=forPayment(refund.payment_id);
   const order=row('franchiseOrders',refund.order_id);
   core.check(data.id===refund.id&&data.tradeNo===record.out_trade_no&&data.amount===refund.amount_cents&&data.currency===refund.currency&&data.merchantId===refund.merchant_id&&data.appId===refund.app_id,
    'PAY_MISMATCH','退款订单、金额或商户不匹配，须人工核对',409);
   core.check(['success','pending','failed'].includes(data.state),'PAY_RESPONSE','退款状态未知',502);
   if(noticeEntry){
    const seen=db.prepare('SELECT refund_id,body_digest FROM franchise_notifications WHERE id=?').get(noticeEntry.id);
    if(seen){
     core.check(seen.refund_id===refund.id&&seen.body_digest===noticeEntry.digest,'PAY_NOTIFICATION_CONFLICT','重复通知内容发生变化',409);
     return refundView(refund);
    }
    db.prepare('INSERT INTO franchise_notifications VALUES(?,?,?,?,?)').run(noticeEntry.id,refund.payment_id,refund.id,noticeEntry.digest,iso());
   }
   if(refund.status!=='pending'){
    core.check(refund.status===data.state&&(!data.reference||data.reference===refund.provider_refund_id),'PAY_MISMATCH','已确认退款的结果或流水发生变化',409);
    return refundView(refund);
   }
   if(data.state==='pending')return refundView(refund);
   const at=iso();
   if(data.state==='success'){
    core.check(typeof data.reference==='string'&&data.reference.length>=1&&data.reference.length<=128,'PAY_RESPONSE','退款成功缺少渠道凭证',502);
    const reference=refund.channel+':'+refund.adapter_mode+':'+data.reference;
    core.check(!db.prepare("SELECT 1 FROM franchiseFundRequests WHERE json_extract(data,'$.reference')=?").get(reference),'PAY_MISMATCH','该退款流水已登记',409);
    core.check(!db.prepare("SELECT 1 FROM franchiseRefundOrders WHERE channel=? AND adapter_mode=? AND merchant_id IS ? AND provider_refund_id=? AND id<>?").get(refund.channel,refund.adapter_mode,refund.merchant_id,data.reference,refund.id),'PAY_MISMATCH','该渠道退款凭据已用于其他交易',409);
    if(refund.exception_id){
     const updated={...order,exceptionRefundAmountCents:(order.exceptionRefundAmountCents||0)+refund.amount_cents,
      trail:[...(order.trail||[]),{action:'payment.exception_refunded',actor:refund.channel+'-provider',at,refundId:refund.id,amountCents:refund.amount_cents}]};
     save('franchiseOrders',updated);
     audit(updated,'franchise.payment.exception_refunded',requestId,refund.channel+'-provider',{exceptionId:refund.exception_id,
      paymentId:record.payment_id,refundId:refund.id,providerRefundId:data.reference,amountCents:refund.amount_cents});
    }else{
     const request=row('franchiseFundRequests',refund.request_id);
     Object.assign(request,{status:'recorded',reference,customerReference:data.reference,refundedOn:shanghaiDate(at),
      recordedBy:refund.channel+'-provider',externalExecuted:refund.adapter_mode==='real',refundOrderId:refund.id,refundStatus:'success'});
     save('franchiseFundRequests',request);
     const updated={...order,refundAmountCents:(order.refundAmountCents||0)+refund.amount_cents,
      fundRequests:order.fundRequests.map(r=>r.id===request.id?request:r),
      trail:[...(order.trail||[]),{actor:refund.channel+'-provider',subject:refund.channel+'-provider',action:'refund.success',at,amountCents:refund.amount_cents}]};
     save('franchiseOrders',updated);
     notice(order.owner,'加盟费退款已核验','渠道退款成功，加盟权限已按规则收回。原付款单仍可查看。',order.id,{fundRequestId:request.id});
     revokeOrg(order.owner,{reason:'加盟费'+(refund.amount_cents<order.amountCents?'部分':'全额')+'退款成功',requestId,actor:refund.channel+'-provider',refundAmountCents:updated.refundAmountCents});
     audit(updated,'franchise.refund.'+data.state,requestId,refund.channel+'-provider',{amountCents:refund.amount_cents});
    }
   }
   db.prepare('UPDATE franchiseRefundOrders SET status=?,provider_refund_id=?,updated_at=? WHERE id=?')
    .run(data.state,data.reference||null,at,refund.id);
   return refundView(forRefund(refund.id));
  });
 }

 async function refundQueryById(refundId,requestId,noticeEntry){
  const refund=forRefund(refundId);
  const record=forPayment(refund.payment_id);
  const provider=orderProvider(record);
  if(refund.adapter_mode==='mock')return refundView(refund);
  const data=await provider.queryRefund(record.out_trade_no,refund.id);
  return applyRefund(refundId,data,requestId,noticeEntry);
 }

 function refundSimulate(who,refundId,outcome,requestId){
  core.check(['manager','finance'].includes(who.actor),'FORBIDDEN','仅总部可模拟退款',403);
  const refund=forRefund(refundId);
  checkAvoidance(who,row('franchiseOrders',refund.order_id).owner);
  core.check(refund.adapter_mode==='mock','MOCK_DISABLED','仅模拟退款允许此操作',403);
  core.check(['success','failed'].includes(outcome),'INPUT','模拟退款结果无效');
  const record=forPayment(refund.payment_id);
  const provider=orderProvider(record);
  const data=provider.refundResult({id:refund.id,amount_cents:refund.amount_cents,currency:'CNY'},record,outcome);
  return applyRefund(refund.id,{...data,id:refund.id,tradeNo:record.out_trade_no,merchantId:record.merchant_id,appId:record.app_id,amount:refund.amount_cents,currency:'CNY',state:outcome},requestId,{id:refund.id+'-'+outcome,digest:hash(JSON.stringify({...data,state:outcome}))});
 }

 function tryNotify(headers,raw,requestId,channel='wechat'){
  let parsed;
  try{parsed=providers.real[channel].notification(headers,raw);}catch{return false;}
  const out=parsed?.data?.out_trade_no;
  if(typeof out!=='string')return false;
  if(!db.prepare('SELECT 1 FROM franchisePaymentOrders WHERE out_trade_no=?').get(out))return false;
  const digest=hash(JSON.stringify(parsed));
  applyTrade(parsed.data,requestId,'real:'+channel,{id:parsed.id,digest});
  return true;
 }
 async function tryNotifyRefund(headers,raw,requestId,channel='wechat'){
  let parsed;
  try{parsed=providers.real[channel].refundNotification(headers,raw);}catch{return false;}
  const refund=db.prepare('SELECT * FROM franchiseRefundOrders WHERE id=?').get(parsed.refundId||'');
  if(!refund)return false;
  const order=forPayment(refund.payment_id);
  core.check(refund.adapter_mode==='real'&&refund.channel===channel&&order.out_trade_no===parsed.tradeNo
   &&refund.merchant_id===parsed.merchantId&&refund.app_id===parsed.appId,'PAY_MISMATCH','退款通知与原渠道订单不匹配',409);
  const notice={id:parsed.id,digest:hash(JSON.stringify(parsed))};
  const seen=db.prepare('SELECT refund_id,body_digest FROM franchise_notifications WHERE id=?').get(notice.id);
  if(seen){
   core.check(seen.refund_id===refund.id&&seen.body_digest===notice.digest,'PAY_NOTIFICATION_CONFLICT','重复通知内容发生变化',409);
   return true;
  }
  if(parsed.result)applyRefund(refund.id,parsed.result,requestId,notice);
  else await refundQueryById(refund.id,requestId,notice);
  return true;
 }
 function notifyPay(headers,raw,requestId,channel='wechat'){
  const provider=providers.real[channel];
  const parsed=provider.notification(headers,raw);
  const digest=hash(JSON.stringify(parsed));
  return applyTrade(parsed.data,requestId,'real:'+channel,{id:parsed.id,digest});
 }

 function exceptionRow(row){
  const order=JSON.parse(row.order_data),org=organization(order.owner);
  const refund=db.prepare('SELECT * FROM franchiseRefundOrders WHERE exception_id=? ORDER BY rowid DESC LIMIT 1').get(row.id);
  return {id:row.id,orderId:row.order_id,paymentId:row.payment_id,transactionId:row.provider_transaction,reason:row.reason,
   amountCents:row.amount_cents,status:row.status,createdAt:row.created_at,resolvedAt:row.resolved_at||null,
   resolvedBy:row.resolved_by||null,resolution:row.resolution||null,refund:refund?refundView(refund):null,
   resolutionEvidence:row.resolution_evidence?JSON.parse(row.resolution_evidence):null,outTradeNo:row.out_trade_no,
   channel:row.channel,adapterMode:row.adapter_mode,ownerId:order.owner,organization:org?.name||null,orderStatus:order.status};
 }
 function listExceptions(who,query={}){
  core.check(who.actor==='manager'||who.actor==='finance','FORBIDDEN','仅总部管理或财务可核对渠道异常',403);
  const status=query.status==='all'?'all':query.status||'open';
  core.check(['all','open','resolved'].includes(status),'INPUT','异常状态无效');
  const rows=db.prepare("SELECT e.*,p.out_trade_no,p.channel,p.adapter_mode,o.data order_data FROM franchise_payment_exceptions e JOIN franchisePaymentOrders p ON p.payment_id=e.payment_id JOIN franchiseOrders o ON o.id=e.order_id WHERE (?='all' OR e.status=?) ORDER BY e.created_at DESC LIMIT 200").all(status,status);
  return {items:rows.map(exceptionRow)};
 }
 function exceptionContext(who,id){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可办理渠道异常',403);
  const record=db.prepare('SELECT * FROM franchise_payment_exceptions WHERE id=?').get(id);
  core.check(record,'NOT_FOUND','渠道异常记录不存在',404);
  const order=row('franchiseOrders',record.order_id);
  checkAvoidance(who,order.owner);
  core.check(record.status==='open','TRANSITION','该异常已处理',409);
  const payment=forPayment(record.payment_id);
  core.check(payment.order_id===order.id&&payment.provider_transaction&&payment.provider_transaction===record.provider_transaction
   &&payment.amount_cents===record.amount_cents,'PAY_MISMATCH','原单、渠道交易或金额无法核清',409);
  return {record,order,payment};
 }
 function alreadyCredited(order,payment){
  const reference=payment.adapter_mode==='mock'?payment.provider_transaction.slice(('mock:'+payment.channel+':').length):payment.provider_transaction;
  return ['confirmed','paid_pending_confirm'].includes(order.status)&&order.paymentId===payment.payment_id&&
   order.amountCents===payment.amount_cents&&[payment.provider_transaction,reference].includes(order.externalReference);
 }
 async function exceptionRefund(who,id,p,requestId,reauth){
  const {record,order,payment}=exceptionContext(who,id);
  core.check(!alreadyCredited(order,payment),'CONFLICT','该笔款项已入原账，请按原订单办理退款',409);
  const oldRefund=db.prepare("SELECT id FROM franchiseRefundOrders WHERE payment_id=? AND exception_id IS NULL AND status IN ('pending','success')").get(payment.payment_id);
  core.check(!oldRefund,'CONFLICT','该渠道交易已有原单退款，请先核实原退款凭据',409);
  const legacy=JSON.parse(record.resolution_evidence||'{}').legacyResolution;
  core.check(payment.adapter_mode==='mock'||!legacy?.startsWith('refunded:')||p.refundId,'REFUND_REFERENCE_REQUIRED','历史记录标记已退，请先核验原商户退款单号',409);
  let verified;
  if(p.refundId){
   core.check(payment.adapter_mode==='real'&&typeof p.refundId==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(p.refundId),'INPUT','请提供原渠道商户退款单号');
   verified=await orderProvider(payment).queryRefund(payment.out_trade_no,p.refundId);
   reauth?.();
   exceptionContext(who,id);
   core.check(verified.id===p.refundId&&verified.tradeNo===payment.out_trade_no&&verified.state==='success'&&
    verified.amount===record.amount_cents&&verified.currency===payment.currency&&verified.merchantId===payment.merchant_id&&
    verified.appId===payment.app_id&&verified.reference,'REFUND_UNVERIFIED','原渠道未证明该笔全额退款成功',409);
   const claimed=db.prepare("SELECT id FROM franchiseRefundOrders WHERE adapter_mode=? AND channel=? AND merchant_id IS ? AND provider_refund_id=? AND id<>?").get(payment.adapter_mode,payment.channel,payment.merchant_id,verified.reference,verified.id);
   core.check(!claimed,'PAY_MISMATCH','渠道退款凭据已归属其他退款单',409);
   const other=db.prepare('SELECT exception_id FROM franchiseRefundOrders WHERE id=?').get(verified.id);
   core.check(!other||other.exception_id===id,'PAY_MISMATCH','该退款单已归属其他业务',409);
  }
  return startRefund(payment,order,record.amount_cents,{exceptionId:id},who,requestId,verified);
 }
 function resolveException(who,id,p,requestId){
  core.check(who.actor==='manager','FORBIDDEN','仅总管理员可核销渠道异常',403);
  core.check(['refunded','credited','dismissed'].includes(p.decision),'INPUT','处置方式无效');
  core.check(typeof p.note==='string'&&p.note.trim().length>=2&&p.note.length<=500,'INPUT','请填写核销依据');
  return store.transaction(()=>{
   const {record,order,payment}=exceptionContext(who,id);
   const refund=db.prepare("SELECT * FROM franchiseRefundOrders WHERE payment_id=? AND order_id=? AND amount_cents=? AND status IN ('pending','success') ORDER BY (status='success') DESC LIMIT 1").get(payment.payment_id,order.id,record.amount_cents);
   const evidence={paymentId:payment.payment_id,transactionId:record.provider_transaction,amountCents:record.amount_cents};
   if(p.decision==='refunded'){
    core.check(refund?.status==='success'&&refund.payment_id===payment.payment_id&&refund.order_id===order.id&&
     refund.provider_refund_id&&refund.amount_cents===record.amount_cents&&refund.currency===payment.currency&&
     refund.channel===payment.channel&&refund.adapter_mode===payment.adapter_mode&&refund.merchant_id===payment.merchant_id&&refund.app_id===payment.app_id,'REFUND_UNVERIFIED','缺少原交易的全额渠道退款成功凭据，请发起或查询原路退款',409);
    Object.assign(evidence,{refundId:refund.id,providerRefundId:refund.provider_refund_id});
   }else{
    core.check(!refund,'REFUND_IN_PROGRESS','该笔款项已发起退款，请先核对退款结果',409);
    if(p.decision==='dismissed')core.check(alreadyCredited(order,payment),'DISPOSITION_UNVERIFIED','未查到同一渠道交易已计入原有效订单的凭据，不能驳回',409);
   }
   const at=iso(),resolution=p.decision+':'+p.note.trim();
   let credited=false;
   if(p.decision==='credited'){
    const competing=db.prepare("SELECT id FROM franchiseOrders WHERE owner=? AND id<>? AND status IN ('paid_pending_confirm','confirmed')").get(order.owner,order.id);
    core.check(!competing,'CONFLICT','该主体已有另一笔有效加盟订单，不能补记原单，请选择退款或驳回归档',409);
    const unresolved=db.prepare("SELECT p.payment_id FROM franchisePaymentOrders p JOIN franchiseOrders o ON o.id=p.order_id WHERE o.owner=? AND p.payment_id<>? AND p.status IN ('creating','pending') LIMIT 1").get(order.owner,payment.payment_id);
    core.check(!unresolved,'PAYMENT_IN_PROGRESS','同主体另有在途支付，请先查询并关闭明确未付的支付尝试',409);
    core.check(!['paid_pending_confirm','confirmed'].includes(order.status)||alreadyCredited(order,payment),'CONFLICT','原单已记入其他渠道交易，请核实异常退款',409);
    if(!alreadyCredited(order,payment)){
     db.prepare("UPDATE franchisePaymentOrders SET status='success' WHERE payment_id=?").run(payment.payment_id);
     const pendingOthers=db.prepare("SELECT data FROM franchiseOrders WHERE owner=? AND id<>? AND status='pending_payment'").all(order.owner,order.id).map(r=>JSON.parse(r.data));
     const updated={...order,paymentId:payment.payment_id,status:'paid_pending_confirm',paidAt:at,externalReference:record.provider_transaction,supersededIds:pendingOthers.map(x=>x.id),
      trail:[...(order.trail||[]),{actor:who.actor,subject:who.subject,action:'payment.exception_credited',at}]};
     save('franchiseOrders',updated);
     for(const stale of pendingOthers){
      save('franchiseOrders',{...stale,status:'voided',voidedReason:'原订单已补记渠道成功交易，本单作废',voidedAt:at});
      audit(stale,'franchise.order.voided',requestId||who.requestId,who.subject,{reason:'exception_credited'});
     }
     audit(updated,'franchise.payment.exception_credited',requestId||who.requestId,who.subject,{exceptionId:id,providerTransaction:record.provider_transaction,amountCents:record.amount_cents,supersededIds:updated.supersededIds});
     credited=true;
    }
   }
   db.prepare('UPDATE franchise_payment_exceptions SET status=?,resolved_at=?,resolved_by=?,resolution=?,resolution_evidence=? WHERE id=?').run('resolved',at,who.subject||who.actor,resolution,JSON.stringify({...JSON.parse(record.resolution_evidence||'{}'),...evidence}),id);
   audit(order,'franchise.payment.exception_resolved',requestId||who.requestId,who.subject,{exceptionId:id,decision:p.decision,note:p.note.trim(),providerTransaction:record.provider_transaction,credited,resultStatus:credited?'paid_pending_confirm':order.status});
   notice(order.owner,'加盟费待核对交易已处理',credited?'总部已将渠道成功交易补记到原订单，待确认到账。':'总部已完成渠道交易核对：'+resolution,order.id);
   return exceptionRow(db.prepare("SELECT e.*,p.out_trade_no,p.channel,p.adapter_mode,o.data order_data FROM franchise_payment_exceptions e JOIN franchisePaymentOrders p ON p.payment_id=e.payment_id JOIN franchiseOrders o ON o.id=e.order_id WHERE e.id=?").get(id));
  });
 }
 return {planView,planSave,listAccounts,setAccountOutlets,importPreview,importCommit,imports,listOrders,orderDetail,createOrder,prepay,queryPay,closePay,listExceptions,resolveException,exceptionRefund,
  simulatePay,tryNotify,tryNotifyRefund,refundQueryFor,confirm,fundRequest,fundReview,refundExecute,refundSimulate,refundQueryById,notifyPay,entitlement,revoked,checkAvoidance,avoidedOwners};
}

module.exports={franchiseService};
