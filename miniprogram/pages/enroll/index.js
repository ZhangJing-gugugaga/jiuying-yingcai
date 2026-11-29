// R05 学员报名：选择可报名网点 → 读取该网点开放的项目与课程 → 填写姓名/备注、
// 上传总部要求的材料 → POST /api/enrollments 提交。重复提交返回原单（existing:true）。
const {define,api,fmt,go}=require('../../utils/page');

const typeByExtension={jpeg:'image/jpeg',jpg:'image/jpeg',png:'image/png',webp:'image/webp',pdf:'application/pdf'};

const enroll=define({
  data:{step:'outlet',outlets:[],outletIndex:-1,outletId:'',outletName:'',catalog:null,
    programGroups:[],selectedProgramId:'',selectedCourseId:'',selectedCourse:null,
    form:{name:'',note:''},materials:[],uploadingMaterial:false,
    nameError:'',catalogLoading:false,catalogError:'',catalogEmpty:false,outletsLoading:false,outletsError:''},
  load(q){
    this._initialOutlet=q.outlet||'';
  },
  async loaded(state){
    if(this._initialOutlet){
      const outletId=this._initialOutlet;
      this._initialOutlet='';
      return this.selectOutletById(outletId);
    }
    await this.loadOutlets();
  },
  async loadOutlets(){
    const serial=this._serial;
    this.setData({outletsLoading:true,outletsError:''});
    try{
      const result=await api.enrollableOutlets();
      if(serial!==this._serial)return;
      const outlets=result.items.map(row=>({id:row.id,name:row.name,address:row.address||'',city:row.city||''}));
      this.setData({outlets,outletsLoading:false,
        outletIndex:outlets.length===1?0:-1});
    }catch(e){
      if(serial===this._serial)this.setData({outletsError:e.message,outletsLoading:false});
    }
  },
  chooseOutlet(e){
    const outletIndex=Number(e.detail.value);
    const outlet=this.data.outlets[outletIndex];
    if(!outlet||this.data.busy)return;
    return this.selectOutletById(outlet.id);
  },
  async selectOutletById(outletId){
    if(!outletId||this.data.busy)return;
    const serial=this._serial;
    const outlet=this.data.outlets.find(row=>row.id===outletId)
      ||((await api.enrollableOutlets().catch(()=>null))?.items||[]).find(row=>row.id===outletId)||null;
    if(serial!==this._serial)return;
    if(!outlet)return this.setData({error:'暂时无法打开该网点，请重新选择。'});
    this.setData({outletId,outletName:outlet.name||'',step:'catalog',catalogLoading:true,catalogError:'',catalogEmpty:false,
      programGroups:[],selectedProgramId:'',selectedCourseId:'',selectedCourse:null,materials:[],materialGroups:[],error:''});
    try{
      const catalog=await api.enrollmentCatalog(outletId);
      if(serial!==this._serial)return;
      const groups=buildProgramGroups(catalog);
      this.setData({catalog,programGroups:groups,catalogLoading:false,
        catalogEmpty:!groups.length,
        ...(groups.length===1?{selectedProgramId:groups[0].id}:{}),
        step:groups.length?'course':'catalog'});
    }catch(e){
      if(serial!==this._serial)return;
      // 网点暂停招生、迁址待审或不可报名时显示真实原因。
      this.setData({catalogLoading:false,step:'catalog',catalogError:e.message});
    }
  },
  pickProgram(e){
    const id=e.currentTarget.dataset.id;
    if(this.data.busy||id===this.data.selectedProgramId)return;
    this.setData({selectedProgramId:id,selectedCourseId:'',selectedCourse:null,materials:[],materialGroups:[]});
  },
  pickCourse(e){
    const id=e.currentTarget.dataset.id;
    if(this.data.busy)return;
    for(const group of this.data.programGroups){
      const course=group.courses.find(item=>item.id===id);
      if(course)return this.setData({selectedCourseId:id,selectedCourse:course,materials:[],materialGroups:this.materialGroupsFor(course),error:''});
    }
  },
  input(e){
    const field=e.currentTarget.dataset.field;
    this.setData({['form.'+field]:e.detail.value,...(field==='name'?{nameError:''}:{})});
  },
  backToOutlets(){
    if(this.data.busy)return;
    this.setData({step:'outlet',outletId:'',outletName:'',catalog:null,programGroups:[],
      selectedProgramId:'',selectedCourseId:'',selectedCourse:null,materials:[],
      catalogError:'',catalogEmpty:false,error:''});
  },
  chooseMaterialImage(e){
    if(this.data.busy||this.data.uploadingMaterial)return;
    this._materialRequirement=e?.currentTarget?.dataset?.requirement||null;
    wx.chooseMedia({
      count:1,mediaType:['image'],sourceType:['album','camera'],sizeType:['compressed'],
      success:selection=>{
        const photo=selection.tempFiles?.[0];
        if(!photo?.tempFilePath)return;
        if(photo.size>5*1024*1024)return this.setData({error:'报名材料请使用5MB以内的文件。'});
        const format=/\.(jpe?g|png|webp)$/i.exec(photo.tempFilePath)?.[1]?.toLowerCase()||'jpeg';
        this.uploadMaterial(photo.tempFilePath,'材料.'+(format==='jpeg'?'jpg':format),typeByExtension[format]||'image/jpeg');
      },
      fail:()=>{}
    });
  },
  chooseMaterialFile(e){
    if(this.data.busy||this.data.uploadingMaterial)return;
    this._materialRequirement=e?.currentTarget?.dataset?.requirement||null;
    wx.chooseMessageFile({
      count:1,type:'file',extension:['pdf'],
      success:selection=>{
        const file=selection.tempFiles?.[0];
        if(!file?.path)return;
        if(file.size>5*1024*1024)return this.setData({error:'报名材料请使用5MB以内的文件。'});
        if(!/\.pdf$/i.test(file.name||file.path))return this.setData({error:'请选择 PNG、JPEG、WebP 图片或 PDF 文件。'});
        this.uploadMaterial(file.path,file.name||'材料.pdf','application/pdf');
      },
      fail:()=>{}
    });
  },
  async uploadMaterial(filePath,name,type){
    if(this.data.busy||this.data.uploadingMaterial)return;
    this.setData({uploadingMaterial:true,error:''});
    try{
      const file=await api.uploadEnrollmentMaterial({filePath,name,type});
      if(this._unloaded)return;
      const requirement=this._materialRequirement||null;
      const groups=(this.data.materialGroups||[]).map(group=>group.requirement===requirement
        ?{...group,files:[...group.files,{id:file.id,name:file.name||name}]}
        :group);
      const materials=[...this.data.materials,{id:file.id,name:file.name||name,type:file.type||type,size:file.size,requirement}];
      this.setData({materials,materialGroups:groups});
      wx.showToast?.({title:'材料已上传',icon:'success'});
    }catch(e){
      if(!this._unloaded)this.setData({error:e.message});
    }finally{
      if(!this._unloaded)this.setData({uploadingMaterial:false});
    }
  },
  removeMaterial(e){
    if(this.data.busy||this.data.uploadingMaterial)return;
    const id=e.currentTarget.dataset.id;
    this.setData({
      materials:this.data.materials.filter(item=>item.id!==id),
      materialGroups:(this.data.materialGroups||[]).map(group=>({...group,files:group.files.filter(item=>item.id!==id)})),
    });
  },
  materialGroupsFor(course){
    const required=(course?.materials?.required||[]).map(requirement=>({requirement,label:requirement,files:[],required:true}));
    const optional=(course?.materials?.optional||[]).map(requirement=>({requirement,label:requirement,files:[],required:false}));
    return [...required,...optional];
  },
  async submit(){
    if(this.data.busy||this.data.uploadingMaterial)return;
    const name=this.data.form.name.trim();
    if(!name||name.length>40)return this.setData({nameError:'请填写学员姓名（1—40字）。'});
    if(!this.data.outletId)return this.setData({error:'请先选择报名网点。'});
    if(!this.data.selectedCourseId)return this.setData({error:'请选择要报名的课程。'});
    const course=this.data.selectedCourse;
    const groups=this.data.materialGroups||[];
    const missing=groups.filter(group=>group.required&&!group.files.length).map(group=>group.requirement);
    if(missing.length)return this.setData({error:'该课程要求必传材料：'+missing.join('、')});
    const materialsPayload=groups.filter(group=>group.files.length).map(group=>({requirement:group.requirement,fileIds:group.files.map(item=>item.id)}));
    const note=this.data.form.note.trim();
    this.setData({busy:true,error:'',nameError:''});
    try{
      const result=await api.submitEnrollment({
        outletId:this.data.outletId,
        programId:this.data.selectedCourse?.programId||this.data.selectedProgramId,
        courseId:this.data.selectedCourseId,
        name,
        note:note||undefined,
        materials:materialsPayload
      });
      if(this._unloaded)return;
      if(result?.existing){
        wx.showToast?.({title:'已有处理中的报名，已打开原申请',icon:'none'});
      }else{
        wx.showToast?.({title:'报名已提交',icon:'success'});
      }
      const id=result?.id;
      if(id)return go('enrollments',api.query({id}));
      return go('enrollments');
    }catch(e){
      if(!this._unloaded)this.setData({error:e.message});
    }finally{
      if(!this._unloaded)this.setData({busy:false});
    }
  }
});

function buildProgramGroups(catalog){
  const programs=Array.isArray(catalog?.programs)?catalog.programs:[];
  const courses=Array.isArray(catalog?.courses)?catalog.courses:[];
  return programs.map(program=>({
    id:program.id,name:program.name,
    courses:courses.filter(course=>course.programId===program.id)
      .map(course=>({...course,requiredMaterials:course.materials?.required||[],optionalMaterials:course.materials?.optional||[]}))
  })).filter(group=>group.courses.length);
}

Page(enroll);
