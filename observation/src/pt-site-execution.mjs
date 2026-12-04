import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {loadRuntimeConfig} from './runtime-config.mjs';
import {acquireExecutionLock,releaseExecutionLock} from './execution-lock.mjs';
import {ptFailureMessages,ptRetryCauses,ptResultStatuses,u2DiagnosticCodes} from './checkin-contract.generated.mjs';
import {projectPtNativeDiagnostic} from './pt-native-diagnostic.generated.mjs';
import {beginPtWorker,cleanupPtWorker,ptWorkerScope,reconcilePtWorker,ptCleanupPendingError} from './pt-worker-lifecycle.mjs';

const statuses=new Set(ptResultStatuses);
const diagnosticCodes=new Set(Object.keys(ptFailureMessages));
const u2Codes=new Set(u2DiagnosticCodes);
const u2NumericKeys=['referenceCount','bestTotal','alternativeTotal','matchGap','distanceRatio','circleRatio',
  'requests','failedRequests','timedOutRequests','questionCount'];
const u2BoolKeys=['timedOut','referenceDeadlineReached','stepTimedOut'];

function projectU2DiagnosticsRow(row){
  if(!row||typeof row!=='object'||Array.isArray(row))return {};
  const result={};
  for(const key of u2NumericKeys)if(typeof row[key]==='number'&&Number.isFinite(row[key])&&row[key]>=0)result[key]=row[key];
  for(const key of u2BoolKeys)if(typeof row[key]==='boolean')result[key]=row[key];
  for(const key of ['subreason','stopCode'])if(u2Codes.has(row[key]))result[key]=row[key];
  if(Array.isArray(row.optionReferenceCounts)&&row.optionReferenceCounts.length<=100
    &&row.optionReferenceCounts.every(count=>Number.isSafeInteger(count)&&count>=0)){
    result.optionReferenceCounts=row.optionReferenceCounts.slice();
  }
  return result;
}

export function projectU2Diagnostics(value){
  if(!value||typeof value!=='object'||Array.isArray(value))return undefined;
  const base=projectU2DiagnosticsRow(value);
  const questions=Array.isArray(value.questions)
    ?value.questions.slice(0,5).map(projectU2DiagnosticsRow).filter(item=>Object.keys(item).length>0)
    :[];
  const subreasons=Array.isArray(value.subreasons)
    ?value.subreasons.slice(0,5).filter(code=>u2Codes.has(code))
    :[];
  const projected={...base,
    ...(questions.length>0?{questions}:{}),
    ...(subreasons.length>0?{subreasons}:{})};
  return Object.keys(projected).length>0?projected:undefined;
}
export function projectPtDiagnostic(value={}){
  return {...(diagnosticCodes.has(value.failureCode)?{failureCode:value.failureCode}:{}),
    ...(diagnosticCodes.has(value.underlyingFailureCode)?{underlyingFailureCode:value.underlyingFailureCode}:{}),
    ...(ptRetryCauses.includes(value.retryCause)?{retryCause:value.retryCause}:{}),
    ...(projectPtNativeDiagnostic(value.nativeFlow)?{nativeFlow:projectPtNativeDiagnostic(value.nativeFlow)}:{}),
    ...(value.siteCondition==='site_maintenance'?{siteCondition:'site_maintenance'}:{})};
}
const sources=new Set(['api','page_text','usage_log','pt_page','none']);
const modes=new Set(['legacy_checkin','formal_visit_checkin','safe_status_endpoint','safe_history_page','unknown']);
const safety=new Set(['reviewed_passive','attendance_page_risk','unknown']);
const dayAt=value=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai'}).format(new Date(value));

export function projectPtSiteResult(value,origin){
  // The mature engine can stop before submission at the Harvest gate or on an
  // explicit non-writing preflight guard (e.g. main-Chrome proxy conflict).
  // Keep that explicit no-write receipt instead of throwing it into uncertainty.
  const deferredNoWrite=value?.status==='deferred'&&
    (value.retryCause==='harvest_waiting'||
      value.retryCause==='native_readback_unavailable'&&value.failureCode==='native_readback_unavailable')&&
    value.submissionAttempted===false&&value.submissionOutcomeUnknown!==true;
  if(value?.origin!==origin||!statuses.has(value.status)&&!deferredNoWrite||!Number.isFinite(Date.parse(value.observedAt)))throw Error('invalid PT site result');
  const evidence=value.evidence??{};
  const observed=Date.parse(value.observedAt),confirmed=Date.parse(evidence.confirmedAt??'');
  const dated=(!evidence.confirmedAt||(Number.isFinite(confirmed)&&confirmed<=observed+60_000&&
    dayAt(confirmed)===dayAt(observed)))&&(!evidence.businessDate||evidence.businessDate===dayAt(observed));
  const authoritative=!deferredNoWrite&&evidence.authoritative===true&&dated&&sources.has(evidence.source)&&evidence.source!=='none'&&value.submissionOutcomeUnknown!==true;
  const status=deferredNoWrite?'unknown':value.submissionOutcomeUnknown===true?'needs_attention':
    ['signed','already_signed','not_signed','not_available'].includes(value.status)&&!authoritative?'unknown':value.status;
  const u2Diagnostics=origin==='https://u2.dmhy.org'?projectU2Diagnostics(value.u2Diagnostics):undefined;
  return {origin,status,observedAt:new Date(value.observedAt).toISOString(),
    ...projectPtDiagnostic(value),
    ...(u2Diagnostics?{u2Diagnostics}:{}),
    ...(deferredNoWrite?{retryCause:value.retryCause,
      ...(Number.isFinite(Date.parse(value.nextEligibleAt))?{nextEligibleAt:new Date(value.nextEligibleAt).toISOString()}:{})}:{}),
    ...(modes.has(value.operationMode)?{operationMode:value.operationMode}:{}),
    ...(safety.has(value.readSafety)?{readSafety:value.readSafety}:{}),
    ...(/^[a-f0-9]{64}$/.test(value.profileBinding??'')?{profileBinding:value.profileBinding}:{}),
    ...(/^[A-Za-z0-9._-]{1,80}$/.test(value.accountKey??'')?{accountKey:value.accountKey}:{}),
    ...(value.businessDate===dayAt(observed)?{businessDate:value.businessDate}:{}),
    ...(Number.isFinite(Date.parse(value.startedAt))?{startedAt:new Date(value.startedAt).toISOString()}:{}),
    evidence:{source:sources.has(evidence.source)?evidence.source:'none',authoritative,
      ...(Number.isFinite(confirmed)?{confirmedAt:new Date(confirmed).toISOString()}:{}),
      ...(evidence.businessDate===dayAt(observed)?{businessDate:evidence.businessDate}:{}),
      ...(/^[a-z0-9_]{1,80}$/.test(evidence.statusSignal??'')?{statusSignal:evidence.statusSignal}:{}),
      ...(evidence.evidenceScope==='site_account_day'?{evidenceScope:evidence.evidenceScope}:{}),
      ...((['/index.php','/','/userdetails.php','/log.php'].includes(evidence.pagePath)||origin==='https://piggo.me'&&
        evidence.source==='api'&&evidence.pagePath==='/calendar')?{pagePath:evidence.pagePath}:{}),
      summary:typeof evidence.summary==='string'?evidence.summary.slice(0,160):''},
    ...(value.submissionOutcomeUnknown===true?{submissionOutcomeUnknown:true}:{}),
    ...(value.submissionAttempted===true?{submissionAttempted:true}:{}),
    ...(value.submissionAttempted===false?{submissionAttempted:false}:{})};
}

export async function spawnPtSiteChild({legacyRoot,origin,catalogFile,catalogHash,root,lease,readOnly=false,verifyBeforeSubmit=false,loginRecoveryOnly=false,fallbackAttemptId,spawnChild=spawn,timeoutMs=600_000,
  resolveScope=ptWorkerScope,cleanup=cleanupPtWorker,cleanupWaitMs=5000,cleanupTimeoutMs=25_000,signal,overdueTakeover=false}){
  const cancelled=()=>Object.assign(Error('PT batch cancellation requested'),{code:'PT_BATCH_CANCELLED'});
  if(signal?.aborted)throw cancelled();
  const script=path.join(legacyRoot,'scripts/Run-PtSupplement.mjs');
  if(!fs.existsSync(script))throw Error('PT site execution helper is missing');
  const ownerId=crypto.randomUUID(),scope=await resolveScope({legacyRoot,origin,readOnly});
  if(!/^[a-f0-9]{64}$/.test(scope.profileBinding??'')){
    const error=Error('PT worker Profile scope unavailable');error.code='PT_PREFLIGHT';error.preflightReason='scope_unavailable';throw error;
  }
  const command=[script,origin,catalogFile,catalogHash,readOnly?'--read-only':loginRecoveryOnly?'--recover-login-only':verifyBeforeSubmit?'--verify-before-submit':'--execute',
    '--worker-owner='+ownerId];
  if(fallbackAttemptId!==undefined&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(fallbackAttemptId))throw Error('invalid PT fallback attempt');
  const childEnv={...process.env,CHECKIN_V2_ENGINE_ROOT:root,CHECKIN_V2_ENGINE_LEASE:lease.owner.nonce,
    CHECKIN_PT_CHILD_OWNER:ownerId,CHECKIN_PT_EXPECTED_PROFILE_BINDING:scope.profileBinding,
    ...(verifyBeforeSubmit?{CHECKIN_PT_FALLBACK_RECHECK:'1'}:{})};
  delete childEnv.CHECKIN_PT_FALLBACK_ATTEMPT_ID;
  delete childEnv.CHECKIN_HARVEST_OVERDUE_TAKEOVER;
  if(overdueTakeover&&!readOnly)childEnv.CHECKIN_HARVEST_OVERDUE_TAKEOVER='1';
  if(!readOnly&&fallbackAttemptId!==undefined)childEnv.CHECKIN_PT_FALLBACK_ATTEMPT_ID=fallbackAttemptId;
  if(signal?.aborted)throw cancelled();
  const lifecycle=beginPtWorker(root,{ownerId,origin,legacyRoot,...scope,startedAt:new Date().toISOString(),state:'running'});
  const output=await new Promise((resolve,reject)=>{
    let child,stdout='',stderr='',settled=false,terminating=false,closed=false,timer;
    const onAbort=()=>void terminate(cancelled());
    const finish=async(error,value,cleared=true)=>{if(settled)return;settled=true;clearTimeout(timer);signal?.removeEventListener('abort',onAbort);
      if(cleared)try{await lifecycle.finish();}catch{error=ptCleanupPendingError();}error?reject(error):resolve(value);};
    try{child=spawnChild(process.execPath,command,{cwd:legacyRoot,windowsHide:true,shell:false,
      stdio:['ignore','pipe','pipe'],env:childEnv});}
    catch(error){finish(error);return;}
    const terminate=async error=>{
      if(terminating||settled)return;terminating=true;clearTimeout(timer);
      let complete=false;
      try{complete=await lifecycle.cleanup(cleanup,cleanupTimeoutMs);}catch{}
      if(complete&&!closed){
        try{child.kill();}catch{}
        let waitTimer;await Promise.race([new Promise(resolve=>child.once('close',resolve)),new Promise(resolve=>{waitTimer=setTimeout(resolve,cleanupWaitMs);})]);
        clearTimeout(waitTimer);
      }
      if(!complete||!closed){finish(ptCleanupPendingError(),undefined,false);return;}
      finish(error);
    };
    timer=setTimeout(()=>void terminate(Error('PT site execution timed out')),timeoutMs);
    const append=(current,chunk)=>{
      if(current.length+chunk.length>64_000){void terminate(Error('PT site output exceeded limit'));return current;}
      return current+chunk;
    };
    child.stdout.on('data',chunk=>{stdout=append(stdout,chunk.toString('utf8'));});
    child.stderr.on('data',chunk=>{stderr=append(stderr,chunk.toString('utf8'));});
    child.once('error',error=>{if(!child.pid)finish(error);else void terminate(error);});
    child.once('close',(code,signal)=>{closed=true;if(terminating||settled)return;
      if(code===3){finish(Error('V2 runner is already active'));return;}if(code===4){
      const e=Error('PT preflight prevented browser submission');e.code='PT_PREFLIGHT';
      try{const diagnostic=JSON.parse(stderr.trim().split(/\r?\n/).at(-1));
        if(diagnostic.error==='PT_PREFLIGHT'&&['catalog_stale','catalog_hash_changed','registration_invalid','execution_plan_missing',
          'execution_plan_changed','bookmark_source_changed','site_scope_changed','scope_unavailable'].includes(diagnostic.reason))
          e.preflightReason=diagnostic.reason;
      }catch{/* Never propagate a child's raw stderr or private page text. */}
      finish(e);return;
    }if(signal||code!==0){void terminate(Error('PT site execution failed'));return;}void finish(null,stdout);});
    try{lifecycle.started(child.pid);}catch(error){void terminate(error);}
    signal?.addEventListener('abort',onAbort,{once:true});
    if(signal?.aborted)onAbort();
  });
  const line=output.trim().split(/\r?\n/).at(-1);
  return projectPtSiteResult(JSON.parse(line),origin);
}

export async function runPtSite({root=path.resolve('.'),origin,catalogFile,catalogHash,
  readOnly=false,verifyBeforeSubmit=false,loginRecoveryOnly=false,fallbackAttemptId,signal,overdueTakeover=false,acquire=acquireExecutionLock,release=releaseExecutionLock,execute=spawnPtSiteChild}={}){
  if(loginRecoveryOnly&&(readOnly||origin!=='https://www.uhddolby.com'))throw Error('Invalid login-only recovery target');
  if(fallbackAttemptId!==undefined&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(fallbackAttemptId)){
    const error=Error('PT fallback attempt is invalid');error.code='PT_PREFLIGHT';throw error;
  }
  const absoluteCatalog=path.resolve(root,catalogFile??'');
  const actualHash=fs.existsSync(absoluteCatalog)?crypto.createHash('sha256').update(fs.readFileSync(absoluteCatalog)).digest('hex'):null;
  if(!/^[a-f0-9]{64}$/i.test(catalogHash??'')||actualHash!==catalogHash.toLowerCase()){
    const error=Error('PT catalog missing or changed before execution');error.code='PT_PREFLIGHT';throw error;
  }
  const runtime=loadRuntimeConfig(root);
  if(!readOnly&&!runtime.ptFallbackOnlyEnabled){const error=Error('PT fallback is not enabled in private runtime configuration');error.code='PT_PREFLIGHT';throw error;}
  if(runtime.executionEngine!=='v1'||!runtime.legacyRoot)throw Error('PT site fallback requires the execution layer');
  const integration=JSON.parse(fs.readFileSync(path.join(runtime.legacyRoot,'data/v2-integration.json'),'utf8'));
  if(integration.executionEngine!=='v1'||path.resolve(integration.v2ProjectRoot).toLowerCase()!==path.resolve(root).toLowerCase())throw Error('PT site gateway binding mismatch');
  const lease=acquire(root);
  try {
    await reconcilePtWorker(root,{legacyRoot:runtime.legacyRoot});
    const value=await execute({legacyRoot:runtime.legacyRoot,origin,catalogFile:absoluteCatalog,catalogHash,root,lease,readOnly,verifyBeforeSubmit:verifyBeforeSubmit||loginRecoveryOnly,overdueTakeover,
      ...(loginRecoveryOnly?{loginRecoveryOnly:true}:{}),
      ...(fallbackAttemptId!==undefined?{fallbackAttemptId}:{}),...(signal?{signal}:{})});
    return projectPtSiteResult(value,origin);
  } finally {release(lease);}
}
