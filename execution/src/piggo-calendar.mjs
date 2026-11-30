import {bounded,TIMED_OUT} from './bounded-wait.mjs';
import {ptFailureMessages} from './checkin-contract.generated.mjs';
// Reviewed PigGo SPA contract. No storage, cookie or token access belongs here.
export const piggoOrigin='https://piggo.me';
export const piggoAssetOrigin='https://origin.piggo.me';
export const piggoCalendarUrl=piggoOrigin+'/calendar';
export const piggoLockedUrl=piggoOrigin+'/locked';
export const piggoAttendanceUrl=piggoOrigin+'/v1/web/calendar/attendance';
export const piggoDay=value=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai'}).format(new Date(value));
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

export function piggoApiData(value){
  if(!object(value))return null;
  // The shipped HTTP interceptor unwraps only this complete envelope.
  if('code' in value||'data' in value||'msg' in value)
    return value.code===0&&'msg' in value&&object(value.data)?value.data:null;
  return value;
}

export function piggoCalendarStatus(value,today){
  const data=piggoApiData(value),detail=data?.detail,attendance=detail?.attendance;
  if(!Array.isArray(data?.cells)||!object(detail)||detail.is_today!==true||data.selected!==today||
    detail.ymd!==today||!object(attendance))return null;
  return attendance.status==='checked'?'already_signed':attendance.status==='today'?'not_signed':null;
}

export function piggoCalendarEvidence(evidence,status){
  return evidence?.source==='api'&&evidence.authoritative===true&&evidence.pagePath==='/calendar'&&
    evidence.evidenceScope==='site_account_day'&&evidence.statusSignal===
      (status==='not_signed'?'piggo_calendar_unsigned':'piggo_calendar_signed')&&
    ['not_signed','signed','already_signed'].includes(status);
}

// Used at both receipt boundaries; the historical Nexus predicates stay separate.
export function acceptedPiggoCalendarReceipt(value,{accountKey,profileBinding},now){
  const evidence=value?.evidence,inspection=value?.inspection,today=piggoDay(now);
  const at=Date.parse(evidence?.confirmedAt??''),observed=Date.parse(value?.observedAt??'');
  if(value?.origin!==piggoOrigin||value.url!==piggoCalendarUrl||value.accountKey!==accountKey||
    value.profileBinding!==profileBinding||value.submissionAttempted!==false||
    ['clicked','checkinClicked','checkinClickAttempted'].some(key=>value[key]===true)||
    value.operationMode!=='safe_history_page'||value.readSafety!=='reviewed_passive'||
    value.businessDate!==today||evidence?.businessDate!==today||!piggoCalendarEvidence(evidence,value.status)||
    !Number.isFinite(at)||!Number.isFinite(observed)||at>now.getTime()||observed>now.getTime()||
    piggoDay(at)!==today||piggoDay(observed)!==today||Math.abs(at-observed)>60_000||now.getTime()-at>300_000||
    inspection?.currentUrl!==piggoCalendarUrl||inspection.sameOrigin!==true||inspection.authenticated!==true||
    inspection.accountMatched!==true||inspection.piggoCalendarVerified!==true||
    inspection.pageContentAvailable!==true||inspection.siteBodyLoaded!==true||
    inspection.waf!==false||inspection.loginRoute!==false||inspection.securityVerification!==false||
    inspection.success!==(value.status!=='not_signed')||
    inspection.signedControlCount!==(value.status==='not_signed'?0:1)||
    inspection.unsignedControlCount!==(value.status==='not_signed'?1:0)||
    inspection.successControl!==''||inspection.unsignedControl!=='')return null;
  return {origin:piggoOrigin,accountKey,profileBinding,status:value.status,businessDate:today,
    observedAt:value.observedAt,receivedAt:now.toISOString(),submissionAttempted:false,
    operationMode:'safe_history_page',readSafety:'reviewed_passive',
    evidence:{source:'api',authoritative:true,confirmedAt:evidence.confirmedAt,businessDate:today,
      pagePath:'/calendar',statusSignal:evidence.statusSignal,evidenceScope:'site_account_day'}};
}

function sameOriginUrl(value){
  try{const url=new URL(value);return url.origin===piggoOrigin&&url.protocol==='https:'&&
    !url.username&&!url.password&&!url.hash?url:null;}catch{return null;}
}
function assetOriginUrl(value){
  try{const url=new URL(value);return url.origin===piggoAssetOrigin&&url.protocol==='https:'&&
    !url.username&&!url.password&&!url.hash?url:null;}catch{return null;}
}
function calendarQuery(url,today){
  const values={year:String(Number(today.slice(0,4))),month:String(Number(today.slice(5,7))),day:String(Number(today.slice(8,10)))};
  return [...url.searchParams].every(([key,value])=>key in values&&value===values[key]&&url.searchParams.getAll(key).length===1);
}
export function piggoCalendarResponseUrl(value,today){
  const url=sameOriginUrl(value);
  return !!url&&url.pathname==='/v1/web/calendar'&&calendarQuery(url,today);
}
export function piggoResponseFresh(response,now){
  const date=Object.entries(response.headers()).find(([key])=>key.toLowerCase()==='date')?.[1],at=Date.parse(date??'');
  return Number.isFinite(at)&&piggoDay(at)===piggoDay(now)&&at<=now.getTime()+60_000&&now.getTime()-at<=300_000;
}

export const piggoBlockedApiPathRe=/^\/v1\/web\/[a-z][a-z0-9_-]{0,30}(?:\/[a-z][a-z0-9_-]{0,30}){0,5}$/;
export function sanitizePiggoBlockedApiPaths(values){
  if(!Array.isArray(values))return [];
  return [...new Set(values.filter(p=>typeof p==='string'&&piggoBlockedApiPathRe.test(p)))].slice(0,4);
}

/** All writes and legacy endpoints are blocked until one dated intent is armed. */
export async function installPiggoCalendarFirewall(context,{clock=()=>new Date(),allowPluginAssets=false,allowIdleUnlock=false,allowAuthLanding=false}={}){
  let armedDay=null,used=false;
  const blockedApiPaths=[];
  const recordBlocked=url=>{
    if(url&&url.origin===piggoOrigin&&piggoBlockedApiPathRe.test(url.pathname)&&
      blockedApiPaths.length<4&&!blockedApiPaths.includes(url.pathname)){
      blockedApiPaths.push(url.pathname);
    }
  };
  const safeAbort=intercepted=>Promise.resolve().then(()=>intercepted.abort('blockedbyclient')).catch(()=>{});
  const safeContinue=intercepted=>Promise.resolve().then(()=>intercepted.continue()).catch(()=>{});
  const isMainDocumentFrame=request=>{
    try{
      const frame=request.frame?.();
      return Boolean(frame&&frame===frame.page?.()?.mainFrame?.());
    }catch{return false;}
  };
  const route=async intercepted=>{
    try{
      const request=intercepted.request(),raw=request.url(),sameOrigin=sameOriginUrl(raw),url=sameOrigin??assetOriginUrl(raw);
      if(!url)return await safeAbort(intercepted);
      // URL parsing normalizes dot segments before pathname can be inspected.
      if(/\.\.|\\|%(?:2e|2f|5c)/i.test(raw.split(/[?#]/)[0]))return await safeAbort(intercepted);
      if(!sameOrigin){
        const staticAsset=request.method()==='GET'&&!request.isNavigationRequest?.()&&request.resourceType?.()!=='document'&&!url.search&&
          url.pathname.length<=512&&(
            /^\/assets\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:js|css|woff2?|ttf|svg|png|webp|ico|jpe?g|gif|avif)$/.test(url.pathname)||
            /^\/[A-Za-z0-9_.-]+\.(?:svg|png|webp|ico|jpe?g|gif|avif)$/.test(url.pathname));
        return staticAsset?await safeContinue(intercepted):await safeAbort(intercepted);
      }
      if(request.method()==='POST'){
        let body;try{body=request.postDataJSON();}catch{}
        if(!used&&armedDay&&piggoDay(clock())===armedDay&&url.href===piggoAttendanceUrl&&
          object(body)&&Object.keys(body).length===1&&body.ymd===armedDay){
          used=true;return await safeContinue(intercepted);
        }
        recordBlocked(sameOrigin);
        return await safeAbort(intercepted);
      }
      if(request.method()!=='GET'){recordBlocked(sameOrigin);return await safeAbort(intercepted);}
      const api=['/v1/web/me','/v1/web/boot','/v1/web/auth/sign','/v1/web/auth/guest-config'];
      // Shape-based assets survive frontend releases without accepting arbitrary
      // API routes. Optional passkey, OAuth and WS bootstrap APIs stay blocked.
      const asset=url.pathname.length<=512&&(
        /^\/assets\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:js|css|woff2?|ttf|svg|png|webp|ico|jpe?g|gif|avif)$/.test(url.pathname)||
        /^\/cdn-cgi\/scripts\/[a-f0-9]{8,64}\/cloudflare-static\/rocket-loader\.min\.js$/.test(url.pathname)||
        allowPluginAssets&&/^\/v1\/web\/plugin-assets\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+\.(?:js|css)$/.test(url.pathname)||
        /^\/[A-Za-z0-9_.-]+\.(?:svg|png|webp|ico|jpe?g|gif|avif)$/.test(url.pathname));
      const authLanding=allowAuthLanding&&raw===piggoOrigin+'/'&&request.isNavigationRequest?.()&&
        request.resourceType?.()==='document'&&isMainDocumentFrame(request);
      const safe=authLanding||(!url.search&&(['/calendar','/login'].includes(url.pathname)||allowIdleUnlock&&url.href===piggoLockedUrl||api.includes(url.pathname)||asset))||
        piggoCalendarResponseUrl(url.href,piggoDay(clock()));
      if(!safe)recordBlocked(sameOrigin);
      return safe?await safeContinue(intercepted):await safeAbort(intercepted);
    }catch{
      return await safeAbort(intercepted);
    }
  };
  await context.route('**/*',route);
  // WebSocket messages bypass HTTP request routing and are unnecessary here.
  try{
    await context.routeWebSocket('**/*',async socket=>{try{await socket.close();}catch{}});
  }catch(error){
    await Promise.resolve(context.unroute('**/*',route)).catch(()=>{});
    throw error;
  }
  return {arm:today=>{if(armedDay||used||today!==piggoDay(clock()))throw Error('Calendar intent rejected');armedDay=today;},
    get used(){return used;},get blockedApiPaths(){return [...blockedApiPaths];},
    dispose:()=>Promise.resolve(context.unroute('**/*',route)).catch(()=>{})};
}

async function responseData(response){
  const text=await bounded(response.text(),5000);
  if(text===TIMED_OUT)throw Error('Calendar response unavailable');
  if(Buffer.byteLength(text,'utf8')>1_000_000)throw Error('Calendar response too large');
  return JSON.parse(text);
}

// Project only the lock code from a bounded envelope. Never retain its message or data.
async function idleLocked(response){
  if(response?.status()!==423)return false;
  try{
    const text=await bounded(response.text(),5000);if(text===TIMED_OUT||Buffer.byteLength(text)>100_000)return false;
    const value=JSON.parse(text);
    return value?.code==='idle_locked'||value?.data?.code==='idle_locked';
  }catch{return false;}
}

/** Manual first-binding diagnostic. A candidate ID is never an accepted receipt. */
export async function readPiggoAccountIdInContext(context,{clock=()=>new Date()}={}){
  let page,cdp;
  try{
    page=await context.newPage();
    // Route only this diagnostic tab; keep other tabs and their routes intact.
    // CDP bypass also prevents an existing service worker evading its firewall.
    cdp=await context.newCDPSession(page);
    await cdp.send('Network.setBypassServiceWorker',{bypass:true});
    await installPiggoCalendarFirewall(page,{clock});
    const meWait=page.waitForResponse(response=>response.url()===piggoOrigin+'/v1/web/me'&&
      response.request().method()==='GET',{timeout:15000}).catch(()=>null);
    await page.goto(piggoCalendarUrl,{waitUntil:'domcontentloaded',timeout:15000});
    const me=await meWait;
    if(page.url()!==piggoCalendarUrl||!me||me.status()!==200||!piggoResponseFresh(me,clock()))return null;
    const id=piggoApiData(await responseData(me))?.user?.id;
    return Number.isSafeInteger(id)&&id>0?String(id):null;
  }catch{return null;}
  finally{await bounded(page?.close(),5000).catch(()=>{});await bounded(cdp?.detach(),5000).catch(()=>{});}
}

const SAFE_ALPHA_PATH_RE=/^\/(?:[a-z][a-z0-9_-]{0,30}(?:\/[a-z][a-z0-9_-]{0,30}){0,7})?$/;
export const piggoPageClasses=Object.freeze([
  'calendar','root','locked','login','offline','denied','rules','other_same_origin','off_origin',
]);

export function piggoPageClass(value){
  if(!value)return undefined;
  let url;
  try{url=new URL(String(value));}catch{return undefined;}
  if(url.origin!==piggoOrigin)return 'off_origin';
  const pathname=url.pathname;
  if(pathname==='/calendar')return 'calendar';
  if(pathname==='/')return 'root';
  if(pathname==='/locked')return 'locked';
  if(pathname==='/login')return 'login';
  if(pathname==='/offline')return 'offline';
  if(pathname==='/denied')return 'denied';
  if(pathname==='/rules'||pathname.startsWith('/rules/')||pathname==='/wiki/rules-general'||pathname.startsWith('/wiki/rules'))return 'rules';
  return 'other_same_origin';
}

export function safePiggoPath(value){
  if(!value)return undefined;
  let url;
  try{url=new URL(String(value));}catch{return undefined;}
  if(url.origin!==piggoOrigin||url.protocol!=='https:')return undefined;
  return SAFE_ALPHA_PATH_RE.test(url.pathname)?url.pathname:undefined;
}

function hasNoticeGate(value){
  if(!object(value))return false;
  const data=piggoApiData(value);
  for(const raw of [
    data?.notice_gate,data?.user?.notice_gate,value?.notice_gate,value?.data?.notice_gate,
    data?.wiki_gate,data?.user?.wiki_gate,value?.wiki_gate,value?.data?.wiki_gate,
  ]){
    if(raw!==undefined&&raw!==null&&raw!==false&&raw!==0&&raw!=='')return true;
  }
  return false;
}

const SAFE_ERROR_TAG_RE=/^[a-z][a-z_]{0,39}$/;

// Project only fixed safe error signals from bounded JSON envelopes. Never retain raw message text or user data.
function extractPiggoPostError(value){
  if(!object(value))return {};
  const data=object(value.data)?value.data:null;
  const out={};
  const msg=String(value.msg??value.message??data?.msg??data?.message??'').trim();
  if(value.site_captcha===true||data?.site_captcha===true||
    msg==='人机验证失败'||msg==='请重新完成人机验证'){
    out.checkinSiteCaptcha=true;
  }
  const nestedCode=data&&Object.hasOwn(data,'code')?data.code:undefined;
  const topCode=Object.hasOwn(value,'code')?value.code:undefined;
  for(const candidate of [nestedCode,topCode]){
    if(out.checkinErrorTag===undefined&&typeof candidate==='string'&&SAFE_ERROR_TAG_RE.test(candidate)){
      out.checkinErrorTag=candidate;
    }else if(out.checkinApiCode===undefined&&Number.isSafeInteger(candidate)&&Math.abs(candidate)<1e9){
      out.checkinApiCode=candidate;
    }
  }
  return out;
}

async function inspectPiggoPostError(response){
  try{
    const text=await bounded(response.text(),5000);
    if(text===TIMED_OUT||Buffer.byteLength(text,'utf8')>100_000)return {};
    return extractPiggoPostError(JSON.parse(text));
  }catch{return {};}
}

/** Capture only requests made by the real page; never reconstruct its auth client. */
export async function readPiggoCalendarInContext(context,state,clock,diagnostic={},keepPage=false){
  let page,retained=false;const started=clock(),today=piggoDay(started);
  const identity=state.identity;
  const recordUrl=()=>{
    const currentUrl=page?.url?.();
    const pageClass=piggoPageClass(currentUrl);
    if(pageClass)diagnostic.pageClass=pageClass;
    const pagePath=safePiggoPath(currentUrl);
    if(pagePath)diagnostic.pagePath=pagePath;
  };
  const fail=code=>{
    recordUrl();
    const failureCode=code??'authoritative_status_unavailable';
    const status=failureCode==='notice_acknowledgement_required'
      ?'needs_attention'
      :['login_required','idle_locked'].includes(failureCode)?'login_required':'unconfirmed';
    return {
      result:{
        ...identity,
        status,
        failureCode,
        nativeGate:true,
        submissionAttempted:false,
        reason:failureCode==='notice_acknowledgement_required'
          ?ptFailureMessages.notice_acknowledgement_required
          :'猪猪日历尚未取得当日同账号权威回执',
        nativeReadback:{
          stage:'readback',
          code:'authoritative_evidence_rejected',
          apiStage:diagnostic.apiStage,
          httpStatus:diagnostic.httpStatus,
          ...(diagnostic.pageClass?{pageClass:diagnostic.pageClass}:{}),
          ...(diagnostic.pagePath?{pagePath:diagnostic.pagePath}:{}),
          ...(Number.isInteger(diagnostic.meHttpStatus)?{meHttpStatus:diagnostic.meHttpStatus}:{}),
          ...(Number.isInteger(diagnostic.calendarHttpStatus)?{calendarHttpStatus:diagnostic.calendarHttpStatus}:{}),
          ...(typeof diagnostic.noticeGate==='boolean'?{noticeGate:diagnostic.noticeGate}:{}),
        },
      },
      accountId:null,
    };
  };
  try{
    diagnostic.apiStage='request';
    page=await context.newPage();
    const meWait=page.waitForResponse(response=>response.url()===piggoOrigin+'/v1/web/me'&&response.request().method()==='GET',
      {timeout:15000}).catch(()=>null);
    let calendarSettled=false;
    const calendarWait=page.waitForResponse(response=>piggoCalendarResponseUrl(response.url(),today)&&response.request().method()==='GET',
      {timeout:15000}).catch(()=>null).then(res=>{calendarSettled=true;return res;});
    await page.goto(piggoCalendarUrl,{waitUntil:'domcontentloaded',timeout:15000});
    recordUrl();
    if(sameOriginUrl(page.url())?.pathname==='/locked'){diagnostic.apiStage='idle_lock';return fail('idle_locked');}
    if(sameOriginUrl(page.url())?.pathname==='/login'){diagnostic.apiStage='authentication';return fail('login_required');}
    const me=await meWait;
    let mePayload=null;
    if(me){
      const status=me.status();
      if(Number.isInteger(status)&&status>=100&&status<=599)diagnostic.meHttpStatus=status;
      if(status===200){
        try{
          mePayload=await responseData(me);
          diagnostic.noticeGate=hasNoticeGate(mePayload);
        }catch{
          diagnostic.noticeGate=false;
        }
      }else{
        diagnostic.noticeGate=false;
      }
    }
    if(me&&!calendarSettled&&(diagnostic.noticeGate===true||['rules','offline','denied','locked','login'].includes(piggoPageClass(page.url())))){
      await Promise.race([
        calendarWait,
        page.waitForURL(url=>['rules','offline','denied','locked','login'].includes(piggoPageClass(url.href)),{timeout:1500}).catch(()=>null),
        new Promise(resolve=>setTimeout(resolve,1500)),
      ]);
      recordUrl();
    }
    const calendar=calendarSettled||(!diagnostic.noticeGate&&!['rules','offline','denied'].includes(piggoPageClass(page.url())))
      ?await calendarWait
      :null;
    if(calendar){
      const status=calendar.status();
      if(Number.isInteger(status)&&status>=100&&status<=599)diagnostic.calendarHttpStatus=status;
    }
    recordUrl();
    if(sameOriginUrl(page.url())?.pathname==='/locked'||await idleLocked(me)||await idleLocked(calendar)){
      diagnostic.apiStage='idle_lock';diagnostic.httpStatus=me?.status()===423||calendar?.status()===423?423:undefined;
      return fail('idle_locked');
    }
    diagnostic.apiStage='authentication';
    if(me?.status()===401||calendar?.status()===401||sameOriginUrl(page.url())?.pathname==='/login'){
      diagnostic.httpStatus=401;return fail('login_required');
    }
    if(diagnostic.noticeGate===true&&diagnostic.pageClass==='rules'){
      diagnostic.apiStage='http_status';
      diagnostic.httpStatus=calendar?.status()??me?.status();
      return fail('notice_acknowledgement_required');
    }
    diagnostic.apiStage='http_status';diagnostic.httpStatus=calendar?.status()??me?.status();
    if(!me||!calendar||me.status()!==200||calendar.status()!==200||page.url()!==piggoCalendarUrl)return fail();
    const now=clock();diagnostic.apiStage='response_freshness';
    if(!piggoResponseFresh(me,now)||!piggoResponseFresh(calendar,now))return fail();
    diagnostic.apiStage='response_structure';
    const account=piggoApiData(mePayload??await responseData(me))?.user;
    const accountId=Number.isSafeInteger(account?.id)&&account.id>0?String(account.id):null;
    diagnostic.apiStage='identity';
    if(!accountId||accountId!==state.expectedAccountId)return fail('account_mismatch');
    diagnostic.apiStage='daily_fields';
    const status=piggoCalendarStatus(await responseData(calendar),today);
    diagnostic.apiStage='day_boundary';
    if(!status||piggoDay(clock())!==today||piggoDay(now)!==today)return fail();
    const evidence={source:'api',authoritative:true,confirmedAt:now.toISOString(),businessDate:today,
      pagePath:'/calendar',statusSignal:status==='not_signed'?'piggo_calendar_unsigned':'piggo_calendar_signed',
      evidenceScope:'site_account_day'};
    const inspection={currentUrl:piggoCalendarUrl,sameOrigin:true,authenticated:true,accountMatched:true,
      piggoCalendarVerified:true,pageContentAvailable:true,siteBodyLoaded:true,waf:false,loginRoute:false,
      securityVerification:false,success:status!=='not_signed',successText:false,
      signedControlCount:status==='not_signed'?0:1,unsignedControlCount:status==='not_signed'?1:0,
      successControl:'',unsignedControl:''};
    const metadata={...identity,url:piggoCalendarUrl,status,businessDate:today,observedAt:now.toISOString(),
      submissionAttempted:false,operationMode:'safe_history_page',readSafety:'reviewed_passive',evidence};
    diagnostic.apiStage='completed';
    retained=keepPage;
    return {accountId,...(retained?{page}:{}),result:{...metadata,nativeGate:true,inspection,readbackReceipt:{...metadata,inspection},
      nativeReadback:{stage:'completed',code:'receipt_accepted',apiStage:'completed',httpStatus:200}}};
  }catch{return fail();}
  finally{if(!retained)await bounded(page?.close(),5000).catch(()=>{});}
}

// The published Calendar component supplies this exact unique button class.
export async function clickPiggoAttendance(page){
  if(page.url()!==piggoCalendarUrl)throw Error('Calendar page changed');
  const button=page.locator('.cal-page .cal-att button.cal-att-pill.act');
  // Wait briefly for Vue to flush the button into DOM after GET /v1/web/calendar.
  const target=typeof button.first==='function'?button.first():button;
  if(typeof target?.waitFor==='function'){
    await target.waitFor({state:'visible',timeout:5000}).catch(()=>{});
  }
  if(await button.count()!==1||!await button.isVisible()||!await button.isEnabled()||
    !/^签到(?:\s*·\s*\+[0-9,.]+)?$/.test((await button.innerText()).trim()))throw Error('Calendar action unreviewed');
  await button.click({timeout:10000});
}

export async function submitPiggoCalendar(page,firewall,today,clock,readCurrent,diagnostic={}){
  // Keep the actual pre-read page open while clicking. A new navigation here
  // could select another date; both the DOM and outgoing body are checked.
  if(!page||piggoDay(clock())!==today){diagnostic.checkinStage='pre_click';throw Error('Calendar action unavailable');}
  const attachBlocked=()=>{
    const paths=sanitizePiggoBlockedApiPaths(firewall?.blockedApiPaths);
    if(paths.length)diagnostic.checkinBlockedPaths=paths;
  };
  const responseWait=page.waitForResponse(response=>response.url()===piggoAttendanceUrl&&response.request().method()==='POST',
    {timeout:15000}).catch(()=>null);
  firewall.arm(today);
  diagnostic.checkinStage='click';
  await clickPiggoAttendance(page);
  diagnostic.checkinStage='post_response';
  const response=await responseWait;
  diagnostic.firewallUsed=firewall.used===true;
  if(!firewall.used){attachBlocked();diagnostic.checkinStage='post_blocked';return null;}
  if(!response){attachBlocked();diagnostic.checkinStage='post_timeout';return null;}
  const httpStatus=response.status();
  if(Number.isInteger(httpStatus)&&httpStatus>=100&&httpStatus<=599)diagnostic.checkinHttpStatus=httpStatus;
  if(httpStatus!==200){
    Object.assign(diagnostic,await inspectPiggoPostError(response));
    attachBlocked();
    diagnostic.checkinStage='post_http_status';
    return null;
  }
  if(!piggoResponseFresh(response,clock())){diagnostic.checkinStage='post_freshness';return null;}
  if(piggoDay(clock())!==today){diagnostic.checkinStage='post_day_boundary';return null;}
  const postPayload=await responseData(response);
  const postCalendarStatus=piggoCalendarStatus(postPayload,today);
  const reviewedEnvelope=object(postPayload)&&postPayload.code===0&&'msg' in postPayload&&object(postPayload.data);
  if(postCalendarStatus!=='already_signed'&&!(reviewedEnvelope&&postCalendarStatus!=='not_signed')){
    Object.assign(diagnostic,extractPiggoPostError(postPayload));
    attachBlocked();
    diagnostic.checkinStage='post_body_status';return null;
  }
  diagnostic.checkinStage='post_readback';
  return readCurrent();
}
