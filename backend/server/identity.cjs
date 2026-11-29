'use strict';

const crypto=require('node:crypto');
const core=require('../shared/core.cjs');
const {authProviders}=require('./auth-providers.cjs');

const EMAIL_PATTERN=/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
const MOBILE_PATTERN=/^1\d{10}$/;
const maskMobile=value=>value?value.replace(/^(\d{3})\d{4}(\d{4})$/,'$1****$2'):null;

function identityService(store,auth,env){
 const db=store.db;
 const supplied=env.IDENTITY_ENCRYPTION_KEY?Buffer.from(env.IDENTITY_ENCRYPTION_KEY,'base64'):null;
 const key=supplied||(env.NODE_ENV==='production'?null:crypto.createHash('sha256').update('jiuying-local-test-only-identity-key').digest());
 const providers=authProviders(env);
 const hmac=(...parts)=>crypto.createHmac('sha256',key).update(JSON.stringify(parts)).digest('hex');
 const phoneHash=number=>hmac('staff-mobile',number);
 const mockMode=env.NODE_ENV!=='production'&&(env.ADAPTER_MODE==='mock'||env.SMS_PROVIDER==='mock');

 // 个人资料按登录 subject 隔离：同主体多负责人各自一份，staff/学员使用本人主体。
 function profileKey(who){return who.role==='partner'&&who.subject?who.subject:who.principal;}
 function ownAccount(who){
  const owner=core.own(who.actor);
  if(!owner)return null;
  const rows=db.prepare('SELECT data FROM accounts WHERE owner=?').all(owner).map(r=>JSON.parse(r.data));
  if(!rows.length)return null;
  return rows.find(a=>(a.subject||a.actor)===who.subject)||rows.find(a=>a.actor===who.actor)||rows[0];
 }
 function profileRow(who){
  const key=profileKey(who);
  const existing=db.prepare('SELECT id,data FROM personProfiles WHERE owner=?').get(key);
  if(existing)return {...JSON.parse(existing.data),id:existing.id};
  const row={id:'profile-'+crypto.randomUUID(),owner:key,status:'active',nickname:null,avatarFileId:null,
   email:null,phoneVerified:false,verifiedMobile:null,source:'login',createdAt:who.now,updatedAt:who.now};
  db.prepare('INSERT INTO personProfiles(id,owner,status,data,created_at) VALUES(?,?,?,?,?)')
   .run(row.id,key,'active',JSON.stringify(row),who.now);
  store.sealAudit();
  return row;
 }

 function audit(who,command,details={}) {
  const id='audit-'+crypto.randomUUID();
  const record={id,actor:who.actor,subject:who.subject,command,status:'completed',requestId:who.requestId||null,
   createdAt:who.now,executedAt:who.now,...details};
  db.prepare('INSERT INTO audit(id,owner,status,data,created_at) VALUES(?,?,?,?,?)')
   .run(id,record.owner||null,record.status,JSON.stringify(record),who.now);
  store.sealAudit();
 }

 function complete(who){
  const row=profileRow(who);
  return {phoneVerified:row.phoneVerified===true,emailFilled:typeof row.email==='string'&&EMAIL_PATTERN.test(row.email),
   complete:row.phoneVerified===true&&typeof row.email==='string'&&EMAIL_PATTERN.test(row.email)};
 }

 function present(who){
  const row=profileRow(who),gate=complete(who),owner=core.own(who.actor);
  const a=ownAccount(who);
  const staff=who.actor!=='public'&&db.prepare('SELECT data FROM staffAccounts WHERE id=? AND status=?').get(who.principal,'active');
  return {...gate,nickname:row.nickname,avatarFileId:row.avatarFileId,email:row.email,
   emailMasked:row.email?row.email.replace(/^(.{2}).*(@.*)$/,'$1***$2'):null,
   phoneMasked:maskMobile(row.verifiedMobile||(a?.mobile))||null,phoneVerified:row.phoneVerified===true,
   principal:who.principal,actor:who.actor,
   partner:owner?{ownerId:owner,organization:a?organizationName(owner):null,accountStatus:a?.status||null,imported:a?.imported===true}:null,
   staff:staff?{id:staff.id?JSON.parse(staff.data).id:who.principal,role:JSON.parse(staff.data).role,name:JSON.parse(staff.data).name}:null};
 }

 function organizationName(owner){
  const row=db.prepare('SELECT data FROM organizations WHERE id=?').get(owner);
  return row?JSON.parse(row.data).name:null;
 }

 function updateProfile(who,p){
  const row=profileRow(who);
  const next={...row};
  if(p.nickname!==undefined){
   core.check(p.nickname===null||(typeof p.nickname==='string'&&p.nickname.trim().length>0&&p.nickname.length<=40),'INPUT','昵称须1—40个字符');
   next.nickname=p.nickname===null?null:p.nickname.trim();
  }
  if(p.avatarFileId!==undefined){
   core.check(p.avatarFileId===null||(typeof p.avatarFileId==='string'&&/^file-[0-9a-f-]{36}$/.test(p.avatarFileId)),'INPUT','头像编号无效');
   if(p.avatarFileId){
    const file=db.prepare('SELECT id,subject,owner FROM files WHERE id=?').get(p.avatarFileId);
    core.check(file&&file.subject===who.subject,'FORBIDDEN','请选择本人上传的头像图片',403);
   }
   next.avatarFileId=p.avatarFileId;
  }
  if(p.email!==undefined){
   core.check(typeof p.email==='string'&&p.email.length<=200&&EMAIL_PATTERN.test(p.email.trim()),'INPUT','请填写有效的邮箱地址');
   next.email=p.email.trim();
  }
  next.updatedAt=who.now;
  db.prepare('UPDATE personProfiles SET data=? WHERE id=?').run(JSON.stringify(next),row.id);
  audit(who,'identity.profile.updated',{fields:Object.keys(p).join(',')});
  return present(who);
 }

 function identities(who){
  const row=profileRow(who),verifiedHash=row.verifiedMobile?phoneHash(row.verifiedMobile):null;
  const partnerRows=db.prepare('SELECT data FROM accounts WHERE status IN (?,?) ORDER BY rowid').all('active','pending').map(r=>JSON.parse(r.data))
   .filter(a=>a.subject? a.subject===who.subject : a.actor===who.principal&&(who.subject===who.actor||who.subject===who.principal))
   .filter(a=>!verifiedHash||phoneHash(a.mobile||'')===verifiedHash||a.subject===who.subject);
  const staffRows=db.prepare('SELECT data FROM staffAccounts WHERE status=? ORDER BY rowid').all('active').map(r=>JSON.parse(r.data))
   .filter(s=>s.id===who.principal||s.subject===who.subject||(verifiedHash&&db.prepare('SELECT phone_hash FROM staff_login_mobiles WHERE actor=?').get(s.id)?.phone_hash===verifiedHash));
  return {
   partner:partnerRows.map(a=>({actor:a.actor,ownerId:a.owner,organization:organizationName(a.owner),managerName:a.managerName,
    accountStatus:a.status,imported:a.imported===true,current:(a.subject||a.actor)===who.subject})),
   staff:staffRows.map(s=>({actor:s.actor||s.id,staffId:s.id,role:s.role,name:s.name,current:(s.actor||s.id)===who.principal}))
  };
 }

 function switchIdentity(who,p){
  core.check(typeof p.actor==='string'&&p.actor.length<=120,'INPUT','目标身份无效');
  core.check(p.actor!==who.principal,'CONFLICT','已在当前身份',409);
  const list=identities(who),target=[...list.partner.map(x=>x.actor),...list.staff.map(x=>x.actor)].find(x=>x===p.actor);
  core.check(target,'FORBIDDEN','目标身份不属于本人，请先完成手机号验证',403);
  const session=auth.session(target);
  audit(who,'identity.switched',{targetActor:target});
  return {...session,profileGate:complete({...who,principal:target})};
 }

 async function sendPhoneCode(who,p,ip){
  core.check(typeof p.mobile==='string'&&MOBILE_PATTERN.test(p.mobile),'INPUT','请输入有效的11位手机号');
  core.check(key,'CONFIG','尚未配置服务端身份加密密钥',503);
  const throttleKey='identity-phone:'+crypto.createHash('sha256').update(ip||'local').digest('hex');
  auth.rate(throttleKey,20);auth.failure(throttleKey,20);
  const digest=phoneHash(p.mobile),at=Date.now();
  const last=db.prepare("SELECT created_at FROM sms_challenges WHERE phone_hash=? AND purpose='identity_phone' ORDER BY created_at DESC LIMIT 1").get(digest);
  core.check(!last||at-last.created_at>=60000,'RATE_LIMIT','请60秒后再获取验证码',429);
  const numberKey='identity-phone-number:'+digest;auth.rate(numberKey,5);auth.failure(numberKey,5);
  const id='sms-'+crypto.randomUUID(),code=String(crypto.randomInt(0,1000000)).padStart(6,'0');
  db.prepare('DELETE FROM sms_challenges WHERE expires_at<?').run(at-86400000);
  db.prepare("INSERT INTO sms_challenges(id,phone_hash,actor,binding_version,code_hash,status,created_at,expires_at,purpose) VALUES(?,?,?,?,?,?,?,?,?)")
   .run(id,digest,who.principal,null,crypto.createHmac('sha256',key).update(JSON.stringify(['identity-phone',id,code])).digest('hex'),'sending',at,at+300000,'identity_phone');
  let mode=providers.capabilities.mode==='mock'?'mock':'real';
  if(providers.capabilities.sms){
   try{const sent=await providers.sms(p.mobile,code);mode=sent.mode;}
   catch(error){db.prepare("UPDATE sms_challenges SET status='failed' WHERE id=?").run(id);throw error;}
  }
  db.prepare("UPDATE sms_challenges SET status='sent' WHERE id=?").run(id);
  return {challengeId:id,expiresIn:300,resendAfter:60,mode,...(mockMode?{devCode:code}:{})};
 }

 function verifyPhone(who,p){
  core.check(typeof p.challengeId==='string'&&p.challengeId.length<=100&&typeof p.code==='string'&&/^\d{6}$/.test(p.code)
   &&typeof p.mobile==='string'&&MOBILE_PATTERN.test(p.mobile),'INVALID_CODE','验证码无效或已过期',401);
  const row=db.prepare("SELECT * FROM sms_challenges WHERE id=? AND purpose='identity_phone'").get(p.challengeId);
  core.check(row&&row.status==='sent'&&!row.used_at&&row.attempts<5&&row.expires_at>Date.now()&&row.actor===who.principal,'INVALID_CODE','验证码无效或已过期',401);
  db.prepare('UPDATE sms_challenges SET attempts=attempts+1 WHERE id=?').run(row.id);
  const given=crypto.createHmac('sha256',key).update(JSON.stringify(['identity-phone',row.id,p.code])).digest('hex');
  core.check(crypto.timingSafeEqual(Buffer.from(row.code_hash),Buffer.from(given))&&phoneHash(p.mobile)===row.phone_hash,'INVALID_CODE','验证码无效或已过期',401);
  db.prepare('UPDATE sms_challenges SET used_at=? WHERE id=?').run(Date.now(),row.id);
  const owner=core.own(who.actor),changed={mobileChanged:false};
  const result=store.transaction(()=>{
   // 微信先登录后验机：若同一手机号已有短信个人账号，把本次微信绑定和资料归并到原账号。
   const mergeTarget=core.isPerson(who.actor)?db.prepare("SELECT p.owner,p.data FROM personProfiles p JOIN users u ON u.actor=p.owner WHERE u.role='person' AND u.status='active' AND p.owner<>? AND json_extract(p.data,'$.verifiedMobile')=?").get(who.principal,p.mobile):null;
   if(mergeTarget&&mergeTarget.owner!==who.principal){
    const current=profileRow(who);
    // 只有「微信先登录、尚未建档报名」的临时个人身份可归并；已建档学员换号不得停用原账号。
    const hasEnrollments=!!db.prepare('SELECT 1 FROM enrollments WHERE owner=? LIMIT 1').get(who.principal);
    core.check(current.source==='login'&&!current.phoneVerified&&!current.verifiedMobile&&!hasEnrollments,'DUPLICATE','该手机号已被其他个人账号使用，请联系总部核实',409);
    const target=JSON.parse(mergeTarget.data);
    target.nickname=target.nickname||current.nickname||null;
    target.avatarFileId=target.avatarFileId||current.avatarFileId||null;
    target.email=target.email||current.email||null;
    target.phoneVerified=true;target.verifiedMobile=p.mobile;target.updatedAt=who.now;
    db.prepare('UPDATE personProfiles SET data=? WHERE owner=?').run(JSON.stringify(target),mergeTarget.owner);
    db.prepare('DELETE FROM personProfiles WHERE owner=?').run(who.principal);
    const targetVersion=db.prepare('SELECT binding_version FROM users WHERE actor=?').get(mergeTarget.owner)?.binding_version||1;
    if(db.prepare("SELECT 1 FROM identity_bindings WHERE provider='wechat' AND actor=? AND COALESCE(subject,actor)=?").get(mergeTarget.owner,mergeTarget.owner))
     db.prepare('DELETE FROM identity_bindings WHERE actor=?').run(who.principal);
    else
     db.prepare('UPDATE identity_bindings SET actor=?,subject=?,binding_version=? WHERE actor=?').run(mergeTarget.owner,mergeTarget.owner,targetVersion,who.principal);
    auth.revoke(who.actor);
    db.prepare("UPDATE users SET status='disabled' WHERE actor=?").run(who.principal);
    audit(who,'identity.phone.merged',{targetActor:mergeTarget.owner});
    return {merged:true,targetActor:mergeTarget.owner};
   }
   const profile=profileRow(who);
   profile.phoneVerified=true;profile.verifiedMobile=p.mobile;profile.updatedAt=who.now;
   if(profile.source==='login')profile.source='person';
   if(owner){
    const a=ownAccount(who);
    if(a&&a.mobile!==p.mobile){
     core.check(!db.prepare('SELECT 1 FROM accounts WHERE owner<>? AND json_extract(data,\'$.mobile\')=?').get(owner,p.mobile),'DUPLICATE','该手机号已被其他负责人使用，请联系总部核实归属',409);
     core.check(!db.prepare("SELECT 1 FROM onboarding_applications WHERE mobile=? AND status='pending'").get(p.mobile),'DUPLICATE','该手机号存在待处理的加盟申请，请联系总部核实',409);
     a.ownerHistory||=[];a.ownerHistory.push({managerName:a.managerName,mobile:a.mobile,bindingVersion:a.bindingVersion,changedBy:who.subject,changedAt:who.now,requestId:who.requestId||null});
     a.mobile=p.mobile;a.bindingVersion=(a.bindingVersion||0)+1;
     db.prepare('UPDATE accounts SET data=? WHERE id=?').run(JSON.stringify(a),a.id);
     changed.mobileChanged=true;
    }
   }
   db.prepare('UPDATE personProfiles SET data=? WHERE id=?').run(JSON.stringify(profile),profile.id);
   audit(who,'identity.phone.verified',{mobileChanged:changed.mobileChanged});
   return profile;
  });
  if(result.merged){
   const targetWho={...who,principal:result.targetActor,actor:result.targetActor,subject:result.targetActor};
   const mergedSession=auth.session(result.targetActor);
   return {...complete(targetWho),mobileChanged:false,merged:true,token:mergedSession.token,expiresAt:mergedSession.expiresAt};
  }
  const session=changed.mobileChanged?auth.session(who.actor,false,who.subject||undefined):null;
  return {...complete(who),mobileChanged:changed.mobileChanged,...(session?{token:session.token,expiresAt:session.expiresAt}:{})};
 }

 function ensureDevProfile(actor){
  const who={principal:actor,actor,subject:actor,now:new Date().toISOString()};
  const row=profileRow(who);
  if(!row.email){row.email='dev+'+actor.replace(/[^a-z0-9-]/gi,'')+'@local.invalid';row.phoneVerified=true;row.source='dev';row.updatedAt=who.now;
   db.prepare('UPDATE personProfiles SET data=? WHERE id=?').run(JSON.stringify(row),row.id);}
  return row;
 }

 return {present,updateProfile,identities,switchIdentity,sendPhoneCode,verifyPhone,complete,ensureDevProfile,phoneHash,profileKey,ownAccount};
}

function markPhoneVerified(store,profileKey,mobile,now){
 const db=store.db;
 const row=db.prepare('SELECT id,data FROM personProfiles WHERE owner=?').get(profileKey);
 if(row){
  const data=JSON.parse(row.data);
  data.phoneVerified=true;data.verifiedMobile=mobile;data.updatedAt=now;
  db.prepare('UPDATE personProfiles SET data=? WHERE id=?').run(JSON.stringify(data),row.id);
  return;
 }
 const created={id:'profile-'+crypto.randomUUID(),owner:profileKey,status:'active',nickname:null,avatarFileId:null,
  email:null,phoneVerified:true,verifiedMobile:mobile,source:'sms-login',createdAt:now,updatedAt:now};
 db.prepare('INSERT INTO personProfiles(id,owner,status,data,created_at) VALUES(?,?,?,?,?)')
  .run(created.id,profileKey,'active',JSON.stringify(created),now);
}

module.exports={identityService,markPhoneVerified,EMAIL_PATTERN};
