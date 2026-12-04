import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPtStatus, normalizePtStatusReport } from '../src/pt-status.mjs';

const accountRef = 'acct_0123456789abcdef';
const taskId = 'task_0123456789abcdef01234567';

test('an earlier bound passive unsigned read becomes history after same-account daily completion',()=>{
  const origin='https://pt.example',businessDate='2026-10-28',binding='a'.repeat(64);
  const input=()=>({generatedAt:'2026-10-28T02:00:00Z',businessDate,planTargets:[{origin,folderNames:['example-pt-folder']}],
    monitorCatalog:{sites:[{origin}]},
    tasks:[{taskId,origin,accountRef,observedStatus:'signed',submissionAttempted:false}],
    receipts:[{taskId,observedAt:'2026-10-28T00:13:02Z',evidence:{source:'page_text',authoritative:true,businessDate,
      confirmedAt:'2026-10-28T00:13:02Z',profileBinding:binding,statusSignal:'same_day_page_text'}}],
    fallbackReport:{source:'execution-supplement',businessDate,sites:[{origin,status:'not_signed',submissionAttempted:false,
      observedAt:'2026-10-28T00:12:12Z',evidence:{source:'page_text',authoritative:true,businessDate,
        confirmedAt:'2026-10-28T00:12:11Z',evidenceScope:'site_account_day',readSafety:'reviewed_passive',
        profileBinding:binding,statusSignal:'nexus_daily_header_unsigned'}}]}});
  const value=buildPtStatus(input()).sites[0];
  assert.equal(value.effective.status,'signed');assert.equal(value.discrepancy,false);assert.equal(value.evidenceState,'confirmed');
  assert.ok(value.observations.some(item=>item.status==='not_signed'),'original negative must remain in audit');
  for(const kind of ['profile','unbound','account','missing_account','scope','unsafe','newer','simultaneous','submitted']){
    const f=input(),negative=f.fallbackReport.sites[0];
    if(kind==='profile')negative.evidence.profileBinding='b'.repeat(64);
    if(kind==='unbound')delete negative.evidence.profileBinding;
    if(kind==='account')negative.accountRef='acct_fedcba9876543210';
    if(kind==='missing_account')delete f.tasks[0].accountRef;
    if(kind==='scope')delete negative.evidence.evidenceScope;
    if(kind==='unsafe')delete negative.evidence.readSafety;
    if(kind==='newer')negative.observedAt=negative.evidence.confirmedAt='2026-10-28T00:14:00Z';
    if(kind==='simultaneous')negative.observedAt=negative.evidence.confirmedAt=f.receipts[0].observedAt;
    if(kind==='submitted')negative.submissionAttempted=true;
    const sites=buildPtStatus(f).sites;
    assert.ok(sites.length>1||sites[0].discrepancy,kind);
  }
});

test('PT capability metadata reflects reviewed private readers and a configured pause without exposing private policy',()=>{
  const origin='https://private-reader.example',base={generatedAt:'2026-10-25T04:00:00Z',businessDate:'2026-10-25',fallbackOnlyEnabled:true,
    monitorCatalog:{sites:[{origin}]},readPolicies:{[origin]:{reviewed:true,mode:'safe_history_page',url:origin+'/index.php',selector:'.private-selector',dailyHeader:true}}};
  const value=buildPtStatus(base).sites[0];assert.deepEqual(value.capabilities,{read:true,guardedSubmit:true});assert.equal(value.fallbackEnabled,true);
  assert.doesNotMatch(JSON.stringify(value),/private-selector/);
  const paused=buildPtStatus({...base,disabledOrigins:[origin]}).sites[0];
  assert.equal(paused.disabledByConfig,true);assert.equal(paused.fallbackEnabled,false);assert.equal(paused.evidenceState,'disabled');
  assert.equal(paused.effective.evidence.verification,'task_disabled');
  assert.deepEqual(buildPtStatus({...base,readPolicies:{[origin]:{...base.readPolicies[origin],reviewed:false}}}).sites[0].capabilities,{read:false,guardedSubmit:false});
});

test('Harvest OpenCD www receipt matches the canonical bookmark and regular task',()=>{
  const result=buildPtStatus({generatedAt:'2026-10-02T02:00:00Z',businessDate:'2026-10-02',
    monitorCatalog:{sites:[{origin:'https://open.cd'}]},planTargets:[{origin:'https://open.cd'}],
    tasks:[{taskId,origin:'https://open.cd',observedStatus:'deferred'}],
    externalReport:{source:'harvest',businessDate:'2026-10-02',sites:[{origin:'https://www.open.cd',status:'signed',
      observedAt:'2026-10-02T01:59:00Z',evidence:{source:'harvest',authoritative:true,summary:'签到成功'}}]}});
  assert.equal(result.sites.length,1);assert.equal(result.sites[0].origin,'https://open.cd');
  assert.equal(result.sites[0].effective.status,'signed');assert.equal(result.sites[0].effective.authoritative,true);
});

test('historical uncertainty preserves today evidence and maintenance without certifying completion',()=>{
  const origin='https://pt.example',businessDate='2026-10-02';
  const base={generatedAt:'2026-10-02T02:00:00Z',businessDate,
    planTargets:[{origin,folderNames:['example-pt-folder']}],
    tasks:[{taskId,origin,accountRef,observedStatus:'needs_attention',failureCode:'submission_outcome_unknown'}],
    receipts:[{taskId,observedAt:'2026-10-02T01:50:00Z',evidence:{source:'none',authoritative:false,summary:'今日结果尚待核验'}}],
    recoveryReport:{businessDate,sites:[{origin,code:'prior_outcome_unknown',blockedSince:'2026-09-25',summary:'历史执行结果未确认'}]}};
  const unresolved=buildPtStatus(base).sites[0];
  assert.equal(unresolved.effective.evidence.summary,'今日结果尚待核验');
  assert.equal(unresolved.recovery.blockedSince,'2026-09-25');
  const maintenanceReport={source:'execution-supplement',businessDate,sites:[{origin,status:'unknown',siteCondition:'site_maintenance',
    observedAt:'2026-10-02T01:40:00Z',evidence:{source:'pt_page',authoritative:false,summary:'站点公告正在维护，等待恢复'}}]};
  const maintenance=buildPtStatus({...base,fallbackReport:maintenanceReport}).sites[0];
  assert.equal(maintenance.effective.siteCondition,'site_maintenance');
  assert.equal(maintenance.effective.evidence.summary,'站点公告正在维护，等待恢复');
  assert.equal(maintenance.effective.authoritative,false);
  assert.equal(maintenance.effective.status,'needs_attention');
  assert.equal(maintenance.recovery.code,'prior_outcome_unknown');
  const staleReport={...maintenanceReport,sites:maintenanceReport.sites.map(site=>({...site,observedAt:'2026-10-01T01:40:00Z'}))};
  assert.equal(buildPtStatus({...base,fallbackReport:staleReport}).sites[0].effective.siteCondition,undefined);
  const completed=buildPtStatus({...base,tasks:[{...base.tasks[0],observedStatus:'already_signed'}],
    receipts:[{taskId,observedAt:'2026-10-02T01:50:00Z',evidence:{source:'pt_page',authoritative:true,summary:'今日已签到'}}],
    fallbackReport:maintenanceReport}).sites[0];
  assert.equal(completed.effective.status,'already_signed');
  assert.equal(completed.effective.authoritative,true);
  assert.equal(completed.effective.evidence.summary,'今日已签到');
});

test('PT status merges legacy plan sites with Harvest-only observations', () => {
  const result = buildPtStatus({
    generatedAt: '2026-09-04T04:00:00.000Z',
    businessDate: '2026-09-04',
    planTargets: [
      { origin: 'https://kylin.example/checkin', title: '示例站点', folderNames: ['example-pt-folder'] }
    ],
    tasks: [{ taskId, origin: 'https://kylin.example', accountRef, observedStatus: 'signed' }],
    receipts: [{ taskId, observedAt: '2026-09-04T03:00:00.000Z', evidence: { source: 'page_text', authoritative: true, summary: '今日已签到', redacted: true } }],
    externalReport: {
      generatedAt: '2026-09-04T04:00:00.000Z', source: 'harvest', businessDate: '2026-09-04',
      sites: [{ origin: 'https://baozi.example/', displayName: '示例外部站点', status: 'not_signed', observedAt: '2026-09-04T03:30:00.000Z', evidence: { source: 'api', authoritative: true, summary: '今日未签到' } }]
    }
  });
  assert.equal(result.mode, 'status_observe_only');
  assert.equal(result.executionEnabled, false);
  assert.equal(result.counts.sites, 2);
  assert.equal(result.counts.inLegacyPlan, 1);
  assert.equal(result.counts.externalOnly, 1);
  assert.equal(result.counts.supplementCandidates, 1);
  const harvest = result.sites.find((site) => site.origin === 'https://baozi.example');
  assert.equal(harvest.effective.status, 'not_signed');
  assert.equal(harvest.supplementCandidate, true);
  assert.equal(harvest.supplementAction, 'manual_review_only');
  const legacy = result.sites.find((site) => site.origin === 'https://kylin.example');
  assert.equal(legacy.inLegacyPlan, true);
  assert.equal(legacy.effective.status, 'signed');
});

test('a newer weak signed report cannot replace earlier authoritative same-day completion',()=>{
  const origin='https://ourbits.club';
  const result=buildPtStatus({generatedAt:'2026-10-01T10:30:00Z',businessDate:'2026-10-01',
    planTargets:[{origin,title:'示例站点',folderNames:['example-pt-folder']}],
    tasks:[{taskId,origin,accountRef,observedStatus:'signed'}],
    receipts:[{taskId,observedAt:'2026-10-01T10:22:00Z',evidence:{source:'none',authoritative:false}}],
    monitorCatalog:{sites:[{origin,displayName:'示例站点'}]},
    fallbackReport:{source:'execution-supplement',businessDate:'2026-10-01',generatedAt:'2026-10-01T10:21:00Z',
      sites:[{origin,status:'already_signed',observedAt:'2026-10-01T10:21:00Z',evidence:{source:'pt_page',authoritative:true,businessDate:'2026-10-01'}}]}});
  assert.equal(result.sites[0].effective.status,'already_signed');
  assert.equal(result.sites[0].effective.authoritative,true);
  assert.equal(result.sites[0].displayName,'示例站点');
});

test('a supplement keeps the bookmark display name for monitoring-only sites',()=>{
  const origin='https://pt.example';
  const result=buildPtStatus({generatedAt:'2026-10-01T10:30:00Z',businessDate:'2026-10-01',
    monitorCatalog:{sites:[{origin,displayName:'PT Name'}]},
    fallbackReport:{source:'execution-supplement',businessDate:'2026-10-01',generatedAt:'2026-10-01T10:21:00Z',
      sites:[{origin,status:'already_signed',observedAt:'2026-10-01T10:21:00Z',evidence:{source:'pt_page',authoritative:true}}]}});
  assert.equal(result.sites[0].displayName,'PT Name');
});

test('a monitored PT site is joined to the full execution plan across a non-PT folder label',()=>{
  const result=buildPtStatus({
    generatedAt:'2026-09-04T04:00:00.000Z',businessDate:'2026-09-04',
    planTargets:[{origin:'https://open.cd',title:'OpenCD',folderNames:['example-other-folder']}],
    tasks:[{taskId:'open-task',origin:'https://open.cd/index.php',accountRef:null,observedStatus:'signed'}],
    receipts:[{taskId:'open-task',observedAt:'2026-09-04T03:00:00.000Z',evidence:{source:'page_text',authoritative:true,summary:'今日已签到'}}],
    monitorCatalog:{sites:[{origin:'https://open.cd',displayName:'OpenCD'}]},
    externalReport:{source:'harvest',businessDate:'2026-09-04',sites:[{origin:'https://open.cd',status:'unknown',observedAt:null}]}
  });
  assert.equal(result.counts.inLegacyPlan,1);
  assert.equal(result.sites[0].origin,'https://open.cd');
  assert.equal(result.sites[0].effective.status,'signed');
  assert.equal(result.sites[0].effective.source,'legacy-checkin');
});

test('conflicting sources are visible and stale observations are never supplement candidates', () => {
  const result = buildPtStatus({
    generatedAt: '2026-09-04T04:00:00.000Z', businessDate: '2026-09-04',
    planTargets: [{ origin: 'https://piggo.example', title: '猪猪', folderNames: ['example-pt-folder'] }],
    tasks: [{ taskId, origin: 'https://piggo.example', accountRef: null, observedStatus: 'signed' }],
    receipts: [{ taskId, observedAt: '2026-09-04T03:00:00.000Z', evidence: { source: 'page_text', authoritative: true, summary: '已签到', redacted: true } }],
    externalReport: {
      generatedAt: '2026-09-04T04:00:00.000Z', source: 'harvest', sites: [
        { origin: 'https://piggo.example', status: 'not_signed', observedAt: '2026-09-03T03:00:00.000Z', evidence: { source: 'api', authoritative: true, summary: '旧状态' } }
      ]
    }
  });
  const site = result.sites[0];
  assert.equal(site.discrepancy, false);
  assert.equal(site.supplementCandidate, false);
  assert.equal(site.effective.fresh, true);
  assert.equal(site.sourceStatuses.length, 2);
});

test('a later unverified unknown cannot hide same-day authoritative V1 completion', () => {
  const base = {
    generatedAt: '2026-09-20T03:00:00.000Z', businessDate: '2026-09-20',
    planTargets: [{ origin: 'https://pt.example', folderNames: ['example-pt-folder'] }],
    tasks: [{ taskId, origin: 'https://pt.example', accountRef: null, observedStatus: 'signed' }],
    receipts: [{ taskId, observedAt: '2026-09-20T00:00:00.000Z', evidence: { source: 'page_text', authoritative: true, summary: '今日已签到' } }],
    externalReport: { source: 'harvest', businessDate: '2026-09-20', sites: [
      { origin: 'https://pt.example', status: 'unknown', observedAt: '2026-09-20T01:00:00.000Z', evidence: { source: 'harvest', authoritative: false } }
    ] }
  };
  const site = buildPtStatus(base).sites[0];
  assert.equal(site.effective.status, 'signed');
  assert.equal(site.effective.source, 'legacy-checkin');
  assert.equal(site.sourceStatuses.length, 2);

  base.externalReport.sites[0].status = 'not_signed';
  base.externalReport.sites[0].evidence.authoritative = true;
  const conflict = buildPtStatus(base).sites[0];
  assert.equal(conflict.effective.status, 'not_signed');
  assert.equal(conflict.discrepancy, true);
});

test('a newer non-authoritative execution failure cannot hide an authoritative OpenCD read-only receipt',()=>{
  const result=buildPtStatus({generatedAt:'2026-09-29T03:00:00Z',businessDate:'2026-09-29',
    planTargets:[{origin:'https://open.cd',folderNames:['example-other-folder']}],
    tasks:[{taskId:'open',origin:'https://open.cd',accountRef:null,observedStatus:'failed'}],
    receipts:[{taskId:'open',observedAt:'2026-09-29T02:55:00Z',evidence:{source:'none',authoritative:false,summary:'提交结果不明'}}],
    monitorCatalog:{sites:[{origin:'https://open.cd'}]},
    fallbackReport:{source:'execution-supplement',businessDate:'2026-09-29',sites:[{origin:'https://open.cd',status:'already_signed',observedAt:'2026-09-29T02:00:00Z',evidence:{source:'pt_page',authoritative:true,summary:'顶部显示查看签到记录'}}]},
  });
  assert.equal(result.sites[0].effective.status,'already_signed');
  assert.equal(result.sites[0].effective.source,'execution-supplement');
  assert.equal(result.sites[0].discrepancy,false);
});

test('signed and already-signed authorities agree while original receipts remain distinct',()=>{
  const origin='https://open.cd',businessDate='2026-10-02',generatedAt='2026-10-02T04:00:00Z';
  const options={generatedAt,businessDate,monitorCatalog:{sites:[{origin}]},
    externalReport:{source:'harvest',businessDate,sites:[{origin,status:'signed',observedAt:'2026-10-02T02:00:00Z',
      evidence:{source:'api',authoritative:true,summary:'今日已签到'}}]},
    fallbackReport:{source:'execution-supplement',businessDate,sites:[{origin,status:'already_signed',observedAt:'2026-10-02T03:00:00Z',
      evidence:{source:'pt_page',authoritative:true,summary:'今日已签到'}}]}};
  const original=JSON.stringify(options),site=buildPtStatus(options).sites[0];
  assert.equal(site.discrepancy,false);assert.equal(site.effective.status,'already_signed');
  assert.deepEqual(new Set(site.sourceStatuses.map(item=>item.status)),new Set(['signed','already_signed']));
  assert.equal(JSON.stringify(options),original);
  options.externalReport.sites[0].status='not_signed';
  assert.equal(buildPtStatus(options).sites[0].discrepancy,true);
});

test('PT status rejects credential-bearing reports and normalizes safe aliases', () => {
  assert.throws(() => normalizePtStatusReport({ source: 'harvest', sites: [{ origin: 'https://example.com', status: 'signed', password: 'TEST' }] }), /sensitive field/);
  const report = normalizePtStatusReport({ generatedAt: '2026-09-04T04:00:00.000Z', source: 'harvest', sites: [{ origin: 'https://example.com', status: 'checked_in', observedAt: '2026-09-04T03:00:00.000Z', evidence: { source: 'api', authoritative: true, summary: 'ok' } }] });
  assert.equal(report.sites[0].status, 'signed');
  assert.equal(report.sites[0].evidence.redacted, true);
});

test('same-day site supplement is visible without adding a daily task',()=>{
  const generatedAt='2026-09-20T02:30:00Z',origin='https://pt.example';
  const pt=buildPtStatus({generatedAt,businessDate:'2026-09-20',monitorCatalog:{sites:[{origin}]},fallbackOnlyEnabled:true,
    externalReport:{source:'harvest',businessDate:'2026-09-20',sites:[{origin,status:'unknown',observedAt:null}]},
    fallbackReport:{source:'execution-supplement',businessDate:'2026-09-20',sites:[{origin,status:'signed',observedAt:'2026-09-20T02:20:00Z',evidence:{source:'page_text',authoritative:true,summary:'今日已签到'}}]}});
  assert.equal(pt.counts.sites,1);assert.equal(pt.counts.inLegacyPlan,0);
  assert.equal(pt.counts.fallbackOnly,1);assert.equal(pt.sites[0].fallbackEnabled,true);
  assert.equal(pt.sites[0].effective.status,'signed');
  assert.equal(pt.sites[0].effective.source,'execution-supplement');
  assert.throws(()=>buildPtStatus({generatedAt,businessDate:'2026-09-20',monitorCatalog:{sites:[{origin}]},
    fallbackReport:{source:'execution-supplement',businessDate:'2026-09-19',sites:[]}}),/wrong source or date/);
});

test('yesterday completion stays in source history but cannot count as today completed',()=>{
  const origin='https://pt.example',base={generatedAt:'2026-09-30T00:55:00+08:00',businessDate:'2026-09-30',
    planTargets:[{origin,folderNames:['example-pt-folder']}],
    tasks:[{taskId,origin,accountRef:null,observedStatus:'signed'}],
    receipts:[{taskId,observedAt:'2026-09-29T10:00:00+08:00',evidence:{source:'page_text',authoritative:true,summary:'昨日已签到'}}],
    monitorCatalog:{sites:[{origin}]}};
  const before=buildPtStatus(base);
  assert.equal(before.counts.status.signed,0);
  assert.equal(before.counts.status.unknown,1);
  assert.equal(before.sites[0].sourceStatuses[0].status,'signed');
  assert.equal(before.sites[0].sourceStatuses[0].fresh,false);
  const after=buildPtStatus({...base,externalReport:{source:'harvest',businessDate:'2026-09-30',sites:[
    {origin,status:'signed',observedAt:'2026-09-30T09:50:00+08:00',evidence:{source:'harvest',authoritative:true}}
  ]},generatedAt:'2026-09-30T10:00:00+08:00'});
  assert.equal(after.counts.status.signed,1);
  assert.equal(after.sites[0].effective.source,'harvest');
});

test('Harvest unknown separates registered reads, monitor observations, pending submissions and external faults',()=>{
  const businessDate='2026-10-09',generatedAt='2026-10-09T04:00:00Z';
  const origin='https://registered.example',pending='https://pending.example',monitor='https://monitor.example',maintenance='https://maintenance.example';
  const result=buildPtStatus({businessDate,generatedAt,monitorCatalog:{sites:[origin,pending,monitor,maintenance].map(origin=>({origin}))},
    planTargets:[origin,pending,maintenance].map(origin=>({origin,folderNames:['example-pt-folder']})),
    tasks:[{taskId:'registered',origin,accountRef,observedStatus:'deferred'},
      {taskId:'pending',origin:pending,accountRef,observedStatus:'needs_attention',failureCode:'submission_outcome_unknown',submissionAttempted:true}],
    receipts:[{taskId:'pending',observedAt:'2026-10-09T01:00:00Z',evidence:{source:'none',authoritative:false}}],
    externalReport:{source:'harvest',businessDate,taskCompletion:null,sites:[origin,pending,monitor].map(origin=>({origin,status:'unknown',observedAt:'2026-10-09T03:00:00Z'}))},
    fallbackReport:{source:'execution-supplement',businessDate,sites:[{origin:maintenance,status:'unknown',observedAt:'2026-10-09T03:00:00Z',siteCondition:'site_maintenance',evidence:{source:'pt_page',authoritative:false}}]}});
  assert.equal(result.sites.find(site=>site.origin===origin).evidenceState,'guarded_read_needed');
  assert.equal(result.sites.find(site=>site.origin===monitor).evidenceState,'monitor_only_unconfirmed');
  assert.equal(result.sites.find(site=>site.origin===pending).evidenceState,'verification_pending');
  assert.equal(result.sites.find(site=>site.origin===maintenance).evidenceState,'external_blocked');
  assert.equal(result.counts.guardedReadNeeded,1);assert.equal(result.counts.monitorOnlyUnconfirmed,1);
  assert.equal(result.counts.verificationPending,1);assert.equal(result.counts.externalBlocked,1);
  assert.equal(result.sites.find(site=>site.origin===pending).observations.find(item=>item.source==='legacy-checkin').submissionAttempted,true);
});

test('authorized exact-catalog fallback-only sites retain guarded-read capability without a daily task',()=>{
  const args={businessDate:'2026-10-09',generatedAt:'2026-10-09T04:00:00Z',monitorCatalog:{sites:[{origin:'https://monitor.example',entryUrl:'https://monitor.example/index.php'}]}};
  assert.equal(buildPtStatus(args).sites[0].evidenceState,'monitor_only_unconfirmed');
  const enabled=buildPtStatus({...args,fallbackOnlyEnabled:true});
  assert.equal(enabled.sites[0].evidenceState,'guarded_read_needed');assert.equal(enabled.sites[0].fallbackEnabled,true);
  assert.equal(enabled.counts.inLegacyPlan,0);assert.equal(enabled.counts.fallbackOnly,1);
});

test('same-kind authorities use execution priority while signed/unsigned conflicts remain visible and cannot supplement',()=>{
  const origin='https://pt.example',businessDate='2026-10-09',generatedAt='2026-10-09T04:00:00Z';
  const args={businessDate,generatedAt,monitorCatalog:{sites:[{origin}]},planTargets:[{origin,folderNames:['example-pt-folder']}],
    tasks:[{taskId,origin,accountRef,observedStatus:'signed'}],receipts:[{taskId,observedAt:'2026-10-09T02:00:00Z',evidence:{source:'page_text',authoritative:true}}],
    externalReport:{source:'harvest',businessDate,sites:[{origin,status:'signed',observedAt:'2026-10-09T03:00:00Z',evidence:{source:'harvest',authoritative:true}}]}};
  assert.equal(buildPtStatus(args).sites[0].effective.source,'legacy-checkin');
  const stronger=buildPtStatus({...args,fallbackReport:{source:'execution-supplement',businessDate,sites:[{origin,status:'already_signed',observedAt:'2026-10-09T01:00:00Z',evidence:{source:'pt_page',authoritative:true}}]}}).sites[0];
  assert.equal(stronger.effective.source,'execution-supplement');assert.equal(stronger.discrepancy,false);
  args.externalReport.sites[0].status='not_signed';
  const conflict=buildPtStatus(args).sites[0];assert.equal(conflict.effective.status,'not_signed');
  assert.equal(conflict.discrepancy,true);assert.equal(conflict.supplementCandidate,false);assert.notEqual(conflict.evidenceState,'confirmed');
});

test('only a current same-account profile-bound passive completion marks an unknown submission reconciled',()=>{
  const origin='https://pt.example',businessDate='2026-10-09',generatedAt='2026-10-09T04:00:00Z',profileBinding='a'.repeat(64);
  const args={businessDate,generatedAt,planTargets:[{origin,folderNames:['example-pt-folder']}],
    tasks:[{taskId,origin,accountRef,observedStatus:'needs_attention',failureCode:'submission_outcome_unknown',submissionAttempted:true}],
    receipts:[{taskId,observedAt:'2026-10-09T01:00:00Z',evidence:{source:'none',authoritative:false,profileBinding}}],
    fallbackReport:{source:'execution-supplement',businessDate,sites:[{origin,accountRef,status:'already_signed',observedAt:'2026-10-09T03:00:00Z',submissionAttempted:false,readSafety:'reviewed_passive',
      evidence:{source:'pt_page',authoritative:true,profileBinding,businessDate,evidenceScope:'site_account_day',confirmedAt:'2026-10-09T03:00:00Z'}}]}};
  const confirmed=buildPtStatus(args).sites[0];assert.equal(confirmed.evidenceState,'confirmed');assert.equal(confirmed.reconciledFromUnknown,true);
  assert.equal(confirmed.observations.find(item=>item.source==='legacy-checkin').failureCode,'submission_outcome_unknown');
  for(const change of [{readSafety:'unknown'},{submissionAttempted:true},{evidence:{...args.fallbackReport.sites[0].evidence,profileBinding:'b'.repeat(64)}},
    {evidence:{...args.fallbackReport.sites[0].evidence,evidenceScope:undefined}}]){
    const site=buildPtStatus({...args,fallbackReport:{...args.fallbackReport,sites:[{...args.fallbackReport.sites[0],...change}]}}).sites[0];
    assert.equal(site.reconciledFromUnknown,undefined);
  }
  const otherAccount=buildPtStatus({...args,fallbackReport:{...args.fallbackReport,sites:[{...args.fallbackReport.sites[0],accountRef:'acct_aaaaaaaaaaaaaaaa'}]}});
  assert.equal(otherAccount.sites.some(site=>site.reconciledFromUnknown),false);
  const nextDay=buildPtStatus({...args,businessDate:'2026-10-10',generatedAt:'2026-10-10T04:00:00Z',fallbackReport:null});
  assert.equal(nextDay.sites[0].reconciledFromUnknown,undefined);assert.equal(nextDay.sites[0].evidenceState,'guarded_read_needed');
});

test('external classification requires a specific site condition rather than generic local network errors',()=>{
  const origin='https://pt.example',businessDate='2026-10-09',generatedAt='2026-10-09T04:00:00Z';
  for(const [failureCode,expected] of [['network_error','guarded_read_needed'],['tls_certificate_invalid','external_blocked'],['site_server_error','external_blocked']]){
    const site=buildPtStatus({businessDate,generatedAt,planTargets:[{origin,folderNames:['example-pt-folder']}],tasks:[{taskId,origin,observedStatus:'deferred',failureCode,retryCause:'upstream_unavailable'}]}).sites[0];
    assert.equal(site.evidenceState,expected);
  }
});

test('explicit wrong-day evidence never becomes authoritative even with a today observation timestamp',()=>{
  const report=buildPtStatus({businessDate:'2026-10-09',generatedAt:'2026-10-09T04:00:00Z',monitorCatalog:{sites:[{origin:'https://pt.example'}]},
    externalReport:{source:'harvest',sites:[{origin:'https://pt.example',status:'signed',observedAt:'2026-10-09T03:00:00Z',evidence:{source:'harvest',authoritative:true,businessDate:'2026-10-08'}}]}});
  assert.equal(report.sites[0].effective.authoritative,false);assert.notEqual(report.sites[0].evidenceState,'confirmed');
  const oldReport=buildPtStatus({businessDate:'2026-10-09',generatedAt:'2026-10-09T04:00:00Z',monitorCatalog:{sites:[{origin:'https://pt.example'}]},
    externalReport:{source:'harvest',businessDate:'2026-10-08',sites:[{origin:'https://pt.example',status:'signed',observedAt:'2026-10-09T03:00:00Z',evidence:{source:'harvest',authoritative:true}}]}});
  assert.equal(oldReport.sites[0].effective.authoritative,false);assert.notEqual(oldReport.sites[0].evidenceState,'confirmed');
});

test('confirmed unsigned, unavailable and configuration-disabled evidence stay distinct from monitor-only uncertainty',()=>{
  const origin='https://pt.example',businessDate='2026-10-09',generatedAt='2026-10-09T04:00:00Z';
  for(const [status,verification,expected] of [['not_signed',undefined,'not_signed_confirmed'],['not_available',undefined,'unavailable'],['not_available','task_disabled','disabled']]){
    const result=buildPtStatus({businessDate,generatedAt,planTargets:[{origin,folderNames:['example-pt-folder']}],tasks:[{taskId,origin,observedStatus:status}],
      receipts:[{taskId,observedAt:'2026-10-09T03:00:00Z',evidence:{source:'pt_page',authoritative:true,businessDate,verification}}]});
    assert.equal(result.sites[0].evidenceState,expected);
    if(status==='not_signed')assert.equal(result.counts.notSignedConfirmed,1);
  }
});

test('successful formal submissions are confirmed rather than mistaken for unknown submissions',()=>{
  const origin='https://pt.example',businessDate='2026-10-09',generatedAt='2026-10-09T04:00:00Z',profileBinding='a'.repeat(64);
  const evidence={source:'pt_page',authoritative:true,businessDate,confirmedAt:'2026-10-09T03:00:00Z',profileBinding};
  const args={businessDate,generatedAt,planTargets:[{origin,folderNames:['example-pt-folder']}],
    tasks:[{taskId,origin,accountRef,profileBinding,observedStatus:'signed',submissionAttempted:true}],
    receipts:[{taskId,observedAt:'2026-10-09T03:00:00Z',evidence}]};
  const formal=buildPtStatus(args).sites[0];assert.equal(formal.evidenceState,'confirmed');assert.equal(formal.reconciledFromUnknown,undefined);
  const supplement=buildPtStatus({...args,tasks:[],receipts:[],fallbackReport:{source:'execution-supplement',businessDate,
    sites:[{origin,accountRef,status:'signed',submissionAttempted:true,observedAt:'2026-10-09T03:00:00Z',evidence}]}}).sites.find(site=>site.accountRef===accountRef);
  assert.equal(supplement.evidenceState,'confirmed');assert.equal(supplement.reconciledFromUnknown,undefined);
});

test('a precise same-profile formal outcome confirms completion without relabeling historical unknown audit as a passive reconciliation',()=>{
  const origin='https://pt.example',businessDate='2026-10-09',generatedAt='2026-10-09T04:00:00Z',profileBinding='a'.repeat(64);
  const args={businessDate,generatedAt,planTargets:[{origin,folderNames:['example-pt-folder']}],
    tasks:[{taskId,origin,accountRef,profileBinding,observedStatus:'needs_attention',submissionAttempted:true,failureCode:'submission_outcome_unknown'}],
    receipts:[{taskId,observedAt:'2026-10-09T01:00:00Z',evidence:{source:'none',authoritative:false}}],
    fallbackReport:{source:'execution-supplement',businessDate,sites:[{origin,accountRef,status:'signed',submissionAttempted:true,observedAt:'2026-10-09T03:00:00Z',
      evidence:{source:'pt_page',authoritative:true,businessDate,confirmedAt:'2026-10-09T03:00:00Z',profileBinding,evidenceScope:'site_account_day'}}]}};
  const site=buildPtStatus(args).sites[0];assert.equal(site.evidenceState,'confirmed');assert.equal(site.reconciledFromUnknown,undefined);
  assert.equal(site.observations.find(item=>item.source==='legacy-checkin').failureCode,'submission_outcome_unknown');
  const mismatched=buildPtStatus({...args,fallbackReport:{...args.fallbackReport,sites:[{...args.fallbackReport.sites[0],evidence:{...args.fallbackReport.sites[0].evidence,profileBinding:'b'.repeat(64)}}]}}).sites[0];
  assert.equal(mismatched.evidenceState,'verification_pending');assert.equal(mismatched.reconciledFromUnknown,undefined);
  const noCurrentBinding=buildPtStatus({...args,tasks:args.tasks.map(task=>({...task,profileBinding:undefined})),
    receipts:[{taskId,observedAt:'2026-10-09T01:00:00Z',evidence:{source:'none',authoritative:false,profileBinding}}],
    fallbackReport:{...args.fallbackReport,sites:[{...args.fallbackReport.sites[0],evidence:{...args.fallbackReport.sites[0].evidence,profileBinding:'b'.repeat(64)}}]}}).sites[0];
  assert.equal(noCurrentBinding.evidenceState,'verification_pending');
});

test('a same-profile legacy-checkin reviewed passive receipt confirms completion after an earlier supplement unknown',()=>{
  const origin='https://pt.example',businessDate='2026-10-09',generatedAt='2026-10-09T04:00:00Z',profileBinding='a'.repeat(64);
  const base={businessDate,generatedAt,planTargets:[{origin,folderNames:['example-pt-folder']}],
    tasks:[{taskId,origin,accountRef,profileBinding,observedStatus:'already_signed',submissionAttempted:false}],
    receipts:[{taskId,observedAt:'2026-10-09T03:00:00Z',evidence:{source:'api',authoritative:true,businessDate,confirmedAt:'2026-10-09T03:00:00Z',profileBinding,evidenceScope:'site_account_day',readSafety:'reviewed_passive'}}],
    fallbackReport:{source:'execution-supplement',businessDate,sites:[{origin,accountRef,status:'needs_attention',submissionAttempted:true,failureCode:'submission_outcome_unknown',observedAt:'2026-10-09T01:00:00Z',
      evidence:{source:'none',authoritative:false,businessDate,profileBinding,evidenceScope:'site_account_day'}}]}};
  const confirmed=buildPtStatus(base).sites[0];
  assert.equal(confirmed.evidenceState,'confirmed');
  assert.equal(confirmed.reconciledFromUnknown,true);
  const unreviewed=buildPtStatus({...base,receipts:[{...base.receipts[0],evidence:{...base.receipts[0].evidence,readSafety:undefined}}]}).sites[0];
  assert.equal(unreviewed.evidenceState,'verification_pending');
});
