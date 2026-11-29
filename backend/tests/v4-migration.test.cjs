const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');const os=require('node:os');
let createServer;try{({createServer}=require('../server/index.cjs'));}catch{}
const LEGACY=path.resolve(__dirname,'../../var/newflow-sample/legacy-trial.db');
test('R08: 隔离旧库样本（迁移033）升级到当前版本，重复迁移幂等，旧数据可读',async()=>{
 if(!fs.existsSync(LEGACY)){assert.ok(true,'旧库样本缺失时跳过（样本由主流程留存）');return;}
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'jiuying-migration-'));
 const target=path.join(dir,'migrated.db');
 fs.copyFileSync(LEGACY,target);
 const before=new (require('node:sqlite').DatabaseSync)(target);
 const beforeCounts={};for(const t of ['outlets','accounts','reports','bills','payments','receipts','messages','organizations','audit','training_records'])beforeCounts[t]=before.prepare('SELECT COUNT(*) n FROM '+t).get().n;
 const beforeVersion=before.prepare('SELECT max(version) v FROM schema_migrations').get().v;
 assert.equal(beforeVersion,33,'旧库样本须为迁移033终态');
 before.close();
 const app=createServer({dbPath:target,env:{NODE_ENV:'test',ADAPTER_MODE:'mock'},seed:false});
 const db=app.store.db;
 const migrationCount=fs.readdirSync(path.resolve(__dirname,'../database')).filter(n=>/^\d{3}_[a-z0-9_]+\.sql$/.test(n)).length;
 assert.equal(db.prepare('SELECT max(version) v FROM schema_migrations').get().v,migrationCount,'升级到当前迁移版本');
 app.store.close();
 // 重复迁移
 const app2=createServer({dbPath:target,env:{NODE_ENV:'test',ADAPTER_MODE:'mock'},seed:false});
 const db2=app2.store.db;
 for(const t of Object.keys(beforeCounts)){
  const n=db2.prepare('SELECT COUNT(*) n FROM '+t).get().n;
  assert.equal(n,beforeCounts[t],t+' 行数在迁移前后一致');
 }
 // 旧入口可读：经 HTTP 走旧工作台/账单/培训
 await new Promise(r=>app2.server.listen(0,'127.0.0.1',r));
 const url='http://127.0.0.1:'+app2.server.address().port;
 const req=async(route,opts={})=>{const r=await fetch(url+route,{method:opts.body?'POST':'GET',headers:{...(opts.token?{Authorization:'Bearer '+opts.token}:{}),...(opts.body?{'Content-Type':'application/json'}:{}),...(opts.key?{'Idempotency-Key':opts.key}:{})},body:opts.body?JSON.stringify(opts.body):undefined});const ct=r.headers.get('content-type')||'';return {status:r.status,body:ct.includes('json')?await r.json():await r.text()};};
 const a=(await req('/api/auth/dev',{body:{actor:'partnerA'}})).body.data.token;
 const m=(await req('/api/auth/dev',{body:{actor:'manager'}})).body.data.token;
 const state=(await req('/api/state',{token:a})).body.data;
 assert.ok(state.outlets.length>0,'旧网点工作台可达');
 assert.ok(state.reports.length>0,'旧月报可达');
 const bills=(await req('/api/collections/bills',{token:m})).body.data;
 assert.ok(bills.total>0,'旧账单可达');
 assert.ok(bills.items.every(b=>b.amount==null||Number.isFinite(Number(b.amount))),'金额可读，null 不补 0');
 const training=await req('/api/training/records',{token:m});
 assert.equal(training.status,200,'旧培训入口可达');
 const progress=await req('/api/agency/progress',{token:a});
 assert.equal(progress.status,200,'分级代理入口可达');
 // 历史网点不批量赋权：无审批证据的存量网点保留原 ID 等待补审。
 const approvedRows=db2.prepare("SELECT COUNT(*) n FROM outlets WHERE json_extract(data,'$.approvedAt') IS NOT NULL").get().n;
 assert.equal(approvedRows,1,'仅对存在已通过原申请的存量网点恢复获批日期（040 前向修复）');
 const restored=JSON.parse(db2.prepare("SELECT data FROM outlets WHERE id='out-0efa3d2e-042a-4295-aac0-b48dfdaf545b'").get().data);
 assert.ok(restored.approvedAt,'有新增网点原申请证据的网点恢复获批');
 // 原 ID 补审可走通：总部在原记录上补审后写入获批日期；重复补审被拒。
 const submit=(await req('/api/commands',{token:m,key:'mig-recheck-submit',body:{command:'request.submit',payload:{type:'outletRecheck',data:{outletId:'cs',name:'长沙示范网点A',note:'历史网点原记录补审'}}}})).body;
 assert.equal(submit.data?.result?.type,'outletRecheck',JSON.stringify(submit));
 const review=(await req('/api/commands',{token:m,key:'mig-recheck-review',body:{command:'review.request',payload:{id:submit.data.result.id,decision:'approve',note:'补审通过'}}})).body;
 assert.equal(review.data?.result?.status,'approved',JSON.stringify(review).slice(0,300));
 const csAfter=JSON.parse(db2.prepare("SELECT data FROM outlets WHERE id='cs'").get().data);
 assert.ok(csAfter.approvedAt,'补审通过后原记录写入获批日期');
 assert.equal(csAfter.id,'cs','补审保留原网点 ID');
 const again=await req('/api/commands',{token:m,key:'mig-recheck-again',body:{command:'request.submit',payload:{type:'outletRecheck',data:{outletId:'cs',name:'长沙示范网点A'}}}});
 assert.equal(again.status,409,'已获批网点不能重复补审');
 assert.equal(again.body.error.code,'CONFLICT');
 const pausedRows=db2.prepare("SELECT COUNT(*) n FROM outlets WHERE json_extract(data,'$.status')<>'open'").get().n;
 assert.ok(pausedRows>=1);
 const cs=JSON.parse(db2.prepare("SELECT data FROM outlets WHERE id='cs'").get().data);
 assert.equal(cs.approvedAt,csAfter.approvedAt,'补审后仅该网点获批');
 assert.equal(db2.prepare("SELECT COUNT(*) n FROM outlets WHERE json_extract(data,'$.approvedAt') IS NOT NULL").get().n,2,'补审后仅 cs 与有原申请证据的网点获批，其余仍待补审');
 assert.equal(db2.prepare("SELECT COUNT(*) n FROM franchiseOrders").get().n,0,'旧库无新流程订单污染');
 assert.equal(db2.prepare("SELECT COUNT(*) n FROM organizations WHERE json_extract(data,'$.status')='revoked'").get().n,0,'旧主体未被撤权');
 app2.server.closeAllConnections();
 await new Promise(r=>app2.server.close(r));
 app2.store.close();
 fs.rmSync(dir,{recursive:true,force:true});
});
