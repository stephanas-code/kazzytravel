const crypto = require('node:crypto');

const DB_KEY = 'kazzy:website:data:v1';
const LOCK_KEY = 'kazzy:website:write-lock:v1';
const SESSION_SECONDS = 8 * 60 * 60;
const VISA_CLAUSE = 'The client understands that all visa decisions are made solely by the relevant country’s authorities. Visa approval is subject to that country’s decision. Kazzy Travels & Tours does not guarantee visa approval and is not responsible for a visa rejection.';

function configured() {
  return !!(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}
async function redis(command) {
  const response = await fetch(process.env.UPSTASH_REDIS_REST_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(command)
  });
  const result = await response.json();
  if (!response.ok || result.error) throw new Error('Persistent data store request failed.');
  return result.result;
}
function emptyDb() { return { admin:null, opportunities:[], partners:[], agreements:[] }; }
async function readDb() {
  const raw = await redis(['GET', DB_KEY]);
  return raw ? JSON.parse(raw) : emptyDb();
}
async function writeDb(db) { await redis(['SET', DB_KEY, JSON.stringify(db)]); }
async function acquireLock() {
  const token = crypto.randomBytes(24).toString('hex');
  for (let i = 0; i < 50; i++) {
    if (await redis(['SET', LOCK_KEY, token, 'NX', 'PX', 20000]) === 'OK') return token;
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  throw Object.assign(new Error('The site is busy saving another update. Please try again.'), { status:429 });
}
async function releaseLock(token) {
  const script = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";
  await redis(['EVAL', script, 1, LOCK_KEY, token]);
}
const clean = value => String(value ?? '').trim().slice(0, 4000);
const emailOk = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ''));
function send(res, status, value, headers = {}) {
  res.writeHead(status, { 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store', 'x-content-type-options':'nosniff', ...headers });
  res.end(JSON.stringify(value));
}
function cookieValue(req, name) {
  const pair = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(`${name}=`));
  return pair ? pair.slice(name.length + 1) : '';
}
function sessionCookie(email) {
  const secret = process.env.KAZZY_SESSION_SECRET;
  const payload = Buffer.from(JSON.stringify({ email, exp:Math.floor(Date.now()/1000) + SESSION_SECONDS })).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `kazzy_session=${payload}.${signature}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_SECONDS}`;
}
function sessionEmail(req) {
  try {
    const [payload, signature] = cookieValue(req, 'kazzy_session').split('.');
    if (!payload || !signature || !process.env.KAZZY_SESSION_SECRET) return null;
    const expected = crypto.createHmac('sha256', process.env.KAZZY_SESSION_SECRET).update(payload).digest();
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return value.exp > Math.floor(Date.now()/1000) ? value.email : null;
  } catch { return null; }
}
function isAdmin(req, db) { return !!(db.admin && sessionEmail(req) === db.admin.email); }
function sameOrigin(req) {
  if (!req.headers.origin) return true;
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
}
async function body(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  let data = '';
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 300_000) throw Object.assign(new Error('Request is too large.'), { status:413 });
  }
  try { return JSON.parse(data || '{}'); }
  catch { throw Object.assign(new Error('Please send valid form data.'), { status:400 }); }
}
async function rateLimit(key, max, seconds) {
  const count = Number(await redis(['INCR', key]));
  if (count === 1) await redis(['EXPIRE', key, seconds]);
  return count <= max;
}
function ipKey(req) {
  const ip = (req.headers['x-real-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0] || 'unknown').toString();
  return crypto.createHash('sha256').update(ip).digest('hex').slice(0,24);
}
function safeOpportunity(input, existing = {}) {
  const opportunity = {
    id:existing.id || crypto.randomUUID(), title:clean(input.title), country:clean(input.country), type:clean(input.type),
    summary:clean(input.summary), requirements:clean(input.requirements), compensation:clean(input.compensation),
    closingDate:clean(input.closingDate), status:input.status === 'active' ? 'active' : 'draft',
    updatedAt:new Date().toISOString(), createdAt:existing.createdAt || new Date().toISOString()
  };
  if (!opportunity.title || !opportunity.country || !opportunity.type || !opportunity.summary) throw Object.assign(new Error('Title, country, opportunity type and summary are required.'), { status:400 });
  return opportunity;
}
function validSignature(value) { return typeof value === 'string' && value.length <= 180_000 && /^data:image\/(png|webp);base64,[A-Za-z0-9+/=]+$/.test(value); }
function publicAgreement(a) {
  return { id:a.id, reference:a.reference, clientName:a.clientName, opportunityTitle:a.opportunityTitle, country:a.country, opportunityType:a.opportunityType, agreedDetails:a.agreedDetails, fee:a.fee, visaClause:VISA_CLAUSE, agentName:a.agentName || 'Kazzy Travels & Tours', clientSignedAt:a.clientSignedAt, agentSignedAt:a.agentSignedAt, clientSignature:a.clientSignature, agentSignature:a.agentSignature, status:a.clientSignedAt && a.agentSignedAt ? 'signed' : a.status, createdAt:a.createdAt };
}

module.exports = async function handler(req, res) {
  let lock = null;
  try {
    if (!configured()) return send(res, 503, { error:'Connect an Upstash Redis database in Vercel to enable opportunities, admin, partner submissions and agreements.' });
    const url = new URL(req.url, `https://${req.headers.host || 'kazzy.vercel.app'}`);
    const route = `/${(url.searchParams.get('path') || url.pathname.replace(/^\/api(?:\/index)?\/?/, '')).replace(/^\/+/, '')}`;
    if (req.method !== 'GET' && !sameOrigin(req)) return send(res, 403, { error:'Request origin could not be verified.' });
    const input = req.method === 'POST' ? await body(req) : {};
    const mutating = (req.method === 'POST' && route !== '/login' && route !== '/logout') || req.method === 'DELETE';
    if (mutating) lock = await acquireLock();
    const db = await readDb();

    if (req.method === 'GET' && route === '/status') return send(res, 200, { needsSetup:!db.admin, setupEnabled:!!(process.env.KAZZY_SETUP_KEY && process.env.KAZZY_SESSION_SECRET) });
    if (req.method === 'GET' && route === '/opportunities') return send(res, 200, db.opportunities.filter(o => o.status === 'active').sort((a,b) => b.updatedAt.localeCompare(a.updatedAt)));
    if (req.method === 'POST' && route === '/partners') {
      if (!await rateLimit(`kazzy:rate:partner:${ipKey(req)}`, 4, 3600)) return send(res,429,{error:'Please try again later.'});
      const partner = {
        id:crypto.randomUUID(), submittedAt:new Date().toISOString(), status:'new', contactName:clean(input.contactName), organization:clean(input.organization),
        country:clean(input.country), email:clean(input.email).toLowerCase(), phone:clean(input.phone), website:clean(input.website), registration:clean(input.registration), years:clean(input.years),
        opportunityTypes:Array.isArray(input.opportunityTypes)?input.opportunityTypes.map(clean).filter(Boolean).slice(0,3):[], sectors:clean(input.sectors), opportunityDetails:clean(input.opportunityDetails),
        workerCountries:clean(input.workerCountries), qualifications:clean(input.qualifications), compensation:clean(input.compensation), fees:clean(input.fees), workerSupport:clean(input.workerSupport), references:clean(input.references)
      };
      if (!partner.contactName || !partner.organization || !partner.country || !emailOk(partner.email) || !partner.phone || !partner.opportunityTypes.length || !partner.opportunityDetails) return send(res,400,{error:'Please complete all required fields and include a valid email.'});
      db.partners.unshift(partner); await writeDb(db); return send(res,201,{ok:true,message:'Thank you. Your partnership information has been sent to Kazzy Travels & Tours.'});
    }
    if (req.method === 'POST' && route === '/setup') {
      if (db.admin) return send(res,409,{error:'The admin account has already been set up.'});
      if (!process.env.KAZZY_SETUP_KEY || !process.env.KAZZY_SESSION_SECRET) return send(res,503,{error:'Admin setup is disabled. Configure the setup key and session secret in Vercel.'});
      if (!await rateLimit(`kazzy:rate:setup:${ipKey(req)}`,5,900)) return send(res,429,{error:'Too many attempts. Please wait and try again.'});
      if (String(input.setupKey||'') !== process.env.KAZZY_SETUP_KEY) return send(res,403,{error:'That setup key is not correct.'});
      const email=clean(input.email).toLowerCase(), password=String(input.password||'');
      if (!emailOk(email)||password.length<12||password.length>200) return send(res,400,{error:'Use a valid email and a password between 12 and 200 characters.'});
      const salt=crypto.randomBytes(16).toString('hex');
      const hash=await new Promise((resolve,reject)=>crypto.scrypt(password,salt,64,(error,key)=>error?reject(error):resolve(key.toString('hex'))));
      db.admin={email,salt,hash,createdAt:new Date().toISOString()}; await writeDb(db); return send(res,201,{ok:true,message:'Admin account created. Sign in to continue.'});
    }
    if (req.method === 'POST' && route === '/login') {
      if (!await rateLimit(`kazzy:rate:login:${ipKey(req)}`,8,900)) return send(res,429,{error:'Too many login attempts. Please wait and try again.'});
      const email=clean(input.email).toLowerCase(), password=String(input.password||'');
      if (!db.admin||email!==db.admin.email) return send(res,401,{error:'Email or password is incorrect.'});
      const hash=await new Promise((resolve,reject)=>crypto.scrypt(password,db.admin.salt,64,(error,key)=>error?reject(error):resolve(key.toString('hex'))));
      if(!crypto.timingSafeEqual(Buffer.from(hash,'hex'),Buffer.from(db.admin.hash,'hex')))return send(res,401,{error:'Email or password is incorrect.'});
      return send(res,200,{ok:true,email:db.admin.email},{'set-cookie':sessionCookie(db.admin.email)});
    }
    if (req.method === 'POST' && route === '/logout') return send(res,200,{ok:true},{'set-cookie':'kazzy_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0'});
    if (req.method === 'GET' && route === '/me') return isAdmin(req,db)?send(res,200,{authenticated:true,email:db.admin.email}):send(res,401,{authenticated:false});

    if (route.startsWith('/admin/')) {
      if (!isAdmin(req,db)) return send(res,401,{error:'Please sign in to the admin area.'});
      if (req.method==='GET'&&route==='/admin/opportunities')return send(res,200,db.opportunities);
      if (req.method==='POST'&&route==='/admin/opportunities'){
        const current=db.opportunities.find(o=>o.id===input.id);const saved=safeOpportunity(input,current||{});
        if(current)db.opportunities=db.opportunities.map(o=>o.id===current.id?saved:o);else db.opportunities.unshift(saved);
        await writeDb(db);return send(res,200,saved);
      }
      const deleteMatch=route.match(/^\/admin\/opportunities\/([\w-]+)$/);
      if(req.method==='DELETE'&&deleteMatch){db.opportunities=db.opportunities.filter(o=>o.id!==deleteMatch[1]);await writeDb(db);return send(res,200,{ok:true});}
      if(req.method==='GET'&&route==='/admin/partners')return send(res,200,db.partners);
      const partnerMatch=route.match(/^\/admin\/partners\/([\w-]+)$/);
      if(req.method==='POST'&&partnerMatch){const item=db.partners.find(p=>p.id===partnerMatch[1]);if(!item)return send(res,404,{error:'Application not found.'});if(['new','reviewing','approved','declined'].includes(input.status))item.status=input.status;await writeDb(db);return send(res,200,item);}
      if(req.method==='GET'&&route==='/admin/agreements')return send(res,200,db.agreements.map(a=>({...publicAgreement(a),token:a.token,clientEmail:a.clientEmail,clientPhone:a.clientPhone})));
      if(req.method==='GET'&&route==='/admin/profile')return send(res,200,db.agentProfile||{name:'Kazzy Travels & Tours',signature:null});
      if(req.method==='POST'&&route==='/admin/profile'){
        const name=clean(input.name).slice(0,180),signature=input.signature||null;
        if(!name)return send(res,400,{error:'Enter the agent name to show on agreements.'});
        if(signature&&!validSignature(signature))return send(res,400,{error:'The saved signature image is not valid.'});
        db.agentProfile={name,signature};await writeDb(db);return send(res,200,{name,signature});
      }
      if(req.method==='POST'&&route==='/admin/agreements'){
        const opportunity=db.opportunities.find(o=>o.id===input.opportunityId);if(!opportunity)return send(res,400,{error:'Select an existing opportunity for this agreement.'});
        const clientName=clean(input.clientName),clientEmail=clean(input.clientEmail).toLowerCase(),clientPhone=clean(input.clientPhone);
        if(!clientName||(!clientEmail&&!clientPhone)||(clientEmail&&!emailOk(clientEmail)))return send(res,400,{error:'Add the client name and at least one valid contact method.'});
        const n=db.agreements.length+1;const agreement={id:crypto.randomUUID(),token:crypto.randomBytes(32).toString('hex'),reference:`KAZ-${new Date().getFullYear()}-${String(n).padStart(4,'0')}`,clientName,clientEmail,clientPhone,opportunityId:opportunity.id,opportunityTitle:opportunity.title,country:opportunity.country,opportunityType:opportunity.type,agreedDetails:clean(input.agreedDetails),fee:clean(input.fee),visaClause:VISA_CLAUSE,clientSignature:null,agentSignature:db.agentProfile?.signature||null,agentName:db.agentProfile?.name||'Kazzy Travels & Tours',clientSignedAt:null,agentSignedAt:new Date().toISOString(),status:'awaiting-client-signature',createdAt:new Date().toISOString()};
        db.agreements.unshift(agreement);await writeDb(db);return send(res,201,{...publicAgreement(agreement),token:agreement.token});
      }
      const deleteAgreement=route.match(/^\/admin\/agreements\/([\w-]+)$/);
      if(req.method==='DELETE'&&deleteAgreement){if(!db.agreements.some(a=>a.id===deleteAgreement[1]))return send(res,404,{error:'Agreement not found.'});db.agreements=db.agreements.filter(a=>a.id!==deleteAgreement[1]);await writeDb(db);return send(res,200,{ok:true});}
      const signMatch=route.match(/^\/admin\/agreements\/([\w-]+)\/sign$/);
      if(req.method==='POST'&&signMatch){const item=db.agreements.find(a=>a.id===signMatch[1]);if(!item)return send(res,404,{error:'Agreement not found.'});if(!validSignature(input.signature))return send(res,400,{error:'Please add a clear signature before signing.'});if(!item.agentSignature){item.agentSignature=input.signature;item.agentName=db.agentProfile?.name||item.agentName||'Kazzy Travels & Tours';item.agentSignedAt=new Date().toISOString()}item.status=item.clientSignature?'signed':'awaiting-client-signature';await writeDb(db);return send(res,200,publicAgreement(item));}
      return send(res,404,{error:'Admin resource not found.'});
    }
    const signMatch=route.match(/^\/sign\/([a-f0-9]{64})$/);
    if(req.method==='GET'&&signMatch){const item=db.agreements.find(a=>a.token===signMatch[1]);if(!item)return send(res,404,{error:'This agreement link is invalid or expired.'});return send(res,200,publicAgreement(item));}
    if(req.method==='POST'&&signMatch){const item=db.agreements.find(a=>a.token===signMatch[1]);if(!item)return send(res,404,{error:'This agreement link is invalid or expired.'});if(item.clientSignature)return send(res,409,{error:'The client signature has already been recorded.'});if(!validSignature(input.signature))return send(res,400,{error:'Please add your signature before submitting.'});item.clientSignature=input.signature;item.clientSignedAt=new Date().toISOString();item.status=item.agentSignedAt?'signed':'awaiting-agent-signature';await writeDb(db);return send(res,200,{ok:true,status:item.status});}
    return send(res,404,{error:'API route not found.'});
  } catch(error) {
    send(res,error.status||500,{error:error.status?error.message:'Something went wrong. Please try again.'});
  } finally {
    if(lock) { try { await releaseLock(lock); } catch {} }
  }
};
