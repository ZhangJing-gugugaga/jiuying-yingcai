'use strict';
// 二审专项：037 已存在时，038 只清理无审批证据的同日获批，不误撤真实同日批准。
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{DatabaseSync}=require('node:sqlite');
const LEGACY=path.resolve(__dirname,'../../var/newflow-sample/legacy-trial.db');
test('038 在 037 升级库中保留真实同日获批，仅清理无审批依据的回填',async()=>{
 if(!fs.existsSync(LEGACY)){assert.ok(true,'旧库样本缺失时跳过');return;}
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'jiuying-037-probe-')),target=path.join(dir,'probe.db');
 fs.copyFileSync(LEGACY,target);
 const db=new DatabaseSync(target),migrationDir=path.resolve(__dirname,'../database');
 for(const name of fs.readdirSync(migrationDir).filter(n=>/^03[4-7]_.+\.sql$/.test(n)).sort()){
  db.exec(fs.readFileSync(path.join(migrationDir,name),'utf8'));
  db.prepare('INSERT INTO schema_migrations VALUES(?,?,?)').run(Number(name.slice(0,3)),name.slice(0,-4),'2026-11-28T00:00:00.000Z');
 }
 const at='2026-11-28T02:00:00.000Z';
 function outlet(id,approvedAt){
  const data={id,outlet:id,owner:'p1',name:'迁移探针-'+id,status:'open',createdAt:at,...(approvedAt?{approvedAt}:{})};
  db.prepare('INSERT INTO outlets(id,owner,outlet,status,month,version,current,amount_cents,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
   .run(id,'p1',id,'open',null,null,0,null,JSON.stringify(data),at);
 }
 outlet('probe-same','2026-11-28');
 outlet('probe-none','2026-11-28');
 outlet('probe-diff','2026-11-20');
 const request={id:'req-probe-same',outlet:null,owner:'p1',status:'approved',type:'newOutlet',createdAt:at,
  data:{name:'迁移探针-probe-same',address:'模拟市迁移路1号',createdOutletId:'probe-same'}};
 db.prepare('INSERT INTO requests(id,owner,outlet,status,month,version,current,amount_cents,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
  .run(request.id,'p1',null,'approved',null,null,0,null,JSON.stringify(request),at);
 db.close();
 const {createServer}=require('../server/index.cjs');
 const app=createServer({dbPath:target,env:{NODE_ENV:'test',ADAPTER_MODE:'mock'},seed:false});
 const read=id=>JSON.parse(app.store.db.prepare('SELECT data FROM outlets WHERE id=?').get(id).data);
 assert.equal(read('probe-same').approvedAt,'2026-11-28','有已通过新增网点原申请的同日获批保留');
 assert.equal(read('probe-none').approvedAt,undefined,'无审批依据的同日回填被清理');
 assert.equal(read('probe-diff').approvedAt,'2026-11-20','有历史审批但日期不同不受影响');
 assert.equal(app.store.db.prepare("SELECT status FROM requests WHERE id='req-probe-same'").get().status,'approved','原申请状态保留');
 assert.equal(read('probe-same').id,'probe-same','原网点 ID 保留');
 const version=app.store.db.prepare('SELECT max(version) v FROM schema_migrations').get().v;
 app.store.close();
 const again=createServer({dbPath:target,env:{NODE_ENV:'test',ADAPTER_MODE:'mock'},seed:false});
 assert.equal(again.store.db.prepare('SELECT max(version) v FROM schema_migrations').get().v,version,'再次打开不重复迁移');
 // 重新读取同一原 ID 的获批状态
 const row=JSON.parse(again.store.db.prepare('SELECT data FROM outlets WHERE id=?').get('probe-same').data);
 assert.equal(row.approvedAt,'2026-11-28','再次迁移后同日获批仍保留');
 const none=JSON.parse(again.store.db.prepare('SELECT data FROM outlets WHERE id=?').get('probe-none').data);
 assert.equal(none.approvedAt,undefined,'再次迁移后无依据回填仍为空');
 again.store.close();
 fs.rmSync(dir,{recursive:true,force:true});
});

test('040 前向修复已执行旧 038 的库：按原申请审批轨迹恢复获批日期',async()=>{
 if(!fs.existsSync(LEGACY)){assert.ok(true,'旧库样本缺失时跳过');return;}
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'jiuying-038-lost-')),target=path.join(dir,'lost.db');
 fs.copyFileSync(LEGACY,target);
 const db=new DatabaseSync(target),migrationDir=path.resolve(__dirname,'../database');
 for(const name of fs.readdirSync(migrationDir).filter(n=>/^03[4-8]_.+.sql$/.test(n)).sort()){
  db.exec(fs.readFileSync(path.join(migrationDir,name),'utf8'));
  db.prepare('INSERT INTO schema_migrations VALUES(?,?,?)').run(Number(name.slice(0,3)),name.slice(0,-4),'2026-11-28T00:00:00.000Z');
 }
 const at='2026-11-28T02:00:00.000Z';
 const lost={id:'probe-lost',outlet:'probe-lost',owner:'p1',name:'旧038丢失获批日期网点',status:'open',createdAt:at};
 db.prepare('INSERT INTO outlets(id,owner,outlet,status,month,version,current,amount_cents,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
  .run(lost.id,'p1',lost.id,'open',null,null,0,null,JSON.stringify(lost),at);
 const none={id:'probe-lost-none',outlet:'probe-lost-none',owner:'p1',name:'无审批依据网点',status:'open',createdAt:at};
 db.prepare('INSERT INTO outlets(id,owner,outlet,status,month,version,current,amount_cents,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
  .run(none.id,'p1',none.id,'open',null,null,0,null,JSON.stringify(none),at);
 const request={id:'req-probe-lost',outlet:null,owner:'p1',status:'approved',type:'newOutlet',createdAt:at,
  data:{name:'旧038丢失获批日期网点',address:'模拟市迁移路2号',createdOutletId:'probe-lost'},
  trail:[{actor:'manager',subject:'manager',action:'request.submit',executedAt:at},{actor:'manager',subject:'manager',action:'review.request',after:{status:'approved'},executedAt:'2026-11-28T05:30:00.000Z'}]};
 db.prepare('INSERT INTO requests(id,owner,outlet,status,month,version,current,amount_cents,data,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
  .run(request.id,'p1',null,'approved',null,null,0,null,JSON.stringify(request),at);
 db.close();
 const {createServer}=require('../server/index.cjs');
 const app=createServer({dbPath:target,env:{NODE_ENV:'test',ADAPTER_MODE:'mock'},seed:false});
 const restored=JSON.parse(app.store.db.prepare('SELECT data FROM outlets WHERE id=?').get('probe-lost').data);
 assert.equal(restored.approvedAt,'2026-11-28','按审批轨迹恢复真实获批日期');
 assert.equal(restored.id,'probe-lost','原网点 ID 保留');
 assert.equal(app.store.db.prepare('SELECT status FROM requests WHERE id=?').get('req-probe-lost').status,'approved');
 const still=JSON.parse(app.store.db.prepare('SELECT data FROM outlets WHERE id=?').get('probe-lost-none').data);
 assert.equal(still.approvedAt,undefined,'无审批依据不恢复');
 console.log('EVIDENCE_MIGRATION',JSON.stringify({outletId:'probe-lost',approvedAt:restored.approvedAt,requestId:'req-probe-lost',requestStatus:'approved',noEvidenceOutletId:'probe-lost-none'}));
 app.store.close();
 fs.rmSync(dir,{recursive:true,force:true});
});
