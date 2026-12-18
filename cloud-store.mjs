import pg from 'pg';
import {TeamEngine,emptyDocument,check} from './team-engine.mjs';

// A database commit is the only successful write. No local SQLite mirror or deferred flush.
export function databaseOptions(connectionString,allowLocal=false){
  check(connectionString,'请先在云平台设置 DATABASE_URL，禁止使用临时磁盘保存库存');
  const u=new URL(connectionString);check(['postgres:','postgresql:'].includes(u.protocol),'DATABASE_URL 须为 PostgreSQL 连接地址');
  const local=['127.0.0.1','localhost','[::1]'].includes(u.hostname);
  for(const key of ['sslmode','sslcert','sslkey','sslrootcert'])u.searchParams.delete(key);
  return {connectionString:u.toString(),ssl:allowLocal&&local?false:{rejectUnauthorized:true},max:4,keepAlive:true,idleTimeoutMillis:60000,connectionTimeoutMillis:20000,statement_timeout:20000};
}
const reads=new Set(['me','state','team','backup','share','ownerRecoveryLog']);
const methods=[...reads,'configureOwner','ownerRecoveryCreate','register','login','logout','passwordChange','recoveryCreate','recover','action','teamAction','approve','transfer','importLegacy','feedCommit','priceStatus'];
// Stage 1: optional transactionally consistent shadow tables. The JSON ledger remains authoritative.
const splitKeys=['parts','stocks','lots','orders','events','lotMovements'];
async function mirrorLedger(sql,lib,previous){
 for(const k of splitKeys){
  const old=new Map((previous?.state[k]||[]).map((x,i)=>[x.id,[i,JSON.stringify(x)]]));
  const changed=[],deleted=[];
  for(const [pos,row] of (lib.state[k]||[]).entries()){
   const prior=old.get(row.id);if(!prior||prior[0]!==pos||prior[1]!==JSON.stringify(row))changed.push({id:row.id,pos,body:row});old.delete(row.id);
  }
  deleted.push(...old.keys());const table='hub_split_'+k.toLowerCase();
  if(!previous)await sql(`DELETE FROM ${table} WHERE library_id=$1`,[lib.id]);
  else if(deleted.length)await sql(`DELETE FROM ${table} WHERE library_id=$1 AND item_id=ANY($2::text[])`,[lib.id,deleted]);
  if(changed.length)await sql(`INSERT INTO ${table}(library_id,item_id,pos,body) SELECT $1,id,pos,body FROM jsonb_to_recordset($2::jsonb) AS r(id text,pos integer,body jsonb) ON CONFLICT(library_id,item_id) DO UPDATE SET pos=EXCLUDED.pos,body=EXCLUDED.body`,[lib.id,JSON.stringify(changed)]);
 }
}
export class CloudStore {
  constructor(pool,{mirror=false}={}){this.mirror=mirror;this.pool=pool;this.pool.on('error',()=>{});}
  async initialize(){
    const client=await this.pool.connect();
    try{
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(74821904)');
      await client.query('CREATE TABLE IF NOT EXISTS hub_metadata (id integer PRIMARY KEY CHECK(id=1), body jsonb NOT NULL)');
      await client.query('CREATE TABLE IF NOT EXISTS hub_libraries (id text PRIMARY KEY, body jsonb NOT NULL)');
      if(this.mirror){
        await client.query('SELECT id FROM hub_metadata WHERE id=1 FOR UPDATE');
        for(const k of splitKeys){const table='hub_split_'+k.toLowerCase();await client.query(`CREATE TABLE IF NOT EXISTS ${table} (library_id text REFERENCES hub_libraries(id) ON DELETE CASCADE,item_id text NOT NULL,pos integer NOT NULL,body jsonb NOT NULL,PRIMARY KEY(library_id,item_id))`);}
        for(const {body} of (await client.query('SELECT body FROM hub_libraries')).rows)await mirrorLedger(client.query.bind(client),body,null);
      }
      const doc=emptyDocument();delete doc.libraries;
      await client.query('INSERT INTO hub_metadata VALUES (1,$1::jsonb) ON CONFLICT (id) DO NOTHING',[JSON.stringify(doc)]);
      await client.query('COMMIT');
    }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  }
  async run(name,args){
    check(methods.includes(name),'接口不受支持');
    const started=performance.now(),connection=await this.pool.connect(),readonly=reads.has(name);
    let dbMs=performance.now()-started;
    const sql=async(...params)=>{const t=performance.now();try{return await connection.query(...params);}finally{dbMs+=performance.now()-t;}};
    const client={query:sql,release:()=>connection.release()};
    try{
      // Static SQL only. Read the library in a NEW statement after acquiring the writer lock.
      const [,lock]=await sql(readonly?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT body FROM hub_metadata WHERE id=1':'BEGIN; SELECT body FROM hub_metadata WHERE id=1 FOR UPDATE');
      const metadata=lock.rows[0];
      check(metadata?.body.schema===2,'数据库结构需要升级，服务暂不接受写入',503);
      // Only single-library operations may use a partial document. Transfers and membership changes still load all libraries.
      const scoped=name==='state'||(name==='action'&&['stock.post','stock.bulkPost','stock.batch','label.receive','label.batch','order.undo','part.save','bom.post','procurement.receive'].includes(args[2]?.type));
      const query=scoped?client.query('SELECT body FROM hub_libraries WHERE id=$1',[args[1]]):name==='me'?client.query("SELECT body - 'state' - 'backups' AS body FROM hub_libraries ORDER BY id"):client.query('SELECT body FROM hub_libraries ORDER BY id');
      const libraries=(await query).rows.map(x=>x.body);
      const original=new Map(readonly?[]:libraries.map(x=>[x.id,JSON.stringify(x)]));
      const engine=new TeamEngine({...metadata.body,libraries}),result=await engine[name](...args);
      if(engine.changed){
        check(!readonly,'只读请求不能修改数据库');
        const next=engine.document,{libraries:changed,...meta}=next;
        if(scoped)check(changed.length===1&&changed[0].id===args[1]&&original.has(args[1]),'库范围不匹配',409);
        if(scoped&&!this.mirror){
          // Both writes share one round trip. A missing row aborts the transaction.
          const saved=await sql(`WITH saved AS (
            UPDATE hub_libraries SET body=$2::jsonb WHERE id=$1 RETURNING id
          ) UPDATE hub_metadata SET body=$3::jsonb WHERE id=1 AND EXISTS (SELECT 1 FROM saved)`,
            [args[1],JSON.stringify(changed[0]),JSON.stringify(meta)]);
          check(saved.rowCount===1,'库存写入未完成',409);
        }else{
        for(const lib of changed){const body=JSON.stringify(lib);if(body!==original.get(lib.id)){
          await sql('INSERT INTO hub_libraries(id,body) VALUES($1,$2::jsonb) ON CONFLICT(id) DO UPDATE SET body=EXCLUDED.body',[lib.id,body]);
          if(this.mirror)await mirrorLedger(sql,lib,original.has(lib.id)?JSON.parse(original.get(lib.id)):null);
        }original.delete(lib.id);}
        for(const id of original.keys())await client.query('DELETE FROM hub_libraries WHERE id=$1',[id]);
        await client.query('UPDATE hub_metadata SET body=$1::jsonb WHERE id=1',[JSON.stringify(meta)]);
        }
      }
      await sql('COMMIT');
      if(name==='action'||name==='state')Object.defineProperty(result,'dbMs',{value:dbMs});
      return result;
    }catch(e){await client.query('ROLLBACK').catch(()=>{});if(!e.status&&/^(08|53|57|58)/.test(e.code||''))e.status=503;throw e;}finally{client.release();}
  }
  async watchStates(watchers){
    if(!watchers.length)return [];
    const client=await this.pool.connect();
    try{
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const {rows:[{body}]}=await client.query("SELECT jsonb_build_object('sessions',body->'sessions','users',body->'users','members',body->'members','revision',body->'revision') AS body FROM hub_metadata WHERE id=1");
      const libraries=(await client.query("SELECT id, body->'state'->>'rev' AS rev FROM hub_libraries WHERE id=ANY($1::text[])",[[...new Set(watchers.map(w=>w.lid))]])).rows;
      const revisions=new Map(libraries.map(x=>[x.id,Number(x.rev)])),engine=new TeamEngine({...body,libraries:[]});
      const result=watchers.map(w=>{try{const {user}=engine.auth(body,w.key);check(body.members.some(x=>x.userId===user.id&&x.libraryId===w.lid)&&revisions.has(w.lid),'权限已撤销',403);return {rev:revisions.get(w.lid),revision:body.revision};}catch{return {revoked:true};}});
      await client.query('COMMIT');return result;
    }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  }
  async close(){await this.pool.end();}
}
for(const name of methods)CloudStore.prototype[name]=function(...args){return this.run(name,args);};
export async function openCloudStore(url=process.env.DATABASE_URL,options={}){const store=new CloudStore(new pg.Pool(databaseOptions(url,process.env.ALLOW_LOCAL_DATABASE==='true')),options);try{await store.initialize();return store;}catch(e){await store.close();throw e;}}
