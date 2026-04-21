const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');

const PORT = 3000;
const DB_FILE = path.join(__dirname, 'db.json');
const CREDITS_FILE = path.join(__dirname, 'credits.json');
const CONTACTS_FILE = path.join(__dirname, 'contacts.json');
const RESIDENTS_FILE = path.join(__dirname, 'residents.json');
const BACKUPS_DIR = path.join(__dirname, 'backups');

if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR);

const readJ = f => { try { return JSON.parse(fs.readFileSync(f,'utf8')); } catch(e) { return null; } };
const writeJ = (f,d) => fs.writeFileSync(f, JSON.stringify(d,null,2),'utf8');
const readDB = () => readJ(DB_FILE) || [];
const readCredits = () => readJ(CREDITS_FILE) || {};
const readContacts = () => readJ(CONTACTS_FILE) || [];
const readResidents = () => readJ(RESIDENTS_FILE) || [];
const ADVANCES_FILE = path.join(__dirname, 'advances.json');
const readAdvances = () => readJ(ADVANCES_FILE) || [];
const writeAdvances = d => writeJ(ADVANCES_FILE, d);

const MIME = {'.html':'text/html;charset=utf-8','.js':'application/javascript','.json':'application/json','.css':'text/css','.png':'image/png','.jpg':'image/jpeg'};

async function parseBody(req) {
  return new Promise(r=>{let b='';req.on('data',d=>b+=d);req.on('end',()=>{try{r(JSON.parse(b||'{}'))}catch(e){r({})}});});
}

// CASCADE: apply delta to a month AND all subsequent months' balance_end
// This ensures balance_end stays consistent when we retroactively change earlier months
function cascadeDelta(db, fromKey, delta, excludeKey) {
  const r = Math.round(delta * 10) / 10;
  for (const m of db) {
    if (m.key >= fromKey && m.key !== excludeKey) {
      m.balance_end = Math.round(((m.balance_end||0) + r) * 10) / 10;
    }
  }
}

// Simple delta on single month only (for current month operations)
function applyDelta(month, d) {
  month.balance_end = Math.round(((month.balance_end||0)+d)*10)/10;
}

// Recompute which apartments are paid via advances for all existing months
// Returns list of {apt, month} that were set to paid
function recomputeAdvancedApts(db, advances) {
  const applied = [];
  const sortedMonths = [...db].sort((a,b) => a.key.localeCompare(b.key));
  
  // For each advance, determine which months it covers
  for (const adv of advances) {
    let covered = 0;
    for (const m of sortedMonths) {
      if (m.key < adv.start_month) continue;
      if (covered >= adv.months_paid) break;
      const aptData = m.apartments[adv.apt];
      if (aptData && aptData.resident) {
        if (!aptData.paid) {
          aptData.paid = true;
          m.total_income = (m.total_income || 0) + 50;
          // Direct update only - cascade was already done when advance was registered
          m.balance_end = Math.round(((m.balance_end || 0) + 50) * 10) / 10;
        }
        applied.push({apt: adv.apt, month: m.key});
        covered++;
      }
    }
  }
  return applied;
}

function autoBackup(label) {
  try {
    const ts = new Date().toISOString().replace(/[:.]/g,'-').slice(0,19);
    writeJ(path.join(BACKUPS_DIR,`${label}_${ts}.json`),{db:readDB(),credits:readCredits()});
    const all = fs.readdirSync(BACKUPS_DIR).filter(f=>f.endsWith('.json')).sort();
    if(all.length>30) all.slice(0,all.length-30).forEach(f=>{try{fs.unlinkSync(path.join(BACKUPS_DIR,f))}catch(e){}});
  }catch(e){}
}

const server = http.createServer(async (req,res)=>{
  const pathname = url.parse(req.url).pathname;
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers','Content-Type');
  if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}

  const ok = d=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(d));};
  const fail = m=>{res.writeHead(400);res.end(JSON.stringify({error:m}));};

  // Static files
  if(!pathname.startsWith('/api/')){
    let fp=pathname==='/'?'/index.html':pathname;
    fp=path.join(__dirname,'public',fp);
    fs.readFile(fp,(e,d)=>{
      if(e){res.writeHead(404);res.end('404');return;}
      res.writeHead(200,{'Content-Type':MIME[path.extname(fp)]||'text/plain'});
      res.end(d);
    });
    return;
  }

  if(req.method==='GET'&&pathname==='/api/data')
    return ok({months:readDB(),credits:readCredits(),advances:readAdvances()});

  if(req.method==='GET'&&pathname==='/api/backups'){
    const files=fs.readdirSync(BACKUPS_DIR).filter(f=>f.endsWith('.json')).sort().reverse().slice(0,20);
    return ok({backups:files});
  }
  if(req.method==='POST'&&pathname==='/api/backup'){autoBackup('manual');return ok({ok:true});}
  if(req.method==='POST'&&pathname==='/api/restore'){
    const b=await parseBody(req);
    const fp=path.join(BACKUPS_DIR,path.basename(b.file));
    if(!fs.existsSync(fp))return fail('not found');
    autoBackup('before_restore');
    const saved=readJ(fp);
    writeJ(DB_FILE,saved.db||saved);
    if(saved.credits)writeJ(CREDITS_FILE,saved.credits);
    return ok({ok:true});
  }

  if(req.method==='GET'&&pathname==='/api/contacts')return ok({contacts:readContacts()});
  if(req.method==='POST'&&pathname==='/api/contacts/save'){const b=await parseBody(req);writeJ(CONTACTS_FILE,b.contacts||[]);return ok({ok:true});}
  if(req.method==='GET'&&pathname==='/api/residents')return ok({residents:readResidents()});
  if(req.method==='POST'&&pathname==='/api/residents/save'){const b=await parseBody(req);writeJ(RESIDENTS_FILE,b.residents||[]);return ok({ok:true});}

  if(req.method==='POST'&&pathname==='/api/payment'){
    const b=await parseBody(req);
    const db=readDB();
    const month=db.find(m=>m.key===b.key);
    if(!month)return fail('not found');
    const apt=month.apartments[String(b.apt)];
    if(!apt||apt.paid===b.paid)return ok({ok:true,month});
    apt.paid=b.paid;
    const d=b.paid?50:-50;
    month.total_income=(month.total_income||0)+d;
    // Cascade: payment in month X affects balance of X and all subsequent months
    cascadeDelta(db, b.key, d, null);
    writeJ(DB_FILE,db);
    return ok({ok:true,month});
  }

  if(req.method==='POST'&&pathname==='/api/resident/set'){
    const b=await parseBody(req);
    const db=readDB();
    let changed=0;
    for(const m of db){
      if(m.key<(b.from_key||'2019-01'))continue;
      if(!m.apartments[String(b.apt)])m.apartments[String(b.apt)]={paid:false,resident:''};
      m.apartments[String(b.apt)].resident=b.resident;
      changed++;
    }
    writeJ(DB_FILE,db);
    return ok({ok:true,changed});
  }

  if(req.method==='POST'&&pathname==='/api/expense/add'){
    const b=await parseBody(req);
    const db=readDB();
    const month=db.find(m=>m.key===b.key);
    if(!month)return fail('not found');
    const amt=parseFloat(b.amount);
    const exp={desc:b.desc,amount:amt};
    if(b.receipt)exp.receipt=b.receipt;
    month.expenses.push(exp);
    month.total_expense=(month.total_expense||0)+amt;
    cascadeDelta(db, b.key, -amt, null);
    writeJ(DB_FILE,db);
    return ok({ok:true,month});
  }

  if(req.method==='POST'&&pathname==='/api/expense/edit'){
    const b=await parseBody(req);
    const db=readDB();
    const month=db.find(m=>m.key===b.key);
    if(!month||!month.expenses[b.index])return fail('not found');
    if(b.amount!==undefined){
      const old=month.expenses[b.index].amount;
      const nw=parseFloat(b.amount);
      month.expenses[b.index].amount=nw;
      month.total_expense=month.expenses.reduce((s,e)=>s+e.amount,0);
      cascadeDelta(db, b.key, old-nw, null);
    }
    if(b.desc!==undefined)month.expenses[b.index].desc=b.desc;
    if(b.receipt!==undefined)month.expenses[b.index].receipt=b.receipt;
    writeJ(DB_FILE,db);
    return ok({ok:true,month});
  }

  if(req.method==='POST'&&pathname==='/api/expense/delete'){
    const b=await parseBody(req);
    const db=readDB();
    const month=db.find(m=>m.key===b.key);
    if(!month)return fail('not found');
    const amt=month.expenses[b.index]?.amount||0;
    month.expenses.splice(b.index,1);
    month.total_expense=month.expenses.reduce((s,e)=>s+e.amount,0);
    cascadeDelta(db, b.key, amt, null);
    writeJ(DB_FILE,db);
    return ok({ok:true,month});
  }

  // ADVANCE - FULLY FIXED with cascade
  if(req.method==='POST'&&pathname==='/api/advance'){
    const b=await parseBody(req);
    const db=readDB();
    const regMonth=db.find(m=>m.key===b.key);
    if(!regMonth)return fail('not found');
    if(!regMonth.advance_payments)regMonth.advance_payments=[];

    const adv={
      id:Date.now().toString(),
      apt:String(b.apt),
      months_paid:parseInt(b.months_paid),
      amount:parseFloat(b.amount),
      note:b.note||'',
      date:new Date().toISOString().split('T')[0],
      applied_to:[]
    };

    regMonth.advance_payments.push(adv);
    regMonth.advance_total=(regMonth.advance_total||0)+adv.amount;
    // Add advance amount to THIS month and cascade forward
    cascadeDelta(db, b.key, adv.amount, null);

    // Apply to ALL existing future months (regardless of when they were created)
    const credits=readCredits();
    let remaining=adv.months_paid;

    // Apply from registration month INCLUSIVE (>= b.key) so current month also gets applied
    const futureMonths=db
      .filter(m=>m.key>=b.key)
      .sort((a,b2)=>a.key.localeCompare(b2.key));

    for(const fm of futureMonths){
      if(remaining<=0)break;
      const fmApt=fm.apartments[String(b.apt)];
      if(fmApt&&fmApt.resident){
        if(!fmApt.paid){
          fmApt.paid=true;
          fm.total_income=(fm.total_income||0)+50;
          // NOTE: DO NOT cascade here - the advance amount cascade above already
          // covered this. Just update this month's balance_end directly.
          fm.balance_end=Math.round(((fm.balance_end||0)+50)*10)/10;
          adv.applied_to.push(fm.key);
        } else {
          adv.applied_to.push(fm.key+'_already');
        }
        remaining--;
      }
    }

    if(!credits[String(b.apt)])credits[String(b.apt)]=0;
    credits[String(b.apt)]+=remaining;

    writeJ(CREDITS_FILE,credits);
    writeJ(DB_FILE,db);
    return ok({
      ok:true,
      month:regMonth,
      credits,
      applied:adv.applied_to.filter(k=>!k.includes('_already'))
    });
  }

  if(req.method==='POST'&&pathname==='/api/advance/delete'){
    const b=await parseBody(req);
    const db=readDB();
    const regMonth=db.find(m=>m.key===b.key);
    if(!regMonth||!regMonth.advance_payments)return fail('not found');
    const idx=regMonth.advance_payments.findIndex(a=>a.id===b.id);
    if(idx<0)return fail('not found');
    const adv=regMonth.advance_payments.splice(idx,1)[0];

    regMonth.advance_total=(regMonth.advance_total||0)-adv.amount;
    cascadeDelta(db, b.key, -adv.amount, null);

    for(const mk of(adv.applied_to||[])){
      if(mk.includes('_already'))continue;
      const fm=db.find(m=>m.key===mk);
      if(fm&&fm.apartments[adv.apt]&&fm.apartments[adv.apt].paid){
        fm.apartments[adv.apt].paid=false;
        fm.total_income=Math.max(0,(fm.total_income||0)-50);
        cascadeDelta(db, mk, -50, null);
      }
    }

    const credits=readCredits();
    const usedCred=adv.applied_to.filter(k=>!k.includes('_already')).length;
    const remainCred=adv.months_paid-usedCred;
    if(credits[adv.apt])credits[adv.apt]=Math.max(0,credits[adv.apt]-remainCred);
    writeJ(CREDITS_FILE,credits);
    writeJ(DB_FILE,db);
    return ok({ok:true,month:regMonth,credits});
  }

  if(req.method==='GET'&&pathname==='/api/advances/all'){
    const db=readDB();
    const all=[];
    for(const m of db){
      for(const a of(m.advance_payments||[])){
        const aptInfo=m.apartments[a.apt]||{};
        all.push({...a,month_key:m.key,resident:aptInfo.resident||''});
      }
    }
    all.sort((a,b)=>b.date.localeCompare(a.date));
    return ok({advances:all});
  }

  if(req.method==='POST'&&pathname==='/api/month/add'){
    const b=await parseBody(req);
    const key=`${b.year}-${b.month}`;
    const db=readDB();
    if(db.find(m=>m.key===key))return fail('exists');
    const sorted=[...db].sort((a,b2)=>b2.key.localeCompare(a.key));
    const last=sorted[0];
    const credits=readCredits();
    const apts={};
    const autoApplied=[];
    for(let i=1;i<=14;i++){
      const prev=last&&last.apartments[String(i)];
      const hasCred=(credits[String(i)]||0)>0;
      apts[String(i)]={paid:hasCred,resident:prev?prev.resident:''};
      if(hasCred&&prev?.resident)autoApplied.push(i);
    }
    autoApplied.forEach(i=>{if(credits[String(i)]>0)credits[String(i)]--;});
    writeJ(CREDITS_FILE,credits);
    // Apply any existing advances to new month
    const advances=readAdvances();
    for(const adv of advances){
      if(!apts[adv.apt]||!apts[adv.apt].resident)continue;
      // Count how many months already covered by this advance
      const alreadyCovered=db.filter(m=>m.key>=adv.start_month&&m.key<key).filter(m=>{
        const a=m.apartments[adv.apt];return a&&a.resident&&a.paid;
      }).length;
      if(alreadyCovered<adv.months_paid){
        apts[adv.apt].paid=true;
        if(autoApplied.indexOf(parseInt(adv.apt))<0&&apts[adv.apt].resident)
          autoApplied.push(parseInt(adv.apt));
      }
    }
    const paidCnt=Object.values(apts).filter(a=>a.paid&&a.resident).length;
    const prevBal=last?(last.balance_end||0):0;
    const newM={
      year:b.year,month:b.month,key,
      no_collection:false,apartments:apts,expenses:[],
      total_income:paidCnt*50,total_expense:0,advance_total:0,
      balance_prev:prevBal,
      balance_end:Math.round((prevBal+paidCnt*50)*10)/10,
      paid_count:paidCnt,
      active_apts:Object.values(apts).filter(a=>a.resident).length,
      advance_payments:[],auto_paid_from_credits:autoApplied
    };
    db.push(newM);
    writeJ(DB_FILE,db);
    autoBackup(`auto_${key}`);
    return ok({ok:true,month:newM,credits,auto_paid:autoApplied});
  }


  // WhatsApp Cloud API send message
  if(req.method==='POST'&&pathname==='/api/whatsapp/send'){
    const b=await parseBody(req);
    const {phone, message, wa_token, wa_phone_id} = b;
    if(!phone||!message||!wa_token||!wa_phone_id){return fail('missing params');}
    
    // Format phone: Morocco 0612... -> 212612...
    let formatted = phone.replace(/\s/g,'');
    if(formatted.startsWith('0')) formatted = '212' + formatted.slice(1);
    if(!formatted.startsWith('+')) formatted = '+' + formatted;
    formatted = formatted.replace('+','');
    
    try {
      const https = require('https');
      const body = JSON.stringify({
        messaging_product: 'whatsapp',
        to: formatted,
        type: 'text',
        text: { body: message }
      });
      
      const result = await new Promise((resolve, reject) => {
        const options = {
          hostname: 'graph.facebook.com',
          path: `/v19.0/${wa_phone_id}/messages`,
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${wa_token}`,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body)
          }
        };
        const reqWA = https.request(options, (res2) => {
          let data = '';
          res2.on('data', d => data += d);
          res2.on('end', () => {
            try { resolve(JSON.parse(data)); }
            catch(e) { resolve({error: data}); }
          });
        });
        reqWA.on('error', reject);
        reqWA.write(body);
        reqWA.end();
      });
      
      if(result.error){return fail(JSON.stringify(result.error));}
      return ok({ok:true, message_id: result.messages?.[0]?.id});
    } catch(e) {
      return fail(e.message);
    }
  }

  // Save WhatsApp settings
  if(req.method==='POST'&&pathname==='/api/whatsapp/settings'){
    const b=await parseBody(req);
    writeJ(path.join(__dirname,'wa_settings.json'),{token:b.token,phone_id:b.phone_id});
    return ok({ok:true});
  }
  
  if(req.method==='GET'&&pathname==='/api/whatsapp/settings'){
    const s=readJ(path.join(__dirname,'wa_settings.json'))||{};
    return ok({token:s.token||'',phone_id:s.phone_id||''});
  }
  res.writeHead(404);res.end('Not found');
});

server.listen(PORT,'0.0.0.0',()=>{
  autoBackup('startup');
  console.log('\n  ✅ السيرفر شغال!\n');
  console.log('  📱 من هذا الحاسوب: http://localhost:'+PORT+'\n');
  const{networkInterfaces}=require('os');const nets=networkInterfaces();
  for(const n of Object.keys(nets))for(const ni of nets[n])
    if(ni.family==='IPv4'&&!ni.internal)console.log('  📱 من التلفون: http://'+ni.address+':'+PORT);
  console.log('\n  ⚠️  Ctrl+C للإيقاف\n');
});
