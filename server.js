const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'kazzy.json');
const PORT = Number(process.env.PORT || 4173);
const SESSION_MS = 8 * 60 * 60 * 1000;
const sessions = new Map();
const attempts = new Map();
const mime = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.png':'image/png', '.svg':'image/svg+xml', '.ico':'image/x-icon' };
const visaClause = 'The client understands that all visa decisions are made solely by the relevant country’s authorities. Visa approval is subject to that country’s decision. Kazzy Travels & Tours does not guarantee visa approval and is not responsible for a visa rejection.';

async function readDb() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try { return JSON.parse(await fs.readFile(DATA_FILE, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const fresh = { admin: null, opportunities: [], partners: [], agreements: [] };
    await writeDb(fresh);
    return fresh;
  }
}
async function writeDb(db) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const temp = `${DATA_FILE}.${process.pid}.tmp`;
  await fs.writeFile(temp, JSON.stringify(db, null, 2), { mode: 0o600 });
  await fs.rename(temp, DATA_FILE);
}
const clean = value => String(value ?? '').trim().slice(0, 4000);
const emailOk = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || ''));
const json = (res, status, body, extra = {}) => {
  res.writeHead(status, { 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store', 'x-content-type-options':'nosniff', ...extra });
  res.end(JSON.stringify(body));
};
function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map(x => x.trim().split('=').map(decodeURIComponent)).filter(x => x.length === 2));
}
function getSession(req) {
  const id = cookies(req).kazzy_session;
  const session = sessions.get(id);
  if (!session || session.expires < Date.now()) { sessions.delete(id); return null; }
  session.expires = Date.now() + SESSION_MS;
  return session;
}
function requireSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
function limit(key, max, windowMs) {
  const now = Date.now();
  const row = attempts.get(key);
  if (!row || row.until <= now) { attempts.set(key, { count:1, until:now + windowMs }); return true; }
  if (row.count >= max) return false;
  row.count++;
  return true;
}
async function body(req) {
  let value = '';
  for await (const chunk of req) {
    value += chunk;
    if (value.length > 300_000) throw Object.assign(new Error('Request is too large.'), { status:413 });
  }
  try { return JSON.parse(value || '{}'); }
  catch { throw Object.assign(new Error('Please send valid form data.'), { status:400 }); }
}
const auth = req => getSession(req)?.admin === true;
function safeOpportunity(input, existing = {}) {
  const o = {
    id: existing.id || crypto.randomUUID(),
    title: clean(input.title), country: clean(input.country), type: clean(input.type),
    summary: clean(input.summary), requirements: clean(input.requirements),
    compensation: clean(input.compensation), closingDate: clean(input.closingDate),
    status: input.status === 'active' ? 'active' : 'draft',
    updatedAt: new Date().toISOString(), createdAt: existing.createdAt || new Date().toISOString()
  };
  if (!o.title || !o.country || !o.type || !o.summary) throw Object.assign(new Error('Title, country, opportunity type and summary are required.'), { status:400 });
  return o;
}
function validSignature(value) {
  if (typeof value !== 'string' || value.length > 180_000) return false;
  return /^data:image\/(png|webp);base64,[A-Za-z0-9+/=]+$/.test(value);
}
function publicAgreement(a) {
  return { id:a.id, reference:a.reference, clientName:a.clientName, opportunityTitle:a.opportunityTitle, country:a.country, opportunityType:a.opportunityType, agreedDetails:a.agreedDetails, fee:a.fee, visaClause, agentName:a.agentName || 'Kazzy Travels & Tours', clientSignedAt:a.clientSignedAt, agentSignedAt:a.agentSignedAt, clientSignature:a.clientSignature, agentSignature:a.agentSignature, status:a.clientSignedAt && a.agentSignedAt ? 'signed' : a.status, createdAt:a.createdAt };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  try {
    if (pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && !requireSameOrigin(req)) return json(res, 403, { error:'Request origin could not be verified.' });
      const db = await readDb();
      if (req.method === 'GET' && pathname === '/api/status') return json(res, 200, { needsSetup:!db.admin, setupEnabled:!!process.env.KAZZY_SETUP_KEY });
      if (req.method === 'GET' && pathname === '/api/opportunities') return json(res, 200, db.opportunities.filter(o => o.status === 'active').sort((a,b) => b.updatedAt.localeCompare(a.updatedAt)));
      if (req.method === 'POST' && pathname === '/api/partners') {
        const ip = req.socket.remoteAddress || 'unknown';
        if (!limit(`partner:${ip}`, 4, 60 * 60 * 1000)) return json(res, 429, { error:'Please try again later.' });
        const input = await body(req);
        const partner = {
          id:crypto.randomUUID(), submittedAt:new Date().toISOString(), status:'new',
          contactName:clean(input.contactName), organization:clean(input.organization), country:clean(input.country),
          email:clean(input.email).toLowerCase(), phone:clean(input.phone), website:clean(input.website),
          registration:clean(input.registration), years:clean(input.years), opportunityTypes:Array.isArray(input.opportunityTypes) ? input.opportunityTypes.map(clean).filter(Boolean).slice(0,3) : [],
          sectors:clean(input.sectors), opportunityDetails:clean(input.opportunityDetails), workerCountries:clean(input.workerCountries),
          qualifications:clean(input.qualifications), compensation:clean(input.compensation), fees:clean(input.fees), workerSupport:clean(input.workerSupport), references:clean(input.references)
        };
        if (!partner.contactName || !partner.organization || !partner.country || !emailOk(partner.email) || !partner.phone || !partner.opportunityTypes.length || !partner.opportunityDetails) return json(res, 400, { error:'Please complete all required fields and include a valid email.' });
        db.partners.unshift(partner); await writeDb(db);
        return json(res, 201, { ok:true, message:'Thank you. Your partnership information has been sent to Kazzy Travels & Tours.' });
      }
      if (req.method === 'POST' && pathname === '/api/setup') {
        if (db.admin) return json(res, 409, { error:'The admin account has already been set up.' });
        if (!process.env.KAZZY_SETUP_KEY) return json(res, 503, { error:'Admin setup is disabled. Set KAZZY_SETUP_KEY before starting the server.' });
        const input = await body(req);
        if (!limit(`setup:${req.socket.remoteAddress}`, 5, 15 * 60 * 1000)) return json(res, 429, { error:'Too many attempts. Please wait and try again.' });
        if (String(input.setupKey || '') !== process.env.KAZZY_SETUP_KEY) return json(res, 403, { error:'That setup key is not correct.' });
        const email = clean(input.email).toLowerCase(); const password = String(input.password || '');
        if (!emailOk(email) || password.length < 12 || password.length > 200) return json(res, 400, { error:'Use a valid email and a password between 12 and 200 characters.' });
        const salt = crypto.randomBytes(16).toString('hex');
        const hash = await new Promise((resolve, reject) => crypto.scrypt(password, salt, 64, (e, key) => e ? reject(e) : resolve(key.toString('hex'))));
        db.admin = { email, salt, hash, createdAt:new Date().toISOString() }; await writeDb(db);
        return json(res, 201, { ok:true, message:'Admin account created. Sign in to continue.' });
      }
      if (req.method === 'POST' && pathname === '/api/login') {
        if (!limit(`login:${req.socket.remoteAddress}`, 8, 15 * 60 * 1000)) return json(res, 429, { error:'Too many login attempts. Please wait and try again.' });
        const input = await body(req); const email = clean(input.email).toLowerCase(); const password = String(input.password || '');
        if (!db.admin || email !== db.admin.email) return json(res, 401, { error:'Email or password is incorrect.' });
        const hash = await new Promise((resolve, reject) => crypto.scrypt(password, db.admin.salt, 64, (e, key) => e ? reject(e) : resolve(key.toString('hex'))));
        if (!crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(db.admin.hash, 'hex'))) return json(res, 401, { error:'Email or password is incorrect.' });
        const id = crypto.randomBytes(32).toString('hex'); sessions.set(id, { admin:true, expires:Date.now() + SESSION_MS });
        const secure = process.env.KAZZY_SECURE_COOKIES === '1' ? '; Secure' : '';
        return json(res, 200, { ok:true, email:db.admin.email }, { 'set-cookie':`kazzy_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS/1000}${secure}` });
      }
      if (req.method === 'POST' && pathname === '/api/logout') {
        const id = cookies(req).kazzy_session; sessions.delete(id);
        return json(res, 200, { ok:true }, { 'set-cookie':'kazzy_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
      }
      if (req.method === 'GET' && pathname === '/api/me') return auth(req) ? json(res, 200, { authenticated:true, email:db.admin.email }) : json(res, 401, { authenticated:false });
      if (pathname.startsWith('/api/admin/')) {
        if (!auth(req)) return json(res, 401, { error:'Please sign in to the admin area.' });
        if (req.method === 'GET' && pathname === '/api/admin/opportunities') return json(res, 200, db.opportunities);
        if (req.method === 'POST' && pathname === '/api/admin/opportunities') {
          const input = await body(req); const current = db.opportunities.find(o => o.id === input.id);
          const saved = safeOpportunity(input, current || {});
          if (current) db.opportunities = db.opportunities.map(o => o.id === current.id ? saved : o);
          else db.opportunities.unshift(saved);
          await writeDb(db); return json(res, 200, saved);
        }
        const deleteMatch = pathname.match(/^\/api\/admin\/opportunities\/([\w-]+)$/);
        if (req.method === 'DELETE' && deleteMatch) { db.opportunities = db.opportunities.filter(o => o.id !== deleteMatch[1]); await writeDb(db); return json(res, 200, { ok:true }); }
        if (req.method === 'GET' && pathname === '/api/admin/partners') return json(res, 200, db.partners);
        const partnerStatus = pathname.match(/^\/api\/admin\/partners\/([\w-]+)$/);
        if (req.method === 'POST' && partnerStatus) {
          const input = await body(req); const item = db.partners.find(p => p.id === partnerStatus[1]);
          if (!item) return json(res, 404, { error:'Application not found.' });
          item.status = ['new','reviewing','approved','declined'].includes(input.status) ? input.status : item.status;
          await writeDb(db); return json(res, 200, item);
        }
        if (req.method === 'GET' && pathname === '/api/admin/agreements') return json(res, 200, db.agreements.map(a => ({ ...publicAgreement(a), token:a.token, clientEmail:a.clientEmail, clientPhone:a.clientPhone })));
        if (req.method === 'GET' && pathname === '/api/admin/profile') return json(res, 200, db.agentProfile || { name:'Kazzy Travels & Tours', signature:null });
        if (req.method === 'POST' && pathname === '/api/admin/profile') {
          const input = await body(req); const name = clean(input.name).slice(0,180); const signature = input.signature || null;
          if (!name) return json(res,400,{error:'Enter the agent name to show on agreements.'});
          if (signature && !validSignature(signature)) return json(res,400,{error:'The saved signature image is not valid.'});
          db.agentProfile = { name, signature }; await writeDb(db); return json(res,200,{ name, signature });
        }
        if (req.method === 'POST' && pathname === '/api/admin/agreements') {
          const input = await body(req); const opportunity = db.opportunities.find(o => o.id === input.opportunityId);
          if (!opportunity) return json(res, 400, { error:'Select an existing opportunity for this agreement.' });
          const clientName = clean(input.clientName); const clientEmail = clean(input.clientEmail).toLowerCase(); const clientPhone = clean(input.clientPhone);
          if (!clientName || (!clientEmail && !clientPhone) || (clientEmail && !emailOk(clientEmail))) return json(res, 400, { error:'Add the client name and at least one valid contact method.' });
          const n = db.agreements.length + 1;
          const agreement = {
            id:crypto.randomUUID(), token:crypto.randomBytes(32).toString('hex'), reference:`KAZ-${new Date().getFullYear()}-${String(n).padStart(4,'0')}`,
            clientName, clientEmail, clientPhone, opportunityId:opportunity.id, opportunityTitle:opportunity.title, country:opportunity.country, opportunityType:opportunity.type,
            agreedDetails:clean(input.agreedDetails), fee:clean(input.fee), visaClause,
            clientSignature:null, agentSignature:db.agentProfile?.signature || null, agentName:db.agentProfile?.name || 'Kazzy Travels & Tours', clientSignedAt:null, agentSignedAt:new Date().toISOString(), status:'awaiting-client-signature', createdAt:new Date().toISOString()
          };
          db.agreements.unshift(agreement); await writeDb(db); return json(res, 201, { ...publicAgreement(agreement), token:agreement.token });
        }
        const deleteAgreement = pathname.match(/^\/api\/admin\/agreements\/([\w-]+)$/);
        if (req.method === 'DELETE' && deleteAgreement) {
          const exists = db.agreements.some(a => a.id === deleteAgreement[1]);
          if (!exists) return json(res, 404, { error:'Agreement not found.' });
          db.agreements = db.agreements.filter(a => a.id !== deleteAgreement[1]);
          await writeDb(db); return json(res, 200, { ok:true });
        }
        const signAdmin = pathname.match(/^\/api\/admin\/agreements\/([\w-]+)\/sign$/);
        if (req.method === 'POST' && signAdmin) {
          const item = db.agreements.find(a => a.id === signAdmin[1]); if (!item) return json(res,404,{error:'Agreement not found.'});
          const input = await body(req); if (!validSignature(input.signature)) return json(res,400,{error:'Please add a clear signature before signing.'});
          if (!item.agentSignature) { item.agentSignature=input.signature; item.agentName=db.agentProfile?.name || item.agentName || 'Kazzy Travels & Tours'; item.agentSignedAt=new Date().toISOString(); }
          item.status=item.clientSignature?'signed':'awaiting-client-signature'; await writeDb(db); return json(res,200,publicAgreement(item));
        }
        return json(res, 404, { error:'Admin resource not found.' });
      }
      const publicSign = pathname.match(/^\/api\/sign\/([a-f0-9]{64})$/);
      if (req.method === 'GET' && publicSign) {
        const item=db.agreements.find(a=>a.token===publicSign[1]); if(!item) return json(res,404,{error:'This agreement link is invalid or expired.'});
        const result=publicAgreement(item); delete result.clientEmail; delete result.clientPhone; return json(res,200,result);
      }
      if (req.method === 'POST' && publicSign) {
        const item=db.agreements.find(a=>a.token===publicSign[1]); if(!item) return json(res,404,{error:'This agreement link is invalid or expired.'});
        if(item.clientSignature) return json(res,409,{error:'The client signature has already been recorded.'});
        const input=await body(req); if(!validSignature(input.signature)) return json(res,400,{error:'Please add your signature before submitting.'});
        item.clientSignature=input.signature;item.clientSignedAt=new Date().toISOString();item.status=item.agentSignedAt?'signed':'awaiting-agent-signature';await writeDb(db);return json(res,200,{ok:true,status:item.status});
      }
      return json(res, 404, { error:'API route not found.' });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow:'GET, HEAD' }); return res.end('Method not allowed'); }
    if (pathname === '/data' || pathname.startsWith('/data/') || pathname === '/server.js' || pathname === '/README.md' || pathname.endsWith('.json')) { res.writeHead(404); return res.end('Not found'); }
    const candidate = pathname === '/' ? 'index.html' : pathname.slice(1);
    const file = path.resolve(ROOT, candidate);
    if (!file.startsWith(ROOT + path.sep) || !mime[path.extname(file).toLowerCase()]) { res.writeHead(404); return res.end('Not found'); }
    const content = await fs.readFile(file);
    res.writeHead(200, { 'content-type':mime[path.extname(file).toLowerCase()], 'x-content-type-options':'nosniff', 'referrer-policy':'strict-origin-when-cross-origin', 'cache-control':path.extname(file)==='.html'?'no-store':'public, max-age=3600' });
    if (req.method === 'HEAD') return res.end();
    res.end(content);
  } catch (error) {
    if (error.code === 'ENOENT') { res.writeHead(404); return res.end('Not found'); }
    json(res, error.status || 500, { error:error.status ? error.message : 'Something went wrong. Please try again.' });
  }
});

server.listen(PORT, () => console.log(`Kazzy Travels website is running at http://localhost:${PORT}`));
