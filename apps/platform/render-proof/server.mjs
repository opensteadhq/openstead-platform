import http from 'node:http'
import { randomUUID, randomBytes, createHmac } from 'node:crypto'
import assert from 'node:assert/strict'
import postgres from 'postgres'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
const exec=promisify(execFile)

const {DATABASE_URL,JWT_SECRET,AUTH_HOST,REST_HOST,STORAGE_HOST,EDGE_HOST}=process.env
if(!DATABASE_URL||!JWT_SECRET||!AUTH_HOST||!REST_HOST)throw new Error('Missing proof configuration')
const db=postgres(DATABASE_URL,{max:2,connect_timeout:10,connection:{application_name:'openstead_render_isolated_proof'}})
const status={ready:false,complete:false,checks:{},failure:null}
http.createServer((req,res)=>{
 const allowed=['/health','/acceptance'].includes(req.url)&&req.method==='GET'
 res.writeHead(allowed?(req.url==='/health'&&!status.ready?503:200):404,{'Content-Type':'application/json','Cache-Control':'no-store'})
 res.end(JSON.stringify(allowed?status:{error:'Not found'}))
}).listen(Number(process.env.PORT||10000),'0.0.0.0')
const wait=ms=>new Promise(r=>setTimeout(r,ms))
const url=(host,path)=>`http://${host}:10000${path}`
async function request(host,path,options={}){
 const r=await fetch(url(host,path),{...options,signal:AbortSignal.timeout(15000)})
 const text=await r.text()
 let data;try{data=JSON.parse(text)}catch{data=text}
 return {status:r.status,data}
}
function token(role){
 const encode=x=>Buffer.from(JSON.stringify(x)).toString('base64url')
 const data=encode({alg:'HS256',typ:'JWT'})+'.'+encode({role,iss:'openstead-render-proof',exp:Math.floor(Date.now()/1000)+900})
 return data+'.'+createHmac('sha256',JWT_SECRET).update(data).digest('base64url')
}
async function main(){
 const [server]=await db`select current_setting('server_version') as version`
 status.checks.database=server.version
 await db.begin(async tx=>{
  for(const role of ['osr_anon','osr_authenticated','osr_service']){
   const [present]=await tx`select 1 from pg_roles where rolname=${role}`
   if(!present)await tx`create role ${tx(role)} nologin nosuperuser nocreatedb nocreaterole`
  }
  const [me]=await tx`select current_user as name`
  for(const role of ['osr_anon','osr_authenticated','osr_service'])await tx`grant ${tx(role)} to ${tx(me.name)}`
  await tx`create schema if not exists render_probe`
  await tx`create table if not exists render_probe.verifications(name text primary key, verified_at timestamptz not null default now())`
  await tx`grant usage on schema render_probe to osr_anon,osr_authenticated,osr_service`
  await tx`grant create on schema render_probe to osr_service`
  await tx`create table if not exists render_probe.records(id uuid primary key, owner_id uuid not null, value text not null)`
  await tx`alter table render_probe.records owner to osr_service`
  await tx`alter table render_probe.records enable row level security`
  await tx`grant select,insert,update,delete on render_probe.records to osr_authenticated`
  await tx`drop policy if exists own_records on render_probe.records`
  await tx`create policy own_records on render_probe.records for all to osr_authenticated using (owner_id::text = coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub','')) with check (owner_id::text = coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub',''))`
  await tx`create schema if not exists auth`
  await tx`notify pgrst, 'reload schema'`
 })
 status.checks.bootstrap=true;status.ready=true
 let authReady=false,restReady=false
 for(let i=0;i<120;i++){
  try{authReady=(await request(AUTH_HOST,'/health')).status===200}catch{}
  try{restReady=(await request(REST_HOST,'/')).status===200}catch{}
  if(authReady&&restReady)break
  await wait(5000)
 }
 assert.ok(authReady,'Auth did not become ready');assert.ok(restReady,'REST did not become ready')
 status.checks.authHealth=true;status.checks.restHealth=true
 const users=[],ids=[]
 try{
  for(let i=0;i<2;i++){
   const email=`render-proof-${randomUUID()}@example.invalid`,password=randomBytes(24).toString('base64url')
   const signup=await request(AUTH_HOST,'/signup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password})})
   assert.equal(signup.status,200,'Test signup failed');assert.ok(signup.data.access_token,'Signup returned no session');users.push(signup.data)
   const login=await request(AUTH_HOST,'/token?grant_type=password',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password})})
   assert.equal(login.status,200,'Password login failed')
  }
  status.checks.signupAndLogin=true
  const a=users[0],b=users[1],id=randomUUID();ids.push(id)
  const headers={'Content-Type':'application/json',Authorization:`Bearer ${a.access_token}`,Prefer:'return=representation'}
  const inserted=await request(REST_HOST,'/records',{method:'POST',headers,body:JSON.stringify({id,owner_id:a.user.id,value:'synthetic-render-proof'})})
  assert.equal(inserted.status,201,'REST insert failed')
  const own=await request(REST_HOST,`/records?id=eq.${id}`,{headers});assert.equal(own.status,200);assert.equal(own.data.length,1)
  const other=await request(REST_HOST,`/records?id=eq.${id}`,{headers:{Authorization:`Bearer ${b.access_token}`}});assert.equal(other.status,200);assert.equal(other.data.length,0)
  const forged=await request(REST_HOST,'/records',{method:'POST',headers:{...headers,Authorization:`Bearer ${b.access_token}`},body:JSON.stringify({id:randomUUID(),owner_id:a.user.id,value:'must-be-denied'})});assert.equal(forged.status,403)
  const invalid=await request(REST_HOST,'/records',{headers:{Authorization:'Bearer invalid'}});assert.equal(invalid.status,401)
  const service=await request(REST_HOST,`/records?id=eq.${id}`,{headers:{Authorization:`Bearer ${token('osr_service')}`}});assert.equal(service.status,200);assert.equal(service.data.length,1)
  const updated=await request(REST_HOST,`/records?id=eq.${id}`,{method:'PATCH',headers,body:JSON.stringify({value:'synthetic-render-proof'})})
  assert.equal(updated.status,200);assert.equal(updated.data.length,1)
  status.checks.restCrud=true;status.checks.rowIsolation=true;status.checks.forgedOwnerDenied=true;status.checks.invalidJwtDenied=true;status.checks.serviceRoleOwnership=true
  let received
  const message=new Promise(resolve=>{received=resolve})
  const notify=await db.listen('osr_probe',payload=>received(payload))
  try{
   await db.notify('osr_probe','probe')
   assert.equal(await Promise.race([message,wait(5000).then(()=>null)]),'probe','Notification not delivered')
  }finally{await notify.unlisten()}
  status.checks.listenNotify=true
  const loginRole='osr_client_'+randomBytes(8).toString('hex'),loginPassword=randomBytes(24).toString('base64url')
  // PostgreSQL role utility statements require quoted literals, not bind parameters.
  await db.unsafe(`create role "${loginRole}" login password '${loginPassword}' nosuperuser nocreatedb nocreaterole`)
  const customerUrl=new URL(DATABASE_URL);customerUrl.username=loginRole;customerUrl.password=loginPassword
  const customer=postgres(customerUrl.toString(),{max:1,connect_timeout:10})
  try{
   const [identity]=await customer`select current_user as role`
   assert.equal(identity.role,loginRole)
   status.checks.directCustomerPostgresLogin=true
  }finally{await customer.end();await db`drop role ${db(loginRole)}`}
  const restoreName='osr_restore_'+randomBytes(8).toString('hex')
  const directory=await mkdtemp(join(tmpdir(),'osr-'))
  const pgUrl=new URL(DATABASE_URL)
  const pgEnv={...process.env,PGHOST:pgUrl.hostname,PGPORT:pgUrl.port||'5432',PGDATABASE:decodeURIComponent(pgUrl.pathname.slice(1)),PGUSER:decodeURIComponent(pgUrl.username),PGPASSWORD:decodeURIComponent(pgUrl.password)}
  let restored
  try{
   await exec('pg_dump',['--format=custom','--schema=render_probe','--no-owner','--no-privileges','--file',join(directory,'proof.dump')],{env:pgEnv})
   await db`create database ${db(restoreName)}`
   await exec('pg_restore',['--dbname',restoreName,'--no-owner','--no-privileges','--exit-on-error',join(directory,'proof.dump')],{env:pgEnv})
   const restoreUrl=new URL(DATABASE_URL);restoreUrl.pathname='/'+restoreName
   restored=postgres(restoreUrl.toString(),{max:1,connect_timeout:10})
   const [row]=await restored`select value,owner_id from render_probe.records where id=${id}`
   assert.equal(row.value,'synthetic-render-proof');assert.equal(row.owner_id,a.user.id)
   const [security]=await restored`select relrowsecurity from pg_class where oid='render_probe.records'::regclass`
   assert.equal(security.relrowsecurity,true)
   const [policy]=await restored`select count(*)::int as count from pg_policies where schemaname='render_probe' and policyname='own_records'`
   assert.equal(policy.count,1)
   status.checks.dumpRestoreWithRls=true
  }finally{
   if(restored)await restored.end()
   await db`drop database if exists ${db(restoreName)}`
   await rm(directory,{recursive:true,force:true})
  }
  if(EDGE_HOST){
   let edgeReady=false
   for(let i=0;i<120;i++){
    try{edgeReady=(await request(EDGE_HOST,'/health')).status===200}catch{}
    if(edgeReady)break
    await wait(5000)
   }
   assert.ok(edgeReady,'Edge runtime did not become ready')
   const edgeHealth=await request(EDGE_HOST,'/health')
   assert.equal(edgeHealth.data.parentSentinelPresent,true,'Parent test sentinel missing')
   const edge=await request(EDGE_HOST,'/?input=synthetic-test')
   assert.equal(edge.status,200,'Edge invocation failed')
   assert.equal(edge.data.input,'synthetic-test');assert.equal(edge.data.injected,'synthetic-only')
   assert.equal(edge.data.databaseSecretPresent,false);assert.equal(edge.data.signingSecretPresent,false);assert.equal(edge.data.parentSentinelPresent,false)
   const limited=await request(EDGE_HOST,'/?mode=cpu-limit')
   assert.ok([500,546].includes(limited.status),'CPU-bound worker was not terminated')
   const recovered=await request(EDGE_HOST,'/?input=recovered')
   assert.equal(recovered.status,200);assert.equal(recovered.data.input,'recovered')
   status.checks.edgeWorkerLimitAndRecovery=true
   status.checks.edgeInvocation=true;status.checks.edgeUnsharedSecrets=true
  }
  if(STORAGE_HOST){
   let storageReady=false
   for(let i=0;i<120;i++){
    try{storageReady=(await request(STORAGE_HOST,'/status')).status===200}catch{}
    if(storageReady)break
    await wait(5000)
   }
   assert.ok(storageReady,'Storage did not become ready')
   await db`grant create,usage on schema storage to osr_service`
   const tables=await db`select tablename from pg_tables where schemaname='storage'`
   for(const table of tables)await db`alter table storage.${db(table.tablename)} owner to osr_service`
   await db`grant usage on schema storage to osr_anon,osr_authenticated,osr_service`
   await db`grant select,insert,update,delete on all tables in schema storage to osr_authenticated`
   await db`grant usage,select on all sequences in schema storage to osr_authenticated,osr_service`
   await db`drop policy if exists osr_owner on storage.objects`
   await db`create policy osr_owner on storage.objects for all to osr_authenticated using (owner_id=coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub','')) with check (owner_id=coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub',''))`
   const fixtureBucket='osr-persistence',fixtureObject='retained.txt',fixtureValue='Openstead isolated persistent-disk proof'
   const fixtureHeaders={Authorization:`Bearer ${token('osr_service')}`,'Content-Type':'application/json'}
   const [verified]=await db`select name from render_probe.verifications where name='storage_disk_restart'`
   const existingFixture=verified?null:await request(STORAGE_HOST,`/object/authenticated/${fixtureBucket}/${fixtureObject}`,{headers:fixtureHeaders})
   if(verified){
    status.checks.storagePersistenceFixtureRecovered=true
   }else if(existingFixture.status===200){
    assert.equal(existingFixture.data,fixtureValue,'Persistent fixture changed across deployment')
    const removeFixture=await request(STORAGE_HOST,`/object/${fixtureBucket}`,{method:'DELETE',headers:fixtureHeaders,body:JSON.stringify({prefixes:[fixtureObject]})})
    assert.equal(removeFixture.status,200)
    const removeBucket=await request(STORAGE_HOST,`/bucket/${fixtureBucket}`,{method:'DELETE',headers:fixtureHeaders})
    assert.equal(removeBucket.status,200)
    await db`insert into render_probe.verifications(name) values ('storage_disk_restart') on conflict do nothing`
    status.checks.storagePersistenceFixtureRecovered=true
   }else{
    assert.ok([400,404].includes(existingFixture.status),'Unexpected fixture read failure')
    const createFixtureBucket=await request(STORAGE_HOST,'/bucket',{method:'POST',headers:fixtureHeaders,body:JSON.stringify({id:fixtureBucket,name:fixtureBucket,public:false})})
    assert.ok([200,201].includes(createFixtureBucket.status),'Persistent fixture bucket failed')
    const fixtureUpload=await request(STORAGE_HOST,`/object/${fixtureBucket}/${fixtureObject}`,{method:'POST',headers:{Authorization:fixtureHeaders.Authorization,'Content-Type':'text/plain'},body:fixtureValue})
    assert.equal(fixtureUpload.status,200)
    status.checks.storagePersistenceFixtureAwaitingRestart=true
   }
   const bucket='osr-'+randomBytes(8).toString('hex'),object='probe.txt',payload='Openstead isolated storage proof '+randomUUID()
   const serviceHeaders={Authorization:`Bearer ${token('osr_service')}`,'Content-Type':'application/json'}
   let created=false
   try{
    const result=await request(STORAGE_HOST,'/bucket',{method:'POST',headers:serviceHeaders,body:JSON.stringify({id:bucket,name:bucket,public:false})})
    assert.ok([200,201].includes(result.status),'Storage bucket creation failed');created=true
    const uploaded=await request(STORAGE_HOST,`/object/${bucket}/${object}`,{method:'POST',headers:{Authorization:`Bearer ${a.access_token}`,'Content-Type':'text/plain'},body:payload})
    assert.equal(uploaded.status,200,'Storage upload failed')
    const downloaded=await request(STORAGE_HOST,`/object/authenticated/${bucket}/${object}`,{headers:{Authorization:`Bearer ${a.access_token}`}})
    assert.equal(downloaded.status,200,'Storage download failed');assert.equal(downloaded.data,payload)
    const denied=await request(STORAGE_HOST,`/object/authenticated/${bucket}/${object}`,{headers:{Authorization:`Bearer ${b.access_token}`}})
    assert.ok([400,403,404].includes(denied.status),'Storage leaked another user object')
    status.checks.storageUploadDownload=true;status.checks.storageRowIsolation=true
   }finally{
    if(created){
     const deleted=await request(STORAGE_HOST,`/object/${bucket}`,{method:'DELETE',headers:serviceHeaders,body:JSON.stringify({prefixes:[object]})})
     assert.equal(deleted.status,200,'Storage object cleanup failed')
     const removed=await request(STORAGE_HOST,`/bucket/${bucket}`,{method:'DELETE',headers:serviceHeaders})
     assert.equal(removed.status,200,'Storage bucket cleanup failed')
    }
   }
  }
  const deleted=await request(REST_HOST,`/records?id=eq.${id}`,{method:'DELETE',headers})
  assert.equal(deleted.status,200);assert.equal(deleted.data.length,1)
 }finally{
  for(const id of ids)await db`delete from render_probe.records where id=${id}`
  for(const user of users){await db`delete from auth.users where id=${user.user.id}`}
 }
 status.checks.syntheticDataCleaned=true;status.complete=!status.checks.storagePersistenceFixtureAwaitingRestart
 console.info('Openstead Render proof',JSON.stringify(status))
}
main().catch(e=>{status.failure=e.code||e.name;console.error('Render proof failed',status.failure,e instanceof assert.AssertionError?e.message:'check server logs privately')})
process.on('SIGTERM',async()=>{await db.end({timeout:5});process.exit(0)})
