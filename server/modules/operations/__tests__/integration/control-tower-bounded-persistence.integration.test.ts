import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInventoryCutoverTestDatabase, type InventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import { controlTowerFingerprint, type ControlTowerSourceAdapter, type ProjectedControlTowerWorkItem, type QueryClient } from "../../domain/control-tower-v2.domain";
import { runControlTowerSourceProjection } from "../../infrastructure/control-tower-v2.repository";

const url=process.env.ECHELON_TEST_DATABASE_URL;
const disposable=process.env.ECHELON_TEST_DATABASE_DISPOSABLE==="true";
const suite=url&&disposable?describe:describe.skip;

const ddl=`CREATE SCHEMA oms;
CREATE TABLE oms.channel_fulfillment_pushes(id bigint PRIMARY KEY,push_status text,created_at timestamptz);
`+readFileSync(resolve(process.cwd(),"migrations/128_operations_control_tower_v2.sql"),"utf8");

function item(id:number,change=0):ProjectedControlTowerWorkItem {
  const base:Omit<ProjectedControlTowerWorkItem,"sourceFingerprint">={
    sourceNamespace:"test.bounded", sourceType:"fixture", sourceKey:String(id),projectionVersion:1,domain:"wms",
    code:"test_persistence",entityType:"wms_order",entityId:String(id),entityRef:"fixture-"+id,correlationId:null,rootCauseGroupKey:null,
    title:"Fixture "+id,summary:"Bounded source test",expectedState:"open",actualState:"open "+change,
    severity:"high",urgency:"normal",impactTags:["order_flow"],actionability:"investigate",sourceStatus:"open",ownerTeam:"Warehouse",
    recommendedAction:"Investigate",responseDueAt:null,firstSeenAt:"2027-01-02T12:00:00.000Z",lastSeenAt:"2027-01-02T12:00:00.000Z",
    lastChangedAt:"2027-01-02T12:00:00.000Z",occurrenceCount:1,recurrenceCount:0,worsenedCount:0,
    evidenceSummary:{id,change},detailLocator:{},availableActions:[],sourceUpdatedAt:"2027-01-02T12:00:00.000Z",observedMetric:"1",
  };
  return {...base,sourceFingerprint:controlTowerFingerprint(base)};
}

suite.sequential("Control Tower bounded persistence and durable numeric source sweep",()=>{
  let db:InventoryCutoverTestDatabase;
  beforeAll(async()=>{db=await createInventoryCutoverTestDatabase(url,disposable,ddl);});
  afterAll(async()=>{await db?.close();});
  const now=()=>new Date("2027-01-02T17:00:00.000Z");
  const ids=Array.from({length:2505},(_,i)=>i+1);
  let selected=[99999],change=0;
  const adapter:ControlTowerSourceAdapter<number>={
    name:"bounded_test_source",sourceNamespace:"test.bounded",sourceType:"fixture",projectionVersion:1,resumeTruncatedScan:true,
    loadPage:async(_client,_now,{cursor,limit})=>{
      const rows=selected.filter(id=>cursor===null||id>Number(cursor)).slice(0,limit);
      return {rows,nextCursor:rows.length===limit?String(rows.at(-1)):null};
    },projectRow:id=>item(id,id===2001?change:0)
  };
  async function run(maxPages:number,failSecondWindow=false){
    const client=await db.pool.connect();
    const writes:number[]=[];
    try{
      const wrapper:QueryClient={query:async<Row>(text:string,values?:unknown[])=>{
        if(text.includes("INSERT INTO operations.control_tower_work_items")){
          writes.push(writes.length+1);
          if(failSecondWindow&&writes.length===2)throw new Error("fixture second-window failure");
        }
        const result=await client.query(text,values);
        return {rows:result.rows as Row[]};
      }};
      const result=await runControlTowerSourceProjection({client:wrapper,adapter,clock:now,pageSize:1000,maxPages,statementTimeoutMs:5000});
      return {result,writes:writes.length};
    }finally{client.release();}
  }
  const all=async()=> (await db.pool.query("SELECT source_key,source_status,triage_status,row_version,last_source_run_id FROM operations.control_tower_work_items ORDER BY source_key")).rows;
  const saved=async(id:string)=>(await db.pool.query("SELECT cursor,complete_scan,status,rows_scanned FROM operations.control_tower_source_runs WHERE id=$1",[id])).rows[0];

  it("bounds persistence atomically, durably advances partial source segments, and never resolves unseen items until a full snapshot",async()=>{
    const seed=await run(3); expect(seed.result).toMatchObject({status:"succeeded",rowsCreated:1,completeScan:true});
    selected=ids;
    const first=await run(2);expect(first.result).toMatchObject({status:"partial",rowsCreated:2000,rowsScanned:2000,rowsResolved:0,completeScan:false});expect(first.writes).toBe(2);
    expect(await saved(first.result.runId)).toMatchObject({cursor:{kind:"numeric_source_sweep_v1",nextCursor:"2000",generation:2},complete_scan:false,status:"partial",rows_scanned:2000});
    expect((await all()).find(x=>x.source_key==="99999")?.source_status).toBe("open");
    const second=await run(2);expect(second.result).toMatchObject({status:"partial",rowsCreated:505,rowsScanned:505,rowsResolved:0,completeScan:false});expect(second.writes).toBe(1);
    expect(await saved(second.result.runId)).toMatchObject({cursor:{kind:"numeric_source_sweep_v1",nextCursor:null,generation:3},complete_scan:false,status:"partial"});
    expect((await all()).length).toBe(2506);
    expect((await all()).find(x=>x.source_key==="99999")?.source_status).toBe("open");
    change=1;
    const wrap=await run(3);expect(wrap.result).toMatchObject({status:"succeeded",rowsCreated:0,rowsUpdated:1,rowsScanned:2505,rowsResolved:1,completeScan:true});expect(wrap.writes).toBe(3);
    const final=await all();
    expect(final.find(x=>x.source_key==="99999")).toMatchObject({source_status:"resolved",triage_status:"resolved",row_version:2,last_source_run_id:wrap.result.runId});
    expect(final.find(x=>x.source_key==="2001")).toMatchObject({source_status:"open",row_version:2,last_source_run_id:wrap.result.runId});
    expect(final.find(x=>x.source_key==="2")).toMatchObject({source_status:"open",row_version:1,last_source_run_id:wrap.result.runId});
    expect((await db.pool.query("SELECT observation_kind,count(*)::int count FROM operations.control_tower_observations GROUP BY 1 ORDER BY 1")).rows)
      .toEqual([{observation_kind:"changed",count:1},{observation_kind:"new",count:2506},{observation_kind:"resolved",count:1}]);
  });
  it("does not commit half a source window or advance a cursor when a later bounded write fails",async()=>{
    const before=await all();const observations=(await db.pool.query("SELECT count(*)::int count FROM operations.control_tower_observations")).rows[0].count;
    selected=Array.from({length:2001},(_,i)=>5000+i);
    await expect(run(2,true)).rejects.toThrow("fixture second-window failure");
    expect(await all()).toEqual(before);
    expect((await db.pool.query("SELECT count(*)::int count FROM operations.control_tower_observations")).rows[0].count).toBe(observations);
    expect((await db.pool.query("SELECT cursor,status FROM operations.control_tower_source_runs WHERE source_name=$1 AND status='failed' ORDER BY id DESC LIMIT 1",[adapter.name])).rows[0]).toEqual({cursor:null,status:"failed"});
    const next=await run(2);expect(next.result).toMatchObject({status:"partial",rowsCreated:2000,rowsScanned:2000,rowsResolved:0});expect(await saved(next.result.runId)).toMatchObject({cursor:{kind:"numeric_source_sweep_v1",nextCursor:"6999",generation:5}});
  });

  it("persists the real 50,000-row source budget in bounded SQL windows then advances to remaining rows",async()=>{
    const scale:ControlTowerSourceAdapter<number>={
      ...adapter,name:"bounded_scale_source",sourceNamespace:"test.scale",
      loadPage:async(_client,_now,{cursor,limit})=>{
        const start=Number(cursor??0)+1;
        const rows=Array.from({length:Math.min(limit,Math.max(0,50001-start+1))},(_,i)=>start+i);
        return {rows,nextCursor:rows.length===limit?String(rows.at(-1)):null};
      },
      projectRow:id=>{
        const {sourceFingerprint,...base}=item(id);
        const next={...base,sourceNamespace:"test.scale",summary:"Warehouse reconciliation exception with preserved operational source identity and provider evidence",
          evidenceSummary:{id,proof:"a".repeat(512),provider:"shipstation"}};
        return {...next,sourceFingerprint:controlTowerFingerprint(next)};
      }
    };
    async function scaleRun(){
      const client=await db.pool.connect();const batches:number[]=[];
      try{
        const wrapper:QueryClient={query:async<Row>(text:string,values?:unknown[])=>{
          const started=Date.now();const result=await client.query(text,values);
          if(text.includes("INSERT INTO operations.control_tower_work_items"))batches.push(Date.now()-started);
          return {rows:result.rows as Row[]};
        }};
        const r=await runControlTowerSourceProjection({client:wrapper,adapter:scale,pageSize:250,maxPages:200,statementTimeoutMs:30000});
        return {r,batches};
      }finally{client.release();}
    }
    const first=await scaleRun();
    expect(first.r).toMatchObject({status:"partial",rowsCreated:50000,rowsScanned:50000,rowsResolved:0,completeScan:false});
    expect(first.batches).toHaveLength(50);
    expect(await saved(first.r.runId)).toMatchObject({cursor:{kind:"numeric_source_sweep_v1",nextCursor:"50000",generation:1}});
    const second=await scaleRun();expect(second.r).toMatchObject({status:"partial",rowsCreated:1,rowsScanned:1,rowsResolved:0,completeScan:false});
    expect(await saved(second.r.runId)).toMatchObject({cursor:{kind:"numeric_source_sweep_v1",nextCursor:null,generation:2}});
    const third=await scaleRun();expect(third.r).toMatchObject({status:"partial",rowsCreated:0,rowsUpdated:0,rowsScanned:50000,rowsResolved:0});
    expect(third.batches).toHaveLength(50);
    expect((await db.pool.query("SELECT count(*)::int count,min(row_version)::int min_version,max(row_version)::int max_version FROM operations.control_tower_work_items WHERE source_namespace='test.scale'")).rows[0]).toEqual({count:50001,min_version:1,max_version:1});
    console.info("bounded Control Tower scale evidence", {firstDurationMs:first.r.durationMs,repeatDurationMs:third.r.durationMs,maxFirstWindowMs:Math.max(...first.batches),maxRepeatWindowMs:Math.max(...third.batches)});
  },120000);
});
