import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll,beforeAll,beforeEach,describe,expect,it,vi } from "vitest";
import { createInventoryCutoverTestDatabase, type InventoryCutoverTestDatabase } from "../../../inventory/__tests__/fixtures/inventory-cutover-database";

const isolated=vi.hoisted(()=>({database:null as any,broadcast:vi.fn()}));
vi.mock("../../../../db",()=>({db:new Proxy({},{
  get(_target,property){const value=isolated.database[property]; return typeof value==="function"?value.bind(isolated.database):value;}
})}));
vi.mock("../../../../websocket",()=>({broadcastToUser:isolated.broadcast}));
import { notify } from "../../application/notifications.service";

const url=process.env.ECHELON_TEST_DATABASE_URL;
const disposable=process.env.ECHELON_TEST_DATABASE_DISPOSABLE==="true";
const suite=url&&disposable?describe:describe.skip;
const fixture=`
CREATE SCHEMA identity;
CREATE TABLE identity.users(id varchar PRIMARY KEY,active integer NOT NULL);
CREATE TABLE identity.auth_user_roles(user_id varchar,role_id integer);
CREATE TABLE public.notification_types(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,key varchar UNIQUE,label varchar,description text,category varchar,created_at timestamp DEFAULT now());
CREATE TABLE public.notification_preferences(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,notification_type_id int,role_id int,user_id varchar,enabled integer,created_at timestamp DEFAULT now(),updated_at timestamp DEFAULT now());
CREATE TABLE public.notifications(id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,user_id varchar NOT NULL,notification_type_id int NOT NULL,title varchar NOT NULL,message text,data jsonb,read integer DEFAULT 0,created_at timestamp DEFAULT now());
INSERT INTO identity.users VALUES('fixture-user',1);
INSERT INTO identity.auth_user_roles VALUES('fixture-user',1);
INSERT INTO public.notification_types(key,label,category) VALUES('fixture_failure','Fixture failure','inventory');
INSERT INTO public.notification_preferences(notification_type_id,role_id,enabled) VALUES(1,1,1);
-- This synthetic barrier delays the real insert until both competing requests
-- reach a database lock. It does not replace or mock the dedupe read or write.
CREATE FUNCTION public.fixture_notification_gate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF NEW.data->>'dedupeKey'='same-event' THEN PERFORM pg_advisory_xact_lock(940001,1); END IF; RETURN NEW; END $$;
CREATE TRIGGER fixture_notification_gate BEFORE INSERT ON public.notifications FOR EACH ROW EXECUTE FUNCTION public.fixture_notification_gate();
`;

suite.sequential("durable notification deduplication under concurrent calls",()=>{
  let database:InventoryCutoverTestDatabase;
  beforeAll(async()=>{
    database=await createInventoryCutoverTestDatabase(url,disposable,fixture);
    isolated.database=drizzle(database.pool);
  });
  beforeEach(async()=>{
    isolated.broadcast.mockReset();
    await database.pool.query("TRUNCATE public.notifications RESTART IDENTITY");
  });
  afterAll(async()=>await database?.close());
  it("persists and broadcasts exactly once when two callers publish the same notification key concurrently",async()=>{
    const holder=await database.pool.connect();
    let pending:Promise<unknown>|undefined;
    try{
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(940001,1)");
      pending=Promise.allSettled([
        notify("fixture_failure",{title:"Synthetic event",dedupeKey:"same-event"}),
        notify("fixture_failure",{title:"Synthetic event",dedupeKey:"same-event"}),
      ]);
      await vi.waitFor(async()=>{
        const blocked=await database.pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'");
        expect(blocked.rows[0].n).toBeGreaterThanOrEqual(2);
      },{timeout:5000});
      expect(isolated.broadcast).not.toHaveBeenCalled();
      await holder.query("COMMIT");
      expect(await pending).toEqual([{status:"fulfilled",value:undefined},{status:"fulfilled",value:undefined}]);
      expect((await database.pool.query("SELECT user_id,data->>'dedupeKey' AS key FROM public.notifications")).rows)
        .toEqual([{user_id:"fixture-user",key:"same-event"}]);
      expect(isolated.broadcast).toHaveBeenCalledOnce();
    }finally{await holder.query("ROLLBACK").catch(()=>{});await pending;holder.release();}
  });
  it("does not serialize unrelated notification keys behind a held event",async()=>{
    const holder=await database.pool.connect();
    let blocked:Promise<unknown>|undefined;
    let unrelated:Promise<unknown>|undefined;
    try{
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(940001,1)");
      blocked=notify("fixture_failure",{title:"Blocked event",dedupeKey:"same-event"});
      await vi.waitFor(async()=>{
        expect((await database.pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0].n).toBeGreaterThan(0);
      },{timeout:5000});
      let completed=false;
      unrelated=notify("fixture_failure",{title:"Independent event",dedupeKey:"other-event"}).then(()=>{completed=true;});
      await vi.waitFor(()=>expect(completed).toBe(true),{timeout:5000});
      expect((await database.pool.query("SELECT data->>'dedupeKey' AS key FROM public.notifications")).rows).toEqual([{key:"other-event"}]);
      await holder.query("COMMIT");
      await blocked;
      expect((await database.pool.query("SELECT count(*)::int AS n FROM public.notifications")).rows[0].n).toBe(2);
    }finally{await holder.query("ROLLBACK").catch(()=>{});await Promise.allSettled([blocked,unrelated]);holder.release();}
  });
  it("rolls back a failed durable insert without broadcasting and permits the exact retry",async()=>{
    await database.pool.query(`CREATE FUNCTION public.reject_notification_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture notification insert failed'; END $$;
      CREATE TRIGGER reject_notification_fixture BEFORE INSERT ON public.notifications FOR EACH ROW EXECUTE FUNCTION public.reject_notification_fixture()`);
    try{
      await expect(notify("fixture_failure",{title:"Retryable",dedupeKey:"retry-event"})).rejects.toThrow();
      expect((await database.pool.query("SELECT count(*)::int AS n FROM public.notifications")).rows[0].n).toBe(0);
      expect(isolated.broadcast).not.toHaveBeenCalled();
    }finally{await database.pool.query("DROP TRIGGER reject_notification_fixture ON public.notifications; DROP FUNCTION public.reject_notification_fixture()");}
    await notify("fixture_failure",{title:"Retryable",dedupeKey:"retry-event"});
    expect((await database.pool.query("SELECT count(*)::int AS n FROM public.notifications")).rows[0].n).toBe(1);
    expect(isolated.broadcast).toHaveBeenCalledOnce();
  });
  it("allows a genuinely new key or an expired occurrence without lifetime suppression",async()=>{
    await notify("fixture_failure",{title:"First occurrence",dedupeKey:"repeat",dedupeWindowSeconds:60});
    await database.pool.query("UPDATE public.notifications SET created_at=now()-interval '5 minutes' WHERE data->>'dedupeKey'='repeat'");
    await notify("fixture_failure",{title:"Next occurrence",dedupeKey:"repeat",dedupeWindowSeconds:60});
    await notify("fixture_failure",{title:"Another event",dedupeKey:"other",dedupeWindowSeconds:60});
    expect((await database.pool.query("SELECT data->>'dedupeKey' AS key,count(*)::int AS n FROM public.notifications GROUP BY 1 ORDER BY 1")).rows)
      .toEqual([{key:"other",n:1},{key:"repeat",n:2}]);
    expect(isolated.broadcast).toHaveBeenCalledTimes(3);
  });
});
