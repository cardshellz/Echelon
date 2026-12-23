import { describe, expect, it } from "vitest";
import { AuditReadError, auditLane } from "../technicalAuditExport";

const query = { data: { found: false, shipments: [] }, dataUpdatedAt: 1_000, isFetching: false, isError: false, error: null as unknown };
describe("AI evidence lane", () => {
  it("distinguishes no request, no access and no evidence from a successful empty read", () => {
    expect(auditLane(query, false, true)).toEqual({status:"not_requested",data:null,lastSuccessfulReadAt:null});
    expect(auditLane(query, true, false)).toEqual({status:"not_authorized",data:null,lastSuccessfulReadAt:null});
    expect(auditLane(query,true,true)).toEqual({status:"observed",data:query.data,lastSuccessfulReadAt:"1970-01-01T00:00:01.000Z"});
    expect(auditLane({...query,data:undefined,dataUpdatedAt:0},true,true)).toMatchObject({status:"loading",data:null,lastSuccessfulReadAt:null});
  });
  it("withholds cached evidence while refreshing or after failures", () => {
    expect(auditLane({...query,isFetching:true},true,true)).toMatchObject({status:"loading",data:null});
    expect(auditLane({...query,isError:true,error:new Error("secret")},true,true)).toEqual({status:"unavailable",data:null,lastSuccessfulReadAt:"1970-01-01T00:00:01.000Z"});
    for (const status of [401,403]) expect(auditLane({...query,isError:true,error:new AuditReadError(status)},true,true)).toEqual({status:"not_authorized",data:null,lastSuccessfulReadAt:null});
  });
});
