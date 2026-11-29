// R01「我的身份」：展示并维护头像、昵称、手机号、邮箱与当前身份；
// 同时作为资料门禁补齐页（业务页收到 403 PROFILE_INCOMPLETE 时跳转至此）。
// 本页直接读取 /api/identity，不经 /api/context，避免资料未补齐时被门禁拦回。
const api=require('../../utils/api');
const {go,reLaunch,resumeAfterLogin}=require('../../utils/navigation');

const mobilePattern=/^1[3-9]\d{9}$/;
const emailPattern=/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
const staffRoleLabels={manager:'总管理员',ops:'一级管理员',finance:'财务岗',location:'位置岗',support:'客服岗',regional:'一级管理员'};
const identityLabels={partner:'加盟负责人',person:'学员',manager:'总管理员（兼任身份以加盟工作台为默认）',ops:'一级管理员',public:'访客'};

Page({
  data:{
    loading:false,error:'',
    identity:null,actorLabel:'',avatarPath:'',avatarLoading:false,
    editingField:'',nicknameDraft:'',emailDraft:'',
    phoneEditing:false,phoneMobile:'',phoneCode:'',phoneChallengeId:'',phoneResend:0,phoneError:'',phoneCodeError:'',phoneSmsMode:'',phoneDevCode:'',
    switching:false,switchRows:[],
    gateNext:'',
    busy:false,
  },
  onLoad(query){
    this.next=query?.next||'';
    if(query?.gate)this.setData({gateEntry:true});
  },
  onShow(){
    if(!this.data.loading)return this.refresh();
  },
  onHide(){
    clearInterval(this.phoneTimer);
  },
  onUnload(){
    this._unloaded=true;
    clearInterval(this.phoneTimer);
  },
  async refresh(){
    const serial=(this._serial||0)+1;
    this._serial=serial;
    if(!api.session()){return reLaunch('/pages/login/index');}
    this.setData({loading:true,error:''});
    try{
      const identity=await api.identity();
      if(serial!==this._serial||this._unloaded)return;
      const role=api.session()?.role;
      const actor=api.session()?.actor||'';
      // 身份切换列表：服务端在 /api/identity 附带 alternateIdentities 时可直接列出（当前契约未返回则为空）。
      const switchRows=(Array.isArray(identity?.alternateIdentities)?identity.alternateIdentities:[])
        .filter(row=>row&&row.actor&&row.actor!==actor)
        .map(row=>({actor:row.actor,label:row.label||row.actor,current:false}));
      this.setData({identity,switchRows,
        actorLabel:identity?.partner?identityLabels.partner
          :identity?.staff?(staffRoleLabels[identity.staff.role]||identity.staff.role)
          :identityLabels[role]||'成员',
        ...(identity?.avatarFileId?{avatarPath:'',avatarLoading:true}:{avatarPath:'',avatarLoading:false})});
      if(identity?.avatarFileId)this.loadAvatar(identity.avatarFileId,serial);
      if(identity&&!identity.complete)wx.setNavigationBarTitle?.({title:'完善登录资料'});
      else wx.setNavigationBarTitle?.({title:'我的身份'});
    }catch(e){
      if(serial===this._serial&&!this._unloaded)this.setData({error:e.message});
    }finally{
      if(serial===this._serial&&!this._unloaded)this.setData({loading:false});
    }
  },
  async loadAvatar(fileId,serial){
    try{
      const path=await api.download('/api/files/'+encodeURIComponent(fileId));
      if(serial!==this._serial||this._unloaded)return;
      this.setData({avatarPath:path,avatarLoading:false});
    }catch{
      if(serial===this._serial&&!this._unloaded)this.setData({avatarLoading:false});
    }
  },
  input(e){
    const field=e.currentTarget.dataset.field;
    this.setData({[field]:e.detail.value,...(field==='phoneMobile'?{phoneError:'',phoneCodeError:''}:{})});
    if(field==='phoneCode')this.setData({phoneCodeError:''});
    if(field==='nicknameDraft'||field==='emailDraft')this.setData({error:''});
  },
  edit(e){
    const field=e.currentTarget.dataset.field;
    if(this.data.busy||this.data.loading)return;
    const identity=this.data.identity;
    this.setData({editingField:field,error:'',
      nicknameDraft:field==='nickname'?identity?.nickname||'':'',
      emailDraft:field==='email'?identity?.email||'':''});
  },
  cancelEdit(){
    if(this.data.busy)return;
    this.setData({editingField:'',nicknameDraft:'',emailDraft:'',error:''});
  },
  async saveProfile(patch,{successText='已保存。'}={}){
    if(this.data.busy)return false;
    this.setData({busy:true,error:''});
    try{
      const identity=await api.updateIdentityProfile(patch);
      if(this._unloaded)return false;
      this.setData({identity,editingField:'',nicknameDraft:'',emailDraft:''});
      wx.showToast?.({title:successText,icon:successText.length>7?'none':'success'});
      if(identity&&!identity.complete)return this.completeGate(identity);
      return true;
    }catch(e){
      if(!this._unloaded)this.setData({error:e.message});
      return false;
    }finally{
      if(!this._unloaded)this.setData({busy:false});
    }
  },
  async saveNickname(){
    const nickname=this.data.nicknameDraft.trim();
    if(!nickname||nickname.length>40)return this.setData({error:'昵称须为1—40个字符。'});
    await this.saveProfile({nickname});
  },
  async saveEmail(){
    const email=this.data.emailDraft.trim();
    if(!emailPattern.test(email))return this.setData({error:'请填写有效的邮箱地址，例如 name@example.com。'});
    await this.saveProfile({email});
  },
  chooseAvatar(){
    if(this.data.busy||this.data.avatarLoading)return;
    wx.chooseMedia({
      count:1,mediaType:['image'],sourceType:['album','camera'],sizeType:['compressed'],
      success:selection=>{
        const photo=selection.tempFiles?.[0];
        if(!photo?.tempFilePath)return;
        if(photo.size>5*1024*1024)return this.setData({error:'请使用5MB以内的图片作为头像。'});
        this.uploadAvatar(photo.tempFilePath);
      },
      fail:()=>{}
    });
  },
  async uploadAvatar(filePath){
    const format=/\.(png|webp)(?:\?|$)/i.exec(filePath)?.[1]?.toLowerCase()||'jpeg';
    this.setData({busy:true,error:''});
    try{
      const file=await api.uploadAvatar({filePath,name:'avatar.'+(format==='jpeg'?'jpg':format),type:'image/'+format});
      if(this._unloaded)return;
      const identity=await api.updateIdentityProfile({avatarFileId:file.id});
      if(this._unloaded)return;
      const serial=(this._serial||0)+1;this._serial=serial;
      this.setData({identity,avatarPath:filePath,avatarLoading:false});
      wx.showToast?.({title:'头像已更新',icon:'success'});
      if(identity&&!identity.complete)this.completeGate(identity);
    }catch(e){
      if(!this._unloaded)this.setData({error:e.message});
    }finally{
      if(!this._unloaded)this.setData({busy:false});
    }
  },
  togglePhoneEdit(){
    if(this.data.busy)return;
    const opening=!this.data.phoneEditing;
    clearInterval(this.phoneTimer);
    this.setData({phoneEditing:opening,phoneMobile:'',phoneCode:'',phoneChallengeId:'',phoneResend:0,
      phoneError:'',phoneCodeError:'',phoneSmsMode:'',phoneDevCode:''});
  },
  async sendPhoneCode(){
    const {busy,phoneResend,phoneMobile}=this.data;
    if(busy||phoneResend)return;
    if(!mobilePattern.test(phoneMobile))return this.setData({phoneError:'请输入有效的11位手机号。',phoneCodeError:''});
    this.setData({busy:true,phoneError:'',phoneCodeError:'',error:''});
    try{
      const response=await api.sendIdentityPhoneCode(phoneMobile.trim());
      if(this._unloaded)return;
      this.setData({phoneResend:response.resendAfter||60,phoneChallengeId:response.challengeId,
        phoneSmsMode:response.mode||'',phoneDevCode:response.mode==='mock'?response.devCode||'':''});
      clearInterval(this.phoneTimer);
      this.phoneTimer=setInterval(()=>{
        const seconds=Math.max(0,this.data.phoneResend-1);
        this.setData({phoneResend:seconds});
        if(!seconds)clearInterval(this.phoneTimer);
      },1000);
    }catch(e){
      if(!this._unloaded)this.setData({phoneError:e.message});
    }finally{
      if(!this._unloaded)this.setData({busy:false});
    }
  },
  async verifyPhone(){
    const {phoneChallengeId,phoneMobile,phoneCode,busy}=this.data;
    if(busy)return;
    if(!phoneChallengeId||!/^\d{6}$/.test(phoneCode))return this.setData({phoneCodeError:'请先获取验证码并填写6位验证码。',phoneError:''});
    this.setData({busy:true,phoneCodeError:'',phoneError:'',error:''});
    try{
      const result=await api.verifyIdentityPhone(phoneChallengeId,phoneCode,phoneMobile.trim());
      api.adoptSessionPatch(result);
      const identity=await api.identity();
      if(this._unloaded)return;
      clearInterval(this.phoneTimer);
      this.setData({identity,phoneEditing:false,phoneMobile:'',phoneCode:'',phoneChallengeId:'',phoneResend:0,
        phoneSmsMode:'',phoneDevCode:''});
      wx.showToast?.({title:result.mobileChanged?'手机号已更新，账号与历史记录保留':'手机号已验证',icon:'none'});
      if(identity&&!identity.complete)return this.completeGate(identity);
    }catch(e){
      if(!this._unloaded)this.setData({phoneCodeError:e.message});
    }finally{
      if(!this._unloaded)this.setData({busy:false});
    }
  },
  async completeGate(identity){
    // 资料补齐：回原目标或留在身份页。
    if(this.next){
      const next=this.next;
      this.next='';
      return resumeAfterLogin(next);
    }
    if(identity)this.setData({identity});
    wx.setNavigationBarTitle?.({title:'我的身份'});
  },
  async switchIdentity(e){
    const actor=e.currentTarget.dataset.actor;
    if(!actor||this.data.switching||this.data.busy)return;
    this.setData({switching:true,error:''});
    try{
      const session=await api.switchIdentity(actor);
      if(this._unloaded)return;
      if(!session?.token)throw new Error('暂时无法切换身份，请稍后重试。');
      api.adoptSessionPatch(session);
      wx.showToast?.({title:'已切换身份',icon:'success'});
      const role=session.role;
      return reLaunch(role==='manager'?'/pages/franchise/index?section=admin':role==='ops'?'/pages/tasks/index':'/pages/home/index');
    }catch(e){
      if(!this._unloaded)this.setData({error:e.message});
    }finally{
      if(!this._unloaded)this.setData({switching:false});
    }
  },
  openEnrollments(){go('enrollments');},
  openSupport(){go('support','section=home');},
  async privacy(){
    try{
      await api.privacyContract();
    }catch(e){
      this.setData({error:e.message});
    }
  },
  logout(){
    wx.showModal({
      title:'退出登录',
      content:'确认退出当前账号吗？退出后可重新登录补齐资料。',
      success:result=>{if(result.confirm)api.logout();}
    });
  }
});
