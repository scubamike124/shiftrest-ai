// In-memory stand-in for Supabase auth + tables (tests only).
const http=require('http');const T={};const users={};const log=[];
const b64=o=>Buffer.from(JSON.stringify(o)).toString('base64url');const crypto=require('crypto');
const row=u=>({id:u.id,aud:'authenticated',role:'authenticated',email:u.email,email_confirmed_at:u.ok?'2026-01-01T00:00:00Z':null,confirmed_at:u.ok?'2026-01-01T00:00:00Z':null,app_metadata:{provider:'email'},user_metadata:{},identities:[{id:'1'}],created_at:'2026-01-01T00:00:00Z'});
const sess=u=>{const exp=Math.floor(Date.now()/1000)+3600;return{access_token:`${b64({alg:'HS256',typ:'JWT'})}.${b64({sub:u.id,exp,iss:'http://127.0.0.1:'+(process.env.PORT||59999)+'/auth/v1',role:'authenticated',email:u.email,aal:'aal1',session_id:'s'})}.c2ln`,refresh_token:'r-'+u.id,token_type:'bearer',expires_in:3600,expires_at:exp,user:row(u)}};
const byTok=t=>{try{const c=JSON.parse(Buffer.from(t.split('.')[1],'base64url'));return Object.values(users).find(u=>u.id===c.sub)}catch{}};
http.createServer((q,r)=>{let d='';q.on('data',c=>d+=c);q.on('end',()=>{const u=new URL(q.url,'http://x');const p=u.pathname;let b={};try{b=JSON.parse(d||'{}')}catch{}
const h={'access-control-allow-origin':'*','access-control-allow-headers':'*, authorization, apikey, content-type, x-client-info, accept-profile, content-profile, prefer, x-supabase-api-version, range, x-retry-count','access-control-allow-methods':'*','content-type':'application/json'};
const send=(s,o,x={})=>{if(global.DELAY&&!p.startsWith("/__")&&q.method!=="OPTIONS"&&!x.__){return setTimeout(()=>send(s,o,{...x,__:"1"}),global.DELAY)}r.writeHead(s,{...h,...x});r.end(o===undefined?'':JSON.stringify(o))};
if(q.method==='OPTIONS')return send(200,{});
if(p==="/__delay"){global.DELAY=+u.searchParams.get("ms");return send(200,{})}
if(p==="/__tester"){global.TESTER=u.searchParams.get("v")==="1";return send(200,{})}
if(p==="/__access"){global.ACCESS=JSON.parse(u.searchParams.get("v"));return send(200,{})}
if(p==="/__reset"){for(const t in T)delete T[t];return send(200,{})}
if(p==="/__state")return send(200,{T,users,log});
const tok=(q.headers.authorization||'').replace('Bearer ','');
if(p.startsWith('/auth/')||q.method!=='GET')log.push(q.method+' '+p+(p.includes('/rpc/')?'':u.search.slice(0,80)));
if(p.endsWith('/settings'))return send(200,{external:{apple:true,google:true,email:true}});
if(p.endsWith('/signup')){if(users[b.email])return send(200,{...row(users[b.email]),identities:[]});if((b.password||'').length<6)return send(422,{code:'weak_password',msg:'Password should be at least 6 characters'});users[b.email]={id:crypto.randomUUID(),email:b.email,pw:b.password,ok:false};return send(200,row(users[b.email]))}
if(p.endsWith('/verify')){const x=users[b.email]||Object.values(users).find(z=>z.hash&&z.hash===b.token_hash);if(!x||(b.token&&b.token!=='123456'))return send(403,{code:'otp_expired',msg:'Token has expired or is invalid'});x.ok=true;return send(200,sess(x))}
if(p.endsWith('/token')){if(u.searchParams.get('grant_type')==='refresh_token'){const x=Object.values(users).find(z=>'r-'+z.id===b.refresh_token);return x?send(200,sess(x)):send(400,{code:'refresh_token_not_found',msg:'Invalid Refresh Token'})}const x=users[b.email];if(!x||x.pw!==b.password)return send(400,{code:'invalid_credentials',msg:'Invalid login credentials'});if(!x.ok)return send(400,{code:'email_not_confirmed',msg:'Email not confirmed'});return send(200,sess(x))}
if(p.endsWith('/recover')){if(users[b.email])users[b.email].hash='hash-'+b.email;return send(200,{})}
if(p.endsWith('/logout'))return send(204);
if(p.includes('/admin/users/')){const id=p.split('/').pop();const x=Object.values(users).find(z=>z.id===id);if(q.method==='DELETE'){if(x)delete users[x.email];for(const t in T)T[t]=T[t].filter(z=>z.user_id!==id&&z.id!==id);return send(200,{})}return x?send(200,row(x)):send(404,{code:'user_not_found',msg:'no'})}
if(p.endsWith('/auth/v1/user')){const x=byTok(tok);if(!x)return send(403,{code:'user_not_found',msg:'User from sub claim in JWT does not exist'});if(q.method==='PUT'){if(b.password===x.pw)return send(422,{code:'same_password',msg:'New password should be different from the old password.'});x.pw=b.password}return send(200,row(x))}
if(p.includes('/rpc/')){const f=p.split('/').pop();return send(200,/rate_limit/.test(f)?1:/has_role/.test(f)?(global.TESTER??false):/has_active/.test(f)?false:/ai_remaining/.test(f)?12000:/app_access/.test(f)?(global.ACCESS??{state:'premium'}):true)}
if(p.startsWith('/rest/v1/')){const t=p.split('/').pop();T[t]=T[t]||[];let m=T[t];for(const[k,v]of u.searchParams){if(v.startsWith('eq.'))m=m.filter(z=>String(z[k])===v.slice(3));if(v.startsWith('in.(')){const l=v.slice(4,-1).split(',').map(x=>x.replace(/"/g,''));m=m.filter(z=>l.includes(String(z[k])))}}
 const one=(q.headers.accept||'').includes('pgrst.object');
 if(q.method==='POST'){const xs=(Array.isArray(b)?b:[b]).map(z=>({id:crypto.randomUUID(),created_at:new Date().toISOString(),...z}));if(t==='ai_log'&&xs.some(z=>T[t].some(o=>o.id===z.id)))return send(409,{code:'23505',message:'duplicate key'});for(const z of xs){const i=t==='user_prefs'?T[t].findIndex(o=>o.user_id===z.user_id):-1;i>=0?Object.assign(T[t][i],z):T[t].push(z)}return send(201,one?xs[0]:xs)}
 if(q.method==='PATCH'){m.forEach(z=>Object.assign(z,b));return send(200,one?m[0]:m)}
 if(q.method==='DELETE'){T[t]=T[t].filter(z=>!m.includes(z));return send(204)}
 if(one)return m.length?send(200,m[0]):send(406,{code:'PGRST116',message:'no rows',details:'The result contains 0 rows'});return send(200,m,{'content-range':`0-${m.length}/${m.length}`})}
send(404,{})})}).listen(+(process.env.PORT||59999));
