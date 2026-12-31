import { FieldValue, Firestore } from '@google-cloud/firestore';
import { refreshGatewayGrant, renewalPolicy } from './gateway-grant.js';
import { KeyManagementServiceClient } from '@google-cloud/kms';
import { createServer } from 'node:http';
import { randomUUID, randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { ChromeSync } from './chrome-sync.js';
import { Google } from './google.js';
import { CODEX_CLIENT, pilotSubject } from './issuer.js';
import { FirestoreStore, KmsVault } from './store.js';
import { ServiceError, type Space } from './types.js';
import { snapshotDigest } from './tasks.js';
import { TaskWrites, syncHash, authorizeWrite } from './task-writes.js';
import { FirestoreWriteJournal } from './write-journal.js';

// Dedicated Cloud Run entry point. No MCP routing, OAuth callback or production journal.
const id = 'pilot-a', extension = 'ogdjmelmfkfahppahhkkggdejjainbnd';
const ext = 'chrome-extension://' + extension;
const origin = 'https://timewhere-sync-041-541406150907.asia-east1.run.app';
const required = (key: string) => {
    const value = process.env[key]?.trim();
    if (!value) throw Error('missing configuration');
    return value;
};
function guard(value: unknown, reason = 'access_denied'): asserts value {
    if (!value) throw new ServiceError(reason);
}
const subject = required('LAB_A_SUBJECT');
const admin = required('LAB_MODE') === 'private';
const lab = required('LAB_ID');
guard(/^[a-f0-9]{32}$/.test(lab) && process.env.K_SERVICE === (admin?'timewhere-sync-041-check':'timewhere-sync-041'));
const name = 'timewhere-041-isolated-' + lab + '.json';
const api = 'https://www.googleapis.com/drive/v3/files';
const db = new Firestore({ projectId: 'timewhere' });
const ref = db.collection('timewhereSync041Labs').doc(lab);
const locks = ref.path + '/locks';
const journal = new FirestoreWriteJournal(db, locks);
const vault = new KmsVault(new KeyManagementServiceClient(), required('TIMEWHERE_MCP_KMS_KEY'));
const google = new Google({ clientId: required('TIMEWHERE_MCP_GOOGLE_CLIENT_ID'),
    clientSecret: required('TIMEWHERE_MCP_GOOGLE_CLIENT_SECRET'), redirectUri: 'http://127.0.0.1:48137/oauth/callback',
    fetch: async (url, init) => {
        const response = await fetch(url, init);
        if (admin && String(url)==='https://oauth2.googleapis.com/token' && !response.ok) {
            const status = (await response.clone().json().catch(()=>({}))).error;
            if (['invalid_client','unauthorized_client','invalid_request','invalid_scope','deleted_client'].includes(status)) {
                throw new ServiceError('lab_oauth_'+status);
            }
        }
        return response;
    } });
const store = new FirestoreStore(db);
const caller = { subject, clientId: CODEX_CLIENT, scopes: ['tasks.read'] };
const config = async () => {
    const space = await store.getSpace(id);
    guard(space?.binding && space.generation === Number(required('LAB_GENERATION')) &&
        space.ownerSubject === subject && pilotSubject(space.binding.googleSubject) === subject);
    await authorizeWrite(new Map([[id,{subject,fileId:space.binding.fileId}]]), store, caller, id);
    return space as Space & { binding: NonNullable<Space['binding']> };
};
async function request(url: string, token: string, method = 'GET', body?: string, contentType?: string) {
    return fetch(url,{ method, body, redirect:'error', signal:AbortSignal.timeout(20000),
        headers:{Authorization:'Bearer '+token,...(contentType ? {'Content-Type':contentType} : {})} });
}
const authorization = ref.collection('auth').doc('owner');
async function access() {
    return refreshOwner(false);
}
async function refreshOwner(migrate: boolean) {
    const s = await config();
    guard(s.googleSubject && s.googleSubject === s.binding.googleSubject);
    const auth = await authorization.get();
    return refreshGatewayGrant(auth.data(), subject, s.googleSubject,
        async sealed => google.refresh(await vault.decrypt('lab:'+lab,sealed)),
        async token => {
            const r = await request('https://openidconnect.googleapis.com/v1/userinfo',token);
            guard(r.ok,'google_identity_unavailable');
            return (await r.json()).sub;
        },
        migrate ? async () => {
            guard(admin && (await config()).googleSubject === s.googleSubject);
            await authorization.update({ renewal:renewalPolicy, expires:FieldValue.delete() },
                { lastUpdateTime:auth.updateTime! });
        } : undefined);
}
async function verifyFile(file: string, token: string) {
    guard(/^[\w-]{1,200}$/.test(file) && file !== (await config()).binding.fileId);
    const res = await request(api+'/'+file+'?fields=id,name,trashed,spaces,appProperties',token);
    guard(res.ok,'lab_metadata_unavailable');
    const m = await res.json();
    guard(m.id === file && m.name === name && m.trashed === false && m.spaces?.includes('appDataFolder')
        && m.appProperties?.tw041 === lab, 'lab_marker_mismatch');
    return {id:file,name,pair:m.appProperties.tw041Pair};
}
async function provision() {
    const token = await access();
    const original = (await config()).binding.fileId;
    const stamp = new Date().toISOString(), key='plans:1', record={id:1,name:'TimeWhere 041 Test'};
    const hash=syncHash(record);
    const seed={schema:'timewhere-sync-v1',version:1,app:'TimeWhere',lab,devices:{},cloud_updated_at:stamp,tombstones:{},
        entities:{[key]:{key,table:'plans',id:'1',record,updated_at:stamp,hash,last_synced_hash:hash,dirty:false,source_device_id:'seed'}},
        manifest:{entity_count:1,tombstone_count:0,updated_at:stamp}};
    // A reservation prevents duplicate files even if creation times out.
    await ref.create({phase:'creating',createdAt:new Date()});
    const boundary='tw'+randomUUID();
    const part='--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n';
    const metadata={name,parents:['appDataFolder'],appProperties:{tw041:lab,tw041Pair:randomBytes(32).toString('base64url')}};
    const r = await request('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,appProperties',
        token,'POST',part+JSON.stringify(metadata)+'\r\n'+part+JSON.stringify(seed)+'\r\n--'+boundary+'--\r\n',
        'multipart/related; boundary='+boundary);
    guard(r.ok,'lab_create_failed');
    const file=await r.json();
    guard(file.name===name && file.appProperties?.tw041===lab && file.id && file.id!==original);
    await ref.update({phase:'checking',file:file.id});
    await verifyFile(file.id,token);
    guard(JSON.parse((await google.downloadSyncFile(file.id,token)).toString()).lab===lab);
    await ref.update({phase:'ready',pairable:true});
    return {status:'ready'};
}
async function processRequest(path:string, body:any, sender?:string) {
    if(admin && path==='/authorize') {
        const owner=await config();
        guard(typeof body.code==='string' && /^[a-zA-Z0-9_-]{43,128}$/.test(body.verifier));
        const result=await google.exchange(body.code,body.verifier);
        guard(result.googleSubject===owner.googleSubject && pilotSubject(result.googleSubject)===subject);
        const sealed=await vault.encrypt('lab:'+lab,result.refreshToken);
        await authorization.set({sealed,subject,renewal:renewalPolicy});
        await access();
        return {status:'owner_verified'};
    }
    if(admin && (path==='/check'||path==='/enable-renewal')) {
        await refreshOwner(path==='/enable-renewal');
        const auth=await authorization.get();
        return {status:'owner_verified',verification:auth.get('renewal')===renewalPolicy && auth.get('expires')===undefined
            ? 'automatic_refresh' : 'legacy'};
    }
    if(admin && path==='/provision') return provision();
    const state=await ref.get();
    guard(state.get('phase')==='ready','lab_not_ready');
    const file:string=state.get('file');
    const real=await config();
    guard(file && file!==real.binding.fileId);
    const scopeStore=Object.create(store) as FirestoreStore;
    scopeStore.getSpace=async key=>{
        guard(key===id);
        const s=await config();
        guard(s.binding.fileId!==file);
        return {...s,binding:{...s.binding,fileId:file,encryptedRefreshToken:'isolated'}};
    };
    const grants=new Map([[id,{fileId:file,subject}]]);
    const expectFile=(key:string)=>guard(key===file);
    const transport={
        refresh:access,
        findSyncFile:async(token:string)=>verifyFile(file,token),
        syncFileContent:async(key:string,token:string)=>{expectFile(key);return google.syncFileContent(file,token);},
        downloadSyncFile:async(key:string,token:string)=>{
            expectFile(key);
            const bytes=await google.downloadSyncFile(key,token);
            guard(JSON.parse(bytes.toString()).lab===lab,'lab_marker_mismatch');
            return bytes;
        },
        replaceBoundSyncFile:async(key:string,token:string,bytes:Buffer)=>{
            expectFile(key);
            guard(JSON.parse(bytes.toString()).lab===lab);
            await verifyFile(file,token);
            guard((await ref.get()).get('phase')==='ready');
            return google.replaceBoundSyncFile(key,token,bytes);
        }
    };
    // Both writers use the lab-only refresh path; never decrypt a live refresh credential.
    const isolatedVault={
        encrypt:vault.encrypt.bind(vault),
        decrypt:async(context:string,value:string)=>{
            if(context===id && value==='isolated')return '';
            guard(context.startsWith('task-write:'+id+':'));
            return vault.decrypt(context,value);
        }
    };
    const deps={grants,store:scopeStore,google:transport,vault:isolatedVault,journal};
    const devices = state.get('devices') || [];
    if(admin && path==='/devices') {
        guard(Array.isArray(body) && body.length===2 && body.every(d=>d.extension===extension));
        const pinned=body.map(({device,publicKey})=>({device,publicKey,extension,space:id,generation:real.generation}));
        new ChromeSync(deps,pinned,origin);
        await ref.update({devices:pinned,pairable:false});
        return {status:'registered'};
    }
    if(admin && (path==='/cleanup'||path==='/handover')) {
        const token=await access();
        await verifyFile(file,token);
        const lock=db.collection(locks).doc(id);
        guard(!(await lock.get()).exists,'lab_locked');
        if(path==='/handover'){
            const bytes=await transport.downloadSyncFile(file,token);
            const doc=JSON.parse(bytes.toString());
            guard(Object.keys(doc.entities).length===1 && doc.entities['plans:1'],'lab_not_empty');
            guard(body.version===snapshotDigest(bytes),'snapshot_conflict');
        }
        await ref.update({phase:'cleaning'},{lastUpdateTime:state.updateTime!});
        guard(!(await lock.get()).exists,'lab_locked');
        if(path==='/handover') guard(body.version===snapshotDigest(await transport.downloadSyncFile(file,token)),'snapshot_conflict');
        const r=await request(api+'/'+file,token,'DELETE');
        guard(r.status===204 && (await request(api+'/'+file+'?fields=id',token)).status===404,'cleanup_unconfirmed');
        if(path==='/handover'){
            await db.recursiveDelete(lock);
            await ref.delete(); // Keep only the sealed lab grant across file replacement.
            return {...await provision(),verification:404};
        }
        await db.recursiveDelete(ref);
        return {status:'deleted',verification:404};
    }
    if(admin && path==='/head') {
        const token=await access();
        const meta=await verifyFile(file,token);
        const bytes=await transport.downloadSyncFile(file,token);
        const head=await transport.syncFileContent(file,token);
        const lock=await db.collection(locks).doc(id).get();
        return {document:JSON.parse(bytes.toString()),version:snapshotDigest(bytes),revision:head.revision,
            owner:real.googleSubject,file,lock:lock.get('status')||null,pair:meta.pair,pairable:state.get('pairable')===true,registered:devices.length};
    }
    // Only the first signed device with read access to this owner's fresh lab can enroll.
    if(!admin && sender===ext && path==='/sync/v1/commit' && body?.pairing) {
        const { publicKey, proof }=body.pairing;
        delete body.pairing;
        if(!devices.length && state.get('pairable')===true) {
            guard(typeof proof==='string' && /^[\w-]{43}$/.test(proof));
            const item={device:body.delta?.device,publicKey,extension,space:id,generation:real.generation};
            const candidate=new ChromeSync(deps,[item],origin);
            await candidate.verifySubmission(sender,body);
            const pair=(await verifyFile(file,await access())).pair;
            guard(typeof pair==='string' && /^[\w-]{43}$/.test(pair));
            const expected=createHmac('sha256',pair).update(JSON.stringify([lab,body.key,body.signature])).digest('base64url');
            guard(timingSafeEqual(Buffer.from(proof),Buffer.from(expected)));
            await ref.update({devices:[item],pairable:false},{lastUpdateTime:state.updateTime!});
            devices.push(item);
        }
    }
    guard(devices.length>0,'device_not_registered');
    const gateway=new ChromeSync(deps,devices,origin);
    if(admin && path==='/exercise') {
        const input={space_id:id,idempotency_key:'lab-'+lab+'-'+body.action};
        const runner=new TaskWrites(grants,scopeStore,transport,isolatedVault,journal,undefined,()=>{},key=>gateway.recover(key));
        if(body.action==='create')return runner.execute(caller,{kind:'create',input:{...input,plan_id:1,title:'Gateway test'}});
        guard(/^[\w-]{36}$/.test(body.task) && /^[\w-]{43}$/.test(body.base));
        const target={...input,task_id:body.task,expected_snapshot_version:body.base};
        if(body.action==='delete')return runner.execute(caller,{kind:'delete',input:{...target,user_confirmed:true}});
        guard(body.action==='update'||body.action==='recover');
        if(body.action==='recover' && body.interrupt===true) {
            const fault=new FirestoreWriteJournal(db,locks);
            fault.complete=async()=>{throw new ServiceError('injected_after_upload');};
            return new TaskWrites(grants,scopeStore,transport,isolatedVault,fault,undefined,()=>{}).execute(caller,
                {kind:'update',input:{...target,patch:{notes:'recovery'}}});
        }
        return runner.execute(caller,{kind:'update',input:{...target,patch:{notes:body.action==='update'?'MCP':'recovery'}}});
    }
    guard(path==='/sync/v1/commit' && sender===ext);
    return gateway.submit(sender,body);
}
createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Content-Type','application/json');
    try {
        guard(req.method==='POST' && req.headers['content-type']==='application/json');
        if(!admin)guard(req.url==='/sync/v1/commit' && req.headers.origin===ext);
        const chunks:Buffer[]=[];let length=0;
        for await(const c of req){length+=c.length;guard(length<=16*1024*1024);chunks.push(c);}
        const result=await processRequest(req.url!,JSON.parse(Buffer.concat(chunks).toString()),req.headers.origin);
        res.end(JSON.stringify(result));
    }catch(e){
        res.statusCode=400;
        res.end(JSON.stringify({reason:e instanceof ServiceError?e.reason:'lab_unavailable'}));
    }
}).listen(Number(process.env.PORT||8080),'0.0.0.0');
