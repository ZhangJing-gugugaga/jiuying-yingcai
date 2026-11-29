'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {openStore}=require('../server/storage.cjs');
const {franchiseService}=require('../server/franchise.cjs');

test('补02：31分钟换支付，24小时边界按原交易终态决定是否按现价重新建单',async t=>{
 const start=Date.parse('2026-11-28T00:00:00Z');
 t.mock.timers.enable({apis:['Date'],now:start});
 const store=openStore(':memory:');
 t.after(()=>store.close());
 const service=franchiseService(store,{}, {NODE_ENV:'test',ADAPTER_MODE:'mock'},{});
 const manager={actor:'manager',subject:'manager',principal:'manager'};
 const rows=['13900007091','13900007092'].map((mobile,i)=>({organization:'四审锁价主体',managerName:'负责人'+i,mobile}));
 service.planSave(manager,{amountCents:1280000,reason:'隔离初始价'});
 const batch=service.importPreview(manager,{rows,reason:'锁价验收'});
 const owner=service.importCommit(manager,batch.id).rows[0].organizationId;
 const [a,b]=store.db.prepare('SELECT data FROM accounts WHERE owner=? ORDER BY id').all(owner).map(r=>JSON.parse(r.data));
 const create=(person,key)=>service.createOrder(person,{ownerId:owner},key);
 const order=create(a,'original-order');
 const pay=(person,key)=>service.prepay(person,order.id,{simulation:true},key);
 const first=await pay(a,'first-attempt');
 service.planSave(manager,{amountCents:1580000,reason:'隔离调价'});
 t.mock.timers.setTime(start+31*60000);
 const second=await pay(b,'second-attempt');
 assert.notEqual(first.paymentId,second.paymentId);
 assert.deepEqual([second.orderId,create(b,'same-order').amountCents],[order.id,1280000]);
 assert.equal(service.orderDetail(b,order.id).lockedUntil,order.lockedUntil);
 t.mock.timers.setTime(start+86400000-1);
 assert.equal(create(a,'before-expiry').id,order.id);
 t.mock.timers.setTime(start+86400000);
 await assert.rejects(pay(a,'expired-pay'),{code:'PAY_EXPIRED'});
 assert.throws(()=>create(a,'await-close'),{code:'PAYMENT_IN_PROGRESS'});
 await service.closePay(b,order.id,'checked-and-closed');
 const replacement=create(b,'after-expiry');
 assert.notEqual(replacement.id,order.id);
 assert.equal(replacement.amountCents,1580000);
 await service.prepay(a,replacement.id,{simulation:true},'current-price-pay');
 service.simulatePay(a,replacement.id,'success','paid-once');
 await service.queryPay(b,replacement.id,'payer-refresh');
 const paid=store.db.prepare("SELECT amount_cents FROM franchisePaymentOrders WHERE status='success'").all();
 assert.deepEqual(paid.map(r=>r.amount_cents),[1580000]);
 console.log('LOCK_ACCEPTANCE',JSON.stringify({order:order.id,first:first.paymentId,second:second.paymentId,lockedCents:order.amountCents,replacement:replacement.id,paidCents:paid[0].amount_cents}));
});

test('已运行040的库按上海审批日修正，只用原审批证据，日期待核时保留资格',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  db.exec('CREATE TABLE requests(id TEXT,owner TEXT,status TEXT,data TEXT,outlet TEXT,created_at TEXT); CREATE TABLE outlets(id TEXT PRIMARY KEY,owner TEXT,data TEXT);');
  const cases=[
   ['before','2026-11-28T15:59:59Z','trail','2026-11-28'],
   ['midnight','2026-11-28T16:00:00Z','trail','2026-11-29'],
   ['after','2026-11-28T17:30:00Z','trail','2026-11-29'],
   ['legacy','2026-11-28T04:00:00Z','location','2026-11-28'],
   ['unknown',null,null,null]
  ];
  for(const [id,at,source] of cases){
   db.prepare('INSERT INTO outlets VALUES(?,?,?)').run(id,'org',JSON.stringify({id}));
   const application={type:'newOutlet',data:{createdOutletId:id}};
   if(source==='trail')application.trail=[{action:'review.request',after:{status:'approved'},executedAt:at}];
   if(source==='location')application.data.locationReviewedAt=at;
   db.prepare('INSERT INTO requests VALUES(?,?,?,?,NULL,?)').run('req-'+id,'org','approved',JSON.stringify(application),'2026-11-26T04:00:00Z');
  }
  const run=name=>db.exec(fs.readFileSync(path.resolve(__dirname,'../database',name),'utf8'));
  const read=id=>JSON.parse(db.prepare('SELECT data FROM outlets WHERE id=?').get(id).data);
  run('040_restore_outlet_approval.sql');
  assert.equal(read('after').approvedAt,'2026-11-28');
  assert.equal(read('legacy').approvedAt,'2026-11-26');
  run('041_outlet_approval_dates.sql');
  for(const [id,,,expected] of cases){
   assert.equal(read(id).approvedAt,expected);
   assert.equal(read(id).approvalRequestId,'req-'+id);
  }
  const queue=db.prepare("SELECT outlet_id FROM outlet_approval_date_review WHERE evidence_source='date_unverified'").all();
  assert.deepEqual(queue.map(r=>r.outlet_id),['unknown']);
 }finally{db.close();}
});

test('042 升级保留旧核销备注并重开无凭据结案，恢复仍在锁价期的最后一笔明确未付单',()=>{
 const db=new DatabaseSync(':memory:');
 try{
  const migrations=path.resolve(__dirname,'../database');
  const sql=name=>fs.readFileSync(path.join(migrations,name),'utf8');
  for(const name of fs.readdirSync(migrations).filter(name=>/^\d{3}_.*\.sql$/.test(name)&&Number(name.slice(0,3))<42).sort()){
   db.exec(sql(name));
  }
  const now=new Date().toISOString(),future=new Date(Date.now()+3600000).toISOString();
  function oldOrder(id,status,owner,paymentStatus){
   const data={id,status,owner,paymentId:'p-'+id,lockedUntil:future,amountCents:1280000};
   db.prepare('INSERT INTO franchiseOrders(id,owner,status,amount_cents,data,created_at) VALUES(?,?,?,?,?,?)')
    .run(id,owner,status,data.amountCents,JSON.stringify(data),now);
   db.prepare("INSERT INTO franchisePaymentOrders(payment_id,order_id,out_trade_no,channel,adapter_mode,actor,binding_version,payer_hash,status,amount_cents,created_at,expires_at,updated_at) VALUES(?,?,?,'wechat','mock','manager',1,'fixture',?,1280000,?,?,?)")
    .run(data.paymentId,id,'trade-'+id,paymentStatus,now,now,now);
  }
  // Existing source tables enforce actor references.
  db.prepare("INSERT OR IGNORE INTO users(actor,role,status) VALUES('manager','manager','active')").run();
  oldOrder('retry','cancelled','a','cancelled');
  oldOrder('old','cancelled','b','cancelled');
  oldOrder('new','pending_payment','b','pending');
  oldOrder('disputed','cancelled','c','success');
  db.prepare("INSERT INTO franchise_payment_exceptions(id,payment_id,order_id,provider_transaction,reason,amount_cents,observed_by,status,created_at,resolved_at,resolved_by,resolution) VALUES('e','p-disputed','disputed','txn','late',1280000,'provider','resolved',?,?, 'manager','refunded:历史备注')").run(now,now);
  db.exec(sql('042_franchise_reconciliation.sql'));
  const status=id=>db.prepare('SELECT status FROM franchiseOrders WHERE id=?').get(id).status;
  assert.equal(status('retry'),'pending_payment');
  assert.equal(status('old'),'cancelled');
  assert.equal(status('new'),'pending_payment');
  const exception=db.prepare('SELECT * FROM franchise_payment_exceptions WHERE id=?').get('e');
  assert.equal(exception.status,'open');
  assert.equal(JSON.parse(exception.resolution_evidence).legacyResolution,'refunded:历史备注');
  assert.equal(db.prepare("SELECT status FROM franchisePaymentOrders WHERE payment_id='p-disputed'").get().status,'reconciliation');
 }finally{db.close();}
});
