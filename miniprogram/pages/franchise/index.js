// R02/R03 加盟付款与总部审批：
// - 负责人端：查看本人主体订单、微信支付（mock/real）、查询支付结果、从原单发起款项核对或退款申请。
// - 总管理员端：全量订单确认到账、审批款项核对与退款（补03 兼任回避由服务端判定）。
const {define,api,fmt,go}=require('../../utils/page');

const orderStatuses={
  pending_payment:{label:'待付款',tone:'wait'},
  paid_pending_confirm:{label:'已付款，待总部确认',tone:'wait'},
  confirmed:{label:'已确认到账',tone:'ok'},
  cancelled:{label:'已取消',tone:'gray'},
  expired:{label:'已过期',tone:'gray'},
  voided:{label:'已作废',tone:'gray'}
};
const fundStatuses={
  pending:{label:'处理中',tone:'wait'},
  approved:{label:'已通过',tone:'ok'},
  returned:{label:'已退回',tone:'red'}
};
const fundTypes={reconcile:'款项核对',refund:'退款申请'};
const managerStatuses=[
  {id:'all',name:'全部'},
  {id:'pending_payment',name:'待付款'},
  {id:'paid_pending_confirm',name:'待确认'},
  {id:'confirmed',name:'已确认'}
];

function decorateOrder(order){
  const lockedExpired=order.lockedUntil&&Date.parse(order.lockedUntil)<=Date.now();
  const reconciliation=!!(order.reconciliationRequired||order.ownerReconciliationRequired);
  const expiredPending=order.status==='pending_payment'&&lockedExpired;
  return {...order,
    reconciliation,
    statusText:reconciliation&&order.status==='pending_payment'?'待总部核对':orderStatuses[order.status]?.label||fmt.label(order.status),
    statusTone:orderStatuses[order.status]?.tone||'gray',
    amountText:fmt.money(order.amountCents/100),
    refundText:order.refundAmountCents?fmt.money(order.refundAmountCents/100):'',
    lockedText:order.lockedUntil?(lockedExpired?'锁价已过期':'锁价截止 '+fmt.timeText(order.lockedUntil)):'',
    createdText:fmt.timeText(order.createdAt),
    paidText:order.paidAt?fmt.timeText(order.paidAt):'',
    confirmedText:order.confirmedAt?fmt.timeText(order.confirmedAt):'',
    canPay:order.status==='pending_payment'&&!lockedExpired&&!reconciliation,
    expiredPending,
    needsClose:!!(expiredPending&&order.paymentId&&['creating','pending'].includes(order.paymentStatus)&&!reconciliation),
    canFund:(order.status==='confirmed'||order.status==='paid_pending_confirm')&&!reconciliation,
    canConfirm:order.status==='paid_pending_confirm',
    fundRows:(order.fundRequests||[]).map(r=>({...r,
      typeText:fundTypes[r.type]||r.type,
      statusText:fundStatuses[r.status]?.label||fmt.label(r.status),
      statusTone:fundStatuses[r.status]?.tone||'gray',
      amountText:r.amountCents?fmt.money(r.amountCents/100):'',
      requestedText:fmt.timeText(r.createdAt),
      reviewedText:r.reviewedAt?fmt.timeText(r.reviewedAt):'',
      refundStatusText:r.refundStatus?fmt.label(r.refundStatus):''}))
  };
}

const franchise=define({
  data:{isManager:false,rows:[],focusId:'',entitlement:null,canCreate:false,listLoading:false,listError:'',
    statusFilter:'all',managerStatuses,mockPay:null,
    fundForm:null,reviewForm:null,refundAmountHint:''},
  load(q){
    this.setData({focusId:q.id||'',statusFilter:q.status&&managerStatuses.some(s=>s.id===q.status)?q.status:'all'});
  },
  async loaded(state){
    const isManager=state?.actor==='manager'||this.data.session?.role==='manager';
    this.setData({isManager});
    wx.setNavigationBarTitle?.({title:isManager?'总部审批 · 加盟款项':'加盟付款'});
    await this.reloadOrders();
  },
  async reloadOrders(){
    const serial=this._serial;
    this.setData({listLoading:true,listError:''});
    try{
      const result=await api.franchiseOrders(this.data.isManager&&this.data.statusFilter!=='all'?{status:this.data.statusFilter}:{});
      if(serial!==this._serial)return;
      const items=Array.isArray(result?.items)?result.items:[];
      let rows=items.map(order=>decorateOrder(order));
      const focusId=this.data.focusId;
      if(focusId&&!rows.some(row=>row.id===focusId)){
        const detail=await api.franchiseOrder(focusId).catch(()=>null);
        if(serial!==this._serial)return;
        if(detail)rows=[decorateOrder(detail),...rows];
      }
      const entitlement=this.data.isManager?null:result?.entitlement||null;
      const canCreate=!!(entitlement?.present&&!entitlement.opened&&!entitlement.revoked&&
        !rows.some(row=>row.canPay||row.needsClose||row.reconciliation||row.status==='paid_pending_confirm'));
      this.setData({rows,entitlement,canCreate,listLoading:false});
    }catch(e){
      if(serial===this._serial)this.setData({rows:[],listError:e.message,listLoading:false,entitlement:null,canCreate:false});
    }
  },
  filterStatus(e){
    const status=e.currentTarget.dataset.status;
    if(!this.data.isManager||status===this.data.statusFilter||this.data.listLoading)return;
    this.setData({statusFilter});
    return this.reloadOrders();
  },
  async createOrder(){
    if(this.data.busy||this.data.listLoading)return;
    await this.withBusy(async()=>{
      const result=await api.createFranchiseOrder();
      if(result?.existing)wx.showToast?.({title:'已有待付款订单，请从原单支付',icon:'none'});
      else wx.showToast?.({title:'订单已创建',icon:'success'});
      await this.reloadOrders();
    });
  },
  async payOrder(e){
    const id=e.currentTarget.dataset.id;
    const row=this.data.rows.find(item=>item.id===id);
    if(!row?.canPay||this.data.busy)return;
    await this.withBusy(async()=>{
      // 开发环境走 simulation（mock 渠道），正式会话请求微信 JSAPI 支付。
      const simulation=this.data.state?.adapterMode==='mock';
      let checkout;
      try{
        checkout=await api.payFranchiseOrder(id,simulation?{simulation:true}:{channel:'wechat'});
      }catch(error){
        await this.reloadOrders();
        throw error;
      }
      if(checkout.adapterMode==='mock'){
        this.setData({mockPay:{orderId:checkout.orderId||id,paymentId:checkout.paymentId,
          expiresText:checkout.expiresAt?fmt.timeText(checkout.expiresAt):''},error:''});
        return;
      }
      await this.requestRealPayment(checkout);
    });
  },
  async requestRealPayment(checkout){
    await new Promise(resolve=>{
      wx.requestPayment({...checkout.requestPayment,
        success:()=>resolve(true),
        fail:()=>{wx.showToast?.({title:'支付未完成，可稍后查询支付结果',icon:'none'});resolve(false);}});
    });
    await this.reloadOrders();
  },
  async simulatePay(e){
    const {mockPay}=this.data;
    const outcome=e.currentTarget.dataset.outcome;
    if(!mockPay||this.data.busy)return;
    await this.withBusy(async()=>{
      await api.simulateFranchisePay(mockPay.orderId,outcome,mockPay.paymentId);
      this.setData({mockPay:null});
      wx.showToast?.({title:outcome==='success'?'付款已核验，待总部确认':'支付未完成',icon:outcome==='success'?'success':'none'});
      await this.reloadOrders();
    });
  },
  async queryPay(e){
    const id=e.currentTarget.dataset.id||this.data.mockPay?.orderId;
    if(!id||this.data.busy)return;
    await this.withBusy(async()=>{
      const result=await api.queryFranchisePay(id);
      this.setData({mockPay:null});
      if(result?.status==='paid_pending_confirm')wx.showToast?.({title:'付款已核验，待总部确认',icon:'success'});
      else if(result?.status==='pending_payment')wx.showToast?.({title:'支付尚未完成，请稍后再查',icon:'none'});
      await this.reloadOrders();
    });
  },
  async closeExpiredPay(e){
    const row=this.data.rows.find(item=>item.id===e.currentTarget.dataset.id);
    if(!row?.needsClose||this.data.busy)return;
    await this.withBusy(async()=>{
      await api.closeFranchisePay(row.id);
      this.setData({mockPay:null});
      await this.reloadOrders();
    });
  },
  closeMockPay(){
    if(this.data.busy)return;
    this.setData({mockPay:null});
  },
  openFundForm(e){
    const {id,type}=e.currentTarget.dataset;
    const row=this.data.rows.find(item=>item.id===id);
    if(!row?.canFund||this.data.busy)return;
    const remaining=row.amountCents-(row.refundAmountCents||0);
    this.setData({fundForm:{orderId:id,type,reason:'',amount:type==='refund'?(remaining/100).toFixed(2):''},
      refundAmountHint:type==='refund'?'可退金额 '+fmt.money(remaining/100)+' 元':'',reviewForm:null,error:''});
  },
  closeFundForm(){
    if(this.data.busy)return;
    this.setData({fundForm:null,refundAmountHint:''});
  },
  fundInput(e){
    const field=e.currentTarget.dataset.field;
    this.setData({['fundForm.'+field]:e.detail.value,error:''});
  },
  async submitFundForm(){
    const {fundForm}=this.data;
    if(!fundForm||this.data.busy)return;
    const reason=fundForm.reason.trim();
    if(reason.length<2||reason.length>800)return this.setData({error:'请填写申请原因（2—800字）。'});
    const payload={type:fundForm.type,reason};
    if(fundForm.type==='refund'){
      const parsed=parseFloat(fundForm.amount);
      const cents=Math.round(parsed*100);
      if(!Number.isFinite(parsed)||cents<=0||Math.abs(parsed*100-cents)>0.01)return this.setData({error:'请填写有效的退款金额（元，最多两位小数）。'});
      payload.amountCents=cents;
    }
    await this.withBusy(async()=>{
      await api.franchiseFundRequest(fundForm.orderId,payload);
      this.setData({fundForm:null,refundAmountHint:''});
      wx.showToast?.({title:fundForm.type==='refund'?'退款申请已提交':'核对申请已提交',icon:'success'});
      await this.reloadOrders();
    });
  },
  openReviewForm(e){
    const {orderId,fundId,decision}=e.currentTarget.dataset;
    if(this.data.busy||!this.data.isManager)return;
    this.setData({reviewForm:{orderId,fundId,decision,note:''},fundForm:null,error:''});
  },
  closeReviewForm(){
    if(this.data.busy)return;
    this.setData({reviewForm:null});
  },
  reviewInput(e){
    this.setData({'reviewForm.note':e.detail.value,error:''});
  },
  async submitReviewForm(){
    const {reviewForm}=this.data;
    if(!reviewForm||this.data.busy)return;
    const note=reviewForm.note.trim();
    if(reviewForm.decision==='return'&&(!note||note.length>800))return this.setData({error:'退回时请填写审核意见（1—800字）。'});
    await this.withBusy(async()=>{
      await api.reviewFranchiseRequest(reviewForm.fundId,{decision:reviewForm.decision,note:reviewForm.note});
      this.setData({reviewForm:null});
      wx.showToast?.({title:reviewForm.decision==='approve'?'已通过':'已退回',icon:'success'});
      await this.reloadOrders();
    });
  },
  async adminConfirm(e){
    const id=e.currentTarget.dataset.id;
    if(!this.data.isManager||this.data.busy)return;
    await this.withBusy(async()=>{
      await api.confirmFranchiseOrder(id);
      wx.showToast?.({title:'已确认到账，主体已开通',icon:'success'});
      await this.reloadOrders();
    });
  },
  openHome(){
    if(this.data.busy)return;
    go('home');
  },
  async withBusy(action){
    if(this.data.busy)return;
    this.setData({busy:true,error:''});
    try{
      return await action();
    }catch(e){
      if(!this._unloaded)this.setData({error:e.message});
      return null;
    }finally{
      if(!this._unloaded)this.setData({busy:false});
    }
  }
});
Page(franchise);
