import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import * as policy from '../../lib/mentoringPolicy.js';
import * as plan from '../../lib/mentoringPlan.js';
import * as server from '../../lib/mentoringPlanServer.js';
import * as defaults from '../../lib/defaultSchedule.js';
import { selectInChunks } from '../../lib/supabaseChunk.js';

export function slot(id, day, start, capacity = 1) {
  const h = String(start).padStart(2, '0');
  return { id, cohort_id: 'winter', slot_label: (start - 9) + '차시', day_of_week: day,
    start_time: h + ':00', end_time: h + ':50', is_active: true, max_capacity: capacity, min_capacity: 1, sort_order: start };
}

export async function fixture() {
  const cohort = { id: 'winter', name: '겨울', start_date: '2027-01-04', end_date: '2027-02-26' };
  const students = ['a','b','c'].map((id,i) => ({ id, name: ['가상가','가상나','가상다'][i], school: '가상고', grade: '1', status: 'active' }));
  const variant = { enabled: true, plannedCheckIn: '10:00', plannedCheckOut: '16:00' };
  const config = { variants: { weekday: variant, holiday: { enabled: false } } };
  const tables = {
    cohorts: [cohort, { id: 'other', name: '다음', start_date: '2027-03-01', end_date: '2027-04-01' }],
    students: [...students, { id: 'x', name: '다른기수', status: 'active' }],
    cohort_students: [...students.map(s => ({ student_id: s.id, cohort_id: 'winter', is_active: true })),
      { student_id: 'x', cohort_id: 'other', is_active: true }],
    mentoring_mentors: ['m1','m2'].map((id,i) => ({ id, mentor_name: '멘토' + (i+1), capacity_target: 13, is_active:true, sort_order:i+1 })),
    mentoring_mentor_students: [{ id: 'link', student_id:'a', cohort_id:'winter', mentor_id:'m1', is_active:true }],
    mentoring_slots: [slot('s1',1,10,2),slot('s2',1,11,2),slot('s3',3,10,2),slot('s4',3,11,2)],
    mentoring_assignments: [], mentoring_date_slots: [], mentoring_date_assignments: [],
    system_settings: [
      { setting_key:'mentoring_policy:cohort:winter',setting_value: { baseDays: [1,3], weeklyCount:2, maxCapacity:2 } },
      { setting_key:'default_schedule:cohort:winter',setting_value: config },
      { setting_key:'default_schedule',setting_value: { holidays:['2027-01-20'] } },
    ],
    student_daily_schedules: [
      { id:'late', schedule_date:'2027-01-11',student_id:'a',planned_check_in:'11:00' },
      { id:'absent', schedule_date:'2027-01-11', student_id:'b',planned_absent:true },
      { id:'out', schedule_date:'2027-01-18',student_id:'a' },
    ],
    student_schedule_breaks: [{id:'break',schedule_id:'out',leave_start:'10:10',return_time:'12:00'}],
  };
  const writes = [];
  const db = {
    from(table) {
      if (!tables[table]) throw new Error('Unexpected table ' + table);
      const filters = [], sorts = [];
      let bounds = [0,1000], write, single = false;
      const q = {
        select(){return q;},eq(k,v){filters.push(r=>r[k]===v);return q;},neq(k,v){filters.push(r=>r[k]!==v);return q;},
        is(k,v){filters.push(r=>(r[k]??null)===v);return q;},in(k,v){filters.push(r=>v.includes(r[k]));return q;},
        gte(k,v){filters.push(r=>r[k]>=v);return q;},lte(k,v){filters.push(r=>r[k]<=v);return q;},
        order(k){sorts.push(k);return q;},range(a,b){bounds=[a,b+1];return q;},limit(n){bounds=[0,n];return q;},
        maybeSingle(){single=true;return q;},single(){single=true;return q;},
        insert(value){write=['insert',value];return q;},update(value){write=['update',value];return q;},
        upsert(value){write=['upsert',value];return q;},delete(){write=['delete'];return q;},
        then(resolve, reject) {
          try {
            let data = tables[table].filter(row => filters.every(f => f(row)));
            for (const key of sorts.reverse()) data.sort((a,b) => a[key]<b[key]?-1:a[key]>b[key]?1:0);
            data = data.slice(...bounds);
            if (write) {
              const [kind,val] = write;
              writes.push([table, kind]);
              if (kind === 'update') data.forEach(row=>Object.assign(row,val));
              else if (kind === 'delete') tables[table] = tables[table].filter(r=>!data.includes(r));
              else {
                if (kind === 'upsert') tables[table] = tables[table].filter(r=>r.setting_key!==val.setting_key);
                data = [val].flat().map(r=>({id:randomUUID(),...r}));
                tables[table].push(...data);
              }
            }
            const enriched = data.map(r=>({
              ...r,
              ...(r.student_id && {students: tables.students.find(s=>s.id===r.student_id)}),
              ...(r.mentor_id && {mentoring_mentors:tables.mentoring_mentors.find(m=>m.id===r.mentor_id)}),
              ...(r.slot_id && {mentoring_slots:tables.mentoring_slots.find(s=>s.id===r.slot_id)}),
              ...(r.date_slot_id && {mentoring_date_slots:tables.mentoring_date_slots.find(s=>s.id===r.date_slot_id)}),
            }));
            resolve({data:structuredClone(single ? enriched[0] || null : enriched),error:null});
          } catch(e) { reject(e); }
        },
      };
      return q;
    },
  };
  // 실제 요청 핸들러에 로컬 저장소와 권한만 주입한다. 외부 서비스나 발송 경로는 제공하지 않는다.
  const source = await readFile(new URL('../../app/api/mentoring/route.js',import.meta.url),'utf8');
  const context = { ...policy, ...plan, ...server, ...defaults, selectInChunks,
    getDefaultScheduleConfig:async()=>defaults.normalizeDefaultScheduleConfig(config),
    getDefaultScheduleSettings:async()=>defaults.resolveScheduleForDate(config,'2027-01-04'),
    getSupabaseAdmin:()=>db, isAuthorized:()=>true, requireTabPermission:(r,k)=>r.deny===k?Response.json({error:'forbidden'},{status:403}):null,
    getKstDateString:()=> '2027-01-04',writeUserActionLog:async()=>{},crypto,Response,URL };
  vm.runInNewContext(source.replace(/import\s+[^;]+;/g,'').replace(/export /g,''),context);
  async function invoke(body, { date = '2027-01-04', scope = 'winter', deny, query = '' } = {}) {
    const request = { url:'http://localhost/api/mentoring' + (query || '?date=' + date),headers:{get:()=>scope},json:async()=>body,deny };
    const response = await (body ? context.POST : context.GET)(request);
    return { status:response.status, json:await response.json() };
  }
  async function api(...args) {
    const {status,json} = await invoke(...args);
    if(status!==200)throw new Error(status + ' ' + json.error);
    return json;
  }
  return {db,tables,writes,api,invoke,students,cohort,config};
}
