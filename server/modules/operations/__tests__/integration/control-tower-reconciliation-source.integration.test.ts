import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createInventoryCutoverTestDatabase, type InventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";
import { wmsReconciliationSource } from "../../infrastructure/control-tower-v2.sources";
import type { QueryClient } from "../../domain/control-tower-v2.domain";

const url = process.env.ECHELON_TEST_DATABASE_URL;
const disposable = process.env.ECHELON_TEST_DATABASE_DISPOSABLE === "true";
const suite = url && disposable ? describe : describe.skip;
const ddl = `
CREATE SCHEMA wms; CREATE SCHEMA oms; CREATE SCHEMA channels;
CREATE TABLE wms.outbound_shipments(id int PRIMARY KEY, order_id int, external_fulfillment_id text, shipstation_order_id int,
  shipping_engine text, engine_order_ref text, tracking_number text);
CREATE INDEX shipment_provider_order_idx ON wms.outbound_shipments(shipstation_order_id) WHERE shipstation_order_id IS NOT NULL;
CREATE INDEX shipment_provider_label_idx ON wms.outbound_shipments(external_fulfillment_id);
CREATE INDEX shipment_engine_order_idx ON wms.outbound_shipments(shipping_engine,engine_order_ref) WHERE shipping_engine IS NOT NULL;
CREATE TABLE wms.orders(id int PRIMARY KEY, order_number text, source text, oms_fulfillment_order_id text,source_table_id text);
CREATE TABLE oms.oms_orders(id bigint PRIMARY KEY, external_order_number text, channel_id int);
CREATE TABLE channels.channels(id int PRIMARY KEY, provider text);
CREATE TABLE wms.reconciliation_exceptions(id bigint PRIMARY KEY, source text DEFAULT 'test', classification text DEFAULT 'manual_review',
  rule text DEFAULT 'test', status text DEFAULT 'open', severity text DEFAULT 'review', wms_order_id int, wms_shipment_id int,
  external_system text, external_order_ref text,external_shipment_ref text,external_order_key text,
  idempotency_key text,summary text,details jsonb DEFAULT '{}',first_seen_at timestamptz DEFAULT now(),
  last_seen_at timestamptz DEFAULT now(),occurrence_count int DEFAULT 1,updated_at timestamptz DEFAULT now());
INSERT INTO wms.outbound_shipments VALUES
  (10,10,NULL,NULL,NULL,NULL,NULL),(20,20,NULL,NULL,NULL,NULL,NULL),
  (30,30,'shipstation_shipment:label',NULL,NULL,NULL,NULL),
  (31,31,'shipstation_shipment:label',NULL,NULL,NULL,NULL),
  (40,40,NULL,123,NULL,NULL,NULL),(41,41,NULL,123,NULL,NULL,NULL),
  (50,50,NULL,NULL,'shipstation','123',NULL),(51,51,NULL,NULL,'shipstation','123',NULL),
  (60,60,NULL,-2147483648,NULL,NULL,NULL),(61,61,NULL,2147483647,NULL,NULL,NULL),
  (62,62,NULL,0,NULL,NULL,NULL),(63,63,NULL,-1,NULL,NULL,NULL),
  (70,70,NULL,NULL,'shipstation','00123',NULL),
  (80,80,NULL,NULL,'shipstation','2147483648',NULL),
  (90,90,NULL,NULL,'shipstation','not-an-integer',NULL);
INSERT INTO wms.orders SELECT id,'order-'||id,'oms',id::text,NULL FROM wms.outbound_shipments;
INSERT INTO oms.oms_orders SELECT id,'channel-'||id,1 FROM wms.orders;
INSERT INTO channels.channels VALUES(1,'shopify');
INSERT INTO wms.reconciliation_exceptions(id,wms_order_id,wms_shipment_id,external_order_key,external_shipment_ref,external_system,external_order_ref) VALUES
  (1,NULL,10,'echelon-wms-shp-20','label','shipstation','123'),
  (2,NULL,999,'echelon-wms-shp-20','label','shipstation','123'),
  (3,NULL,NULL,NULL,'label','shipstation','123'),
  (4,NULL,NULL,NULL,NULL,'shipstation','123'),
  (5,NULL,NULL,NULL,NULL,'other','123'),
  (6,NULL,NULL,NULL,NULL,'shipstation','00123'),
  (7,NULL,NULL,NULL,NULL,'shipstation','2147483648'),
  (8,NULL,NULL,NULL,NULL,'shipstation','not-an-integer'),
  (9,NULL,NULL,NULL,NULL,'other','-2147483648'),
  (10,NULL,NULL,NULL,NULL,'other','2147483647'),
  (11,NULL,NULL,NULL,NULL,'other','0'),
  (12,NULL,NULL,NULL,NULL,'other','-1'),
  (13,NULL,NULL,NULL,NULL,'other','+123'),
  (14,NULL,NULL,NULL,NULL,'other',' 123'),
  (15,NULL,NULL,NULL,NULL,'other','123.0'),
  (16,10,NULL,NULL,NULL,'shipstation','123'),
  (17,NULL,NULL,NULL,NULL,NULL,NULL),
  (18,NULL,NULL,NULL,NULL,'other','-0'),
  (19,NULL,NULL,NULL,NULL,'other','999999999999999999999999'),
  (20,NULL,NULL,NULL,NULL,'other','123'||chr(10)),
  (21,NULL,51,'echelon-wms-shp-20','label','shipstation','123'),
  (22,NULL,NULL,'echelon-wms-shp-20',NULL,NULL,NULL),
  (23,NULL,NULL,NULL,NULL,'shipstation','00123');
UPDATE wms.reconciliation_exceptions SET status='acknowledged' WHERE id=22;
UPDATE wms.reconciliation_exceptions SET status='resolved' WHERE id=23;
INSERT INTO wms.reconciliation_exceptions(id,classification) VALUES(24,'historical_ignore');
`;

const originalIdentityQuery = `
SELECT e.id, candidate.id AS resolved_wms_shipment_id, COALESCE(e.wms_order_id,candidate.order_id) AS resolved_wms_order_id
FROM wms.reconciliation_exceptions e LEFT JOIN LATERAL (
 SELECT s.* FROM wms.outbound_shipments s
 WHERE s.id=e.wms_shipment_id
 OR s.id=NULLIF(substring(e.external_order_key FROM '^echelon-wms-shp-([0-9]+)$'),'')::integer
 OR s.external_fulfillment_id='shipstation_shipment:'||e.external_shipment_ref
 OR s.shipstation_order_id::text=e.external_order_ref
 OR (s.shipping_engine=e.external_system AND s.engine_order_ref=e.external_order_ref)
 ORDER BY CASE WHEN s.id=e.wms_shipment_id THEN 1
 WHEN s.id=NULLIF(substring(e.external_order_key FROM '^echelon-wms-shp-([0-9]+)$'),'')::integer THEN 2
 WHEN s.external_fulfillment_id='shipstation_shipment:'||e.external_shipment_ref THEN 3
 WHEN s.shipstation_order_id::text=e.external_order_ref THEN 4 ELSE 5 END,s.id DESC LIMIT 1
) candidate ON TRUE WHERE e.status IN ('open','acknowledged') AND e.classification<>'historical_ignore'
AND e.id>COALESCE(NULLIF($1::text,'')::bigint,0) ORDER BY e.id LIMIT $2::int`;

suite.sequential("Control Tower indexed reconciliation identity mapping", () => {
  let db: InventoryCutoverTestDatabase;
  beforeAll(async () => { db=await createInventoryCutoverTestDatabase(url,disposable,ddl); });
  afterAll(async () => { await db?.close(); });
  const now = new Date("2027-01-02T16:00:00Z");
  it("matches the original identity oracle exactly for precedence, duplicate ties, textual IDs, missing identities and paging", async () => {
    const expected = (await db.pool.query(originalIdentityQuery,[null,100])).rows;
    const client = db.pool as unknown as QueryClient;
    const actual: Record<string, unknown>[]=[];
    let cursor: string|null=null;
    for(let iteration=0;iteration<10;iteration++){
      const page=await wmsReconciliationSource.loadPage(client,now,{cursor,limit:5});
      actual.push(...page.rows); cursor=page.nextCursor; if(cursor===null)break;
    }
    expect(cursor).toBeNull();
    expect(actual.map(({id,resolved_wms_shipment_id,resolved_wms_order_id})=>({id,resolved_wms_shipment_id,resolved_wms_order_id}))).toEqual(expected);
    expect(actual.map(r=>r.resolved_wms_shipment_id)).toEqual([10,20,31,41,41,70,80,90,60,61,62,63,null,null,null,41,null,null,null,null,51,20]);
    expect(actual.find(r=>r.id==="16")).toMatchObject({resolved_wms_order_id:10,oms_order_id:"10",channel_order_number:"channel-10",channel_provider:"shopify"});
  });
  it("preserves a bounded index plan on a production-scale shipment relation and returns the same 250-row page",async()=>{
    await db.pool.query(`INSERT INTO wms.outbound_shipments(id,order_id,external_fulfillment_id,shipstation_order_id,shipping_engine,engine_order_ref)
      SELECT 1000+i,1000+i,'shipstation_shipment:scale-'||i,100000+i,'shipstation','scale-'||i FROM generate_series(1,15000) i;
      INSERT INTO wms.reconciliation_exceptions(id,external_system,external_order_ref)
      SELECT 1000+i,'shipstation',(100000+i%15000+1)::text FROM generate_series(1,1000) i;
      ANALYZE wms.outbound_shipments; ANALYZE wms.reconciliation_exceptions;`);
    let query="";
    const client: QueryClient={query:async<Row>(sql:string,values?:unknown[])=>{
      query=sql;
      const result=await db.pool.query(sql,values);
      return {rows:result.rows as Row[]};
    }};
    const page=await wmsReconciliationSource.loadPage(client,now,{cursor:"1000",limit:250});
    const fallback=(await db.pool.query(originalIdentityQuery,["1000",250])).rows;
    expect(page.rows.map(({id,resolved_wms_shipment_id,resolved_wms_order_id})=>({id,resolved_wms_shipment_id,resolved_wms_order_id}))).toEqual(fallback);
    const plans=(await db.pool.query("EXPLAIN (FORMAT JSON) "+query,["1000",250])).rows[0]["QUERY PLAN"][0].Plan;
    const flat=(p:Record<string,unknown>):Record<string,unknown>[]=>[p,...((p.Plans??[]) as Record<string,unknown>[]).flatMap(flat)];
    const shipmentReads=flat(plans).filter(p=>p["Relation Name"]==="outbound_shipments");
    expect(shipmentReads.length).toBeGreaterThanOrEqual(5);
    expect(shipmentReads.every(p=>p["Node Type"]!=="Seq Scan")).toBe(true);
    // Same 250 identities and actual warmed executor timing; timing is evidence, not a flaky CI threshold.
    const measured = async (sql:string) => {
      const result=(await db.pool.query("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+sql,["1000",250])).rows[0]["QUERY PLAN"][0];
      return {executionMs:result["Execution Time"],rows:result.Plan["Actual Rows"],sharedHits:result.Plan["Shared Hit Blocks"],sharedReads:result.Plan["Shared Read Blocks"]};
    };
    const baseline=await measured(originalIdentityQuery), indexed=await measured(query);
    expect(baseline.rows).toBe(250); expect(indexed.rows).toBe(250);
    console.info("Control Tower reconciliation page: old identity-only vs indexed full projection", {baseline,indexed});
  });
});
