'use strict';
// 退回整改 B4 复验：受派个人运营在小程序月报原单完成审批；总管理员在小程序网点原单通过/退回。
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const {page,harness}=require('./miniprogram-v3.test.cjs');
async function activateStaff(api,storage,app,managerToken,actor,username){
 const issued=await fetch(require('../../miniprogram/config').apiBase+'/api/auth/activation',{method:'POST',headers:{Authorization:'Bearer '+managerToken,'Content-Type':'application/json'},body:JSON.stringify({actor,username})});
 const issuedText=await issued.text();
 assert.equal(issued.status,200,issuedText);
 const body=JSON.parse(issuedText).data;
 const activated=await fetch(require('../../miniprogram/config').apiBase+'/api/auth/activate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:body.token,password:'Mini-Approve-12345'})});
 const activatedText=await activated.text();
 assert.equal(activated.status,200,activatedText);
 return JSON.parse(activatedText).data;
}
test('B4 小程序月报原单：受派个人运营退回校验并审批通过',()=>harness(async({app,api,storage})=>{
 // 负责人提交待审月报
 const submitted=await api.command('report.submit',{outlet:'cs',month:'2026-10',revenue:'800.00',orders:8,traffic:80,enroll:0,note:'移动审批隔离月报'});
 const reportId=submitted.result.id;
 assert.equal(submitted.result.status,'pending');
 // 总管理员建立并激活个人运营，把月报待办派给本人
 await api.login('manager');
 const managerSession=api.session();
 await api.command('staff.create',{subject:'mini_report_ops',name:'移动月报运营',role:'ops',reason:'移动审批复验'});
 const opsSession=await activateStaff(api,storage,app,managerSession.token,'mini_report_ops','mini.report.ops');
 const task=app.store.db.prepare("SELECT id FROM businessTasks WHERE json_extract(data,'$.recordId')=? AND json_extract(data,'$.kind')='report_review' AND status='open'").get(reportId);
 assert.ok(task,'月报生成运营复核待办');
 await api.command('task.assign',{id:task.id,assigneeRole:'ops',assigneeUserId:'mini_report_ops',note:'派移动运营复核'});
 const assignedTask=JSON.parse(app.store.db.prepare('SELECT data FROM businessTasks WHERE id=?').get(task.id).data);
 assert.equal(assignedTask.assigneeUserId,'mini_report_ops');
 // 运营从月报原单进入：能看到审批区，退回必须写意见
 storage.set('jyyc.session',opsSession);
 const reportPage=page('report',{outlet:'cs',month:'2026-10',id:reportId});
 await reportPage.onShow();
 assert.equal(reportPage.data.reviewTargetId,reportId);
 assert.equal(reportPage.data.canReview,true);
 await reportPage.reviewReport({currentTarget:{dataset:{decision:'return'}}});
 assert.match(reportPage.data.reviewError,/退回请写明/);
 reportPage.setData({reviewNote:'经营数据核对无误，移动端通过'});
 await reportPage.reviewReport({currentTarget:{dataset:{decision:'approve'}}});
 assert.equal(reportPage.data.reviewError,'');
 const reportRow=JSON.parse(app.store.db.prepare('SELECT data FROM reports WHERE id=?').get(reportId).data);
 assert.equal(reportRow.status,'approved');
 assert.equal(reportRow.reviewNote,'经营数据核对无误，移动端通过');
 const closed=app.store.db.prepare('SELECT status FROM businessTasks WHERE id=?').get(task.id);
 assert.notEqual(closed.status,'open','月报审批后待办关闭');
}));
test('B4 小程序网点原单：总管理员退回需意见，随后通过并落地网点',()=>harness(async({app,api,storage})=>{
 const submitted=await api.command('request.submit',{type:'newOutlet',data:{name:'移动审批网点',address:'模拟市移动审批路1号'}});
 const requestId=submitted.result.id;
 await api.login('manager');
 const requestsPage=page('requests',{id:requestId,type:'newOutlet'});
 await requestsPage.onShow();
 const row=requestsPage.data.requestRows.find(x=>x.id===requestId);
 assert.ok(row,'网点原单在详情可见');
 assert.equal(row.canReview,true,'总管理员在原单看到审批区');
 await requestsPage.reviewRequest({currentTarget:{dataset:{id:requestId,decision:'return'}}});
 assert.match(requestsPage.data.reviewError,/退回请写明/);
 requestsPage.setData({reviewNote:'地址门牌需补充，先退回'});
 await requestsPage.reviewRequest({currentTarget:{dataset:{id:requestId,decision:'return'}}});
 assert.equal(requestsPage.data.reviewError,'');
 let reqRow=JSON.parse(app.store.db.prepare('SELECT data FROM requests WHERE id=?').get(requestId).data);
 assert.equal(reqRow.status,'returned');
 // 补件后总管理员从小程序原单通过
 await api.login('partnerA');
 await api.command('request.supplement',{id:requestId,note:'门牌已补充',data:{name:'移动审批网点',address:'模拟市移动审批路1号B座'}});
 await api.login('manager');
 const again=page('requests',{id:requestId,type:'newOutlet'});
 await again.onShow();
 again.setData({reviewNote:'补件完整，通过'});
 await again.reviewRequest({currentTarget:{dataset:{id:requestId,decision:'approve'}}});
 assert.equal(again.data.reviewError,'');
 reqRow=JSON.parse(app.store.db.prepare('SELECT data FROM requests WHERE id=?').get(requestId).data);
 assert.equal(reqRow.status,'approved');
 const outletId=reqRow.data.createdOutletId;
 assert.ok(outletId,'通过后落地新网点');
 const outlet=JSON.parse(app.store.db.prepare('SELECT data FROM outlets WHERE id=?').get(outletId).data);
 assert.ok(outlet.approvedAt,'获批日期写入原网点');
}));

test('B4/A01 学员正常登录后首页有学员服务区并可进入报名目录',()=>harness(async({api,storage})=>{
 const base=require('../../miniprogram/config').apiBase;
 const send=await (await fetch(base+'/api/auth/sms/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mobile:'13500001111'})})).json();
 const verified=await (await fetch(base+'/api/auth/sms/verify',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({challengeId:send.data.challengeId,code:send.data.devCode,mobile:'13500001111'})})).json();
 storage.set('jyyc.session',verified.data);
 const profile=await fetch(base+'/api/identity/profile',{method:'POST',headers:{Authorization:'Bearer '+verified.data.token,'Content-Type':'application/json'},body:JSON.stringify({email:'student.home@example.test'})});
 assert.equal(profile.status,200,await profile.text());
 const home=page('home');
 await home.onShow();
 assert.equal(home.data.studentView,true,'学员首页进入学员服务区');
 assert.equal(home.data.session.role,'person');
 assert.equal(home.data.activeRows.length,0,'不渲染加盟商工作台待办');
 const enroll=page('enroll');
 await enroll.onShow();
 assert.equal(enroll.data.error,'');
 const ids=enroll.data.outlets.map(o=>o.id);
 assert.ok(ids.includes('cs'),'已获批且可招生网点出现在报名目录');
 assert.ok(enroll.data.outlets.every(o=>!o.coords&&!o.phone),'报名目录不含私有坐标与联系方式');
}));

test('A10 二审：学员首页与集团页同源展示六项业务，撤回后同步减少',()=>harness(async({app,api,storage})=>{
 await api.login('manager');
 for(let slot=1;slot<=6;slot++)await api.command('content.service.save',{slot,title:'学员六项'+slot,summary:'摘要'+slot,body:'正文'+slot,published:true,reason:'学员六项发布'});
 const base=require('../../miniprogram/config').apiBase;
 const send=await (await fetch(base+'/api/auth/sms/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mobile:'13500014001'})})).json();
 const verified=await (await fetch(base+'/api/auth/sms/verify',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({challengeId:send.data.challengeId,code:send.data.devCode,mobile:'13500014001'})})).json();
 await fetch(base+'/api/identity/profile',{method:'POST',headers:{Authorization:'Bearer '+verified.data.token,'Content-Type':'application/json'},body:JSON.stringify({email:'six@example.test'})});
 storage.set('jyyc.session',verified.data);
 const wait=async home=>{for(let i=0;i<30&&home.data.publishedServices.length===0;i++)await new Promise(r=>setTimeout(r,10));};
 const home=page('home');
 await home.onShow();
 await wait(home);
 assert.deepEqual(home.data.publishedServices.map(x=>x.title),['学员六项1','学员六项2','学员六项3','学员六项4','学员六项5','学员六项6'],'学员首页按序显示六项业务');
 const discover=page('discover',{section:'services'});
 await discover.onShow();
 for(let i=0;i<30&&discover.data.serviceRows.filter(x=>x.available).length!==6;i++)await new Promise(r=>setTimeout(r,10));
 assert.deepEqual(discover.data.serviceRows.map(x=>x.title),['学员六项1','学员六项2','学员六项3','学员六项4','学员六项5','学员六项6'],'集团与服务页同源同序显示六项');
 // 撤回第 3 项后重新打开，首页仍保留学员报名入口
 await api.login('manager');
 const contentRow=JSON.parse(app.store.db.prepare("SELECT data FROM contents WHERE json_extract(data,'$.key')='service-3'").get().data);
 await api.command('content.publication',{key:'service-3',action:'withdraw',expectedVersion:contentRow.version,reason:'撤回第三项'});
 storage.set('jyyc.session',verified.data);
 const again=page('home');
 await again.onShow();
 await wait(again);
 assert.deepEqual(again.data.publishedServices.map(x=>x.title),['学员六项1','学员六项2','学员六项4','学员六项5','学员六项6'],'撤回后首页同步减少');
 assert.equal(again.data.studentView,true);
 const discoverAfter=page('discover',{section:'services'});
 await discoverAfter.onShow();
 for(let i=0;i<30&&discoverAfter.data.serviceRows.filter(x=>x.available).length!==5;i++)await new Promise(r=>setTimeout(r,10));
 assert.deepEqual(discoverAfter.data.serviceRows.filter(x=>x.available).map(x=>x.title),['学员六项1','学员六项2','学员六项4','学员六项5','学员六项6'],'撤回后集团与服务页同步减少');
}));

test('A03/B5 二审：登录页只提供旧加盟申请查询，不承诺新建截图申请',()=>{
 const root=path.resolve(__dirname,'../../miniprogram/pages');
 const login=fs.readFileSync(path.join(root,'login/index.wxml'),'utf8');
 const loginJs=fs.readFileSync(path.join(root,'login/index.js'),'utf8');
 const join=fs.readFileSync(path.join(root,'join/index.js'),'utf8');
 assert.match(login,/查询旧加盟申请/);
 assert.doesNotMatch(login,/>申请加盟</);
 assert.ok(loginJs.includes("go('join','recover=1')"));
 assert.ok(join.includes("this.forceRecovery=query?.recover==='1'"));
 assert.match(join,/showRecovery:true/);
});

test('A11 二审：学员补资料完成后回到原报名目标',()=>harness(async({api,storage,calls})=>{
 const base=require('../../miniprogram/config').apiBase;
 const send=await (await fetch(base+'/api/auth/sms/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mobile:'13500016001'})})).json();
 const verified=await (await fetch(base+'/api/auth/sms/verify',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({challengeId:send.data.challengeId,code:send.data.devCode,mobile:'13500016001'})})).json();
 storage.set('jyyc.session',verified.data);
 global.wx.reLaunch=options=>{calls.push({navigate:options.url});options.success?.();};
 const target='enrollments?id=enr-gate-test';
 const login=page('login',{next:encodeURIComponent(target)});
 await login.completeGate();
 assert.ok(calls.some(call=>call.navigate&&call.navigate.includes('pages/enrollments/index?id=enr-gate-test')),'补资料完成后回到原报名 '+JSON.stringify(calls));
}));
