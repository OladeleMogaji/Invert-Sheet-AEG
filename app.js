/* AEG Invert Sheet — offline field app. All data lives on the device (IndexedDB). */
(() => {
"use strict";
const APP_VERSION="2.9.1";
const STRUCTS=[["Catch Basin","306"],["Standard Inlet","339"],["Storm Sewer MH","338"],["Sanitary Sewer MH","337"],["Valve Vault","346"],["Outlet Control Struct","351"],["Manhole","351"],["Cleanout","383"],["Handhole","274"],["Vault (gas/elec/tele)","345"],["Other",""]];
const LIDS=["Closed","Open","Beehive","Bolted"];
const SHAPES=["Round","Rectangle","Square"];
const CONDS=["Excellent","Good","Poor","Collapsed"];
const CONSTR=["Precast Sections","Cast in Place","Concrete Block","Brick","Other"];
const MATS=["RCP","CONC","PVC","DIP","IP","CMP","VCP","HDPE","CIP","Brick","Other"];
const SLOTS=[["NW",315],["N",0],["NE",45],["W",270],["E",90],["SW",225],["S",180],["SE",135]];
const PHOTO_TAGS=["Structure","Lid / frame","Interior","Condition / defect","Debris",...SLOTS.map(([k])=>k+" pipe"),"Other"];
const STATUS_LABEL={draft:"Draft",done:"Complete",signed:"Signed",checked:"Checked"};

const $=s=>document.querySelector(s);
const esc=s=>String(s==null?"":s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const num=v=>{const n=parseFloat(String(v==null?"":v).replace(/[^0-9.\-]/g,""));return isFinite(n)?n:null};
const today=()=>{const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`};
const rid=p=>p+Date.now().toString(36)+Math.random().toString(36).slice(2,7);
const clean=s=>String(s||"").replace(/[^\w.-]+/g,"-").replace(/-+/g,"-").replace(/^-|-$/g,"");

/* ---------- storage (IndexedDB) ---------- */
let idbConn=null;
function idb(){return new Promise((res,rej)=>{if(idbConn)return res(idbConn);const r=indexedDB.open("invertSheetsApp",1);
  r.onupgradeneeded=()=>{const d=r.result;if(!d.objectStoreNames.contains("sheets"))d.createObjectStore("sheets",{keyPath:"id"});if(!d.objectStoreNames.contains("photos"))d.createObjectStore("photos")};
  r.onsuccess=()=>{idbConn=r.result;res(idbConn)};r.onerror=()=>rej(r.error)})}
function tx(store,mode,fn){return idb().then(d=>new Promise((res,rej)=>{const t=d.transaction(store,mode);const out=fn(t.objectStore(store));t.oncomplete=()=>res(out instanceof IDBRequest?(out.result==null?null:out.result):undefined);t.onerror=()=>rej(t.error);t.onabort=()=>rej(t.error)}))}
const dbAllSheets=()=>tx("sheets","readonly",s=>s.getAll());
const dbPutSheet=sh=>tx("sheets","readwrite",s=>{s.put(JSON.parse(JSON.stringify(sh)))});
const dbDelSheet=id=>tx("sheets","readwrite",s=>{s.delete(id)});
const dbPutPhoto=(k,b)=>tx("photos","readwrite",s=>{s.put(b,k)});
const dbGetPhoto=k=>tx("photos","readonly",s=>s.get(k));
const dbDelPhoto=k=>tx("photos","readwrite",s=>{s.delete(k)});

/* ---------- state ---------- */
let sheets={};
let view={name:"list",id:null,slot:null};
let filter={q:"",job:""};
let nextTag="Structure";
let deferredInstall=null;
let swReg=null;
const saveTimers=new Map();
const urlCache=new Map();

function blankSheet(from){
  const h=from||{};const now=new Date().toISOString();
  return {id:rid("s_"),project:h.project||"",location:h.location||"",jobNo:h.jobNo||"",clientJobNo:h.clientJobNo||"",
    initials:h.initials||"",date:today(),sheetNo:"",sheetOf:h.sheetOf||"",pointNo:"",rim:"",checkedBy:"",checkedDate:"",
    structure:"",structureOther:"",lid:"",lidText:"",shape:"",shapeDims:"",condition:"",construction:"",constructionOther:"",insideDim:"",
    rimToBottom:"",rimToBottomNote:"",comments:"",pipes:{},photos:[],status:"draft",createdAt:now,updatedAt:now};
}
// QA/QC: qa = the supervisor's latest decision {status, byId, byName, at, comment, signature}
const statusOf=s=>{
  const q=s.qa||{};
  if(q.status==="signed"||q.status==="approved")return "signed";
  if(s.status==="done"||s.status==="submitted"||s.status==="returned"||s.status==="approved")return "done";
  if(s.checkedBy&&s.checkedBy.trim()&&!cloud.on)return "checked";
  return "draft";
};
const isAdmin=()=>!!(cloud.on&&cloud.session&&cloud.me&&cloud.me.role==="admin");
const canApprove=()=>!!(cloud.on&&cloud.session&&cloud.me&&["supervisor","admin"].includes(cloud.me.role));
const isLocked=s=>false; // sign-off no longer locks a sheet

/* Every change remembers WHEN each field changed (s.fieldAt), each pipe direction on its own ("pipes.N").
   When two devices' copies meet, the newest value of each field wins, so a corrected rim can't be
   undone by another device that still had the old sheet and only changed, say, a comment. */
const META_KEYS=new Set(["id","updatedAt","updatedByName","createdAt","createdByName","syncedAt","pushAgain","exportedAt","fieldAt"]);
function stampFields(s,patch,t){
  const fa=Object.assign({},s.fieldAt);
  for(const k of Object.keys(patch)){
    if(META_KEYS.has(k))continue;
    if(k==="pipes"){const a=s.pipes||{},b=patch.pipes||{};
      for(const d of new Set([...Object.keys(a),...Object.keys(b)]))if(JSON.stringify(a[d])!==JSON.stringify(b[d]))fa["pipes."+d]=t}
    else if(JSON.stringify(s[k])!==JSON.stringify(patch[k]))fa[k]=t;
  }
  s.fieldAt=fa;
}
function mergeSheets(L,R){ // L = this device's copy (with unsent changes), R = the copy on the server
  const out=JSON.parse(JSON.stringify(R)),lf=L.fieldAt||{},rf=R.fieldAt||{},fa=Object.assign({},rf);
  for(const k of Object.keys(lf)){
    if(!(lf[k]>(rf[k]||"")))continue;
    if(k.startsWith("pipes.")){const d=k.slice(6);out.pipes=Object.assign({},out.pipes);if(L.pipes&&L.pipes[d])out.pipes[d]=JSON.parse(JSON.stringify(L.pipes[d]));else delete out.pipes[d]}
    else if(k==="photos"){const mine=JSON.parse(JSON.stringify(L.photos||[]));const have=new Set(mine.map(p=>p.key));
      for(const p of (R.photos||[]))if(!have.has(p.key)&&(p.takenAt||"")>(L.syncedAt||""))mine.push(p); // added on the other device since this one last synced
      out.photos=mine}
    else out[k]=L[k]===undefined?null:JSON.parse(JSON.stringify(L[k]));
    fa[k]=lf[k];
  }
  out.fieldAt=fa;out.id=L.id;
  return out;
}
function update(id,patch,{now=false}={}){
  const s=sheets[id];if(!s)return;
  const t=new Date().toISOString();stampFields(s,patch,t);
  Object.assign(s,patch,{updatedAt:t});
  if(cloud.me){s.updatedByName=cloud.me.full_name||cloud.me.email;if(!s.createdByName)s.createdByName=s.updatedByName}
  setSaved("Saving…");syncSoon();
  clearTimeout(saveTimers.get(id));
  const go=()=>dbPutSheet(sheets[id]).then(()=>setSaved("Saved on device")).catch(()=>{setSaved("Not saved");toast("Couldn't save. Device storage may be full.")});
  if(now)go();else saveTimers.set(id,setTimeout(go,350));
}
function flushSaves(){for(const [id,t] of saveTimers){clearTimeout(t);if(sheets[id])dbPutSheet(sheets[id]).catch(()=>{})}saveTimers.clear()}
document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="hidden")flushSaves()});
window.addEventListener("pagehide",flushSaves);
function setSaved(t){const el=$("#saved");if(el)el.textContent=cloud.on&&cloud.session&&t==="Saved on device"?(isSynced(sheets[view.id]||{})?"Saved and uploaded":"Saved on device · uploading when online"):t;setCloudStatus()}

/* ---------- helpers ---------- */
function toast(msg,ms=2600){const t=$("#toast");t.textContent=msg;t.hidden=false;clearTimeout(toast._t);toast._t=setTimeout(()=>t.hidden=true,ms)}
function fmtDate(iso){if(!iso)return "";const [y,m,d]=iso.split("-");return y&&m&&d?`${+m}-${+d}-${y}`:iso}
const hasData=p=>p&&Object.values(p).some(v=>String(v||"").trim());
const pipeCount=s=>Object.values(s.pipes||{}).filter(hasData).length;
function elev(rim,depth){const r=num(rim),d=num(depth);return r!==null&&d!==null?(r-d).toFixed(2):null}
const allSheets=()=>Object.values(sheets).filter(x=>x.kind!=="project");
// Sheets of a deleted project are hidden everywhere (lists, print, export) until an admin restores the project.
const visibleSheets=()=>{const t=trashedJobs();return allSheets().filter(x=>!t.has(x.jobNo||"")).sort((a,b)=>(b.updatedAt||"").localeCompare(a.updatedAt||""))};
/* ---------- backup tracking + reminder ---------- */
const needsBackup=s=>!isSynced(s)&&(!s.exportedAt||(s.updatedAt||"")>s.exportedAt);
const EST_PHOTO=900000;
function sizeOf(list){return list.reduce((a,s)=>a+2000+(s.photos||[]).reduce((b,p)=>b+(p.bytes||EST_PHOTO),0),0)}
function fmtSize(b){if(b<1048576)return Math.max(1,Math.round(b/1024))+" KB";const mb=b/1048576;if(mb>=1024)return (mb/1024).toFixed(1)+" GB";return (mb<10?mb.toFixed(1):Math.round(mb))+" MB"}
function backupStats(){const list=visibleSheets().filter(needsBackup);const photos=list.reduce((a,s)=>a+(s.photos||[]).length,0);
  const oldest=list.reduce((m,s)=>!m||(s.updatedAt||"")<m?s.updatedAt:m,"");return {list,photos,bytes:sizeOf(list),oldest}}
function remindPrefs(){try{const v=JSON.parse(localStorage.getItem("aeg.remind")||"null");if(v&&typeof v.on==="boolean"&&/^\d\d:\d\d$/.test(v.time))return v}catch(e){}return {on:true,time:"16:00"}}
function saveRemind(v){try{localStorage.setItem("aeg.remind",JSON.stringify(v))}catch(e){}}
function isLate(st){const r=remindPrefs();const now=new Date();const [h,m]=r.time.split(":").map(Number);
  const pastTime=r.on&&(now.getHours()*60+now.getMinutes())>=h*60+m;
  const stale=st.oldest&&(Date.now()-new Date(st.oldest).getTime())>20*3600*1000;
  return pastTime||stale}
function fmtTime(t){const [h,m]=t.split(":").map(Number);return new Date(2000,0,1,h,m).toLocaleTimeString([],{hour:"numeric",minute:"2-digit"})}
function backupCardHTML(){
  const st=backupStats();if(!st.list.length)return "";
  const late=isLate(st);
  const what=`${st.list.length} sheet${st.list.length===1?"":"s"}${st.photos?` and ${st.photos} photo${st.photos===1?"":"s"}`:""} (about ${fmtSize(st.bytes)})`;
  if(cloud.on&&cloud.session){ // signed in: uploading is the backup; only nag when it has been stuck a while
    const stuck=st.oldest&&(Date.now()-new Date(st.oldest).getTime())>10*60*1000;
    if(!stuck&&!late)return "";
    return `<div class="backupcard${late?" late":""}"><p><b>Waiting to upload</b>${what} ${st.list.length===1&&!st.photos?"is":"are"} only on this device until there's signal.${late?" Upload before you finish for the day, or back up to a ZIP.":""}</p><button class="btn ${late?"primary":""}" id="bkSync">Upload now</button><button class="btn ghost" id="bkNew">Back up to ZIP</button></div>`;
  }
  return `<div class="backupcard${late?" late":""}"><p><b>${late?"Back up today's work":"Not backed up yet"}</b>${what} ${st.list.length===1&&!st.photos?"is":"are"} only on this device.${late?" Send them to the office before you finish for the day.":""}</p><button class="btn ${late?"primary":""}" id="bkNew">Back up now</button></div>`;
}
async function backupNew(){
  const st=backupStats();if(!st.list.length){toast("Everything is already backed up.");return}
  const d=new Date();const stamp=`${today()}_${String(d.getHours()).padStart(2,"0")}${String(d.getMinutes()).padStart(2,"0")}`;
  await buildZip(st.list,`AEG-backup-${stamp}.zip`);
}
async function markExported(list){
  const at=new Date().toISOString();
  for(const x of list){const sh=sheets[x.id];if(!sh)continue;
    if((sh.updatedAt||"")<=at){sh.exportedAt=at;await dbPutSheet(sh).catch(()=>{})}}
  if(view.name==="list"||view.name==="menu")render();
}
function photoName(s,p,i){return `J${clean(s.jobNo)||"none"}_Pt${clean(s.pointNo)||"none"}_${String(i+1).padStart(2,"0")}_${clean(p.tag)||"photo"}.jpg`}

async function deliver(blob,filename,{share=true}={}){
  const type=blob.type||(filename.endsWith(".zip")?"application/zip":filename.endsWith(".csv")?"text/csv":"application/octet-stream");
  if(share){
    try{
      const file=new File([blob],filename,{type});
      if(navigator.canShare&&navigator.canShare({files:[file]})){await navigator.share({files:[file],title:filename});return true}
    }catch(e){if(e&&e.name==="AbortError")return false}
  }
  const a=document.createElement("a");a.href=URL.createObjectURL(blob);a.download=filename;document.body.appendChild(a);a.click();
  setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove()},5000);
  toast(`Saved ${filename}`);return true;
}

/* ---------- photos ---------- */
async function shrink(file){
  const MAX=2560;let src=null,w=0,h=0,url=null;
  try{src=await createImageBitmap(file,{imageOrientation:"from-image"});w=src.width;h=src.height}
  catch(e){try{url=URL.createObjectURL(file);src=await new Promise((res,rej)=>{const i=new Image();i.onload=()=>res(i);i.onerror=rej;i.src=url});w=src.naturalWidth;h=src.naturalHeight}catch(e2){src=null}}
  if(!src||!w)return /^image\/(jpeg|png|webp)$/.test(file.type)?file:null;
  const k=Math.min(1,MAX/Math.max(w,h));
  const c=document.createElement("canvas");c.width=Math.round(w*k);c.height=Math.round(h*k);
  c.getContext("2d").drawImage(src,0,0,c.width,c.height);
  if(url)URL.revokeObjectURL(url);
  const out=await new Promise(r=>c.toBlob(r,"image/jpeg",0.88));
  return out||(/^image\/(jpeg|png|webp)$/.test(file.type)?file:null);
}
async function addPhotos(sheetId,files,tag){
  if(!files.length)return;let added=0,failed=0;
  for(const f of files){
    toast(`Saving photo ${added+failed+1} of ${files.length}…`,10000);
    const blob=await shrink(f);
    if(!blob){failed++;continue}
    const key=rid("p_");
    try{await dbPutPhoto(key,blob)}catch(e){failed++;toast("Couldn't save photo. Device storage may be full.");continue}
    urlCache.set(key,URL.createObjectURL(blob));
    update(sheetId,{photos:[...(sheets[sheetId].photos||[]),{key,tag:tag||"Structure",note:"",takenAt:new Date().toISOString(),bytes:blob.size}]},{now:true});
    added++;refreshPhotos(sheetId);
  }
  toast(failed?`${added} saved, ${failed} couldn't be read`:`${added} photo${added===1?"":"s"} saved`);
}
async function photoURL(key){
  if(urlCache.has(key))return urlCache.get(key);
  const b=await getPhotoBlob(key);if(!b)return "";
  const u=URL.createObjectURL(b);urlCache.set(key,u);return u;
}
async function hydrateImgs(root){
  for(const img of root.querySelectorAll("img[data-key]")){
    if(img.getAttribute("src"))continue;
    const u=await photoURL(img.dataset.key);
    if(u)img.src=u;else img.replaceWith(Object.assign(document.createElement("div"),{className:"noimg",textContent:cloud.on?"Photo not uploaded yet from the crew's device":"Photo file missing"}));
  }
}
function refreshPhotos(id){
  if(view.name==="edit"&&view.id===id){const box=$("#photos");if(box){box.innerHTML=photoBodyHTML(sheets[id]);wirePhotos(sheets[id])}const c=$("#photoCount");if(c)c.textContent=`${(sheets[id].photos||[]).length} on this sheet`}
}

/* ---------- plan diagram ---------- */
function planSVG(s,{size=300,interactive=false,sel=null}={}){
  const C=150,R=58,OUT=118;
  let g=`<svg viewBox="0 0 300 300" width="${size}" height="${size}" role="${interactive?"group":"img"}" aria-label="Structure plan with pipe directions">`;
  g+=`<circle cx="${C}" cy="${C}" r="${R}" fill="none" stroke="var(--pipe)" stroke-width="3"/>`;
  g+=`<g aria-hidden="true"><line x1="${C}" y1="${C-R+10}" x2="${C}" y2="${C-R+30}" stroke="var(--muted)" stroke-width="1.5"/><path d="M${C-5} ${C-R+17} L${C} ${C-R+8} L${C+5} ${C-R+17}" fill="none" stroke="var(--muted)" stroke-width="1.5"/></g>`;
  for(const [k,deg] of SLOTS){
    const p=(s.pipes||{})[k];const has=hasData(p);
    const a=(deg-90)*Math.PI/180,cx=Math.cos(a),cy=Math.sin(a);
    if(has){const w=Math.max(6,Math.min(18,(num(p.size)||12)/1.2));
      g+=`<line x1="${C+cx*(R-6)}" y1="${C+cy*(R-6)}" x2="${C+cx*(OUT-22)}" y2="${C+cy*(OUT-22)}" stroke="var(--pipe)" stroke-width="${w}" opacity=".85"/>`;}
    else if(interactive)g+=`<line x1="${C+cx*(R+4)}" y1="${C+cy*(R+4)}" x2="${C+cx*(OUT-22)}" y2="${C+cy*(OUT-22)}" stroke="var(--line)" stroke-width="1.5" stroke-dasharray="3 4"/>`;
    if(interactive){const x=C+cx*OUT,y=C+cy*OUT;
      g+=`<g class="slot${has?" has":""}${sel===k?" sel":""}" data-slot="${k}" tabindex="0" role="button" aria-label="${k} pipe${has?" (entered)":""}"><circle class="hit" cx="${x}" cy="${y}" r="22"/><text x="${x}" y="${y}">${k}</text></g>`;}
  }
  return g+"</svg>";
}

/* ---------- views ---------- */
function render(){
  const app=$("#app");
  if(view.name==="edit"&&sheets[view.id])renderEdit(app);
  else if(view.name==="export")renderExport(app);
  else if(view.name==="menu")renderMenu(app);
  else if(view.name==="print")renderPrint(app);
  else if(view.name==="signin")renderSignIn(app);
  else if(view.name==="setpw")renderSetPassword(app);
  else if(view.name==="project")renderProject(app);
  else if(view.name==="queue")renderQueue(app);
  else if(view.name==="newproject")renderNewProject(app);
  else{view={name:"list"};renderList(app)}
}
function setActions(items){
  const a=$("#actions"),i=$("#actionsIn");i.innerHTML="";
  items.filter(Boolean).forEach(it=>{const b=document.createElement("button");b.className="btn "+(it.cls||"");b.textContent=it.label;b.onclick=it.fn;i.appendChild(b)});
  a.hidden=!items.filter(Boolean).length;
}
const isStandalone=()=>matchMedia("(display-mode: standalone)").matches||navigator.standalone===true;
const isIOS=()=>/iPad|iPhone|iPod/.test(navigator.userAgent)||(navigator.platform==="MacIntel"&&navigator.maxTouchPoints>1);

function installCardHTML(){
  if(isStandalone())return "";
  if(deferredInstall)return `<div class="installcard"><p><b>Install on this device</b>Adds AEG Invert Sheet to the home screen. It then opens full screen and works with no signal.</p><button class="btn primary" id="installBtn">Install app</button></div>`;
  if(isIOS())return `<div class="installcard"><p><b>Install on this ${/iPhone|iPod/.test(navigator.userAgent)?"iPhone":"iPad"}</b>In Safari, tap <strong>•••</strong> at the bottom (or the Share icon), then <strong>Share</strong>, scroll down and tap <strong>Add to Home Screen</strong>. Keep <strong>Open as Web App</strong> on. Then open it from the AEG icon on your home screen.</p></div>`;
  return "";
}

/* ---------- projects (a project = an AEG job number) ---------- */
const isProj=x=>x&&x.kind==="project";
const projRecords=()=>Object.values(sheets).filter(isProj);
function projectRecord(job){return projRecords().filter(p=>(p.jobNo||"")===job).sort((a,b)=>(b.updatedAt||"").localeCompare(a.updatedAt||""))[0]||null}
/* ---------- deleted projects ----------
   trash  = {byId, byName, at}: deleted by an admin; hidden from everyone, can be restored.
   purged = {byId, byName, at}: deleted forever; the structures and photos are gone, but this record of who did it stays. */
function latestProjRecs(){const m=new Map();for(const p of projRecords()){const j=p.jobNo||"";const c=m.get(j);if(!c||(p.updatedAt||"")>(c.updatedAt||""))m.set(j,p)}return m}
const isTrashed=r=>!!(r&&((r.trash&&r.trash.at)||(r.purged&&r.purged.at)));
function trashedJobs(){const s=new Set();for(const [j,p] of latestProjRecs())if(isTrashed(p))s.add(j);return s}
function deletedProjects(){
  return [...latestProjRecs().values()].filter(isTrashed).map(r=>{const list=allSheets().filter(x=>(x.jobNo||"")===(r.jobNo||""));
    return {job:r.jobNo||"",rec:r,name:r.project||"",location:r.location||"",sheets:list,photos:list.reduce((a,x)=>a+(x.photos||[]).length,0)}})
   .sort((a,b)=>((b.rec.purged||b.rec.trash).at||"").localeCompare((a.rec.purged||a.rec.trash).at||""));
}
const meStamp=()=>{const me=cloud.me||{};return {byId:me.id||null,byName:me.full_name||me.email||"Unknown",at:new Date().toISOString()}};
function trashProject(job){
  if(!isAdmin())return;
  let rec=projectRecord(job);
  if(!rec){const g=projectList().find(x=>x.job===job)||{};const now=new Date().toISOString();
    rec={id:rid("p_"),kind:"project",jobNo:job,project:g.name||"",location:g.location||"",clientJobNo:g.client||"",initials:g.initials||"",photos:[],createdAt:now,updatedAt:now};sheets[rec.id]=rec}
  update(rec.id,{trash:meStamp(),purged:null},{now:true});flushSaves();syncSoon(300);
}
function restoreProject(job){
  if(!isAdmin())return;const rec=projectRecord(job);if(!rec||!rec.trash||rec.purged)return;
  update(rec.id,{trash:null,restored:Object.assign(meStamp(),{deletedBy:rec.trash.byName,deletedAt:rec.trash.at})},{now:true});flushSaves();syncSoon(300);
}
async function purgeProject(job){
  if(!isAdmin())return;const rec=projectRecord(job);if(!rec||!rec.trash)return;
  const gone=[...allSheets().filter(x=>(x.jobNo||"")===job),...projRecords().filter(p=>(p.jobNo||"")===job&&p.id!==rec.id)];
  for(const s of gone){if(cloud.on)addTomb(s);for(const p of (s.photos||[]))dbDelPhoto(p.key).catch(()=>{});clearTimeout(saveTimers.get(s.id));saveTimers.delete(s.id);delete sheets[s.id];await dbDelSheet(s.id).catch(()=>{})}
  update(rec.id,{purged:Object.assign(meStamp(),{structures:gone.filter(x=>!isProj(x)).length})},{now:true});flushSaves();syncSoon(300);
}
function deletedCardHTML(){
  const list=deletedProjects();if(!list.length)return "";
  const adm=isAdmin();
  return `<section class="card" style="margin-top:14px"><h2>Deleted projects <small>${adm?"Only admins can restore or delete forever":"Only an admin can restore these"}</small></h2><div class="body"><div class="rows">${list.map(d=>{const r=d.rec,t=r.trash||{},pg=r.purged;
    return `<div class="delrow"><div><b>${esc(projectTitle(d))}</b>${d.name?" · "+esc(d.name):""}${d.location?` <span class="calc">${esc(d.location)}</span>`:""}
      <div class="sub">${pg?`<strong>Deleted forever</strong> by ${esc(pg.byName)} on ${esc(fmtWhen(pg.at))}${pg.structures!=null?` · ${pg.structures} structure${pg.structures===1?"":"s"} removed`:""}<br>First deleted by ${esc(t.byName||"—")} on ${esc(fmtWhen(t.at))}`
        :`<strong>Deleted by ${esc(t.byName||"—")}</strong> on ${esc(fmtWhen(t.at))} · ${d.sheets.length} structure${d.sheets.length===1?"":"s"}, ${d.photos} photo${d.photos===1?"":"s"}`}</div></div>
      ${adm&&!pg?(view.purgeJob===d.job?`<div class="confirm" style="margin:6px 0 0"><p>Delete Job ${esc(d.job)} forever? Its ${d.sheets.length} structure${d.sheets.length===1?"":"s"} and ${d.photos} photo${d.photos===1?"":"s"} are removed from every device and the database. This can't be undone. The record of who deleted it stays.</p><button class="btn ghost" data-purgeno>Keep it</button><button class="btn danger" data-purgeyes="${esc(d.job)}">Delete forever</button></div>`
        :`<div class="delbtns"><button class="btn" data-restore="${esc(d.job)}">Restore</button><button class="btn danger" data-purge="${esc(d.job)}">Delete forever</button></div>`):""}</div>`}).join("")}</div></div></section>`;
}
function wireDeletedCard(app){
  app.querySelectorAll("[data-restore]").forEach(b=>b.onclick=()=>{restoreProject(b.dataset.restore);toast(`Job ${b.dataset.restore} restored`);render()});
  app.querySelectorAll("[data-purge]").forEach(b=>b.onclick=()=>{view.purgeJob=b.dataset.purge;render()});
  app.querySelectorAll("[data-purgeno]").forEach(b=>b.onclick=()=>{view.purgeJob=null;render()});
  app.querySelectorAll("[data-purgeyes]").forEach(b=>b.onclick=async()=>{const j=b.dataset.purgeyes;b.disabled=true;await purgeProject(j);view.purgeJob=null;toast(`Job ${j} deleted forever`);render()});
}
function projectList(){
  const map=new Map();
  const get=job=>{if(!map.has(job))map.set(job,{job,rec:null,sheets:[],last:""});return map.get(job)};
  for(const p of projRecords()){const g=get(p.jobNo||"");if(!g.rec||(p.updatedAt||"")>(g.rec.updatedAt||""))g.rec=p;if((p.updatedAt||"")>g.last)g.last=p.updatedAt}
  for(const x of visibleSheets()){const g=get(x.jobNo||"");g.sheets.push(x);if((x.updatedAt||"")>g.last)g.last=x.updatedAt}
  for(const g of map.values()){const src=g.rec||g.sheets[0]||{};g.name=src.project||"";g.location=src.location||"";g.client=src.clientJobNo||"";g.initials=src.initials||""}
  const t=trashedJobs();
  return [...map.values()].filter(g=>!t.has(g.job)).sort((a,b)=>(b.last||"").localeCompare(a.last||""));
}
function projectTitle(g){return g.job?`Job ${g.job}`:"No job number"}
function sheetRowHTML(s){
  const st=statusOf(s);const code=(STRUCTS.find(x=>x[0]===s.structure)||[])[1];const np=(s.photos||[]).length;
  return `<button class="row" data-open="${esc(s.id)}"><span class="pt">${esc(s.pointNo||"—")}</span>
    <span class="meta"><div>${esc(s.structure||"Structure type not set")}${code?` <span class="calc">${code}</span>`:""}</div>
    <div class="sub">${esc(fmtDate(s.date))}${s.initials?" · "+esc(s.initials):""} · ${pipeCount(s)} pipe${pipeCount(s)===1?"":"s"}${np?` · ${np} photo${np===1?"":"s"}`:""}${s.rimToBottom?" · Rim–btm "+esc(s.rimToBottom)+"′":""}${s.updatedByName?" · "+esc(s.updatedByName):""}</div>
    <div style="margin-top:4px;display:flex;gap:6px;flex-wrap:wrap"><span class="chip ${st}">${STATUS_LABEL[st]}</span>${needsBackup(s)?`<span class="chip unsynced">${cloud.on&&cloud.session?"Not uploaded":"Not backed up"}</span>`:""}</div></span>
    <span class="mini" aria-hidden="true">${planSVG(s,{size:44})}</span></button>`;
}
function wireCommon(app){
  app.querySelectorAll("[data-open]").forEach(b=>b.onclick=()=>{view={name:"edit",id:b.dataset.open,slot:null};render();scrollTo(0,0)});
  const ib=$("#installBtn");if(ib)ib.onclick=async()=>{deferredInstall.prompt();await deferredInstall.userChoice.catch(()=>{});deferredInstall=null;render()};
  const bn=$("#bkNew");if(bn)bn.onclick=backupNew;
  const bs=$("#bkSync");if(bs)bs.onclick=()=>syncNow({manual:true});
  const sib=$("#signInBtn");if(sib)sib.onclick=()=>{view={name:"signin"};render();scrollTo(0,0)};
}
function searchBox(ph){return `<div class="tools"><input id="q" type="search" placeholder="${ph}" value="${esc(filter.q)}" aria-label="Search"></div>`}
function wireSearch(app,fn){const qi=$("#q");if(qi)qi.oninput=()=>{filter.q=qi.value;const pos=qi.selectionStart;fn(app);const n=$("#q");n.focus();try{n.setSelectionRange(pos,pos)}catch(e){}}}
const matches=(x,q)=>[x.pointNo,x.location,x.project,x.jobNo,x.initials,x.comments,x.structure].join(" ").toLowerCase().includes(q);

function renderList(app){
  const all=projectList();
  const q=filter.q.trim().toLowerCase();
  const list=all.filter(g=>!q||[g.job,g.name,g.location,g.client].join(" ").toLowerCase().includes(q)||g.sheets.some(x=>matches(x,q)));
  let h=installCardHTML()+signInCardHTML()+backupCardHTML();
  h+=queueCardHTML();
  h+=`<div class="listhead"><h1>Projects</h1></div>`;
  if(all.length)h+=searchBox("Search job, project, location or point…");
  if(!all.length){
    h+=`<div class="empty"><b>No projects yet</b>Tap <strong>New project</strong> and enter the job number and location once. Every structure you add to it gets those details automatically.<div style="margin-top:14px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap"><button class="btn primary" id="npEmpty">New project</button><button class="btn" id="loadEx">Load example (Pt 2853)</button><label class="btn filebtn">Import from office ZIP<input type="file" id="impEmpty" accept=".zip,application/zip"></label></div></div>`;
  }else if(!list.length){
    h+=`<div class="empty"><b>No matches</b>Try a different job number, place or point number.</div>`;
  }else{
    h+=`<div class="projgrid">`;
    for(const g of list){
      const c={draft:0,done:0,signed:0,checked:0};for(const x of g.sheets)c[statusOf(x)]++;
      const waiting=g.sheets.filter(needsBackup).length;
      const hits=q&&!([g.job,g.name,g.location,g.client].join(" ").toLowerCase().includes(q))?g.sheets.filter(x=>matches(x,q)).length:0;
      h+=`<button class="proj" data-proj="${esc(g.job)}">
        <span class="pj">${esc(projectTitle(g))}</span>
        <span class="pn">${esc(g.name||g.location||"No project name yet")}</span>
        ${g.name&&g.location?`<span class="pl">${esc(g.location)}</span>`:""}
        <span class="pc">${g.sheets.length} structure${g.sheets.length===1?"":"s"}${g.last?` · updated ${esc(new Date(g.last).toLocaleDateString([],{month:"numeric",day:"numeric",year:"numeric"}))}`:""}${hits?` · ${hits} match${hits===1?"":"es"}`:""}</span>
        <span class="pchips">${c.draft?`<span class="chip draft">${c.draft} draft</span>`:""}${c.done?`<span class="chip done">${c.done} complete</span>`:""}${c.signed?`<span class="chip signed">${c.signed} signed</span>`:""}${c.checked?`<span class="chip checked">${c.checked} checked</span>`:""}${waiting?`<span class="chip unsynced">${waiting} ${cloud.on&&cloud.session?"not uploaded":"not backed up"}</span>`:""}</span>
      </button>`;
    }
    h+=`</div>`;
  }
  app.innerHTML=h;
  wireSearch(app,renderList);wireCommon(app);
  app.querySelectorAll("[data-proj]").forEach(b=>b.onclick=()=>openProject(b.dataset.proj));
  app.querySelectorAll("[data-queue]").forEach(b=>b.onclick=()=>{view={name:"queue",kind:b.dataset.queue};render();scrollTo(0,0)});
  const le=$("#loadEx");if(le)le.onclick=loadExample;
  const ne=$("#npEmpty");if(ne)ne.onclick=()=>openNewProject();
  const ie=$("#impEmpty");if(ie)ie.onchange=()=>{const f=ie.files[0];ie.value="";if(f)importZip(f)};
  const any=visibleSheets().length;
  setActions([any?{label:"Export",cls:"ghost",fn:()=>{filter.job="";view={name:"export"};render();scrollTo(0,0)}}:null,any?{label:"Print",cls:"ghost",fn:()=>openPrint({job:""})}:null,{label:"New project",cls:"primary",fn:()=>openNewProject()}]);
}
const PROJ_FIELDS=["project","location","clientJobNo"];
function applyProjectFields(){
  for(const rec of projRecords()){
    for(const x of visibleSheets()){
      if((x.jobNo||"")!==(rec.jobNo||""))continue;
      const patch={};for(const k of PROJ_FIELDS)if((x[k]||"")!==(rec[k]||""))patch[k]=rec[k]||"";
      if(Object.keys(patch).length)update(x.id,patch);
    }
  }
}
/* ---------- required information ---------- */
// A project needs these before any structure can be added; a sheet needs these before the rest of it opens.
const PROJECT_REQUIRED=[["job","AEG job no."],["name","Project name"],["location","Location"],["initials","Field initials"]];
const SHEET_REQUIRED=[["date","Date"],["initials","Field initials"],["pointNo","Point no."]];
function projectMissing(g){return PROJECT_REQUIRED.filter(([k])=>!String((g&&g[k])||"").trim()).map(([,l])=>l)}
function sheetMissing(s){return SHEET_REQUIRED.filter(([k])=>!String(s[k]||"").trim()).map(([,l])=>l)}
const listWords=a=>a.length<2?a.join(""):a.slice(0,-1).join(", ")+" and "+a.at(-1);
function openProject(job){filter.q="";filter.job=job;view={name:"project",job};render();scrollTo(0,0)}
function openNewProject(){view={name:"newproject"};render();scrollTo(0,0)}

function renderProject(app){
  const job=view.job||"";
  if(trashedJobs().has(job)){const r=projectRecord(job)||{};const t=r.purged||r.trash||{};toast(`Job ${job} was deleted by ${t.byName||"an admin"}`,5000);view={name:"list"};render();return}const g=projectList().find(x=>x.job===job)||{job,rec:null,sheets:[],name:"",location:"",client:"",initials:""};
  const q=filter.q.trim().toLowerCase();
  const list=g.sheets.filter(x=>!q||matches(x,q)).sort((a,b)=>String(a.pointNo).localeCompare(String(b.pointNo),undefined,{numeric:true}));
  let h=`<div class="edhead"><button class="iconbtn" id="back" style="color:var(--ink)">← Projects</button><h1>${esc(projectTitle(g))}</h1><button class="iconbtn" id="editProj" style="color:var(--ink)">Edit details</button></div>`;
  h+=`<section class="card" style="margin-top:10px"><div class="body projinfo">
    <div><span>Project</span><b>${esc(g.name||"—")}</b></div><div><span>Location</span><b>${esc(g.location||"—")}</b></div>
    <div><span>Client job no.</span><b>${esc(g.client||"—")}</b></div><div><span>Field initials</span><b>${esc(g.initials||"—")}</b></div>
  </div></section>`;
  const pm=projectMissing(g);
  if(pm.length)h+=`<div class="qacard bad"><p><b>Complete the project details</b>Add the ${esc(listWords(pm.map(x=>x.toLowerCase())))} before adding structures.</p><button class="btn primary" id="fixProj">Complete details</button></div>`;
  h+=backupCardHTML();
  h+=`<div class="listhead" style="padding-top:14px"><h2 style="font-family:var(--f-display);font-size:22px;margin:0">${g.sheets.length} structure${g.sheets.length===1?"":"s"}</h2></div>`;
  if(g.sheets.length>6)h+=searchBox("Search point, structure, initials…");
  if(!g.sheets.length)h+=`<div class="empty"><b>No structures yet</b>Tap <strong>New structure</strong>. The job number, project, location and initials fill in automatically.</div>`;
  else if(!list.length)h+=`<div class="empty"><b>No matches</b>Try a different point number.</div>`;
  else h+=`<div class="rows">${list.map(sheetRowHTML).join("")}</div>`;
  if(isAdmin()){const np=g.sheets.reduce((a,x)=>a+(x.photos||[]).length,0);
    h+=view.confirmDelProj?`<div class="confirm" style="margin-top:22px"><p>Delete Job ${esc(job)}${g.name?" ("+esc(g.name)+")":""}? Its ${g.sheets.length} structure${g.sheets.length===1?"":"s"} and ${np} photo${np===1?"":"s"} disappear from everyone's list. It moves to <strong>Menu → Deleted projects</strong> with your name and the time, and an admin can restore it.</p><button class="btn ghost" id="noDelProj">Keep it</button><button class="btn danger" id="yesDelProj">Delete project</button></div>`
      :`<div style="margin-top:22px"><button class="btn danger" id="delProj">Delete project</button></div>`}
  app.innerHTML=h;
  wireSearch(app,renderProject);wireCommon(app);
  const dpj=$("#delProj");if(dpj)dpj.onclick=()=>{view.confirmDelProj=true;render()};
  const npj=$("#noDelProj");if(npj)npj.onclick=()=>{view.confirmDelProj=false;render()};
  const ypj=$("#yesDelProj");if(ypj)ypj.onclick=()=>{trashProject(job);toast(`Job ${job} deleted. Restore it from Menu → Deleted projects.`,5000);filter.q="";view={name:"list"};render();scrollTo(0,0)};
  $("#back").onclick=()=>{filter.q="";view={name:"list"};render();scrollTo(0,0)};
  $("#editProj").onclick=()=>{view={name:"newproject",editJob:job};render();scrollTo(0,0)};
  const fp=$("#fixProj");if(fp)fp.onclick=()=>{view={name:"newproject",editJob:job};render();scrollTo(0,0)};
  setActions([g.sheets.length?{label:"Export",cls:"ghost",fn:()=>{filter.job=job;view={name:"export"};render();scrollTo(0,0)}}:null,g.sheets.length?{label:"Print",cls:"ghost",fn:()=>openPrint({job})}:null,pm.length?{label:"Complete details",cls:"primary",fn:()=>{view={name:"newproject",editJob:job};render();scrollTo(0,0)}}:{label:"New structure",cls:"primary",fn:()=>newSheet(job)}]);
}

function renderNewProject(app){
  const editing=view.editJob!==undefined;const job=editing?view.editJob:"";
  const g=editing?(projectList().find(x=>x.job===job)||{}):{};
  const last=projectList().find(x=>x.initials)||{};
  const v=k=>esc(editing?(g[k]||""):"");
  app.innerHTML=`<div class="edhead"><button class="iconbtn" id="back" style="color:var(--ink)">← ${editing?esc(projectTitle({job})):"Projects"}</button><h1>${editing?"Project details":"New project"}</h1></div>
   <section class="card" style="margin-top:14px;max-width:640px"><h2>Job${editing?" <small>Changes apply to every structure in this project</small>":""}</h2><form class="body" id="npForm" novalidate>
     <div class="grid2"><label class="f"><span>AEG job no. *</span><input id="npJob" inputmode="decimal" class="num" value="${esc(job)}" placeholder="e.g. 3083" required></label>
       <label class="f"><span>Client job no.</span><input id="npClient" value="${v("client")}"></label></div>
     <label class="f"><span>Project name *</span><input id="npName" value="${v("name")}" placeholder="e.g. Vermont Ave under I-57"></label>
     <label class="f"><span>Location *</span><input id="npLoc" value="${v("location")}" placeholder="e.g. IL 53 + Boughton Rd"></label>
     <label class="f"><span>Field initials *</span><input id="npInit" value="${esc(editing?(g.initials||""):(last.initials||""))}" placeholder="e.g. SS+KC+OM"></label>
     <p class="hint" style="margin:0;color:var(--muted);font-size:13px">* Required before any structure can be added.</p>
     <div class="warnline" id="npErr" hidden></div>
     <button class="btn primary" type="submit">${editing?"Save details":"Create project"}</button>
   </form></section>`;
  setActions([]);
  $("#back").onclick=()=>{if(editing)openProject(job);else{view={name:"list"};render()}};
  try{(editing?$("#npName"):$("#npJob")).focus()}catch(e){}
  $("#npForm").onsubmit=async e=>{
    e.preventDefault();const err=$("#npErr");err.hidden=true;
    const nj=$("#npJob").value.trim(),d={project:$("#npName").value.trim(),location:$("#npLoc").value.trim(),clientJobNo:$("#npClient").value.trim(),initials:$("#npInit").value.trim()};
    const need=[[nj,"#npJob","AEG job no."],[d.project,"#npName","project name"],[d.location,"#npLoc","location"],[d.initials,"#npInit","field initials"]];
    for(const [,sel] of need)$(sel).classList.remove("missing");
    const miss=need.filter(([v])=>!v);
    if(miss.length){for(const [,sel] of miss)$(sel).classList.add("missing");err.textContent=`Fill in the ${listWords(miss.map(m=>m[2]))}.`;err.hidden=false;$(miss[0][1]).focus();return}
    const exists=projectList().find(x=>x.job===nj);
    if(nj!==job){const dr=projectRecord(nj);if(dr&&dr.trash&&!dr.purged){$("#npJob").classList.add("missing");err.textContent=`Job ${nj} is in Deleted projects (deleted by ${dr.trash.byName} on ${fmtWhen(dr.trash.at)}). ${isAdmin()?"Restore it from Menu → Deleted projects":"Ask an admin to restore it"} instead of starting it again.`;err.hidden=false;return}}
    if(!editing&&exists){toast(`Job ${nj} already exists. Opened it.`);openProject(nj);return}
    if(editing&&nj!==job&&exists){err.textContent=`Job ${nj} already exists. Use a different number.`;err.hidden=false;return}
    let rec=editing?projectRecord(job):null;if(rec&&isTrashed(rec))rec=null;
    if(!rec){const now=new Date().toISOString();rec={id:rid("p_"),kind:"project",jobNo:nj,photos:[],createdAt:now,updatedAt:now};sheets[rec.id]=rec}
    update(rec.id,Object.assign({jobNo:nj},d),{now:true});
    if(editing){ // a new job number moves every structure; project details follow the project record
      if(nj!==job)for(const x of visibleSheets().filter(x=>(x.jobNo||"")===job))update(x.id,{jobNo:nj},{now:true});
      applyProjectFields();flushSaves();
      toast("Project details saved");
    }else toast(`Project ${nj} created`);
    openProject(nj);
  };
}
function newSheet(job){
  if(job===undefined)job=view.name==="edit"&&sheets[view.id]?(sheets[view.id].jobNo||""):(view.name==="project"?view.job:"");
  const g=projectList().find(x=>x.job===job);
  const pm=projectMissing(g||{job});
  if(pm.length){toast(`Complete the project details first: ${listWords(pm).replace(/\.$/,"")}.`,5000);view={name:"newproject",editJob:job};render();scrollTo(0,0);return}
  const base=g?{jobNo:g.job,project:g.name,location:g.location,clientJobNo:g.client,initials:g.initials,sheetOf:(g.sheets[0]||{}).sheetOf}:null;
  const s=blankSheet(base);sheets[s.id]=s;update(s.id,{},{now:true});
  view={name:"edit",id:s.id,slot:null};render();scrollTo(0,0);
}
function loadExample(){
  const s=Object.assign(blankSheet(),{location:"IL 53 + Boughton Rd",jobNo:"3083",initials:"SS+KC+OM",date:"2026-09-28",pointNo:"2853",checkedBy:"SS CM CC",checkedDate:"2026-09-28",
    structure:"Storm Sewer MH",lid:"Closed",lidText:"STORM",shape:"Round",shapeDims:"2′",condition:"Good",construction:"Precast Sections",rimToBottom:"3.15",rimToBottomNote:"top of debris",status:"done",
    pipes:{NE:{size:"10",mat:"RCP",inv:"2.5"},W:{size:"12",mat:"RCP",inv:"3.1",tpipe:"1.9"},E:{size:"12",mat:"RCP",inv:"3.1"},S:{size:"12",mat:"RCP",inv:"2.8",invNote:"debris"}}});
  sheets[s.id]=s;update(s.id,{},{now:true});render();toast("Example sheet loaded");
}

function radios(name,opts,val){
  return `<div class="opts" role="radiogroup">${opts.map(o=>{const label=Array.isArray(o)?o[0]:o,code=Array.isArray(o)?o[1]:"";
    return `<label class="opt"><input type="radio" name="${name}" value="${esc(label)}"${label===val?" checked":""}><span>${esc(label)}${code?` <em>${code}</em>`:""}</span></label>`}).join("")}</div>`;
}
function field(key,label,val,{num:isNum=false,type="text",ph="",hint=""}={}){
  return `<label class="f"><span>${label}</span><input id="f_${key}" data-k="${key}" type="${type}"${isNum?' inputmode="decimal" class="num"':""} value="${esc(val)}" placeholder="${esc(ph)}" autocomplete="off">${hint?`<span class="hint">${hint}</span>`:""}</label>`;
}

function photoBodyHTML(s){
  const ps=s.photos||[];
  let h=`<div class="photobar">
    <label class="f"><span>Tag next photo as</span><select id="ptag">${PHOTO_TAGS.map(t=>`<option${t===nextTag?" selected":""}>${t}</option>`).join("")}</select></label>
    <label class="btn primary" for="camIn">Take photo</label><input id="camIn" type="file" accept="image/*" capture="environment">
    <label class="btn" for="galIn">From gallery</label><input id="galIn" type="file" accept="image/*" multiple>
  </div>`;
  if(!ps.length)h+=`<div class="empty" style="padding:18px">No photos yet. <strong>Take photo</strong> opens the camera.</div>`;
  else h+=`<div class="photogrid">${ps.map(p=>`<button class="ph" data-photo="${esc(p.key)}"><img alt="${esc(p.tag)} photo" data-key="${esc(p.key)}"${urlCache.has(p.key)?` src="${urlCache.get(p.key)}"`:""}><div class="cap">${esc(p.tag)}<small>${esc(p.note||new Date(p.takenAt).toLocaleString([],{month:"numeric",day:"numeric",hour:"numeric",minute:"2-digit"}))}</small></div></button>`).join("")}</div>
    <div><button class="btn ghost" id="dlSheetPhotos">Share this sheet's photos (ZIP)</button></div>`;
  return h;
}
function wirePhotos(s){
  const box=$("#photos");if(!box)return;
  const tg=$("#ptag");if(tg)tg.onchange=()=>{nextTag=tg.value};
  for(const id of ["camIn","galIn"]){const inp=document.getElementById(id);if(inp)inp.onchange=async()=>{const files=[...inp.files];inp.value="";await addPhotos(s.id,files,nextTag)}}
  box.querySelectorAll("[data-photo]").forEach(b=>b.onclick=()=>{view.photo=b.dataset.photo;view.photoConfirm=false;renderLightbox()});
  const dz=$("#dlSheetPhotos");if(dz)dz.onclick=()=>buildZip([s],`J${clean(s.jobNo)}_Pt${clean(s.pointNo)}_photos.zip`,{csv:false});
  hydrateImgs(box);
}

function renderLightbox(){
  const lb=$("#lb");const s=sheets[view.id];const p=s&&(s.photos||[]).find(x=>x.key===view.photo);
  if(!p){lb.innerHTML="";view.photo=null;document.body.style.overflow="";return}
  const i=s.photos.indexOf(p);
  lb.innerHTML=`<div class="lightbox" role="dialog" aria-label="Photo">
    <div class="imgwrap"><img alt="${esc(p.tag)}" data-key="${esc(p.key)}"${urlCache.has(p.key)?` src="${urlCache.get(p.key)}"`:""}></div>
    <div class="lbpanel">
      <div class="lbrow">
        <label class="f"><span>Tag</span><select id="lbTag">${PHOTO_TAGS.map(t=>`<option${t===p.tag?" selected":""}>${t}</option>`).join("")}</select></label>
        <label class="f"><span>Note</span><input id="lbNote" value="${esc(p.note||"")}" placeholder="e.g. crack at 2nd riser joint"></label>
      </div>
      <div class="progress">${esc(photoName(s,p,i))}</div>
      ${view.photoConfirm?`<div class="confirm" style="margin:0"><p>Delete this photo from the device?</p><button class="btn ghost" id="lbKeep">Keep</button><button class="btn danger" id="lbYes">Delete photo</button></div>`:""}
      <div class="lbrow" style="justify-content:space-between">
        ${isLocked(s)?"<span></span>":`<button class="btn danger" id="lbDel">Delete</button>`}
        <span style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn" id="lbDl">Share / save</button><button class="btn primary" id="lbClose">Done</button></span>
      </div>
    </div></div>`;
  document.body.style.overflow="hidden";hydrateImgs(lb);
  const setP=patch=>update(s.id,{photos:(sheets[s.id].photos||[]).map(x=>x.key===p.key?{...x,...patch}:x)});
  $("#lbTag").onchange=e=>setP({tag:e.target.value});
  $("#lbNote").oninput=e=>setP({note:e.target.value});
  const close=()=>{view.photo=null;lb.innerHTML="";document.body.style.overflow="";refreshPhotos(s.id)};
  $("#lbClose").onclick=close;
  lb.querySelector(".imgwrap").onclick=e=>{if(e.target.tagName!=="IMG")close()};
  $("#lbDl").onclick=async()=>{const b=await getPhotoBlob(p.key);if(!b){toast("Photo file missing.");return}const cur=(sheets[s.id].photos||[]).find(x=>x.key===p.key)||p;deliver(b,photoName(sheets[s.id],cur,i))};
  const ld=$("#lbDel");if(ld)ld.onclick=()=>{view.photoConfirm=true;renderLightbox()};
  if(isLocked(s)){$("#lbTag").disabled=true;$("#lbNote").disabled=true}
  const k=$("#lbKeep");if(k)k.onclick=()=>{view.photoConfirm=false;renderLightbox()};
  const y=$("#lbYes");if(y)y.onclick=()=>{update(s.id,{photos:(sheets[s.id].photos||[]).filter(x=>x.key!==p.key)},{now:true});dbDelPhoto(p.key).catch(()=>{});cloudRemovePhotos([`${s.id}/${p.key}.jpg`]);if(urlCache.has(p.key)){URL.revokeObjectURL(urlCache.get(p.key));urlCache.delete(p.key)}view.photoConfirm=false;close();toast("Photo deleted")};
}
document.addEventListener("keydown",e=>{if(e.key==="Escape"&&view.photo){const b=$("#lbClose");if(b)b.click()}});

function renderEdit(app){
  const s=sheets[view.id];const st=statusOf(s);
  let h=`<div class="edhead"><button class="iconbtn" id="back" style="color:var(--ink)">← ${esc(projectTitle({job:s.jobNo||""}))}</button>
    <h1>Point <span id="hdrPt">${esc(s.pointNo||"—")}</span></h1><span class="chip ${st}" id="hdrChip">${STATUS_LABEL[st]}</span><button class="iconbtn" id="printOne" style="color:var(--ink)">Print</button></div>
    <div class="saved" id="saved">Saved on device</div>${qaBannerHTML(s)}<fieldset class="lockfs"${isLocked(s)?" disabled":""}><div class="edgrid">`;
  h+=`<section class="card"><h2>Job <small>From the project</small></h2><div class="body">
    <div class="projinfo"><div><span>AEG job no.</span><b>${esc(s.jobNo||"—")}</b></div><div><span>Client job no.</span><b>${esc(s.clientJobNo||"—")}</b></div>
      <div><span>Project</span><b>${esc(s.project||"—")}</b></div><div><span>Location</span><b>${esc(s.location||"—")}</b></div></div>
    <div><button class="btn ghost" id="editProjFromSheet" type="button">Edit project details</button></div>
    <div class="grid2">${field("initials","Field initials *",s.initials,{ph:"SS+KC+OM"})}${field("date","Date *",s.date,{type:"date"})}</div>
    <div class="grid2">${field("sheetNo","Sheet",s.sheetNo,{num:true})}${field("sheetOf","Of",s.sheetOf,{num:true})}</div>
    <div class="warnline" id="gateNote" hidden></div></div></section>`;
  h+=`<section class="card"><h2>Point &amp; rim</h2><div class="body">
    <div class="grid2">${field("pointNo","Point no. *",s.pointNo,{num:true})}${field("rim","Rim elevation",s.rim,{num:true,ph:"optional, ft",hint:"Enter to get invert elevations"})}</div>
    <div class="grid2">${field("rimToBottom","Rim to bottom of structure (ft)",s.rimToBottom,{num:true})}${field("rimToBottomNote","Bottom note",s.rimToBottomNote,{ph:"e.g. top of debris"})}</div>
    <div class="calc" id="bottomElev">${elev(s.rim,s.rimToBottom)?`Bottom EL: ${elev(s.rim,s.rimToBottom)}`:""}</div></div></section>`;
  h+=`<section class="card"><h2>Structure type <small>with code</small></h2><div class="body">${radios("structure",STRUCTS,s.structure)}
    ${s.structure==="Other"?field("structureOther","Describe",s.structureOther):""}${field("insideDim","Structure inside dimension",s.insideDim,{ph:"e.g. 4′ dia"})}</div></section>`;
  h+=`<section class="card"><h2>Lid</h2><div class="body"><div class="group"><div class="gl">Lid type</div>${radios("lid",LIDS,s.lid)}</div>
    ${field("lidText","Text on lid",s.lidText,{ph:"STORM, SANITARY…"})}<div class="group"><div class="gl">Shape / size</div>${radios("shape",SHAPES,s.shape)}</div>
    ${s.shape?field("shapeDims",s.shape==="Round"?"Diameter":"Dimensions",s.shapeDims,{ph:s.shape==="Round"?"2′":"2′ × 3′"}):""}</div></section>`;
  h+=`<section class="card"><h2>Condition &amp; construction</h2><div class="body"><div class="group"><div class="gl">Condition</div>${radios("condition",CONDS,s.condition)}</div>
    <div class="group"><div class="gl">Construction</div>${radios("construction",CONSTR,s.construction)}</div>
    ${s.construction==="Other"?field("constructionOther","Describe",s.constructionOther):""}</div></section>`;
  if(!cloud.on)h+=`<section class="card"><h2>Check</h2><div class="body"><div class="grid2">${field("checkedBy","Checked by",s.checkedBy,{ph:"initials"})}${field("checkedDate","Check date",s.checkedDate,{type:"date"})}</div></div></section>`;

  const sel=view.slot;const p=sel?((s.pipes||{})[sel]||{}):null;
  h+=`<section class="card full"><h2>Pipes <small>Depths in feet below rim</small></h2><div class="body"><div class="plan">
    <div id="planBox">${planBoxHTML(s,sel)}</div><div class="pipeform">`;
  if(!sel)h+=`<h3>Tap a direction</h3><p class="calc" style="margin:0;font-family:var(--f-body);font-size:14px">The ring matches the circle on the paper sheet, north up. Tap NE, S, W and so on to enter that pipe's size, material, invert and depths.</p>`;
  else{
    h+=`<h3>${sel} pipe <small>${SLOTS.find(x=>x[0]===sel)[1]}° from north</small></h3><div class="body">
      <div class="grid2"><label class="f"><span>Size (in)</span><input id="p_size" data-p="size" inputmode="decimal" class="num" value="${esc(p.size||"")}" placeholder="12"></label>
      <label class="f"><span>Material</span><select id="p_mat" data-p="mat"><option value=""></option>${MATS.map(m=>`<option${m===p.mat?" selected":""}>${m}</option>`).join("")}</select></label></div>
      ${["inv","tpipe","twater","tdebris"].map(k=>{const lab={inv:"Inv",tpipe:"T/Pipe",twater:"T/Water",tdebris:"T/Debris"}[k];const e=elev(s.rim,p[k]);
        return `<div class="grid2"><label class="f"><span>${lab} (ft)</span><input id="p_${k}" data-p="${k}" inputmode="decimal" class="num" value="${esc(p[k]||"")}"><span class="calc" data-elev="${k}">${e?`EL: ${e}`:""}</span></label>
        <label class="f"><span>${lab} note</span><input id="p_${k}Note" data-p="${k}Note" value="${esc(p[k+"Note"]||"")}" placeholder="${k==="inv"?"e.g. debris":""}"></label></div>`}).join("")}
      <div id="pipeWarn" style="display:grid;gap:8px">${warnsHTML(s,sel)}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn ghost" id="clearPipe">Clear ${sel} pipe</button><button class="btn ghost" id="donePipe">Done</button></div></div>`;
  }
  h+=`</div></div></div></section>`;
  h+=`<section class="card full"><h2>Photos <small id="photoCount">${(s.photos||[]).length} on this sheet</small></h2><div class="body" id="photos">${photoBodyHTML(s)}</div></section>`;
  h+=`<section class="card full"><h2>Comments</h2><div class="body"><label class="f"><span>Notes</span><textarea id="f_comments" data-k="comments" placeholder="e.g. Unable to obtain info for S pipe due to debris">${esc(s.comments)}</textarea></label></div></section></div></fieldset>`;
  h+=qaPanelHTML(s);
  const np=(s.photos||[]).length;
  h+=view.confirmDelete?`<div class="confirm"><p>Delete point ${esc(s.pointNo||"(no number)")}${np?` and its ${np} photo${np===1?"":"s"}`:""} from this device? This can't be undone.</p><button class="btn ghost" id="noDel">Keep it</button><button class="btn danger" id="yesDel">Delete sheet</button></div>`
    :(isLocked(s)?"":`<div style="margin-top:18px"><button class="btn danger" id="del">Delete sheet</button></div>`);
  app.innerHTML=h;

  wirePhotos(s);if(view.photo)renderLightbox();
  applyGate(s);
  $("#back").onclick=()=>openProject(s.jobNo||"");
  $("#printOne").onclick=()=>{flushSaves();openPrint({only:s.id})};
  $("#editProjFromSheet").onclick=()=>{flushSaves();view={name:"newproject",editJob:s.jobNo||""};render();scrollTo(0,0)};
  // Typing updates derived values in place; never redraw the whole screen on blur, or the next tap is lost.
  app.querySelectorAll("[data-k]").forEach(el=>{
    el.addEventListener("input",()=>{update(s.id,{[el.dataset.k]:el.value});refreshDerived(s)});
  });
  app.querySelectorAll("input[type=radio]").forEach(el=>el.addEventListener("change",()=>{update(s.id,{[el.name]:el.value});rerender()}));
  app.querySelectorAll("[data-p]").forEach(el=>{
    const ev=el.tagName==="SELECT"?"change":"input";
    el.addEventListener(ev,()=>{const pipes={...(s.pipes||{})};pipes[sel]={...(pipes[sel]||{}),[el.dataset.p]:el.value};update(s.id,{pipes});refreshDerived(s)});
  });
  wireSlots(app);
  const cp=$("#clearPipe");if(cp)cp.onclick=()=>{const pipes={...(s.pipes||{})};delete pipes[sel];update(s.id,{pipes});view.slot=null;rerender()};
  const dp=$("#donePipe");if(dp)dp.onclick=()=>{view.slot=null;rerender()};
  const del=$("#del");if(del)del.onclick=()=>{view.confirmDelete=true;rerender()};
  const nd=$("#noDel");if(nd)nd.onclick=()=>{view.confirmDelete=false;rerender()};
  const yd=$("#yesDel");if(yd)yd.onclick=async()=>{if(cloud.on)addTomb(s);for(const p of (s.photos||[]))dbDelPhoto(p.key).catch(()=>{});clearTimeout(saveTimers.get(s.id));saveTimers.delete(s.id);delete sheets[s.id];await dbDelSheet(s.id).catch(()=>{});openProject(s.jobNo||"");toast("Sheet deleted")};
  wireQA(s);
  const back={label:`Back to ${projectTitle({job:s.jobNo||""})}`,cls:"primary",fn:()=>openProject(s.jobNo||"")};
  setActions([{label:"Next structure",cls:"ghost",fn:()=>newSheet()},
    st==="draft"?{label:"Mark complete",cls:"primary",fn:()=>markComplete(s)}
    :back]);
}
function planBoxHTML(s,sel){
  return `${planSVG(s,{interactive:true,sel})}<div class="pipelist">${SLOTS.filter(([k])=>hasData((s.pipes||{})[k])).map(([k])=>{const x=s.pipes[k];return `<button data-slot="${k}">${k} · ${esc(x.size||"?")}″ ${esc(x.mat||"")} @ ${esc(x.inv||"?")}</button>`}).join("")}</div>`;
}
function warnsHTML(s,sel){
  if(!sel)return "";const p=(s.pipes||{})[sel]||{};
  const inv=num(p.inv),tp=num(p.tpipe),sz=num(p.size),rb=num(s.rimToBottom);const warns=[];
  if(inv!==null&&tp!==null&&tp>=inv)warns.push("T/Pipe should be less than Inv (both measured down from rim).");
  if(inv!==null&&rb!==null&&inv>rb+0.05)warns.push(`Invert ${inv} is deeper than rim-to-bottom ${rb}.`);
  if(inv!==null&&tp!==null&&sz!==null&&tp<inv){const od=(inv-tp)*12;if(Math.abs(od-sz)>6)warns.push(`Inv − T/Pipe = ${od.toFixed(1)}″, far from the ${sz}″ size. Check readings.`)}
  return warns.map(w=>`<div class="warnline">${esc(w)}</div>`).join("");
}
function wireSlots(root){
  root.querySelectorAll("[data-slot]").forEach(el=>{
    const go=()=>{view.slot=el.dataset.slot;rerender();const f=$("#p_size");if(f)f.focus({preventScroll:true});const pf=$(".pipeform");if(pf&&innerWidth<620)pf.scrollIntoView({behavior:"smooth",block:"start"})};
    el.addEventListener("click",go);el.addEventListener("keydown",e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();go()}});
  });
}
// Sections after "Job" and "Point & rim" stay closed until the sheet's required header is filled in.
function applyGate(s){
  const miss=isLocked(s)?[]:sheetMissing(s);
  const secs=[...document.querySelectorAll("#app .edgrid > section")].slice(2);
  for(const sec of secs){sec.classList.toggle("gated",!!miss.length);if(miss.length)sec.setAttribute("inert","");else sec.removeAttribute("inert")}
  const n=$("#gateNote");if(n){n.hidden=!miss.length;n.textContent=miss.length?`Fill in the ${listWords(miss.map(x=>x.toLowerCase()))} to open the rest of the sheet.`:""}
  for(const [k] of SHEET_REQUIRED){const el=document.getElementById("f_"+k);if(el)el.classList.toggle("missing",!String(s[k]||"").trim())}
}
function refreshDerived(s){
  if(view.name!=="edit"||view.id!==s.id)return;
  applyGate(s);
  const st=statusOf(s);
  const hp=$("#hdrPt");if(hp)hp.textContent=s.pointNo||"—";
  const hc=$("#hdrChip");if(hc){hc.className="chip "+st;hc.textContent=STATUS_LABEL[st]}
  const be=$("#bottomElev");if(be){const e=elev(s.rim,s.rimToBottom);be.textContent=e?`Bottom EL: ${e}`:""}
  const sel=view.slot;const p=sel?((s.pipes||{})[sel]||{}):{};
  document.querySelectorAll("[data-elev]").forEach(el=>{const e=elev(s.rim,p[el.dataset.elev]);el.textContent=e?`EL: ${e}`:""});
  const pw=$("#pipeWarn");if(pw)pw.innerHTML=warnsHTML(s,sel);
  const pb=$("#planBox");if(pb){pb.innerHTML=planBoxHTML(s,sel);wireSlots(pb)}
}
function rerender(){const y=scrollY;const id=document.activeElement&&document.activeElement.id;render();scrollTo(0,y);if(id){const el=document.getElementById(id);if(el&&el.tagName!=="BUTTON"&&el.type!=="file")try{el.focus({preventScroll:true})}catch(e){}}}

/* ---------- export / import ---------- */
function toCSV(list){
  const cols=["Job No","Client Job No","Project","Location","Field Initials","Date","Sheet","Of","Point No","Rim Elev","Structure","Structure Code","Lid Type","Text on Lid","Lid Shape","Lid Size","Condition","Construction","Inside Dim","Rim to Bottom (ft)","Bottom Note","Pipe Dir","Size (in)","Material","Inv (ft)","Inv Elev","Inv Note","T/Pipe (ft)","T/Water (ft)","T/Debris (ft)","Photos","Comments","Checked By","Check Date","Status","Signed By","Signed Date","Supervisor Comment"];
  const q=v=>{v=String(v==null?"":v);return /[",\n]/.test(v)?`"${v.replace(/"/g,'""')}"`:v};
  const rows=[cols];
  for(const s of list){
    const code=(STRUCTS.find(x=>x[0]===s.structure)||[])[1]||"";
    const base=[s.jobNo,s.clientJobNo,s.project,s.location,s.initials,s.date,s.sheetNo,s.sheetOf,s.pointNo,s.rim,s.structure==="Other"?s.structureOther:s.structure,code,s.lid,s.lidText,s.shape,s.shapeDims,s.condition,s.construction==="Other"?s.constructionOther:s.construction,s.insideDim,s.rimToBottom,s.rimToBottomNote];
    const q=s.qa||{};
    const tail=[(s.photos||[]).length,s.comments,s.checkedBy,s.checkedDate,STATUS_LABEL[statusOf(s)],isSigned(s)?q.byName||"":"",isSigned(s)&&q.at?q.at.slice(0,10):"",isSigned(s)?q.comment||"":""];
    const ps=SLOTS.map(([k])=>[k,(s.pipes||{})[k]]).filter(([,p])=>hasData(p));
    if(!ps.length)rows.push([...base,"","","","","","","","","",...tail]);
    for(const [k,p] of ps)rows.push([...base,k,p.size,p.mat,p.inv,elev(s.rim,p.inv)||"",p.invNote,p.tpipe,p.twater,p.tdebris,...tail]);
  }
  return "﻿"+rows.map(r=>r.map(q).join(",")).join("\r\n");
}
async function buildZip(list,filename,{csv=true,backup=true}={}){
  if(!window.JSZip){toast("ZIP tool didn't load.");return}
  flushSaves();
  const zip=new JSZip();const total=list.reduce((a,s)=>a+(s.photos||[]).length,0);let n=0,miss=0;const paths={};
  for(const s of list){
    const dir=`photos/Pt${clean(s.pointNo)||"none"}${s.structure?"_"+clean(s.structure):""}`;
    for(const [i,p] of (s.photos||[]).entries()){
      toast(`Packing photo ${n+miss+1} of ${total}…`,10000);
      const b=await getPhotoBlob(p.key);
      if(b){const path=`${dir}/${photoName(s,p,i)}`;zip.file(path,b);paths[p.key]=path;n++}else miss++;
    }
  }
  if(csv)zip.file("invert-sheets.csv",toCSV(list));
  if(backup)zip.file("sheets.json",JSON.stringify({app:"invert-sheets",version:1,exportedAt:new Date().toISOString(),sheets:list,photoPaths:paths},null,1));
  toast("Building ZIP…",10000);
  const blob=await zip.generateAsync({type:"blob",compression:"STORE"});
  toast(miss?`${n} photos packed, ${miss} missing`:"ZIP ready");
  const ok=await deliver(blob,filename);
  if(ok&&backup&&!miss){await markExported(list);toast(`Backed up ${list.length} sheet${list.length===1?"":"s"}`)}
  else if(ok&&backup&&miss)toast(`${miss} photo${miss===1?" was":"s were"} missing, so these sheets stay marked as not backed up.`,5000);
  return ok;
}
async function importZip(file){
  if(!window.JSZip){toast("ZIP tool didn't load.");return}
  try{
    toast("Reading ZIP…",10000);
    const zip=await JSZip.loadAsync(file);
    const meta=zip.file("sheets.json");
    if(!meta){toast("That ZIP has no sheets.json. Use a ZIP exported from AEG Invert Sheet.",5000);return}
    const data=JSON.parse(await meta.async("string"));
    let added=0,updated=0,skipped=0,photos=0;
    for(const s of (data.sheets||[])){
      if(!s||!s.id)continue;
      const cur=sheets[s.id];
      if(cur&&(cur.updatedAt||"")>=(s.updatedAt||"")){skipped++;continue}
      for(const p of (s.photos||[])){
        const path=(data.photoPaths||{})[p.key];const f=path&&zip.file(path);
        if(f){const exists=await dbGetPhoto(p.key).catch(()=>null);if(!exists){await dbPutPhoto(p.key,new Blob([await f.async("arraybuffer")],{type:"image/jpeg"}));photos++}}
      }
      delete s.syncedAt;delete s.pushAgain;sheets[s.id]=s;await dbPutSheet(s);cur?updated++:added++;
    }
    render();
    toast(`Imported: ${added} new, ${updated} updated, ${skipped} already current · ${photos} photos`,5000);
  }catch(e){toast("Couldn't read that file. Pick a ZIP exported from AEG Invert Sheet.",5000)}
}

function renderExport(app){
  const all=visibleSheets();const jobs=[...new Set(all.map(s=>s.jobNo||""))].sort();const job=filter.job;
  const list=all.filter(s=>!job||s.jobNo===job).sort((a,b)=>String(a.pointNo).localeCompare(String(b.pointNo),undefined,{numeric:true}));
  const nPhotos=list.reduce((a,s)=>a+(s.photos||[]).length,0);
  const stem=`invert-sheets${job?"-job-"+clean(job):""}-${today()}`;
  app.innerHTML=`<div class="edhead"><button class="iconbtn" id="back" style="color:var(--ink)">← ${filter.job?esc(projectTitle({job:filter.job})):"Projects"}</button><h1>Export</h1></div>
   <section class="card" style="margin-top:14px"><h2>Send to the office</h2><div class="body">
   <label class="f"><span>Job</span><select id="exjob"><option value="">All jobs (${all.length} sheets)</option>${jobs.filter(j=>j).map(j=>`<option value="${esc(j)}"${j===job?" selected":""}>Job ${esc(j||"(none)")}</option>`).join("")}</select></label>
   <div class="calc">${list.length} sheet${list.length===1?"":"s"} · ${nPhotos} photo${nPhotos===1?"":"s"} · about ${fmtSize(sizeOf(list))}</div>
   <div class="menu">
     <button class="btn primary" id="exZip">Share job package (ZIP: photos + CSV + backup)</button>
     <button class="btn" id="exCsv">Share CSV only</button>
   </div>
   <p class="hint" style="margin:0;color:var(--muted);font-size:14px">Share opens your device's share sheet: email, Google Drive, OneDrive, Teams, Files. The office can open the same ZIP in this app (Backup → Import) to see every sheet with its photos.</p>
   </div></section>`;
  $("#back").onclick=()=>{if(filter.job)openProject(filter.job);else{view={name:"list"};render()}};
  $("#exjob").onchange=e=>{filter.job=e.target.value;renderExport(app)};
  $("#exZip").onclick=()=>buildZip(list,stem+".zip");
  $("#exCsv").onclick=()=>deliver(new Blob([toCSV(list)],{type:"text/csv"}),stem+".csv");
  setActions([]);
}

async function renderMenu(app){
  const all=visibleSheets();const nPhotos=all.reduce((a,s)=>a+(s.photos||[]).length,0);
  app.innerHTML=`<div class="edhead"><button class="iconbtn" id="back" style="color:var(--ink)">← Projects</button><h1>Menu</h1></div>
   <div style="margin-top:14px"><button class="btn primary" id="mNewProj" style="width:100%">+ New project</button></div>
   ${installCardHTML()}
   ${accountCardHTML()}
   <section class="card" style="margin-top:14px"><h2>Backup</h2><div class="body"><div class="menu">
     ${(()=>{const st=backupStats();return st.list.length?`<button class="btn primary" id="bkNew2">Back up new work (${st.list.length} sheet${st.list.length===1?"":"s"}, about ${fmtSize(st.bytes)})</button>`:`<div class="calc" style="font-family:var(--f-body);font-size:14px;color:var(--ok)">Everything on this device is backed up.</div>`})()}
     <button class="btn${backupStats().list.length?"":" primary"}" id="bkAll">Back up everything (${all.length} sheet${all.length===1?"":"s"}, ${nPhotos} photo${nPhotos===1?"":"s"}, about ${fmtSize(sizeOf(all))})</button>
     <label class="btn filebtn">Import a ZIP from another device<input type="file" id="imp" accept=".zip,application/zip"></label>
   </div><p style="margin:0;color:var(--muted);font-size:14px">${cloud.on&&cloud.session?"Sheets upload to the shared database automatically. A ZIP backup is an extra copy you can keep or send to a client.":"Sheets and photos live only on this device until you export them. Back up at the end of each day."} Importing keeps whichever copy of a sheet was edited last.</p></div></section>
   <section class="card" style="margin-top:14px"><h2>Backup reminder</h2><div class="body">
     <label class="ck2"><input type="checkbox" id="rmOn"${remindPrefs().on?" checked":""}> Remind me to back up after</label>
     <label class="f" style="max-width:220px"><span>Time</span><input type="time" id="rmTime" value="${remindPrefs().time}"></label>
     <p style="margin:0;color:var(--muted);font-size:14px">After this time, the sheet list shows a reminder until all of the day's work is backed up. It also shows if anything has gone unbacked for 20 hours.</p>
   </div></section>
   ${deletedCardHTML()}
   <section class="card" style="margin-top:14px"><h2>This device</h2><div class="body"><div class="storage" id="stor" style="margin:0">Checking storage…</div>
   <div class="calc">App version ${APP_VERSION} · ${isStandalone()?"installed":"running in browser"}</div>
   <div><button class="btn ghost" id="chkUpd">Check for updates</button></div></div></section>`;
  $("#back").onclick=()=>{view={name:"list"};render()};
  $("#bkAll").onclick=()=>buildZip(all,`AEG-backup-all-${today()}.zip`);
  const b2=$("#bkNew2");if(b2)b2.onclick=backupNew;
  const ro=$("#rmOn"),rt=$("#rmTime");
  ro.onchange=()=>{saveRemind({on:ro.checked,time:rt.value||"16:00"});toast(ro.checked?`Reminder on, after ${fmtTime(rt.value||"16:00")}`:"Reminder off")};
  rt.onchange=()=>{if(/^\d\d:\d\d$/.test(rt.value)){saveRemind({on:ro.checked,time:rt.value});toast(`Reminder set for ${fmtTime(rt.value)}`)}};
  wireAccountCard();
  $("#mNewProj").onclick=()=>openNewProject();
  wireDeletedCard(app);
  const cu=$("#chkUpd");if(cu)cu.onclick=async()=>{
    if(!swReg){toast("Updates aren't available in this view.");return}
    cu.disabled=true;cu.textContent="Checking…";
    try{await swReg.update()}catch(e){}
    setTimeout(()=>{cu.disabled=false;cu.textContent="Check for updates";
      if(swReg.waiting||swReg.installing)toast("A new version is downloading. Click Update at the top when it appears.",5000);
      else toast(`You have the latest version (${APP_VERSION}).`)},2500)};
  const imp=$("#imp");imp.onchange=()=>{const f=imp.files[0];imp.value="";if(f)importZip(f)};
  const ib=$("#installBtn");if(ib)ib.onclick=async()=>{deferredInstall.prompt();await deferredInstall.userChoice.catch(()=>{});deferredInstall=null;render()};
  setActions([]);
  try{
    const est=navigator.storage&&navigator.storage.estimate?await navigator.storage.estimate():null;
    const persisted=navigator.storage&&navigator.storage.persisted?await navigator.storage.persisted():false;
    const mb=b=>(b/1048576).toFixed(b>1e8?0:1)+" MB";
    $("#stor").textContent=est?`Using ${mb(est.usage||0)} of about ${mb(est.quota||0)} available.${persisted?" Storage is protected from automatic cleanup.":" Install the app to protect storage from automatic cleanup."}`:"Storage details aren't available on this device.";
  }catch(e){}
}

/* ---------- supervisor sign-off ---------- */
// qa = the supervisor's sign-off {status:"signed", byId, byName, at, comment, signature}.
// Older sheets may hold status "approved" from the earlier approval workflow; they count as signed.
const fmtWhen=iso=>iso?new Date(iso).toLocaleString([],{month:"numeric",day:"numeric",year:"numeric",hour:"numeric",minute:"2-digit"}):"";
const isSigned=s=>{const q=s.qa||{};return q.status==="signed"||q.status==="approved"};
function toSignList(){return visibleSheets().filter(x=>statusOf(x)==="done").sort((a,b)=>(a.updatedAt||"").localeCompare(b.updatedAt||""))}
function queueCardHTML(){
  if(!canApprove())return "";
  const n=toSignList().length;if(!n)return "";
  return `<div class="qacard"><p><b>${n} complete sheet${n===1?"":"s"} to sign</b>Open each one to add your comment and signature.</p><button class="btn primary" data-queue="done">Open list</button></div>`;
}
function renderQueue(app){
  const list=toSignList();
  app.innerHTML=`<div class="edhead"><button class="iconbtn" id="back" style="color:var(--ink)">← Projects</button><h1>Sheets to sign</h1></div>
    ${list.length?`<div class="rows" style="margin-top:12px">${list.map(x=>`<div class="qrow"><div class="qjob">${esc(projectTitle({job:x.jobNo||""}))}</div>${sheetRowHTML(x)}</div>`).join("")}</div>`
      :`<div class="empty" style="margin-top:12px"><b>All signed</b>No complete sheets are waiting for a signature.</div>`}`;
  wireCommon(app);
  $("#back").onclick=()=>{view={name:"list"};render();scrollTo(0,0)};
  setActions([]);
}
function qaBannerHTML(s){
  if(!isSigned(s))return "";const q=s.qa||{};
  const after=s.updatedAt&&q.at&&new Date(s.updatedAt)-new Date(q.at)>60000;
  return `<div class="qabanner ok"><b>Signed by ${esc(q.byName||"supervisor")}</b> on ${esc(fmtWhen(q.at))}.${after?` <span>Changed after it was signed.</span>`:""}</div>`;
}
function qaPanelHTML(s){
  if(!cloud.on)return "";
  const q=s.qa||{},signed=isSigned(s),editing=canApprove()&&(!signed||view.resign);
  let h=`<section class="card full qapanel" style="margin-top:14px"><h2>Supervisor sign-off <small>${signed?"Signed":"Not signed yet"}</small></h2><div class="body">`;
  if(signed&&!editing){
    h+=`<div class="qasig"><div><span>Signed by</span><b>${esc(q.byName||"")}</b></div><div><span>Date</span><b>${esc(fmtWhen(q.at))}</b></div></div>
      ${q.comment?`<div class="qasig"><div><span>Comment</span><b>${esc(q.comment)}</b></div></div>`:""}
      ${q.signature?`<img class="sigimg" src="${q.signature}" alt="Signature of ${esc(q.byName||"")}">`:""}
      ${canApprove()?`<div><button class="btn ghost" id="qaResign">Change comment or signature</button></div>`:""}`;
  }else if(editing){
    h+=`<label class="f"><span>Comment</span><textarea id="qaComment" placeholder="Optional">${esc(view.qaComment!==undefined?view.qaComment:(q.comment||""))}</textarea></label>
      <div class="sigwrap"><div class="gl">Signature</div><canvas id="sigPad" width="640" height="200" aria-label="Sign here"></canvas>
        <div class="sigtools"><button class="btn ghost" id="sigClear" type="button">Clear</button>${lsGet(sigKey(),null)?`<button class="btn ghost" id="sigSaved" type="button">Use my saved signature</button>`:""}
        <label class="ck2" style="min-height:0;font-weight:500"><input type="checkbox" id="sigRemember"${lsGet(sigKey(),null)?" checked":""}> Remember my signature on this device</label></div></div>
      <div class="warnline" id="qaErr" hidden></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" id="qaSign">Sign</button>${signed?`<button class="btn ghost" id="qaCancel">Cancel</button>`:""}</div>`;
  }else{
    h+=`<p style="margin:0">A supervisor signs here after reviewing the sheet.</p>`;
  }
  return h+`</div></section>`;
}
function sigKey(){return "aeg.sig."+((cloud.me&&cloud.me.id)||"me")}
function wireSigPad(){
  const c=$("#sigPad");if(!c)return null;const ctx=c.getContext("2d");let drawing=false,inked=false,last=null;
  ctx.lineWidth=3.2;ctx.lineCap="round";ctx.lineJoin="round";ctx.strokeStyle="#1D3A8A";
  const pt=e=>{const r=c.getBoundingClientRect();return [(e.clientX-r.left)*c.width/r.width,(e.clientY-r.top)*c.height/r.height]};
  c.addEventListener("pointerdown",e=>{drawing=true;last=pt(e);c.setPointerCapture(e.pointerId);e.preventDefault()});
  c.addEventListener("pointermove",e=>{if(!drawing)return;const p=pt(e);ctx.beginPath();ctx.moveTo(last[0],last[1]);ctx.lineTo(p[0],p[1]);ctx.stroke();last=p;inked=true});
  const end=()=>{drawing=false};c.addEventListener("pointerup",end);c.addEventListener("pointercancel",end);
  const pad={clear(){ctx.clearRect(0,0,c.width,c.height);inked=false},has:()=>inked,
    load(url){const im=new Image();im.onload=()=>{pad.clear();ctx.drawImage(im,0,0,c.width,c.height);inked=true};im.src=url},
    data:()=>c.toDataURL("image/png")};
  return pad;
}
function markComplete(s){
  const miss=sheetMissing(s).concat(projectMissing({job:s.jobNo,name:s.project,location:s.location,initials:s.initials}).filter(x=>x!=="Field initials"));
  if(miss.length){toast(`Can't mark complete yet. Missing: ${listWords(miss).replace(/\.$/,"")}.`,5000);scrollTo(0,0);return}
  update(s.id,{status:"done"},{now:true});rerender();toast("Marked complete");
}
function wireQA(s){
  const pad=wireSigPad();
  const err=m=>{const e=$("#qaErr");if(e){e.textContent=m;e.hidden=!m}};
  const cm=$("#qaComment");if(cm)cm.oninput=()=>{view.qaComment=cm.value};
  const sc=$("#sigClear");if(sc)sc.onclick=()=>pad&&pad.clear();
  const ss=$("#sigSaved");if(ss)ss.onclick=()=>{const u=lsGet(sigKey(),null);if(u&&pad)pad.load(u)};
  const rs=$("#qaResign");if(rs)rs.onclick=()=>{view.resign=true;view.qaComment=undefined;rerender()};
  const cc=$("#qaCancel");if(cc)cc.onclick=()=>{view.resign=false;view.qaComment=undefined;rerender()};
  const sg=$("#qaSign");if(sg)sg.onclick=async()=>{
    err("");if(!pad||!pad.has())return err("Sign in the box first.");
    const sig=pad.data();if($("#sigRemember").checked)lsSet(sigKey(),sig);else lsSet(sigKey(),null);
    sg.disabled=true;sg.textContent="Signing…";
    await syncNow(); // sign the latest copy of the sheet
    if(!sheets[s.id]){toast("This sheet was deleted.");view={name:"list"};render();return}
    const by=cloud.me.full_name||cloud.me.email;
    update(s.id,{qa:{status:"signed",byId:cloud.me.id,byName:by,at:new Date().toISOString(),comment:(cm&&cm.value.trim())||"",signature:sig},checkedBy:by,checkedDate:today()},{now:true});
    view.resign=false;view.qaComment=undefined;rerender();toast("Signed");syncSoon(300);
  };
}
function qaPrintHTML(s){
  const q=s.qa||{};const ok=isSigned(s);
  return `<div class="p-qa"><div class="qa-l"><h4>Supervisor comment:</h4>${ok?`<div class="ink" style="font-family:var(--f-body)">${esc(q.comment||"")}</div><div class="ink" style="font-size:8pt">Signed by ${esc(q.byName||"")} on ${esc(fmtDate((q.at||"").slice(0,10)))}</div>`:""}</div><div class="qa-r">${ok&&q.signature?`<img src="${q.signature}" alt="Signature">`:""}<span>Supervisor signature</span></div></div>`;
}

/* ---------- print (AEG paper layout) ---------- */
let printOpt={job:"",sel:null,photos:true,per:4,approvedOnly:false};
function openPrint({job="",only=null}={}){
  printOpt={...printOpt,job:only?((sheets[only]||{}).jobNo||""):job,sel:only?new Set([only]):null};
  view={name:"print"};render();scrollTo(0,0);
}
const cbx=on=>`<span class="cb${on?" on":""}"></span>`;
const ink=x=>`<span class="ink">${esc(x||"")}</span>`;
const uline=(x,cls="")=>`<span class="u${cls?" "+cls:""}"><span class="ink">${esc(x||"")}</span></span>`;
function pipeBlock(s,k){
  const p=(s.pipes||{})[k]||{};
  // Two blanks per reading, as on the paper sheet: measured depth (with any note) | elevation (rim − depth, 2 decimals)
  const depth=(v,note)=>[v,note].filter(x=>String(x||"").trim()).join(" ");
  const rows=[["SIZE",p.size?p.size+"″":"",null],["MAT",p.mat,null],
    ["INV",depth(p.inv,p.invNote),elev(s.rim,p.inv)||""],["T/PIPE",depth(p.tpipe,p.tpipeNote),elev(s.rim,p.tpipe)||""],
    ["T/WATER",depth(p.twater,p.twaterNote),elev(s.rim,p.twater)||""],["T/DEBRIS",depth(p.tdebris,p.tdebrisNote),elev(s.rim,p.tdebris)||""]];
  return `<div class="pb"><div class="dir">${k}</div>${rows.map(([l,v,e])=>`<span class="lb">${l}</span>${e===null?`<span class="u" style="grid-column:span 2"><span class="ink">${esc(v||"")}</span></span>`:`${uline(v)}${uline(e?"EL: "+e:"","el")}`}`).join("")}</div>`;
}
function sheetPageHTML(s,pageNo,pageTotal){
  const ck=(list,val)=>list.map(o=>{const l=Array.isArray(o)?o[0]:o,c=Array.isArray(o)?o[1]:"";return `<div class="ck">${cbx(val===l)}${esc(l)}${c?" "+c:""}</div>`}).join("");
  const order=["NW","N","NE","W","*","E","SW","S","SE"];
  return `<article class="pg"><div class="frame">
    <div class="p-head">
      <div class="p-co"><img class="plogo" src="brand/aeg-logo.png" alt="Atlas Engineering Group, Ltd.">
        <div>110 Estate Drive</div><div>Deerfield, Illinois 60015</div><div>Tel (847) 753-8020 &nbsp;Fax (847) 753-8023</div><div>www.aegroupltd.com</div></div>
      <div class="p-fields">
        <div class="ln"><span>Project name:</span>${uline(s.project)}</div>
        <div class="ln"><span>Location:</span>${uline(s.location)}</div>
        <div class="ln"><span>AEG job no.:</span>${uline(s.jobNo)}</div>
        <div class="ln"><span>Client job no.:</span>${uline(s.clientJobNo)}</div>
        <div class="ln"><span>Field initials:</span>${uline(s.initials)}<span>Date:</span><span class="u" style="flex:0 0 1.05in"><span class="ink">${esc(fmtDate(s.date))}</span></span></div>
        <div class="ln" style="justify-content:flex-end"><span>Sheet</span><span class="u" style="flex:0 0 .7in"><span class="ink">${esc(s.sheetNo)}</span></span><span>of</span><span class="u" style="flex:0 0 .7in"><span class="ink">${esc(s.sheetOf)}</span></span></div>
      </div>
    </div>
    <div class="p-mid">
      <div><h4>Structure Type:</h4>${ck(STRUCTS,s.structure)}${s.structure==="Other"&&s.structureOther?`<div class="ck" style="padding-left:15px">${ink(s.structureOther)}</div>`:""}</div>
      <div><h4>Lid Type:</h4>${ck(LIDS,s.lid)}<div class="ck">Text on lid: ${uline(s.lidText)}</div>
        <h4 style="margin-top:8px">Lid Shape/Size:</h4>
        <div class="ck">${cbx(s.shape==="Round")}Round (Diameter) ${s.shape==="Round"?uline(s.shapeDims):'<span class="u"></span>'}</div>
        <div class="ck">${cbx(s.shape==="Rectangle")}Rectangle (Dims) ${s.shape==="Rectangle"?uline(s.shapeDims):'<span class="u"></span>'}</div>
        <div class="ck">${cbx(s.shape==="Square")}Square (Dims) ${s.shape==="Square"?uline(s.shapeDims):'<span class="u"></span>'}</div></div>
      <div><h4>Condition:</h4>${ck(CONDS,s.condition)}<h4 style="margin-top:8px">Construction:</h4>${ck(CONSTR,s.construction)}${s.construction==="Other"&&s.constructionOther?`<div class="ck" style="padding-left:15px">${ink(s.constructionOther)}</div>`:""}</div>
      <div class="p-side"><div>Point no:${ink(s.pointNo)}</div><div>Rim:${ink(s.rim)}</div><div>Checked by:${ink(s.checkedBy)}</div><div>Date:${ink(fmtDate(s.checkedDate))}</div><div class="na">North arrow<b>↑</b></div></div>
    </div>
    <div class="p-inside">${cbx(!!s.insideDim)} Structure Inside Dimension ${uline(s.insideDim)}</div>
    <div class="p-com"><div><h4>Comments:</h4>${ink(s.comments)}</div><div class="rb">Rim to bottom of structure:${ink((s.rimToBottom||"")+(s.rimToBottomNote?" "+s.rimToBottomNote:""))}${elev(s.rim,s.rimToBottom)?`<span class="ink" style="text-transform:none;font-size:10.5pt;border:0">Bottom EL: ${elev(s.rim,s.rimToBottom)}</span>`:""}</div></div>
    ${qaPrintHTML(s)}
    <div class="p-pipes">${order.map(k=>k==="*"?`<div class="pplan">${planSVG(s,{size:180})}</div>`:pipeBlock(s,k)).join("")}</div>
  </div><div class="p-foot"><span>AEG Job ${esc(s.jobNo||"—")} · Point ${esc(s.pointNo||"—")}${(s.photos||[]).length?` · ${s.photos.length} photo${s.photos.length===1?"":"s"} attached`:""}</span><span>Page ${pageNo} of ${pageTotal}</span></div></article>`;
}
function photoPagesHTML(s,per,startNo,pageTotal){
  const ps=s.photos||[];const out=[];const pages=Math.ceil(ps.length/per);
  for(let i=0;i<pages;i++){
    const chunk=ps.slice(i*per,(i+1)*per);const cls=per===1?"n1":per===2?"n2":per===4?"n4":"n6";
    out.push(`<article class="pg photos"><div class="ph-head"><span style="display:flex;align-items:center;gap:10px"><img src="brand/aeg-mark.png" alt="AEG" style="height:.32in"><b>Point ${esc(s.pointNo||"—")} · Photos</b></span><span>AEG Job ${esc(s.jobNo||"—")} · ${esc(s.structure||"")}${s.location?" · "+esc(s.location):""}<br>${esc(fmtDate(s.date))}${s.initials?" · "+esc(s.initials):""} · ${i+1} of ${pages}</span></div>
      <div class="phgrid ${cls}">${chunk.map((p,j)=>{const n=i*per+j;return `<figure class="phcell" style="margin:0"><div class="im"><img data-key="${esc(p.key)}" alt="${esc(p.tag)}"${urlCache.has(p.key)?` src="${urlCache.get(p.key)}"`:""}></div><figcaption class="cp"><span style="color:#111;font-family:var(--f-body);font-size:8pt;text-align:left"><b>${n+1}. ${esc(p.tag)}</b>${p.note?" — "+esc(p.note):""}</span><span>${esc(new Date(p.takenAt).toLocaleString([],{month:"numeric",day:"numeric",year:"numeric",hour:"numeric",minute:"2-digit"}))}<br>${esc(photoName(s,p,n))}</span></figcaption></figure>`}).join("")}</div>
      <div class="p-foot"><span>AEG Job ${esc(s.jobNo||"—")} · Point ${esc(s.pointNo||"—")}</span><span>Page ${startNo+i} of ${pageTotal}</span></div></article>`);
  }
  return out;
}
/* Safari / every iPhone & iPad browser add their own print margins, header and footer: shrink the page box a little there */
(function(){const ua=navigator.userAgent;const ios=/iPad|iPhone|iPod/.test(ua)||(/Macintosh/.test(ua)&&navigator.maxTouchPoints>1);
  const safari=/Safari/.test(ua)&&!/Chrome|Chromium|CriOS|Edg|OPR|Android|FxiOS/.test(ua);if(ios||safari)document.documentElement.classList.add("wk")})();
/* If a sheet holds more writing than the page has room for, scale that one sheet down until it fits: never a second page */
function fitSheets(){
  document.querySelectorAll(".pg").forEach(pg=>{const f=pg.querySelector(".frame,.phgrid");if(!f||!pg.querySelector(".frame"))return;
    const over=()=>pg.scrollHeight>pg.clientHeight+1||[...pg.querySelectorAll(".pb,.pplan")].some(x=>x.scrollHeight>x.clientHeight+1);
    f.style.zoom="";let k=1;while(over()&&k>.5){k=+(k-.03).toFixed(2);f.style.zoom=k}});
}
function fitPages(){
  const sc=$(".pagescroll"),pg=$(".pages");if(!sc||!pg)return;
  const W=816,avail=sc.clientWidth;const k=Math.min(1,avail/W);
  pg.style.transform=`scale(${k})`;pg.style.width=W+"px";
  if(k<1){pg.style.alignItems="flex-start"}else{pg.style.alignItems="center";pg.style.transform="none";pg.style.width="100%"}
  sc.style.height=(k<1?pg.scrollHeight*k:pg.scrollHeight)+"px";
}
addEventListener("resize",()=>{if(view.name==="print")fitPages()});
function renderPrint(app){
  const all=visibleSheets();const jobs=[...new Set(all.map(s=>s.jobNo||""))].sort();
  const pool=all.filter(s=>!printOpt.job||s.jobNo===printOpt.job).sort((a,b)=>String(a.pointNo).localeCompare(String(b.pointNo),undefined,{numeric:true}));
  const chosen=pool.filter(s=>(!printOpt.sel||printOpt.sel.has(s.id))&&(!printOpt.approvedOnly||isSigned(s)));
  const per=printOpt.per;
  let total=0;for(const s of chosen)total+=1+(printOpt.photos?Math.ceil((s.photos||[]).length/per):0);
  const nPh=chosen.reduce((a,s)=>a+(s.photos||[]).length,0);
  let pages=[],n=1;
  for(const s of chosen){pages.push(sheetPageHTML(s,n++,total));if(printOpt.photos&&(s.photos||[]).length){const ph=photoPagesHTML(s,per,n,total);n+=ph.length;pages.push(...ph)}}
  app.innerHTML=`<div class="noprint"><div class="edhead"><button class="iconbtn" id="back" style="color:var(--ink)">← ${printOpt.job?esc(projectTitle({job:printOpt.job})):"Projects"}</button><h1>Print</h1></div>
    <section class="card" style="margin-top:14px"><h2>Pages for the client <small>One page per structure (Letter, A4 or Legal), then its photos</small></h2><div class="body printctl">
      <div class="row2"><label class="f"><span>Job</span><select id="pjob"><option value="">All jobs</option>${jobs.filter(j=>j).map(j=>`<option value="${esc(j)}"${j===printOpt.job?" selected":""}>Job ${esc(j||"(none)")}</option>`).join("")}</select></label>
        <label class="f"><span>Photos</span><select id="pph"><option value="0"${!printOpt.photos?" selected":""}>Don't include photos</option>${[1,2,4,6].map(k=>`<option value="${k}"${printOpt.photos&&per===k?" selected":""}>${k} photo${k>1?"s":""} per page</option>`).join("")}</select></label></div>
      <div class="gl" style="font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)">Structures (${chosen.length} of ${pool.length} selected) · <button class="iconbtn" id="pall" style="color:var(--ink);min-height:30px">All</button> <button class="iconbtn" id="pnone" style="color:var(--ink);min-height:30px">None</button></div>
      <div class="sel">${pool.map(s=>`<label><input type="checkbox" data-ps="${esc(s.id)}"${!printOpt.sel||printOpt.sel.has(s.id)?" checked":""}>Pt ${esc(s.pointNo||"—")}${(s.photos||[]).length?` <span style="color:var(--muted)">· ${s.photos.length} photo${s.photos.length===1?"":"s"}</span>`:""}</label>`).join("")||'<span class="calc">No sheets for this job.</span>'}</div>
      <label class="ck2" style="font-weight:500"><input type="checkbox" id="pAppr"${printOpt.approvedOnly?" checked":""}> Signed sheets only</label>
      <div class="calc">${chosen.length} sheet${chosen.length===1?"":"s"} · ${nPh} photo${nPh===1?"":"s"} · ${total} page${total===1?"":"s"}</div>
      <p style="margin:0;color:var(--muted);font-size:14px">To make a PDF for the client, pick <strong>Save as PDF</strong> (or Microsoft Print to PDF) as the printer.</p>
    </div></section></div>
    <div class="pagescroll"><div class="pages">${pages.join("")||'<div class="empty noprint" style="width:100%">Select at least one structure.</div>'}</div></div>`;
  $("#back").onclick=()=>{if(printOpt.job)openProject(printOpt.job);else{view={name:"list"};render();scrollTo(0,0)}};
  $("#pjob").onchange=e=>{printOpt.job=e.target.value;printOpt.sel=null;renderPrint(app)};
  $("#pph").onchange=e=>{const v=+e.target.value;printOpt.photos=v>0;if(v)printOpt.per=v;renderPrint(app)};
  $("#pall").onclick=()=>{printOpt.sel=null;renderPrint(app)};
  $("#pAppr").onchange=e=>{printOpt.approvedOnly=e.target.checked;renderPrint(app)};
  $("#pnone").onclick=()=>{printOpt.sel=new Set();renderPrint(app)};
  app.querySelectorAll("[data-ps]").forEach(c=>c.onchange=()=>{const set=printOpt.sel?new Set(printOpt.sel):new Set(pool.map(s=>s.id));c.checked?set.add(c.dataset.ps):set.delete(c.dataset.ps);printOpt.sel=set;renderPrint(app)});
  const imgsReady=hydrateImgs(app).then(()=>Promise.all([...app.querySelectorAll(".pages img")].map(i=>i.decode?i.decode().catch(()=>{}):null))).then(fitPages);
  fitPages();fitSheets();if(document.fonts&&document.fonts.ready)document.fonts.ready.then(()=>{fitSheets();fitPages()});
  const stem=`AEG-${printOpt.job?"Job"+clean(printOpt.job):"Invert"}-Sheets-${today()}`;
  setActions([
    nPh?{label:"Download photos (ZIP)",cls:"ghost",fn:()=>buildZip(chosen,stem+"-photos.zip",{csv:false,backup:false})}:null,
    chosen.length?{label:`Print ${total} page${total===1?"":"s"}`,cls:"primary",fn:async()=>{toast("Preparing pages…");await imgsReady;const t=document.title;document.title=stem;window.print();setTimeout(()=>document.title=t,1500)}}:null
  ]);
}

/* ---------- shared database (Supabase) ---------- */
const CFG=window.AEG_CONFIG||{};
const cloud={on:!!(CFG.supabaseUrl&&CFG.supabaseKey&&window.supabase),sb:null,session:null,me:null,syncing:false,lastSync:null,error:"",timer:null};
const isSynced=s=>!!(s&&s.syncedAt&&s.syncedAt===s.updatedAt&&!s.pushAgain&&!(s.photos||[]).some(p=>!p.up));
function lsGet(k,d){try{const v=localStorage.getItem(k);return v==null?d:JSON.parse(v)}catch(e){return d}}
function lsSet(k,v){try{localStorage.setItem(k,JSON.stringify(v))}catch(e){}}
function stripLocal(s){const o=JSON.parse(JSON.stringify(s));delete o.syncedAt;delete o.pushAgain;delete o.exportedAt;return o}
function pendingCount(){return Object.values(sheets).filter(s=>!isSynced(s)).length+lsGet("aeg.tomb",[]).length}
function setWho(){
  const w=$("#who");if(!w)return;
  if(!cloud.on){w.hidden=true;return}
  w.hidden=false;
  if(cloud.session){const n=(cloud.me&&cloud.me.full_name)||cloud.session.user.email;const ini=n.split(/[\s@.]+/).filter(Boolean).slice(0,2).map(x=>x[0].toUpperCase()).join("");
    w.innerHTML=`<b>${esc(ini)}</b><span>${esc(n)}</span>`;w.title=`Signed in as ${n}`;w.classList.remove("out")}
  else{w.innerHTML=`<span>Sign in</span>`;w.title="Not signed in";w.classList.add("out")}
}
function setCloudStatus(){
  setWho();
  const el=$("#sync");if(!el)return;const t=el.querySelector("span");
  let st="live",txt="Saved on device";
  if(cloud.on){
    const n=pendingCount();
    if(!cloud.session){st="local";txt="Not signed in"}
    else if(cloud.syncing){st="pending";txt="Syncing…"}
    else if(cloud.error){st="local";txt=n?`${n} waiting · sync problem`:"Sync problem"}
    else if(navigator.onLine===false){st="pending";txt=n?`Offline · ${n} waiting`:"Offline"}
    else if(n){st="pending";txt=`${n} waiting to upload`}
    else{txt="All synced"}
  }
  el.dataset.s=st;if(t)t.textContent=txt;el.title=cloud.error||"";
}
function syncSoon(ms=6000){if(!cloud.on||!cloud.session)return;clearTimeout(cloud.timer);cloud.timer=setTimeout(()=>syncNow(),ms)}
async function cloudInit(){
  setCloudStatus();
  if(!cloud.on)return;
  try{
    cloud.sb=window.supabase.createClient(CFG.supabaseUrl,CFG.supabaseKey,{auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:false,storageKey:"aeg-auth"}});
    const {data}=await cloud.sb.auth.getSession();cloud.session=data.session;
    cloud.me=lsGet("aeg.me",null);
    cloud.sb.auth.onAuthStateChange((ev,sess)=>{cloud.session=sess;if(!sess){cloud.me=null}setCloudStatus()});
    if(cloud.session){await loadProfile();syncNow();
      if(cloud.me&&cloud.me.password_set===false&&view.name==="list"){view={name:"setpw",first:true}}}
  }catch(e){cloud.error="Couldn't start sync: "+(e.message||e)}
  setCloudStatus();if(view.name==="list"||view.name==="menu")render();
}
async function loadProfile(){
  if(!cloud.session)return;
  try{const {data,error}=await cloud.sb.from("profiles").select("*").eq("id",cloud.session.user.id).maybeSingle();
    if(!error&&data){cloud.me=data;lsSet("aeg.me",data)}
    else if(!error&&!data){cloud.me={id:cloud.session.user.id,email:cloud.session.user.email,full_name:cloud.session.user.email,role:null};cloud.error="Your account isn't set up for this app yet. Ask the admin to run the setup script."}
  }catch(e){}
}
function addTomb(s){const t=lsGet("aeg.tomb",[]);t.push({id:s.id,photos:(s.photos||[]).map(p=>`${s.id}/${p.key}.jpg`)});lsSet("aeg.tomb",t);syncSoon(1000)}
async function cloudRemovePhotos(paths){if(!cloud.on||!cloud.session||!paths.length)return;try{await cloud.sb.storage.from("photos").remove(paths)}catch(e){}}
function sheetOfPhoto(key){for(const s of Object.values(sheets))if((s.photos||[]).some(p=>p.key===key))return s;return null}
async function getPhotoBlob(key){
  const local=await dbGetPhoto(key).catch(()=>null);if(local)return local;
  if(!cloud.on||!cloud.session||navigator.onLine===false)return null;
  const s=sheetOfPhoto(key);if(!s)return null;
  try{const {data,error}=await cloud.sb.storage.from("photos").download(`${s.id}/${key}.jpg`);
    if(error||!data)return null;const blob=data.type?data:new Blob([data],{type:"image/jpeg"});
    await dbPutPhoto(key,blob).catch(()=>{});return blob}catch(e){return null}
}
async function saveQuiet(s){await dbPutSheet(s).catch(()=>{})}
// Replace a sheet with the newer copy from the server, keeping the same object so an open sheet stays wired up.
async function adoptRemote(r){
  const loc=sheets[r.id];
  if(loc){for(const k of Object.keys(loc))delete loc[k];Object.assign(loc,r)}else sheets[r.id]=r;
  await saveQuiet(sheets[r.id]);
  if(view.name==="edit"&&view.id===r.id){const a=document.activeElement;if(!(a&&a.closest&&a.closest("#app")&&/INPUT|TEXTAREA|SELECT/.test(a.tagName))){rerender()}toast(`Updated by ${r.updatedByName||"another device"}`)}
}
async function syncNow({manual=false}={}){
  if(!cloud.on||!cloud.session||cloud.syncing)return;
  if(navigator.onLine===false){setCloudStatus();if(manual)toast("You're offline. Sheets will upload when you have signal.");return}
  cloud.syncing=true;cloud.error="";setCloudStatus();flushSaves();
  let pulled=0,pushed=0;
  try{
    await loadProfile(); // picks up name/role changes made by the admin
    // 1. deletions
    const tomb=lsGet("aeg.tomb",[]);
    while(tomb.length){const t=tomb[0];
      const {error}=await cloud.sb.rpc("push_sheet",{p_id:t.id,p_data:{id:t.id,deleted:true},p_updated_at:new Date().toISOString(),p_deleted:true});
      if(error)throw error;await cloudRemovePhotos(t.photos);tomb.shift();lsSet("aeg.tomb",tomb)}
    // 2. photos, then sheets
    for(const s of Object.values(sheets)){
      for(const p of (s.photos||[])){
        if(p.up)continue;const b=await dbGetPhoto(p.key).catch(()=>null);
        if(!b){p.up=true;s.pushAgain=true;continue} // came from another device without its file; nothing to upload from here
        const {error}=await cloud.sb.storage.from("photos").upload(`${s.id}/${p.key}.jpg`,b,{upsert:true,contentType:"image/jpeg"});
        if(error)throw error;p.up=true;s.pushAgain=true;await saveQuiet(s);
      }
      if(isSynced(s))continue;
      if(cloud.me&&!s.createdByName){s.createdByName=cloud.me.full_name||cloud.me.email;if(!s.updatedByName)s.updatedByName=s.createdByName}
      // Someone else changed this sheet since this device last synced it: merge field by field before sending
      {const {data:cur,error:ce}=await cloud.sb.from("sheets").select("data,updated_at,deleted").eq("id",s.id).limit(1);
        if(ce)throw ce;const c=cur&&cur[0];
        if(c&&!c.deleted&&c.data&&new Date(c.updated_at).getTime()!==new Date(s.syncedAt||0).getTime()){
          const m=mergeSheets(s,c.data);m.updatedAt=new Date(Math.max(Date.now(),new Date(c.updated_at).getTime()+1,new Date(s.updatedAt).getTime())).toISOString();
          m.updatedByName=s.updatedByName;m.syncedAt=c.updated_at;await adoptRemote(m);}
      }
      const {data,error}=await cloud.sb.rpc("push_sheet",{p_id:s.id,p_data:stripLocal(s),p_updated_at:s.updatedAt,p_deleted:false});
      if(error)throw error;
      const row=Array.isArray(data)?data[0]:data;
      const qaKey=q=>q?[q.status,q.at,q.byId].join("|"):"";const stKey=d=>[qaKey(d.qa),d.trash&&d.trash.at,d.purged&&d.purged.at].join("~");const qaDiff=row&&row.data&&!row.deleted&&stKey(row.data)!==stKey(s);
      if(row&&(new Date(row.updated_at).getTime()>new Date(s.updatedAt).getTime()||qaDiff)){
        const r=Object.assign({},row.data,{id:s.id});r.syncedAt=r.updatedAt;await adoptRemote(r);pulled++;
      }else{s.syncedAt=s.updatedAt;s.pushAgain=false;await saveQuiet(s);pushed++}
    }
    // 3. pull everyone else's changes (2-minute overlap so nothing slips between commits)
    let since=lsGet("aeg.lastPull","1970-01-01T00:00:00Z");
    const from=new Date(new Date(since).getTime()-120000).toISOString();
    let maxSeen=since,page=0;
    for(;;){
      const {data,error}=await cloud.sb.from("sheets").select("id,data,updated_at,deleted,server_updated_at").gt("server_updated_at",from).order("server_updated_at",{ascending:true}).range(page*500,page*500+499);
      if(error)throw error;
      for(const row of data){
        if(row.server_updated_at>maxSeen)maxSeen=row.server_updated_at;
        const loc=sheets[row.id];const rt=new Date(row.updated_at).getTime();
        if(row.deleted){
          if(loc&&rt>=new Date(loc.updatedAt).getTime()){for(const p of (loc.photos||[]))dbDelPhoto(p.key).catch(()=>{});delete sheets[row.id];await dbDelSheet(row.id).catch(()=>{});pulled++}
          continue;
        }
        if(loc&&!isSynced(loc)&&loc.fieldAt&&rt>new Date(loc.updatedAt).getTime()){
          // this device has unsent changes AND someone else saved: keep the newest value of each field, send the result
          const m=mergeSheets(loc,row.data);m.updatedAt=new Date(Math.max(Date.now(),rt+1)).toISOString();m.updatedByName=loc.updatedByName;m.syncedAt=row.updated_at;
          await adoptRemote(m);pulled++;syncSoon(500);
        }else if(!loc||rt>new Date(loc.updatedAt).getTime()){
          const r=Object.assign({},row.data,{id:row.id});r.syncedAt=r.updatedAt;
          await adoptRemote(r);pulled++;
        }else if(loc&&rt===new Date(loc.updatedAt).getTime()&&!loc.syncedAt){loc.syncedAt=loc.updatedAt;await saveQuiet(loc)}
      }
      if(data.length<500)break;page++;
    }
    lsSet("aeg.lastPull",maxSeen);
    if(pulled)applyProjectFields();
    cloud.lastSync=new Date().toISOString();lsSet("aeg.lastSync",cloud.lastSync);
    if(manual)toast(pushed||pulled?`Synced: ${pushed} uploaded, ${pulled} received`:"Everything is up to date");
  }catch(e){
    const msg=(e&&(e.message||e.error_description))||String(e);
    cloud.error=/JWT|token|session/i.test(msg)?"Sign-in expired. Sign in again.":/not set up/i.test(msg)?"Your account isn't set up for this app yet. Ask the admin.":/Failed to fetch|NetworkError|Load failed/i.test(msg)?"Couldn't reach the server. Will retry.":"Sync problem: "+msg;
    if(manual)toast(cloud.error,5000);
  }finally{
    cloud.syncing=false;setCloudStatus();
    if(pulled&&(view.name==="list"||view.name==="menu"))render();
    else if(pulled&&view.name==="edit"&&!sheets[view.id]){view={name:"list"};render()}
    else if(view.name==="list"||view.name==="menu"){const a=document.activeElement;if(!(a&&a.id==="q"))render()}
  }
}
addEventListener("online",()=>syncSoon(1500));
addEventListener("offline",setCloudStatus);
document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="visible")syncSoon(1500)});
setInterval(()=>{if(document.visibilityState==="visible")syncSoon(0)},90*1000);

function signInCardHTML(){
  if(!cloud.on||cloud.session)return "";
  return `<div class="installcard"><p><b>Sign in to share sheets with the office</b>Your sheets save on this device. Sign in with the account your admin gave you and they upload automatically.</p><button class="btn primary" id="signInBtn">Sign in</button></div>`;
}
function renderSignIn(app){
  app.innerHTML=`<div class="edhead"><button class="iconbtn" id="back" style="color:var(--ink)">← Projects</button><h1>Sign in</h1></div>
   <section class="card" style="margin-top:14px;max-width:520px"><h2>AEG account</h2><form class="body" id="siForm" novalidate>
     <label class="f"><span>Email</span><input id="siEmail" name="email" type="email" autocomplete="username" inputmode="email" autocapitalize="none" spellcheck="false" value="${esc(lsGet("aeg.lastEmail",""))}" required></label>
     <label class="f"><span>Password</span><input id="siPass" name="password" type="password" autocomplete="current-password" required></label>
     <p style="margin:0;color:var(--muted);font-size:14px">You stay signed in on this device until you tap Sign out.</p>
     <div class="warnline" id="siErr" hidden></div>
     <button class="btn primary" id="siBtn" type="submit">Sign in</button>
     <p style="margin:0;color:var(--muted);font-size:14px">No account yet? Ask your admin to add you. Sheets already on this device upload after you sign in.</p>
   </form></section>`;
  setActions([]);
  $("#back").onclick=()=>{view={name:"list"};render()};
  const se=$("#siEmail");try{(se.value?$("#siPass"):se).focus()}catch(e){}
  $("#siForm").onsubmit=async e=>{
    e.preventDefault();const err=$("#siErr"),btn=$("#siBtn");err.hidden=true;
    const email=$("#siEmail").value.trim(),password=$("#siPass").value;
    if(!email||!password){err.textContent="Enter your email and password.";err.hidden=false;return}
    if(navigator.onLine===false){err.textContent="You're offline. Sign in once you have signal.";err.hidden=false;return}
    btn.disabled=true;btn.textContent="Signing in…";
    try{
      const {data,error}=await cloud.sb.auth.signInWithPassword({email,password});
      if(error)throw error;cloud.session=data.session;await loadProfile();
      lsSet("aeg.lastEmail",email);
      if(cloud.me&&cloud.me.password_set===false){view={name:"setpw",first:true};render();scrollTo(0,0);return}
      toast(`Signed in as ${(cloud.me&&cloud.me.full_name)||email}`);view={name:"list"};render();syncNow();
    }catch(ex){err.textContent=/Invalid login/i.test(ex.message||"")?"That email and password don't match. Check them, or ask your admin to reset your password.":"Couldn't sign in: "+(ex.message||ex);err.hidden=false;btn.disabled=false;btn.textContent="Sign in"}
  };
}
function renderSetPassword(app){
  const first=!!view.first;
  app.innerHTML=`<div class="edhead">${first?"":`<button class="iconbtn" id="back" style="color:var(--ink)">← Back</button>`}<h1>${first?"Create your password":"Change password"}</h1></div>
   <section class="card" style="margin-top:14px;max-width:520px"><h2>${esc((cloud.me&&cloud.me.full_name)||"")}</h2><form class="body" id="pwForm" novalidate>
     ${first?`<p style="margin:0">Welcome. Your admin gave you a temporary password. Choose your own now; you'll use it to sign in on any device.</p>`:""}
     <input type="email" name="email" autocomplete="username" value="${esc(cloud.session?cloud.session.user.email:"")}" hidden>
     <label class="f"><span>New password</span><input id="pw1" name="new-password" type="password" autocomplete="new-password" minlength="8" required></label>
     <label class="f"><span>Type it again</span><input id="pw2" type="password" autocomplete="new-password" minlength="8" required></label>
     <p style="margin:0;color:var(--muted);font-size:14px">At least 8 characters. Your phone can save it for you.</p>
     <div class="warnline" id="pwErr" hidden></div>
     <button class="btn primary" id="pwBtn" type="submit">${first?"Save and continue":"Save new password"}</button>
   </form></section>`;
  setActions([]);
  const b=$("#back");if(b)b.onclick=()=>{view={name:"menu"};render()};
  try{$("#pw1").focus()}catch(e){}
  $("#pwForm").onsubmit=async e=>{
    e.preventDefault();const err=$("#pwErr"),btn=$("#pwBtn");err.hidden=true;
    const a=$("#pw1").value,c=$("#pw2").value;
    const fail=m=>{err.textContent=m;err.hidden=false};
    if(a.length<8)return fail("Use at least 8 characters.");
    if(a!==c)return fail("The two passwords don't match.");
    if(navigator.onLine===false)return fail("You're offline. Try again when you have signal.");
    btn.disabled=true;btn.textContent="Saving…";
    try{
      const {error}=await cloud.sb.auth.updateUser({password:a});
      if(error)throw error;
      await cloud.sb.rpc("mark_password_set").then(()=>{},()=>{});
      if(cloud.me){cloud.me.password_set=true;lsSet("aeg.me",cloud.me)}
      toast("Password saved");view={name:first?"list":"menu"};render();syncNow();
    }catch(ex){const m=ex.message||String(ex);
      fail(/different from the old/i.test(m)?"Choose a password that's different from your temporary one.":/weak|short|characters/i.test(m)?"That password is too weak. Make it longer or add numbers and symbols.":"Couldn't save the password: "+m);
      btn.disabled=false;btn.textContent=first?"Save and continue":"Save new password"}
  };
}
function accountCardHTML(){
  if(!cloud.on)return "";
  if(!cloud.session)return `<section class="card" style="margin-top:14px"><h2>Shared database</h2><div class="body"><p style="margin:0">You're not signed in, so sheets stay on this device.</p><button class="btn primary" id="acSignIn">Sign in</button></div></section>`;
  const n=pendingCount();const last=cloud.lastSync||lsGet("aeg.lastSync",null);
  const roleName={crew:"Field crew",supervisor:"Supervisor",admin:"Admin"}[(cloud.me||{}).role]||"No role yet";
  return `<section class="card" style="margin-top:14px"><h2>Shared database <small>${esc(roleName)}</small></h2><div class="body">
    <div><b>${esc((cloud.me&&cloud.me.full_name)||cloud.session.user.email)}</b><div class="calc" style="font-family:var(--f-body)">${esc(cloud.session.user.email)}</div></div>
    <div class="calc" style="font-family:var(--f-body);font-size:14px">${n?`${n} sheet${n===1?"":"s"} waiting to upload.`:"Everything on this device is uploaded."}${last?` Last sync ${new Date(last).toLocaleString([],{month:"numeric",day:"numeric",hour:"numeric",minute:"2-digit"})}.`:""}</div>
    ${cloud.error?`<div class="warnline">${esc(cloud.error)}</div>`:""}
    ${view.signOutConfirm?`<div class="confirm" style="margin:0"><p>${n?`${n} sheet${n===1?" hasn't":"s haven't"} uploaded yet. They stay on this device and upload when you sign in again.`:"Sign out of this device?"}</p><button class="btn ghost" id="acKeep">Stay signed in</button><button class="btn danger" id="acOutYes">Sign out</button></div>`:""}
    <div style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn primary" id="acSync">Sync now</button><button class="btn ghost" id="acPw">Change password</button><button class="btn ghost" id="acOut">Sign out</button></div>
  </div></section>`;
}
function wireAccountCard(){
  const a=$("#acSignIn");if(a)a.onclick=()=>{view={name:"signin"};render()};
  const s=$("#acSync");if(s)s.onclick=()=>syncNow({manual:true});
  const pw=$("#acPw");if(pw)pw.onclick=()=>{view={name:"setpw",first:false};render();scrollTo(0,0)};
  const o=$("#acOut");if(o)o.onclick=()=>{view.signOutConfirm=true;render()};
  const k=$("#acKeep");if(k)k.onclick=()=>{view.signOutConfirm=false;render()};
  const y=$("#acOutYes");if(y)y.onclick=async()=>{try{await cloud.sb.auth.signOut()}catch(e){}cloud.session=null;cloud.me=null;lsSet("aeg.me",null);view={name:"menu"};render();toast("Signed out")};
}
$("#sync").addEventListener("click",()=>{if(cloud.on){view={name:"menu"};render();scrollTo(0,0)}});

/* ---------- install + updates ---------- */
window.addEventListener("beforeinstallprompt",e=>{e.preventDefault();deferredInstall=e;if(view.name==="list"||view.name==="menu")render()});
window.addEventListener("appinstalled",()=>{deferredInstall=null;toast("Installed. Open AEG Invert Sheet from your home screen.");render()});
$("#menuBtn").onclick=()=>{view={name:"menu"};render();scrollTo(0,0)};
$("#who").addEventListener("click",()=>{view={name:"menu"};render();scrollTo(0,0)});

if("serviceWorker" in navigator){
  addEventListener("load",()=>{
    navigator.serviceWorker.register("sw.js",{updateViaCache:"none"}).then(reg=>{
      swReg=reg;
      // Installed apps (Windows especially) stay open for days: look for a new version regularly, not only at launch.
      const check=()=>{if(navigator.onLine!==false)reg.update().catch(()=>{})};
      setInterval(check,15*60*1000);
      document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="visible")check()});
      addEventListener("focus",check);addEventListener("online",check);
      const offer=w=>{const u=$("#upd");u.innerHTML=`<div class="update"><p>A new version is ready.</p><button class="btn" id="updBtn">Update</button></div>`;
        $("#updBtn").onclick=()=>{flushSaves();w.postMessage("skipWaiting")}};
      if(reg.waiting&&navigator.serviceWorker.controller)offer(reg.waiting);
      reg.addEventListener("updatefound",()=>{const w=reg.installing;w&&w.addEventListener("statechange",()=>{if(w.state==="installed"&&navigator.serviceWorker.controller)offer(w)})});
    }).catch(()=>{});
    let reloaded=false;
    // A new version took over: save, then reload into it. If someone is mid-typing, wait until they pause.
    const reloadNow=()=>{if(reloaded)return;reloaded=true;flushSaves();setTimeout(()=>location.reload(),300)};
    navigator.serviceWorker.addEventListener("controllerchange",()=>{
      const a=document.activeElement;
      if(a&&/INPUT|TEXTAREA|SELECT/.test(a.tagName)){
        const u=$("#upd");u.innerHTML=`<div class="update"><p>Updated to the latest version.</p><button class="btn" id="updBtn">Reload</button></div>`;
        $("#updBtn").onclick=reloadNow;
        document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="hidden")reloadNow()},{once:true});
      }else reloadNow();
    });
  });
}

setInterval(()=>{if(view.name==="list"&&document.visibilityState==="visible"&&!(document.activeElement&&document.activeElement.id==="q"))render()},5*60*1000);
document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="visible"&&view.name==="list")render()});

/* ---------- boot ---------- */
(async()=>{
  try{for(const s of await dbAllSheets())sheets[s.id]=s}
  catch(e){toast("This browser blocked on-device storage. Use Chrome on Android or Safari on iPad, not a private window.",8000)}
  try{if(navigator.storage&&navigator.storage.persist)navigator.storage.persist()}catch(e){}
  render();
  cloudInit();
})();
})();
