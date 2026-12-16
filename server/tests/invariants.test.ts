import { test, expect, afterEach, vi } from "vitest";
import worker, { type Env } from "../src/index.ts";
import { validatePasteRequest } from "../src/paste.ts";
import { readJsonBody, validImage } from "../src/request.ts";
import { authEnv, token, accountPrincipal, withIdentity } from "./auth-fixture.ts";
import { quotaNamespace } from "./quota-harness.ts";
import { PNG, JPEG, WEBP } from "./image-fixtures.ts";
import { campaignFixture } from "./helpers.ts";
import { finalizeShareCopy } from "../src/smartshare/prompt.ts";
import { parseCampaignDraft } from "../src/smartshare/schema.ts";
const day=new Date().toISOString().slice(0,10);
const realFetch=globalThis.fetch;
afterEach(()=>{globalThis.fetch=realFetch;});
function environment(quota=quotaNamespace(), overrides:Partial<Env>={}) {
  const store=new Map<string,string>();
  return { ANTHROPIC_API_KEY:"stub", POLAR_ACCESS_TOKEN:"stub", POLAR_ORGANIZATION_ID:"stub",
    QUOTA_LEDGER:quota.namespace, ...authEnv,
    SUPERPASTE_KV:{get:async(k:string)=>store.get(k)??null,put:async(k:string,v:string)=>{store.set(k,v);}} as unknown as KVNamespace,
    IP_LIMITER:{limit:async()=>({success:true})},VALIDATE_LIMITER:{limit:async()=>({success:true})},...overrides } as Env;
}
function call(env:Env,device="device",license?:string,body:unknown={image:{data:PNG,media_type:"image/png"}},path="/v1/messages") {
  const headers:Record<string,string>={"Authorization":"Bearer "+token,"Content-Type":"application/json","CF-Connecting-IP":"192.0.2.10","X-Device-ID":device};
  if(license)headers["X-License-Key"]=license;
  return worker.fetch(new Request("https://test.example"+path,{method:"POST",headers,body:JSON.stringify(body)}),env,{} as ExecutionContext);
}
const success=()=>new Response(JSON.stringify({content:[{type:"text",text:"hello"}],stop_reason:"end_turn"}));

test("concurrent requests reserve only the last principal slot",async()=>{
  const principal=await accountPrincipal();
  const quota=quotaNamespace({[`usage:${day}:${principal}`]:14});
  let calls=0;globalThis.fetch=withIdentity(async()=>{calls++;return success();});
  const env=environment(quota);
  const results=await Promise.all(Array.from({length:10},(_,i)=>call(env,"rotated-"+i)));
  expect(results.filter(r=>r.status===200)).toHaveLength(1);
  expect(calls).toBe(1);expect(quota.store.get(`usage:${day}:${principal}`)).toBe(15);
});
test("concurrent distinct principals reserve only the last global slot",async()=>{
  const quota=quotaNamespace({[`global:${day}`]:299});
  const results=await Promise.all(Array.from({length:10},(_,i)=>quota.ledger.fetch(new Request("https://quota/reserve",{
    method:"POST",body:JSON.stringify({principal:i.toString(16).padStart(64,"0"),tier:"trial",globalLimit:300}),
  }))));
  expect(results.filter(r=>r.ok)).toHaveLength(1);expect(quota.store.get(`global:${day}`)).toBe(300);
});
test("rotating device IDs does not replenish account trials",async()=>{
  globalThis.fetch=withIdentity(async()=>success());const env=environment();
  for(let i=0;i<15;i++)expect((await call(env,"rotated-"+i)).status).toBe(200);
  expect((await call(env,"another-device")).status).toBe(429);
});
test("the same license shares quota across device IDs",async()=>{
  globalThis.fetch=withIdentity(async()=>success());const env=environment(undefined,{OWNER_LICENSE_KEY:"owner"});
  for(let i=0;i<100;i++)expect((await call(env,"rotated-"+i,"owner")).status).toBe(200);
  expect((await call(env,"new-device","owner")).status).toBe(429);
});
test("unknown keys cannot obtain outage grace",async()=>{
  let inference=0;globalThis.fetch=async(url)=>{if(String(url).includes("polar.sh"))return new Response("",{status:401});inference++;return success();};
  expect((await call(environment(),"d","unknown-key")).status).toBe(503);expect(inference).toBe(0);
});
test("a transport exception remains charged",async()=>{
  const quota=quotaNamespace();globalThis.fetch=withIdentity(async()=>{throw new Error("timeout after dispatch");});
  expect((await call(environment(quota))).status).toBe(502);expect(quota.store.get(`global:${day}`)).toBe(1);
});
test("trial expiry uses the verified account identity",async()=>{
  globalThis.fetch=withIdentity(async()=>success());
  const p=await accountPrincipal();
  expect((await call(environment(quotaNamespace({[`trial:${p}`]:Date.now()-8*86400_000})),"new-device")).status).toBe(402);
});
test("malformed license shapes are controlled 400s",async()=>{
  for(const body of [null,[],{key:42},{key:{}},{key:[]},{key:" "},{key:"x".repeat(513)}])expect((await call(environment(),"d",undefined,body,"/v1/validate-license")).status).toBe(400);
});
test("streamed multibyte bodies stop at the byte ceiling",async()=>{
  let cancelled=false;
  const stream=new ReadableStream({pull(c){c.enqueue(new TextEncoder().encode('"ééééé"'));},cancel(){cancelled=true;}});
  await expect(readJsonBody(new Request("https://test",{method:"POST",body:stream,duplex:"half"} as RequestInit),8)).rejects.toMatchObject({status:413});
  expect(cancelled).toBe(true);
});
test("all routes bound unknown fields before parsing",async()=>{
  const response=await call(environment(),"d",undefined,{key:"valid",unused:"x".repeat(5000)},"/v1/validate-license");
  expect(response.status).toBe(413);
});
test("real fixtures pass header validation, malformed and mislabeled images do not",()=>{
  expect(validImage(PNG,"image/png")).toBe(true);expect(validImage(JPEG,"image/jpeg")).toBe(true);expect(validImage(WEBP,"image/webp")).toBe(true);
  for(const data of ["AAAA","not base64",PNG.slice(1)])expect(validatePasteRequest({image:{data,media_type:"image/png"}}).ok).toBe(false);
  expect(validImage(PNG,"image/jpeg")).toBe(false);
});
test("final campaign output preserves exact facts and the actual URL",()=>{
  const c=campaignFixture({requiredFacts:["Costs $5 monthly"],requiredUrl:"https://example.com/launch",prohibitedClaims:[]});
  const out=finalizeShareCopy("Read https://example.com/launch-evil",c,"generic");
  expect(out.blocked).toBeNull();expect(out.text).toContain("Costs $5 monthly");expect(out.text).toContain("\n\nhttps://example.com/launch");
});
test("normalized short/spacing phrases and repaired contradictions are blocked",()=>{
  const base=campaignFixture({requiredFacts:[],requiredUrl:undefined});
  expect(finalizeShareCopy("It cures  cancer.",{...base,prohibitedClaims:["cures cancer"]},"generic").blocked).not.toBeNull();
  expect(finalizeShareCopy("Uses AI.",{...base,prohibitedClaims:["AI"]},"generic").blocked).not.toBeNull();
  expect(finalizeShareCopy("Hello",{...base,prohibitedClaims:["cures cancer"],requiredUrl:"https://example.com/cures-cancer"},"generic").blocked).not.toBeNull();
});
test("semantic constraints are rejected rather than truncated",()=>{
  for(const field of ["requiredFacts","prohibitedClaims"])expect(parseCampaignDraft({...campaignFixture(),[field]:["x".repeat(201)]}).ok).toBe(false);
});

test("license validation cannot consume the client's remaining inference budget",async()=>{
  const realNow=Date.now;
  let clock=realNow(), inference=0;
  Date.now=()=>clock;
  try {
    globalThis.fetch=async(url)=>{
      if(String(url).includes("polar.sh")){clock+=40_000;return new Response("{}",{status:200});}
      inference++;return success();
    };
    expect((await call(environment(),"d","valid-but-slow")).status).toBe(504);
    expect(inference).toBe(0);
  } finally { Date.now=realNow; }
});
test("only an already verified cached license survives a validation outage",async()=>{
  const env=environment();
  globalThis.fetch=async(url)=>String(url).includes("polar.sh")?new Response("{}",{status:200}):success();
  expect((await call(env,"d","known-license")).status).toBe(200);
  globalThis.fetch=async(url)=>{if(String(url).includes("polar.sh"))throw new Error("outage");return success();};
  expect((await call(env,"new-device","known-license")).status).toBe(200);
  expect((await call(env,"d","unverified-license")).status).toBe(503);
});
test("contradictory author constraints are rejected before generation",()=>{
  expect(parseCampaignDraft({...campaignFixture(),requiredFacts:["Uses AI"],prohibitedClaims:["AI"]}).ok).toBe(false);
});

test("a hung license store cannot outlive the whole request budget",async()=>{
  vi.useFakeTimers();
  try {
    const env=environment(undefined,{SUPERPASTE_KV:{get:()=>new Promise(()=>{})} as unknown as KVNamespace});
    const pending=call(env,"d","valid-shape");
    await vi.advanceTimersByTimeAsync(35_001);
    expect((await pending).status).toBe(504);
  } finally { vi.useRealTimers(); }
});

// --- Refunds, upstream error mapping, and limits ---------------------------
const body=async(r:Response)=>(await r.json()) as {error?:string;message?:string;content?:unknown};
const RES_ID=/^[0-9a-f-]{36}$/;
const anthropicError=(status:number)=>withIdentity(async()=>new Response(JSON.stringify({type:"error",error:{type:"overloaded_error",message:"echo of user screenshot text"}}),{status}));
test("a definite upstream rejection is refunded and never forwarded",async()=>{
  for(const [status,expected,code] of [[500,502,"upstream_error"],[400,502,"upstream_error"],[429,503,"upstream_busy"],[529,503,"upstream_busy"]] as const){
    const quota=quotaNamespace();globalThis.fetch=anthropicError(status);
    const response=await call(environment(quota));
    expect(response.status).toBe(expected);
    const text=await response.text();
    expect(JSON.parse(text)).toMatchObject({error:code,message:expect.any(String)});
    expect(text).not.toContain("echo of user");
    expect(quota.store.get(`global:${day}`)).toBe(0);
    expect(quota.store.get(`usage:${day}:${await accountPrincipal()}`)).toBe(0);
  }
});
test("an empty truncated reply is refunded, a non-empty one stays charged",async()=>{
  const quota=quotaNamespace();const env=environment(quota);
  globalThis.fetch=withIdentity(async()=>new Response(JSON.stringify({content:[{type:"thinking",thinking:""}],stop_reason:"max_tokens"})));
  expect((await call(env)).status).toBe(200);expect(quota.store.get(`global:${day}`)).toBe(0);
  globalThis.fetch=withIdentity(async()=>new Response(JSON.stringify({content:[{type:"text",text:"partial"}],stop_reason:"max_tokens"})));
  expect((await call(env)).status).toBe(200);expect(quota.store.get(`global:${day}`)).toBe(1);
});
test("an unparseable success body is refunded",async()=>{
  const quota=quotaNamespace();globalThis.fetch=withIdentity(async()=>new Response("<html>oops</html>"));
  const response=await call(environment(quota));
  expect(response.status).toBe(502);expect((await body(response)).error).toBe("upstream_error");
  expect(quota.store.get(`global:${day}`)).toBe(0);
});
test("a body read failure after a success status remains charged",async()=>{
  const quota=quotaNamespace();
  globalThis.fetch=withIdentity(async()=>new Response(new ReadableStream({pull(c){c.error(new Error("reset"));}})));
  expect((await call(environment(quota))).status).toBe(502);expect(quota.store.get(`global:${day}`)).toBe(1);
});
test("the paste response strips a wrapping fence and quotes",async()=>{
  globalThis.fetch=withIdentity(async()=>new Response(JSON.stringify({content:[{type:"text",text:"Here's the reply:\n\"See you Friday.\""}],stop_reason:"end_turn"})));
  const response=await call(environment());
  expect((await body(response)).content).toEqual([{type:"text",text:"See you Friday."}]);
});
const reserveBody=(principal:string,extra:Record<string,unknown>={})=>({principal,tier:"trial",globalLimit:300,...extra});
const ledgerCall=(quota:ReturnType<typeof quotaNamespace>,body:unknown)=>quota.ledger.fetch(new Request("https://quota/x",{method:"POST",body:JSON.stringify(body)}));
test("refunds are idempotent, principal-bound, and never negative",async()=>{
  const quota=quotaNamespace();const p="a".repeat(64), other="b".repeat(64);
  const reserved=await (await ledgerCall(quota,reserveBody(p))).json() as {reservation_id:string};
  expect(reserved.reservation_id).toMatch(RES_ID);
  await ledgerCall(quota,reserveBody(other));
  expect(await (await ledgerCall(quota,{principal:other,tier:"trial",operation:"refund",reservation:reserved.reservation_id})).json()).toMatchObject({refunded:false});
  expect(await (await ledgerCall(quota,{principal:p,tier:"trial",operation:"refund",reservation:reserved.reservation_id})).json()).toMatchObject({refunded:true});
  expect(await (await ledgerCall(quota,{principal:p,tier:"trial",operation:"refund",reservation:reserved.reservation_id})).json()).toMatchObject({refunded:false});
  expect(quota.store.get(`global:${day}`)).toBe(1);expect(quota.store.get(`usage:${day}:${p}`)).toBe(0);
  const again=await (await ledgerCall(quota,reserveBody(p))).json() as {reservation_id:string};
  quota.store.set(`global:${day}`,0);quota.store.set(`usage:${day}:${p}`,0);
  await ledgerCall(quota,{principal:p,tier:"trial",operation:"refund",reservation:again.reservation_id});
  expect(quota.store.get(`global:${day}`)).toBe(0);expect(quota.store.get(`usage:${day}:${p}`)).toBe(0);
  expect((await ledgerCall(quota,{principal:p,tier:"trial",operation:"refund",reservation:"not-an-id"})).status).toBe(400);
});
test("a previous day's reservation cannot be refunded against today",async()=>{
  const quota=quotaNamespace();const p="c".repeat(64);
  const realNow=Date.now;const yesterday=realNow()-86400_000;const yDay=new Date(yesterday).toISOString().slice(0,10);
  Date.now=()=>yesterday;
  let id:string;
  try { id=(await (await ledgerCall(quota,reserveBody(p))).json() as {reservation_id:string}).reservation_id; } finally { Date.now=realNow; }
  await ledgerCall(quota,reserveBody(p));
  expect(await (await ledgerCall(quota,{principal:p,tier:"trial",operation:"refund",reservation:id})).json()).toMatchObject({refunded:false});
  expect(quota.store.get(`usage:${day}:${p}`)).toBe(1);expect(quota.store.get(`usage:${yDay}:${p}`)).toBe(1);
  // Today's reserve pruned yesterday's reservation record.
  expect([...quota.store.keys()].some(k=>k.startsWith(`reservation:${yDay}:`))).toBe(false);
});
test("global pool exhaustion is distinct from the personal daily limit",async()=>{
  const p=await accountPrincipal();
  globalThis.fetch=withIdentity(async()=>success());
  const busy=await call(environment(quotaNamespace({[`global:${day}`]:300})));
  expect(busy.status).toBe(503);expect(await busy.json()).toMatchObject({error:"service_busy",message:expect.any(String)});
  const personal=await call(environment(quotaNamespace({[`usage:${day}:${p}`]:15,[`global:${day}`]:300})));
  expect(personal.status).toBe(429);expect((await body(personal)).error).toBe("rate_limited");
});
test("daily limits and trial length come from env vars",async()=>{
  globalThis.fetch=withIdentity(async()=>success());
  const env=environment(undefined,{TRIAL_DAILY_LIMIT:"2"});
  expect((await call(env)).status).toBe(200);expect((await call(env)).status).toBe(200);expect((await call(env)).status).toBe(429);
  const pool=environment(undefined,{GLOBAL_TRIAL_DAILY_LIMIT:"1"});
  expect((await call(pool)).status).toBe(200);expect((await call(pool)).status).toBe(503);
  const licensed=environment(undefined,{OWNER_LICENSE_KEY:"owner",LICENSED_DAILY_LIMIT:"1"});
  expect((await call(licensed,"d","owner")).status).toBe(200);expect((await call(licensed,"d","owner")).status).toBe(429);
  const p=await accountPrincipal();
  const short=environment(quotaNamespace({[`trial:${p}`]:Date.now()-4*86400_000}),{TRIAL_LENGTH_DAYS:"3"});
  const expired=await call(short);expect(expired.status).toBe(402);expect((await body(expired)).message).toContain("3-day");
  expect((await call(environment(quotaNamespace({[`trial:${p}`]:Date.now()-4*86400_000})))).status).toBe(200);
});
test("unknown routes and wrong methods return JSON errors",async()=>{
  const env=environment();
  const missing=await worker.fetch(new Request("https://test.example/nope"),env,{} as ExecutionContext);
  expect(missing.status).toBe(404);expect(await missing.json()).toEqual({error:"not_found"});
  for(const path of ["/v1/messages","/v1/validate-license"]){
    const wrong=await worker.fetch(new Request("https://test.example"+path),env,{} as ExecutionContext);
    expect(wrong.status).toBe(405);expect(wrong.headers.get("Allow")).toBe("POST");expect(await wrong.json()).toEqual({error:"method_not_allowed"});
  }
});
test("an oversized legacy image is a 413 before any quota or inference",async()=>{
  const quota=quotaNamespace();let inference=0;globalThis.fetch=withIdentity(async()=>{inference++;return success();});
  const legacy={model:"x",messages:[{role:"user",content:[{type:"image",source:{type:"base64",media_type:"image/png",data:"A".repeat(5*1024*1024+4)}}]}]};
  const response=await call(environment(quota),"d",undefined,legacy);
  expect(response.status).toBe(413);expect((await body(response)).error).toBe("image_too_large");
  expect(inference).toBe(0);expect(quota.store.size).toBe(0);
});
test("JPEG frame headers past the decoded prefix still validate",()=>{
  const bytes=Uint8Array.from(Buffer.from(JPEG,"base64"));
  const segment=(n:number)=>{const s=new Uint8Array(n+2);s[0]=0xff;s[1]=0xe1;s[2]=(n>>8)&255;s[3]=n&255;return s;};
  const padded=Buffer.concat([bytes.subarray(0,2),segment(65000),segment(65000),bytes.subarray(2)]).toString("base64");
  expect(validImage(padded,"image/jpeg")).toBe(true);
  const broken=Buffer.concat([bytes.subarray(0,2),segment(65000),bytes.subarray(2,bytes.length-1)]).toString("base64");
  expect(validImage(broken,"image/jpeg")).toBe(false);
  expect(validImage(PNG.slice(0,-4)+"=AAA","image/png")).toBe(false);
});
