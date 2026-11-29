// R05 我的报名 / 学员申请：
// - 学员：查看本人报名，审批前撤回、按退回意见重提（保留版本）、对已通过申请发起取消。
// - 负责人/总管理员：处理授权网点的学员申请（退回须写明原因；取消申请同意或驳回）。
const {define,api,fmt,go}=require('../../utils/page');

const statusLabels={
  pending:'待审核',returned:'已退回',approved:'已通过',withdrawn:'已撤回',
  cancelled:'已取消',cancel_requested:'取消申请中',voided:'已作废'
};
const statusTones={
  pending:'wait',returned:'red',approved:'ok',withdrawn:'gray',
  cancelled:'gray',cancel_requested:'wait',voided:'gray'
};

async function selectSupplementFile(kind){
  const image=kind==='image';
  const selection=await new Promise((resolve,reject)=>{
    const callbacks={
      success:resolve,
      fail:err=>/cancel/i.test(err?.errMsg||'')?resolve(null):reject(new Error('未能选择文件，请重试。'))
    };
    if(image)wx.chooseMedia({count:1,mediaType:['image'],sourceType:['album','camera'],sizeType:['compressed'],...callbacks});
    else wx.chooseMessageFile({count:1,type:'file',extension:['pdf'],...callbacks});
  });
  const file=selection?.tempFiles?.[0];
  if(!file)return null;
  if(file.size>5*1024*1024)throw new Error('报名材料请使用5MB以内的文件。');
  if(!image){
    if(!file.path||!/\.pdf$/i.test(file.name||file.path))throw new Error('请选择 PDF 文件。');
    return {filePath:file.path,name:file.name||'材料.pdf',type:'application/pdf'};
  }
  if(!file.tempFilePath)throw new Error('未能读取所选图片，请重新选择。');
  const ext=/\.(jpe?g|png|webp)$/i.exec(file.tempFilePath)?.[1]?.toLowerCase()||'jpg';
  const type={jpeg:'image/jpeg',jpg:'image/jpeg',png:'image/png',webp:'image/webp'}[ext];
  return {filePath:file.tempFilePath,name:'材料.'+(ext==='jpeg'?'jpg':ext),type};
}

function decorateEnrollment(row){
  return {...row,
    statusText:statusLabels[row.status]||fmt.label(row.status),
    statusTone:statusTones[row.status]||'gray',
    createdText:fmt.timeText(row.createdAt),
    updatedText:fmt.timeText(row.updatedAt),
    canWithdraw:row.status==='pending',
    canResubmit:row.status==='returned',
    canCancel:row.status==='approved',
    canReview:row.status==='pending',
    canHandleCancel:row.status==='cancel_requested',
    historyRows:(row.history||[]).map(item=>({
      ...item,versionText:'第'+item.version+'版',
      statusText:statusLabels[item.status]||fmt.label(item.status),
      atText:fmt.timeText(item.at),
      materialsText:item.materialsCount?'材料 '+item.materialsCount+' 件':''
    }))
  };
}

const enrollments=define({
  data:{scope:'student',firstApprovedOutlet:null,rows:[],detail:null,listLoading:false,listError:'',
    reviewForm:null,resubmitForm:null,cancelForm:null,uploadingMaterial:false,
    materialPreview:''},
  load(q){
    this.setData({focusId:q.id||''});
  },
  onUnload(){
    this._unloaded=true;
  },
  async loaded(){
    const role=this.data.session?.role;
    const scope=role==='partner'?'partner':role==='manager'?'manager':'student';
    wx.setNavigationBarTitle?.({title:scope==='student'?'我的报名':'学员申请'});
    this.setData({scope});
    await this.reloadEnrollments();
  },
  async reloadEnrollments(){
    const serial=this._serial;
    this.setData({listLoading:true,listError:''});
    try{
      const result=await api.enrollmentList(this.data.scope==='partner'?{}:{});
      if(serial!==this._serial)return;
      const rows=(Array.isArray(result?.items)?result.items:[]).map(decorateEnrollment);
      const scope=result?.scope||this.data.scope;
      const focusId=this.data.focusId;
      let detail=null;
      if(focusId&&!rows.some(row=>row.id===focusId)){
        const source=await api.enrollmentDetail(focusId).catch(()=>null);
        if(serial!==this._serial)return;
        if(source){detail=decorateEnrollment(source);rows.unshift(detail);}
      }else if(focusId){
        detail=rows.find(row=>row.id===focusId)||detail;
      }
      const edit=this.data.resubmitForm;
      const keepEdit=edit&&detail?.id===edit.id&&detail.canResubmit&&detail.version===edit.version;
      this.setData({rows,scope,detail,listLoading:false,...(edit&&!keepEdit?{resubmitForm:null}:{}),
        firstApprovedOutlet:scope==='partner'?result?.firstApprovedOutlet||null:null});
      if(detail)wx.pageScrollTo?.({selector:'#enrollment-'+detail.id,duration:0});
    }catch(e){
      if(serial===this._serial)this.setData({rows:[],listError:e.message,listLoading:false,detail:null});
    }
  },
  openDetail(e){
    const id=e.currentTarget.dataset.id;
    if(this.data.busy)return;
    go('enrollments',api.query({id}));
  },
  backToList(){
    if(this.data.busy)return;
    this.query.id='';
    this.setData({detail:null,focusId:''});
    return this.reloadEnrollments();
  },
  async withdraw(e){
    const id=e.currentTarget.dataset.id;
    if(this.data.busy)return;
    this.setData({busy:true,error:''});
    try{
      await api.enrollmentAction(id,'withdraw',{});
      if(this._unloaded)return;
      wx.showToast?.({title:'已撤回，可重新选择课程报名',icon:'none'});
      await this.reloadEnrollments();
    }catch(err){
      if(!this._unloaded)this.setData({error:err.message});
    }finally{
      if(!this._unloaded)this.setData({busy:false});
    }
  },
  openCancelForm(e){
    if(this.data.busy)return;
    this.setData({cancelForm:{id:e.currentTarget.dataset.id,reason:''},reviewForm:null,resubmitForm:null,error:''});
  },
  closeCancelForm(){
    if(this.data.busy)return;
    this.setData({cancelForm:null});
  },
  cancelInput(e){
    this.setData({'cancelForm.reason':e.detail.value,error:''});
  },
  async submitCancel(){
    const {cancelForm}=this.data;
    if(!cancelForm||this.data.busy)return;
    const reason=cancelForm.reason.trim();
    if(reason.length>300)return this.setData({error:'取消原因最多300字。'});
    await this.withBusy(async()=>{
      await api.enrollmentAction(cancelForm.id,'cancel',reason?{reason}:{});
      this.setData({cancelForm:null});
      wx.showToast?.({title:'取消申请已提交，待负责人处理',icon:'none'});
      await this.reloadEnrollments();
    });
  },
  openResubmitForm(e){
    const id=e.currentTarget.dataset.id;
    const row=this.data.rows.find(item=>item.id===id)||this.data.detail;
    if(!row?.canResubmit||this.data.busy||this.data.uploadingMaterial)return;
    // 退回期间课程可能新增必传项：以当前课程清单为准，原提交快照只用于回显旧文件。
    const current=row.currentMaterials||row.materialsSnapshot||{};
    const required=current.required||[];
    const existing=row.materials||[];
    const labels=[...required,...(current.optional||[])];
    const groups=labels.map(label=>({requirement:label,label,required:required.includes(label),
      files:existing.filter(item=>item.requirement===label).map(item=>({id:item.id,name:item.name}))}));
    const legacy=existing.filter(item=>!labels.includes(item.requirement));
    for(const requirement of new Set(legacy.map(item=>item.requirement||null))){
      groups.push({requirement,label:requirement?requirement+'（原清单）':'其他材料',required:false,
        files:legacy.filter(item=>(item.requirement||null)===requirement).map(item=>({id:item.id,name:item.name}))});
    }
    if(!groups.length)groups.push({requirement:null,label:'其他材料',required:false,files:[]});
    const materialsNotice=row.materialsNotice||(row.materialsChanged?'课程材料清单已更新，请按最新必传项补齐后提交':'');
    this.setData({resubmitForm:{id,version:row.version,name:row.name||'',note:'',materialGroups:groups,materialsNotice},
      reviewForm:null,cancelForm:null,error:''});
  },
  chooseResubmitMaterial(e){
    return this.addSupplement(e,'image');
  },
  closeResubmitForm(){
    if(this.data.busy||this.data.uploadingMaterial)return;
    this.setData({resubmitForm:null});
  },
  resubmitInput(e){
    this.setData({'resubmitForm.note':e.detail.value,error:''});
  },
  resubmitNameInput(e){
    this.setData({'resubmitForm.name':e.detail.value,error:''});
  },
  chooseResubmitFile(e){
    return this.addSupplement(e,'pdf');
  },
  async addSupplement(event,kind){
    const form=this.data.resubmitForm;
    if(!form||this.data.busy||this.data.uploadingMaterial)return;
    const selected=event?.currentTarget?.dataset?.requirement;
    const requirement=selected||null;
    const group=form.materialGroups.find(item=>item.requirement===requirement)||
      (selected===undefined&&form.materialGroups.length===1?form.materialGroups[0]:null);
    if(!group)return this.setData({error:'请先选择需要补交的材料项。'});
    const token=api.session()?.token;
    const current=()=>!this._unloaded&&api.session()?.token===token&&this.data.resubmitForm?.id===form.id;
    this.setData({uploadingMaterial:true,error:''});
    try{
      const selectedFile=await selectSupplementFile(kind);
      if(!selectedFile||!current())return;
      const file=await api.uploadEnrollmentMaterial(selectedFile);
      if(!current())return;
      const groups=this.data.resubmitForm.materialGroups.map(item=>item.requirement===group.requirement?
        {...item,files:[...item.files,{id:file.id,name:file.name||selectedFile.name}]}:item);
      this.setData({'resubmitForm.materialGroups':groups});
    }catch(e){
      if(current())this.setData({error:e.message});
    }finally{
      if(!this._unloaded)this.setData({uploadingMaterial:false});
    }
  },
  removeResubmitMaterial(e){
    if(this.data.busy||this.data.uploadingMaterial)return;
    const id=e.currentTarget.dataset.id;
    const form=this.data.resubmitForm;
    if(form)this.setData({
      'resubmitForm.materialGroups':(form.materialGroups||[]).map(group=>({...group,files:group.files.filter(item=>item.id!==id)})),
    });
  },
  async submitResubmit(){
    const {resubmitForm}=this.data;
    if(!resubmitForm||this.data.busy||this.data.uploadingMaterial)return;
    const missing=(resubmitForm.materialGroups||[]).filter(group=>group.required&&!group.files.length).map(group=>group.requirement);
    if(missing.length)return this.setData({error:'该课程要求必传材料：'+missing.join('、')});
    if(!resubmitForm.name.trim()||resubmitForm.name.trim().length>40)return this.setData({error:'请填写学员姓名（1—40字）'});
    await this.withBusy(async()=>{
      const materials=(resubmitForm.materialGroups||[]).filter(group=>group.files.length).map(group=>({requirement:group.requirement,fileIds:group.files.map(item=>item.id)}));
      const result=await api.enrollmentAction(resubmitForm.id,'resubmit',{
        expectedVersion:resubmitForm.version,
        name:resubmitForm.name.trim(),
        note:resubmitForm.note.trim()||undefined,
        materials
      },true);
      if(this._unloaded)return;
      this.setData({resubmitForm:null});
      wx.showToast?.({title:'已按退回意见重新提交',icon:'success'});
      if(result?.materialsNotice)wx.showToast?.({title:result.materialsNotice,icon:'none'});
      await this.reloadEnrollments();
    });
  },
  openReviewForm(e){
    const {id,action}=e.currentTarget.dataset;
    if(this.data.busy)return;
    this.setData({reviewForm:{id,action,note:''},resubmitForm:null,cancelForm:null,error:''});
  },
  closeReviewForm(){
    if(this.data.busy)return;
    this.setData({reviewForm:null});
  },
  reviewInput(e){
    this.setData({'reviewForm.note':e.detail.value,error:''});
  },
  async submitReview(){
    const {reviewForm}=this.data;
    if(!reviewForm||this.data.busy)return;
    const note=reviewForm.note.trim();
    if(reviewForm.action==='return'&&(!note||note.length>800))return this.setData({error:'退回时请写明需补填的字段或补传的材料（1—800字）。'});
    await this.withBusy(async()=>{
      await api.enrollmentAction(reviewForm.id,'review',{action:reviewForm.action,note:reviewForm.note});
      this.setData({reviewForm:null});
      wx.showToast?.({title:reviewForm.action==='approve'?'已通过，已关联培训记录':'已退回学员',icon:'success'});
      await this.reloadEnrollments();
    });
  },
  openMaterial(e){
    const {id,name,type}=e.currentTarget.dataset;
    if(this.data.busy)return;
    this.withBusy(async()=>{
      const path=await api.download('/api/files/'+encodeURIComponent(id));
      if(this._unloaded)return;
      if(type==='application/pdf')await new Promise((resolve,reject)=>wx.openDocument({filePath:path,fileType:'pdf',showMenu:true,success:resolve,fail:()=>reject(new Error('文档打开失败，请重试'))}));
      else wx.previewImage({urls:[path],fail:()=>{}});
      return name;
    });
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
Page(enrollments);
