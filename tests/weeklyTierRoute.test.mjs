import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as pointRules from '../lib/pointAutoRules.js';
import * as tierEditor from '../lib/weeklyTierEditor.js';

// Run the actual handlers against a single in-memory row. No credentials, network or live writes.
async function fixture() {
  const row = { setting_key:'point_auto_rules', updated_at:'first', setting_value:{
    tiers:[{ minMinutes:1260, points:3, label:'기본' }], perfectAttendancePoints:5, weeklyStudyAlertMinHours:15,
    penaltyAlertThreshold:10, streakWeeks:4, customSetting:'retained',
  } };
  const db = { from(name) {
    assert.equal(name,'system_settings');
    let patch;
    const filters = [];
    return {
      select() { return this; },
      update(value) { patch=value; return this; },
      eq(key,value) { filters.push([key,value]); return this; },
      async maybeSingle() {
        if (!filters.every(([key,value]) => row[key] === value)) return { data:null };
        if (patch) {
          assert.ok(filters.some(([key])=>key==='updated_at'));
          Object.assign(row,structuredClone(patch));
        }
        return {data:structuredClone(row)};
      },
    };
  }};
  const mocks = {
    supabaseAdmin:{getSupabaseAdmin:()=>db},
    auth:{isAuthorized:()=>true, unauthorizedResponse:()=>Response.json({}, {status:401}),
      requireTabPermission:(r,tab)=> r.headers.has('staff') && tab==='points' ? null : Response.json({}, {status:403})},
    pointAutoRules:pointRules, weeklyTierEditor:tierEditor, pointAutoRulesServer:{POINT_AUTO_RULES_KEY:row.setting_key},
  };
  const context=vm.createContext({ Response });
  const mod = new vm.SourceTextModule(await readFile(new URL('../app/api/point-auto-rules/route.js',import.meta.url),'utf8'),{context});
  await mod.link(name => {
    const obj=mocks[name.split('/').at(-1)];
    return new vm.SyntheticModule(Object.keys(obj),function(){ for (const [k,v] of Object.entries(obj)) this.setExport(k,v); },{context});
  });
  await mod.evaluate();
  const post=(body,staff=true)=>mod.namespace.POST(new Request('http://localhost/api/point-auto-rules',{
    method:'POST',headers:staff?{staff:'yes'}:{},body:JSON.stringify(body),
  }));
  return { post, read:async()=> (await mod.namespace.GET(new Request('http://localhost/'))).json(), row };
}

test('quick threshold save respects tab access and preserves other settings; racing edits are refused',async()=>{
  const { post,read,row }=await fixture();
  const {updatedAt,rules}=await read();
  const draft=tierEditor.toTierDraft(rules.tiers);
  draft[0].hours='18'; draft[0].minutes='30'; draft[0].points='4';
  const body={scope:'tiers',updatedAt,draft};
  assert.equal((await post(body,false)).status,403);
  assert.equal((await post({...body,draft:[...draft,...draft]})).status,400);
  assert.equal(row.updated_at,updatedAt);
  const previous=structuredClone(row.setting_value);
  assert.equal((await post(body)).status,200);
  assert.deepEqual(row.setting_value,{...previous,tiers:[{minMinutes:1110,points:4,label:'기본'}]});
  assert.equal((await post(body)).status,409);
  const after=await read();
  assert.equal(after.rules.tiers[0].minMinutes,1110);
  assert.equal((await post({rules:after.rules,updatedAt:after.updatedAt})).status,200);
});
