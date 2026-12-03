import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {recoverPiggoSpaLogin,inspectPiggoSpaLogin,inspectPiggoIdleUnlock} from '../src/piggo-login.mjs';
import {readNativePtApiHeaderInContext} from '../src/native-pt-api.mjs';
import {loginHelperOutcome,authoritativeLoginDailyCheckin,piggoLoginDailyCheckin} from '../src/login-recovery.mjs';
import {withBitwardenLogin} from '../src/bitwarden-totp.mjs';
import {fixture,response,piggoLoginDom,observedLoginRequests,calendarData} from './helpers/piggo-spa-fixture.mjs';
import {runOfflinePiggoIndex} from './helpers/piggo-index-fixture.mjs';
import {readRecoveryState,attemptedToday,writeRecoveryState} from '../src/native-pt-two-factor.mjs';
import {installPiggoCalendarFirewall,clickPiggoAttendance} from '../src/piggo-calendar.mjs';

function loginFixture(t,{status=200,captcha=false,otp=false,afterChallenge=false,srp=false,replay=false,unknown=false,body,
  blockedEndpoint,unlock=false,passiveOnly=true,network=[],post={},stale=false,noResponse=false,
  landing=false,responseText,afterClick}={}){
  const f=fixture(t,{network,post}),context=f.createContext(),waits=[],filled={},fills=[];
  const file=path.join(f.root,'data/bitwarden/recovery-state.json');
  f.config.nativePtTwoFactorRecovery={[f.origin]:{enabled:true,reviewed:true,provider:'bitwarden',allowPasswordLogin:true,
    loginSource:'bitwarden',spaPasswordFormReviewed:true}};
  f.config.nativeWafPreflightUrls[0].passiveOnly=passiveOnly;f.save();
  let route,currentUrl='about:blank',posts=0,clicks=0,prepares=0,reads=0,authenticated=false;
  const emit=value=>{for(const waiter of waits)if(!waiter.done&&waiter.predicate(value)){waiter.done=true;waiter.resolve(value);}};
  const mainFrame={page:()=>page},dispatch=async(method,url,metadata={})=>{
    let allowed=false;
    const next={request:()=>({url:()=>url,method:()=>method}),continue:async()=>{allowed=true;},abort:async()=>{},
      fallback:async()=>{allowed=await context.request(method,url,undefined,metadata);}};
    await route(next);return allowed;
  };
  let formRendered=false;
  const page={url:()=>currentUrl,context:()=>context,mainFrame:()=>mainFrame,route:async(pattern,handler)=>{route=handler;},unroute:async()=>{route=null;},
    // The real form only exists after the lazy chunk loads, so inspecting first must fail.
    waitForSelector:async()=>{formRendered=true;},
    evaluate:(fn,args)=>{
      if(!formRendered)throw Error('form inspected before it rendered');
      return piggoLoginDom({captcha:captcha||afterChallenge&&posts>0,otp,unlock}).evaluate(fn,args);
    },
    waitForResponse:predicate=>new Promise(resolve=>waits.push({predicate,resolve,done:false})),
    goto:async url=>{assert.equal(url,f.origin+(unlock?'/locked':'/login'));currentUrl=url;
      if(unlock){assert.equal(await dispatch('GET',url),true);return;}
      for(const [method,route,allowed] of observedLoginRequests)
        assert.equal(await dispatch(method,new URL(route,f.origin).href),allowed,method+' '+route);
      emit(response(f.origin+'/v1/web/auth/guest-config',{captcha,srp}));},
    locator:selector=>{
      const elements=piggoLoginDom({unlock}).document.querySelectorAll(selector);assert.equal(elements.length,1,selector);
      return {fill:async value=>{
      assert.equal(elements[0].tagName,'INPUT');
      if(value){const audit=JSON.parse(fs.readFileSync(file));assert.equal(audit.attempts.at(-1).state,'pending');}
      filled[selector]=value;
      fills.push(selector);
    },click:async()=>{
      assert.equal(elements[0].tagName,'BUTTON');assert.equal(elements[0].type,'submit');
      clicks++;
      if(unlock){
        assert.equal(await dispatch('POST',f.origin+'/v1/web/me/lab-unlock/srp'),false,'SRP cannot precede challenge');
        for(const endpoint of ['/v1/web/me/lab-unlock/passkey','/v1/web/me/lab-lock','/v1/web/calendar/attendance','/v1/web/login'])
          assert.equal(await dispatch('POST',f.origin+endpoint),false,endpoint);
        assert.equal(await dispatch('GET',f.origin+'/v1/web/me/lab-unlock/passkey/options'),false);
      }
      const challengeUrl=f.origin+(unlock?'/v1/web/me/lab-unlock/srp/challenge':'/v1/web/auth/srp/challenge');
      if(srp||unlock){assert.equal(await dispatch('POST',challengeUrl),true);
        if(replay&&unlock)assert.equal(await dispatch('POST',challengeUrl),false);}
      if(blockedEndpoint){
        // The page needs a request the firewall never allows, so the login response never comes.
        assert.equal(await dispatch('POST',new URL(blockedEndpoint,f.origin).href),false);
        for(const waiter of waits)if(!waiter.done){waiter.done=true;waiter.resolve(null);}
        return;
      }
      const url=f.origin+(unlock?'/v1/web/me/lab-unlock/srp':srp?'/v1/web/auth/srp/login':'/v1/web/login');
      if(await dispatch('POST',url)){
        posts++;authenticated=status===200&&!unknown;
        if(replay)assert.equal(await dispatch('POST',unlock?url:f.origin+'/v1/web/login'),false);
        if(afterClick)await afterClick({file,page});
        if(landing){
          assert.equal(await dispatch('GET',f.origin+'/',{isNavigationRequest:()=>true,resourceType:()=> 'document',frame:()=>mainFrame}),true);
          currentUrl=f.origin+'/';
        }
        if(noResponse){for(const waiter of waits)if(!waiter.done){waiter.done=true;waiter.resolve(null);}return;}
        emit(response(url,body??(unlock?{code:0,msg:'synthetic',data:{m2:'synthetic-proof'}}:{}),
          {status,method:'POST',text:responseText,...(stale?{date:'invalid'}:{})}));
      }
    }};}};
  const credential={username:'fixture-user',password:['WO12','MARKED','CREDENTIAL'].join('_')};
  const args={...f,page,profileProof:async()=>true,validateLease:async()=>{},
    prepare:async()=>{prepares++;return {ready:true};},
    withLogin:async({consume})=>{reads++;await consume(credential);return {ready:true};},
    readHeader:async options=>authenticated?readNativePtApiHeaderInContext(options):{status:'login_required',...(unlock?{failureCode:'idle_locked'}:{})}};
  return {f,args,file,credential,filled,fills,dispatch,context,setAuthenticated:()=>{authenticated=true;},
    get posts(){return posts;},get clicks(){return clicks;},get prepares(){return prepares;},get reads(){return reads;}};
}

for(const srp of [false,true])test('SPA login submits once through the real form contract and registers same-account calendar readback '+srp,async t=>{
  const f=loginFixture(t,{srp,replay:true}),result=await recoverPiggoSpaLogin(f.args);
  assert.equal(result.status,'logged_in');assert.equal(result.nativeTwoFactorRecovery.accepted,true);assert.equal(f.posts,1);assert.equal(f.clicks,1);
  const recovery=result.nativeTwoFactorRecovery;
  assert.equal(recovery.submitStage,'accepted');assert.equal(recovery.loginHttpStatus,200);
  assert.equal(recovery.loginPosts,1);assert.equal(recovery.challengePosts,srp?1:0);
  // The pre-click analytics POST is not kept; only the blocked replay after the click is.
  assert.deepEqual(recovery.blockedPosts,['/v1/web/login']);
  assert.equal(JSON.parse(fs.readFileSync(f.file)).attempts[0].state,'accepted');
  assert.ok(Object.values(f.filled).every(value=>value===''));
  assert.ok(!JSON.stringify(result).includes(f.credential.password));assert.ok(!fs.readFileSync(f.file,'utf8').includes(f.credential.password));
  const again=await recoverPiggoSpaLogin(f.args);
  assert.equal(again.nativeTwoFactorRecovery.reason,'daily_recovery_limit');assert.equal(f.posts,1);assert.equal(f.reads,1);
});

test('provider failures keep their reason code and leave the daily login budget unused',async t=>{
  const prepareFails=loginFixture(t),prepared=await recoverPiggoSpaLogin({...prepareFails.args,prepare:async()=>({ready:false,reason:'vault_locked'})});
  assert.deepEqual(prepared.nativeTwoFactorRecovery,{phase:'password_login',recoveryMode:'password_login',attempted:false,accepted:false,reason:'provider_unavailable',providerReason:'vault_locked'});
  assert.equal(prepareFails.posts,0);assert.equal(fs.existsSync(prepareFails.file),false);
  const loginFails=loginFixture(t),read=await recoverPiggoSpaLogin({...loginFails.args,withLogin:async()=>({ready:false,reason:'login_read_failed'})});
  assert.equal(read.nativeTwoFactorRecovery.reason,'provider_unavailable');assert.equal(read.nativeTwoFactorRecovery.providerReason,'login_read_failed');
  assert.equal(loginFails.posts,0);assert.equal(fs.existsSync(loginFails.file),false);
});

test('an unavailable passive proof retains only code diagnostics and never reaches the provider',async t=>{
  for(const before of [
    {status:'unconfirmed',failureCode:'native_readback_unavailable',nativeReadback:{apiStage:'binding'}},
    {status:'unconfirmed',failureCode:'authoritative_status_unavailable',nativeReadback:{apiStage:'http_status'}},
    {status:'not_signed',failureCode:'PRIVATE RESPONSE',nativeReadback:{apiStage:'https://private.example/path'}},
  ]){
    const f=loginFixture(t),result=await recoverPiggoSpaLogin({...f.args,readHeader:async()=>before});
    assert.equal(result.nativeTwoFactorRecovery.reason,'passive_proof_unavailable');
    assert.equal(result.nativeTwoFactorRecovery.passiveStatus,before.status);
    if(before.failureCode==='PRIVATE RESPONSE'){
      assert.equal(result.nativeTwoFactorRecovery.passiveFailure,undefined);
      assert.equal(result.nativeTwoFactorRecovery.passiveStage,undefined);
    }else{
      assert.equal(result.nativeTwoFactorRecovery.passiveFailure,before.failureCode);
      assert.equal(result.nativeTwoFactorRecovery.passiveStage,before.nativeReadback.apiStage);
    }
    assert.equal(result.failureCode,'passive_proof_unavailable');
    assert.equal(f.reads,0);assert.equal(f.prepares,0);assert.equal(f.posts,0);assert.equal(fs.existsSync(f.file),false);
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE|private\.example/);
  }
});

test('the SPA journal preserves historical step-up attempts and still blocks a repeated unknown password login',async t=>{
  const f=loginFixture(t,{unknown:true});
  const old={origin:f.f.origin,accountKey:'site-default',profileBinding:f.f.profileBinding,
    businessDate:f.f.clock().toISOString().slice(0,10),state:'unknown',attemptedAt:f.f.clock().toISOString()};
  fs.mkdirSync(path.dirname(f.file),{recursive:true});
  fs.writeFileSync(f.file,JSON.stringify({schemaVersion:1,attempts:[old]}));
  const result=await recoverPiggoSpaLogin(f.args);
  assert.equal(result.nativeTwoFactorRecovery.attempted,true);assert.equal(f.posts,1);
  const journal=JSON.parse(fs.readFileSync(f.file));assert.deepEqual(journal.attempts[0],old);
  assert.equal(journal.attempts[1].phase,'password_login');assert.equal(journal.attempts[1].state,'unknown');
  assert.equal((await recoverPiggoSpaLogin(f.args)).nativeTwoFactorRecovery.reason,'daily_recovery_limit');
  assert.equal(f.posts,1);assert.equal(f.reads,1);
});

test('observed Vue form accepts default GET/no action and autocomplete token lists without reading values',async()=>{
  for(const webauthn of [false,true])for(const action of [undefined,'/login','https://piggo.me/login']){
    const dom=piggoLoginDom({webauthn,action,invite:true}),page={url:()=> 'https://piggo.me/login',evaluate:dom.evaluate};
    assert.equal(dom.form.getAttribute('method'),null);assert.equal(dom.submit.getAttribute('type'),null);
    assert.deepEqual(await inspectPiggoSpaLogin(page),{reviewed:true,challenge:false,otp:false});
  }
});

test('setup/loading/captcha/OTP, foreign actions, extra inputs and ambiguous form controls never authorize login',async()=>{
  const credentialAction=new URL('https://piggo.me/login');credentialAction.username='fixture';
  const rejected=[{setup:true},{loading:true},{action:'https://foreign.example/login'},{action:'/login?next=fixture'},
    {action:'/login#fixture'},{action:credentialAction.href},{target:'_blank'},{extra:[{type:'checkbox'}]},
    {extra:[{name:'username',autocomplete:'username'}]}];
  for(const options of rejected){
    const dom=piggoLoginDom(options),result=await inspectPiggoSpaLogin({url:()=> 'https://piggo.me/login',evaluate:dom.evaluate});
    assert.equal(result.reviewed,false,JSON.stringify(options));
  }
  for(const options of [{captcha:true},{otp:true},{iframe:true}]){
    const dom=piggoLoginDom(options),result=await inspectPiggoSpaLogin({url:()=> 'https://piggo.me/login',evaluate:dom.evaluate});
    assert.ok(!result.reviewed||result.challenge||result.otp);
    assert.equal(result.challenge,!!(options.captcha||options.iframe));assert.equal(result.otp,!!(options.captcha||options.otp));
  }
  for(const mutate of [dom=>{dom.username.attrs.autocomplete='notusername';},dom=>{dom.password.attrs.name='other';},
    dom=>{dom.password.attrs.autocomplete='new-password';},dom=>{dom.password.attrs.readonly='';},
    dom=>{dom.username.attrs.hidden='';},dom=>{dom.submit.textContent='完成并登录';},
    dom=>{dom.submit.attrs.type='button';},dom=>{dom.root.children.push(dom.submit);},
    dom=>{dom.root.children.push({tagName:'BASE',attrs:{href:'https://foreign.example/'},children:[],
      getAttribute:name=>name==='href'?'https://foreign.example/':null});}]){
    const dom=piggoLoginDom();mutate(dom);
    assert.equal((await inspectPiggoSpaLogin({url:()=> 'https://piggo.me/login',evaluate:dom.evaluate})).reviewed,false);
  }
});

test('rejected or ambiguous authentication remains in the existing audit and cannot replay that day',async t=>{
  for(const [options,expected] of [
    [{status:401},{submitStage:'login_http_status',loginHttpStatus:401,loginPosts:1,challengePosts:0}],
    [{unknown:true},{submitStage:'post_login_receipt',loginHttpStatus:200,postLoginForm:'unchanged',afterStatus:'login_required',loginPagePath:'/login'}],
    [{afterChallenge:true},{submitStage:'post_login_form',loginHttpStatus:200,postLoginForm:'otp'}],
  ]){
    const f=loginFixture(t,options),result=await recoverPiggoSpaLogin(f.args);
    assert.equal(result.status,'needs_attention');assert.equal(f.posts,1);
    assert.equal(JSON.parse(fs.readFileSync(f.file)).attempts[0].state,options.status===401?'rejected':'unknown');
    for(const [key,value] of Object.entries(expected))assert.equal(result.nativeTwoFactorRecovery[key],value,key);
    assert.equal((await recoverPiggoSpaLogin(f.args)).nativeTwoFactorRecovery.reason,'daily_recovery_limit');assert.equal(f.posts,1);
    assert.ok(!JSON.stringify(result).includes(f.credential.password));
  }
});

test('an unknown submission says how far it got without carrying the response message or private paths',async t=>{
  const failed=loginFixture(t,{unknown:true,body:{code:1001,msg:'PRIVATE RESPONSE',data:null}});
  const result=await recoverPiggoSpaLogin(failed.args);
  assert.equal(result.nativeTwoFactorRecovery.reason,'authentication_unknown');assert.equal(result.nativeTwoFactorRecovery.loginApiCode,1001);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE/);
  const blocked=loginFixture(t,{srp:true,blockedEndpoint:'/v1/web/auth/srp/verify'}),stopped=await recoverPiggoSpaLogin(blocked.args);
  assert.equal(stopped.nativeTwoFactorRecovery.reason,'authentication_unknown');assert.equal(blocked.posts,0);
  assert.equal(JSON.parse(fs.readFileSync(blocked.file)).attempts[0].state,'unknown');
  assert.deepEqual(Object.fromEntries(['submitStage','loginPosts','challengePosts','blockedPosts','loginHttpStatus']
    .map(key=>[key,stopped.nativeTwoFactorRecovery[key]])),
    {submitStage:'login_response',loginPosts:0,challengePosts:1,blockedPosts:['/v1/web/auth/srp/verify'],loginHttpStatus:undefined});
  for(const endpoint of ['/v1/web/PRIVATE_PATH','/other/private','https://foreign.example/v1/web/x','/v1/web/user/42/heartbeat']){
    const f=loginFixture(t,{blockedEndpoint:endpoint}),outcome=await recoverPiggoSpaLogin(f.args);
    assert.equal(outcome.nativeTwoFactorRecovery.submitStage,'login_response');assert.equal(outcome.nativeTwoFactorRecovery.blockedPosts,undefined);
    assert.doesNotMatch(JSON.stringify(outcome),/PRIVATE|foreign/);
  }
});

test('read-only, CAPTCHA, OTP, missing new-form review and changed scope never request login credentials',async t=>{
  for(const mode of ['readonly','captcha','otp','unreviewed','scope']){
    const f=loginFixture(t,{captcha:mode==='captcha',otp:mode==='otp'});
    if(mode==='readonly')f.args.mode='ReadOnly';
    if(mode==='unreviewed'){delete f.f.config.nativePtTwoFactorRecovery[f.f.origin].spaPasswordFormReviewed;f.f.save();}
    if(mode==='scope')f.args.profileProof=async()=>false;
    const result=await recoverPiggoSpaLogin(f.args);
    assert.equal(result.status,'needs_attention');assert.equal(f.reads,0);assert.equal(f.prepares,0);assert.equal(f.posts,0);assert.equal(fs.existsSync(f.file),false);
  }
  assert.equal(await inspectPiggoSpaLogin({url:()=> 'https://piggo.me/login.php'}),null);
});

test('already-authenticated account/day proof avoids the vault and new authentication intent',async t=>{
  const f=loginFixture(t);f.setAuthenticated();
  const result=await recoverPiggoSpaLogin(f.args);
  assert.equal(result.status,'logged_in');assert.equal(result.nativeTwoFactorRecovery.attempted,false);
  assert.equal(f.reads,0);assert.equal(f.prepares,0);assert.equal(f.posts,0);assert.equal(fs.existsSync(f.file),false);
});

test('an early-returned provider is awaited and a late credential callback cannot escape the authentication scope',async t=>{
  const detached=loginFixture(t);
  detached.args.withLogin=async({consume})=>{void consume(detached.credential);return {ready:true};};
  assert.equal((await recoverPiggoSpaLogin(detached.args)).status,'logged_in');assert.equal(detached.posts,1);
  const late=loginFixture(t);let callback;
  late.args.withLogin=async({consume})=>{callback=consume;return {ready:true};};
  assert.equal((await recoverPiggoSpaLogin(late.args)).status,'needs_attention');
  await callback(late.credential);assert.equal(late.posts,0);assert.equal(fs.existsSync(late.file),false);
});

test('Bitwarden Login enables only the PigGo opt-in while retaining the sealed protocol tuple and wiping its consumer object',async t=>{
  const f=fixture(t),origin=f.origin,contract={enabled:true,itemName:'piggo.me',itemId:'10000000-0000-4000-8000-000000000001',
    accountKey:'site-default',profileBinding:f.profileBinding,adapterId:'piggo-nexus-stepup-v1'};
  const config={...f.config,nativePtTwoFactorRecovery:{[origin]:{enabled:true,reviewed:true,allowPasswordLogin:true,loginSource:'bitwarden'}},
    bitwardenTotp:{enabled:true,serverUrl:'https://vault.example',cliEntryPoint:path.join(f.root,'tools/bitwarden-cli/bw.js'),
      appDataDir:path.join(f.root,'data/bitwarden/client'),sessionFile:path.join(f.root,'data/bitwarden/session.dpapi'),routes:{[origin]:contract}}};
  let consumed,calls=0;const marker=['WO12','PROVIDER','MARKER'].join('_');
  const args={root:f.root,origin,binding:{accountKey:'site-default',profileBinding:f.profileBinding,adapterId:contract.adapterId},config,
    execute:async(file,argv)=>{calls++;assert.equal(argv.includes(marker),false);assert.equal(argv.at(-1),'Login');
      return {stdout:JSON.stringify({ready:true,reason:'login_ready',username:'fixture-user',password:marker}),stderr:''};},
    consume:value=>{consumed=value;assert.equal(value.password,marker);}};
  const result=await withBitwardenLogin(args);
  assert.deepEqual(result,{ready:true,reason:'login_consumed'});assert.deepEqual(consumed,{username:'',password:''});assert.equal(calls,1);
  assert.equal(JSON.stringify(result).includes(marker),false);
  for(const binding of [{...args.binding,profileBinding:'b'.repeat(64)},{...args.binding,adapterId:'piggo-spa-unsealed'},
    {...args.binding,accountKey:'other'}])assert.equal((await withBitwardenLogin({...args,binding})).ready,false);
  assert.equal(calls,1);
});

test('idle unlock reviews the supplied StepUpGate without ever reading an input value',async()=>{
  for(const webauthn of [false,true])for(const passkey of [false,true]){
    const dom=piggoLoginDom({unlock:true,webauthn,passkey});
    assert.throws(()=>dom.username.value,/never read/);assert.throws(()=>dom.password.value,/never read/);
    assert.deepEqual(await inspectPiggoIdleUnlock({url:()=> 'https://piggo.me/locked',evaluate:dom.evaluate}),
      {reviewed:true,challenge:false,otp:false});
  }
  for(const url of ['https://foreign.example/locked','https://piggo.me/login','https://piggo.me/locked?next=1',
    'https://piggo.me/locked#fixture','http://piggo.me/locked'])assert.equal(await inspectPiggoIdleUnlock({url:()=>url}),null);
});

test('unlock review rejects each changed or ambiguous control, hidden extras, CAPTCHA, OTP and foreign form destinations',async()=>{
  for(const options of [{captcha:true},{otp:true},{iframe:true},{loading:true},{extra:[{type:'hidden'}]},
    {action:'https://foreign.example/locked'},{action:'/locked?next=1'},{target:'_blank'}]){
    const dom=piggoLoginDom({unlock:true,...options});
    assert.equal((await inspectPiggoIdleUnlock({url:()=> 'https://piggo.me/locked',evaluate:dom.evaluate})).reviewed,false,JSON.stringify(options));
  }
  for(const mutate of [dom=>{delete dom.form.attrs.class;},dom=>{dom.root.children.push(dom.form);},
    dom=>{delete dom.username.attrs.readonly;},dom=>{dom.username.attrs.class='other';},dom=>{dom.username.attrs.type='hidden';},
    dom=>{dom.username.attrs.name='other';},dom=>{dom.username.attrs.autocomplete='other';},dom=>{dom.username.attrs.tabindex='0';},
    dom=>{dom.form.children.push(dom.username);},dom=>{dom.password.attrs.hidden='';},dom=>{dom.password.attrs.readonly='';},
    dom=>{dom.password.attrs.disabled='';},dom=>{dom.password.attrs.name='other';},dom=>{dom.password.attrs.type='text';},
    dom=>{dom.password.attrs.autocomplete='new-password';},dom=>{delete dom.password.attrs.required;},
    dom=>{dom.form.children.push(dom.password);},dom=>{dom.submit.textContent='登录';},dom=>{dom.submit.attrs.disabled='';},
    dom=>{dom.submit.attrs.type='button';},dom=>{dom.form.children.push(dom.submit);},dom=>{dom.submit.attrs.hidden='';}]){
    const dom=piggoLoginDom({unlock:true});mutate(dom);
    assert.equal((await inspectPiggoIdleUnlock({url:()=> 'https://piggo.me/locked',evaluate:dom.evaluate})).reviewed,false,String(mutate));
  }
});

test('idle unlock fills only the password, admits each SRP POST once and persists the shared password_login audit',async t=>{
  const f=loginFixture(t,{unlock:true,replay:true}),result=await recoverPiggoSpaLogin(f.args);
  assert.equal(result.status,'logged_in');assert.equal(result.nativeTwoFactorRecovery.recoveryMode,'idle_unlock');
  assert.equal(result.nativeTwoFactorRecovery.accepted,true);assert.equal(result.nativeTwoFactorRecovery.submitStage,'unlock_accepted');
  assert.equal(result.nativeTwoFactorRecovery.challengePosts,1);assert.equal(result.nativeTwoFactorRecovery.loginPosts,1);
  assert.equal(f.posts,1);assert.equal(f.clicks,1);assert.equal(f.f.launches,0);assert.equal(f.f.contexts.length,1);
  assert.ok(f.fills.length>0&&f.fills.every(selector=>selector.includes('name="password"')));
  const journal=JSON.parse(fs.readFileSync(f.file));assert.equal(journal.attempts.length,1);
  assert.equal(journal.attempts[0].phase,'password_login');assert.equal(journal.attempts[0].state,'accepted');
  assert.equal(result.dailyCheckin.status,'not_signed');assert.equal(result.dailyCheckin.receiptAccepted,true);
  assert.equal(loginHelperOutcome(JSON.stringify(result)).recoveryMode,'idle_unlock');
  assert.doesNotMatch(JSON.stringify(result)+fs.readFileSync(f.file,'utf8'),/WO12_MARKED_CREDENTIAL|synthetic-proof/);
});

test('unlock HTTP/envelope rejection and missing, stale or ambiguous responses keep the proper state and cannot replay',async t=>{
  for(const [options,state] of [
    ...[400,401,403,422].map(status=>[{status},'rejected']),
    [{body:{code:12,msg:'PRIVATE RESPONSE',data:{}}},'rejected'],[{body:{code:'denied',msg:'PRIVATE RESPONSE'}},'rejected'],
    [{status:500},'unknown'],[{status:302},'unknown'],[{stale:true},'unknown'],[{unknown:true},'unknown'],
    [{network:[{me:{user:{id:43}}}]},'unknown'],
  ]){
    const f=loginFixture(t,{unlock:true,...options}),result=await recoverPiggoSpaLogin(f.args);
    assert.equal(result.status,'needs_attention',JSON.stringify(options).slice(0,160));assert.equal(result.nativeTwoFactorRecovery.accepted,false);
    assert.equal(JSON.parse(fs.readFileSync(f.file)).attempts[0].state,state);
    assert.equal((await recoverPiggoSpaLogin(f.args)).nativeTwoFactorRecovery.reason,'daily_recovery_limit');
    assert.equal(f.posts,1);assert.equal(f.reads,1);assert.doesNotMatch(JSON.stringify(result),/PRIVATE RESPONSE|synthetic-proof/);
  }
});

for(const unlock of [false,true])test(`authentication document landing is allowed and remains passive: ${unlock}`,async t=>{
  const f=loginFixture(t,{unlock,landing:true}),result=await recoverPiggoSpaLogin(f.args);
  assert.equal(result.status,'logged_in');assert.equal(result.dailyCheckin.status,'not_signed');
  assert.equal(result.dailyCheckin.submissionAttempted,false);assert.equal(f.f.posts.length,0);
  assert.equal(result.nativeTwoFactorRecovery.recoveryMode,unlock?'idle_unlock':'password_login');
  assert.equal(result.nativeTwoFactorRecovery.loginPagePath,'/');assert.equal(f.posts,1);
  // No clearing the old fields after navigation; the tab/context owns cleanup.
  assert.equal(f.fills.length,unlock?1:2);
});

test('auth landing firewall accepts only the exact top-level GET document and is opt-in',async t=>{
  const f=fixture(t),context=f.createContext(),page={},frame={page:()=>page},child={page:()=>page};page.mainFrame=()=>frame;
  const metadata={isNavigationRequest:()=>true,resourceType:()=> 'document',frame:()=>frame};
  for(const allowAuthLanding of [false,true]){
    const firewall=await installPiggoCalendarFirewall(context,{clock:f.clock,allowAuthLanding});
    assert.equal(await context.request('GET',f.origin+'/',undefined,metadata),allowAuthLanding);
    for(const route of ['/?x=1','/?','/#x','/#','/other','/v1/web/me/lab-unlock/passkey/options'])
      assert.equal(await context.request('GET',f.origin+route,undefined,metadata),false,route);
    for(const change of [{isNavigationRequest:()=>false},{resourceType:()=> 'fetch'},{frame:()=>child}])
      assert.equal(await context.request('GET',f.origin+'/',undefined,{...metadata,...change}),false);
    assert.equal(await context.request('POST',f.origin+'/',{},metadata),false);
    assert.equal(await context.request('GET','https://foreign.example/',undefined,metadata),false);
    await firewall.dispose();
  }
});

for(const unlock of [false,true])for(const missing of ['body','response','envelope','oversized'])
  test(`unavailable ${missing} needs a registered account/day receipt: ${unlock}`,async t=>{
    for(const valid of [true,false]){
      const f=loginFixture(t,{unlock,unknown:!valid,noResponse:missing==='response',
        responseText:missing==='body'?()=>new Promise(()=>{}):undefined,
        body:missing==='envelope'?{}:missing==='oversized'?{code:0,msg:'x'.repeat(100001)}:undefined});
      const result=await recoverPiggoSpaLogin({...f.args,timeouts:{body:25}}),entry=readRecoveryState(f.f.root).attempts[0];
      assert.equal(result.nativeTwoFactorRecovery.accepted,valid);
      assert.equal(result.nativeTwoFactorRecovery.loginEnvelope,'unavailable');
      assert.equal(loginHelperOutcome(JSON.stringify(result)).loginEnvelope,'unavailable');
      assert.equal(entry.state,valid?'accepted':'unknown');assert.ok(entry.finishedAt);
      assert.equal(entry.reason,valid?'authentication_accepted':'authentication_unknown');
      assert.equal(fs.existsSync(path.join(f.f.root,'tmp/piggo-password-login.lock')),false);
      assert.equal((await recoverPiggoSpaLogin(f.args)).nativeTwoFactorRecovery.reason,'daily_recovery_limit');
      assert.equal(f.posts,1);
    }
  });

test('the consume deadline stops a hung readback and late settlement cannot authenticate or submit',async t=>{
  const f=loginFixture(t,{unlock:true});let reads=0,settle;
  const result=await recoverPiggoSpaLogin({...f.args,timeouts:{consume:1500},readHeader:()=>++reads===1
    ?Promise.resolve({status:'login_required',failureCode:'idle_locked'}):new Promise(resolve=>{settle=resolve;})});
  const entry=readRecoveryState(f.f.root).attempts[0];
  assert.equal(result.nativeTwoFactorRecovery.accepted,false);assert.equal(entry.state,'unknown');
  assert.equal(entry.stage,'unlock_post_login_readback');assert.equal(entry.recoveryMode,'idle_unlock');
  assert.equal(entry.reason,'authentication_unknown');assert.ok(entry.finishedAt);
  assert.equal(fs.existsSync(path.join(f.f.root,'tmp/piggo-password-login.lock')),false);
  const finalized=fs.readFileSync(f.file,'utf8');settle({status:'not_signed'});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(fs.readFileSync(f.file,'utf8'),finalized);assert.equal(f.f.posts.length,0);
});

for(const step of ['review','binding','register','close','unroute','dispose'])test(`hung ${step} has a finite bound`,async t=>{
  const f=loginFixture(t,{unlock:true});let reviews=0,binds=0;
  const args={...f.args,timeouts:{review:25,binding:2500,cleanup:25}};
  if(step==='review')args.inspectUnlock=page=>++reviews<4?inspectPiggoIdleUnlock(page):new Promise(()=>{});
  if(step==='binding')args.gate=options=>options.phase==='bind'&&++binds===7?new Promise(()=>{}):f.f.gate(options);
  if(step==='register')args.gate=options=>options.phase==='readback'?new Promise(()=>{}):f.f.gate(options);
  if(step==='close')f.args.page.close=()=>new Promise(()=>{});
  if(step==='unroute')f.args.page.unroute=()=>new Promise(()=>{});
  // The last disposal is authentication's outer firewall (the others are readers).
  if(step==='dispose'){const original=f.context.unroute;let calls=0;f.context.unroute=(...args)=>++calls===3?new Promise(()=>{}):original(...args);}
  const result=await recoverPiggoSpaLogin(args),entry=readRecoveryState(f.f.root).attempts[0];
  assert.ok(entry.finishedAt);assert.equal(entry.state,['close','unroute','dispose'].includes(step)?'accepted':'unknown');
  assert.equal(result.nativeTwoFactorRecovery.accepted,entry.state==='accepted');
  assert.equal(fs.existsSync(path.join(f.f.root,'tmp/piggo-password-login.lock')),false);
});

test('stages are durable before the click returns, compatible with daily guards, and reject extra private fields',async t=>{
  let interrupted;
  const f=loginFixture(t,{unlock:true,afterClick:({file})=>{
    interrupted=JSON.parse(fs.readFileSync(file)).attempts[0];throw Error('synthetic interruption');
  }});
  await recoverPiggoSpaLogin(f.args);
  assert.equal(interrupted.state,'pending');assert.equal(interrupted.stage,'unlock_click');
  assert.equal(interrupted.recoveryMode,'idle_unlock');assert.equal(interrupted.finishedAt,undefined);
  const journal={schemaVersion:1,attempts:[interrupted]};writeRecoveryState(f.f.root,journal);
  assert.equal(attemptedToday(readRecoveryState(f.f.root),{accountKey:'site-default',profileBinding:f.f.profileBinding},interrupted.businessDate,'password_login'),true);
  assert.equal((await recoverPiggoSpaLogin(f.args)).nativeTwoFactorRecovery.reason,'daily_recovery_limit');
  journal.attempts[0].stage='PRIVATE';journal.attempts[0].recoveryMode='PRIVATE';writeRecoveryState(f.f.root,journal);
  assert.equal(readRecoveryState(f.f.root).attempts[0].stage,undefined);
  assert.equal(readRecoveryState(f.f.root).attempts[0].recoveryMode,undefined);
});

test('login and idle unlock consume the same daily password budget in both directions',async t=>{
  for(const unlock of [false,true]){
    const f=loginFixture(t,{unlock}),first=await recoverPiggoSpaLogin(f.args);
    assert.equal(first.nativeTwoFactorRecovery.accepted,true);
    const second=await recoverPiggoSpaLogin({...f.args,readHeader:async()=>({status:'login_required',...(unlock?{}:{failureCode:'idle_locked'})})});
    assert.equal(second.nativeTwoFactorRecovery.reason,'daily_recovery_limit');assert.equal(f.posts,1);assert.equal(f.reads,1);
  }
});

for(const unlock of [false,true])for(const mode of ['submit','passive','checked'])test(`accepted ${unlock?'unlock':'login'} completes its configured calendar flow in the same context: ${mode}`,async t=>{
  const network=mode==='checked'?[{data:calendarData('checked')},{data:calendarData('checked')}]:[];
  const f=loginFixture(t,{unlock,passiveOnly:mode!=='submit',network}),result=await recoverPiggoSpaLogin(f.args);
  const outcome=loginHelperOutcome(JSON.stringify(result)),binding={origin:f.f.origin,accountKey:'site-default',profileBinding:f.f.profileBinding,now:f.f.clock()};
  assert.equal(result.nativeTwoFactorRecovery.accepted,true);assert.equal(f.f.launches,0);assert.equal(f.f.contexts.length,1);
  assert.equal(f.context.closed,false);assert.equal(f.f.posts.length,mode==='submit'?1:0);
  const saved=JSON.parse(fs.readFileSync(path.join(f.f.root,'data/native-pt-attempts.json')));
  if(mode==='submit'){
    assert.equal(saved.attempts.length,1);assert.equal(saved.attempts[0].state,'confirmed');
    assert.equal(authoritativeLoginDailyCheckin('native_saved_password',outcome,binding).status,'signed');
    const phases=f.f.events.filter(value=>['readback','inspect','begin','POST','finish'].includes(value));
    assert.deepEqual(phases.slice(-5),['readback','inspect','begin','POST','finish']);
  }else{
    assert.equal(saved.attempts.length,0);
    assert.equal(piggoLoginDailyCheckin('native_saved_password',outcome,binding).status,mode==='checked'?'already_signed':'not_signed');
    assert.equal(authoritativeLoginDailyCheckin('native_saved_password',outcome,binding)?.status,mode==='checked'?'already_signed':undefined);
  }
});

test('same-session submission uncertainty survives helper projection and blocks another attendance attempt',async t=>{
  const f=loginFixture(t,{unlock:true,passiveOnly:false,post:{error:true}}),result=await recoverPiggoSpaLogin(f.args);
  assert.equal(result.status,'logged_in');assert.equal(result.dailyCheckin.failureCode,'submission_outcome_unknown');
  assert.equal(result.dailyCheckin.retryable,false);assert.equal(f.f.posts.length,1);
  const outcome=loginHelperOutcome(JSON.stringify(result)),binding={origin:f.f.origin,profileBinding:f.f.profileBinding,now:f.f.clock()};
  assert.equal(piggoLoginDailyCheckin('native_saved_password',outcome,binding).failureCode,'submission_outcome_unknown');
  assert.equal(authoritativeLoginDailyCheckin('native_saved_password',outcome,binding),null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.f.root,'data/native-pt-attempts.json'))).attempts[0].state,'submitted');
  await recoverPiggoSpaLogin(f.args);assert.equal(f.f.posts.length,1);
});

for(const unlock of [false,true])for(const mode of ['submit','passive','checked','unknown'])test(`real index consumes the same-session ${unlock?'unlock':'login'} result without deferring: ${mode}`,async t=>{
  const network=mode==='checked'?[{data:calendarData('checked')},{data:calendarData('checked')}]:[];
  const f=loginFixture(t,{unlock,passiveOnly:['passive','checked'].includes(mode),network,
    post:mode==='unknown'?{error:true}:{}}),helper=await recoverPiggoSpaLogin(f.args);
  const out=await runOfflinePiggoIndex(f.f,helper);
  assert.equal(out.calls.length,1);assert.equal(out.report.results.length,1);
  const row=out.report.results[0],expected={submit:'signed',passive:'not_signed',checked:'already_signed',unknown:'needs_attention'}[mode];
  assert.equal(row.status,expected,JSON.stringify(row));assert.notEqual(row.status,'deferred');
  assert.equal(out.code,['submit','checked'].includes(mode)?0:2,out.stderr);
  assert.equal(row.recovery.history[0].login.attempts[0].recoveryMode,unlock?'idle_unlock':'password_login');
  if(mode==='unknown'){assert.equal(row.failureCode,'submission_outcome_unknown');assert.equal(row.retryable,false);}
  assert.equal(f.f.posts.length,['submit','unknown'].includes(mode)?1:0);
});

test('real index keeps submission-marked preflight quarantined and leaves other native sites deferred after login',async t=>{
  const tainted=loginFixture(t),helper={origin:tainted.f.origin,status:'logged_in'};
  const held=await runOfflinePiggoIndex(tainted.f,helper,{preflightChange:{clicked:true}});
  assert.equal(held.report.results[0].failureCode,'submission_outcome_unknown');assert.equal(held.calls.length,0);
  const other=loginFixture(t),out=await runOfflinePiggoIndex(other.f,{status:'logged_in'},{otherOrigin:'https://tracker.example'});
  assert.equal(out.calls.length,1);assert.equal(out.report.results[0].status,'deferred');
  assert.equal(out.report.results[0].loginRecovered,true);
});

test('real index times out a helper tree once and retains unknown login semantics',
  {skip:process.platform!=='win32'?'Windows taskkill dispatch seam required':false},async t=>{
    const f=loginFixture(t),out=await runOfflinePiggoIndex(f.f,{}, {hangHelper:true});
    assert.equal(out.calls.length,1);assert.equal(out.calls[0].timeout,0);
    assert.ok(fs.existsSync(path.join(f.f.root,'tmp/tree-kill.json')));
    assert.equal(out.report.results[0].recovery.history[0].login.attempts[0].status,'timeout');
    assert.equal(out.report.results[0].recovery.history[0].login.succeeded,false);
    const pids=JSON.parse(fs.readFileSync(path.join(f.f.root,'tmp/helper-pids.json')));
    for(const pid of pids)assert.throws(()=>process.kill(pid,0));
  });

test('clickPiggoAttendance waits for delayed Vue button mount before checking count and clicking',async()=>{
  let mounted=false,waited=false,clicked=false;
  const button={
    first(){return this;},
    waitFor:async options=>{assert.equal(options.state,'visible');waited=true;mounted=true;},
    count:async()=>mounted?1:0,
    isVisible:async()=>mounted,
    isEnabled:async()=>mounted,
    innerText:async()=>'签到 · +10',
    click:async()=>{clicked=true;},
  };
  const page={url:()=>'https://piggo.me/calendar',locator:selector=>{assert.equal(selector,'.cal-page .cal-att button.cal-att-pill.act');return button;}};
  await clickPiggoAttendance(page);
  assert.equal(waited,true);assert.equal(clicked,true);
});

test('same-session PigGo submission_outcome_unknown preserves only fixed sanitized stage diagnostics',async t=>{
  const httpFail=loginFixture(t,{unlock:true,passiveOnly:false,post:{options:{status:502}}});
  const res502=await recoverPiggoSpaLogin(httpFail.args);
  assert.equal(res502.status,'logged_in');
  assert.equal(res502.dailyCheckin.failureCode,'submission_outcome_unknown');
  assert.equal(res502.dailyCheckin.checkinStage,'post_http_status');
  assert.equal(res502.dailyCheckin.checkinHttpStatus,502);
  assert.equal(res502.dailyCheckin.firewallUsed,true);
  const out502=loginHelperOutcome(JSON.stringify(res502));
  assert.equal(out502.dailyCheckin.checkinStage,'post_http_status');
  assert.equal(out502.dailyCheckin.checkinHttpStatus,502);
  assert.equal(out502.dailyCheckin.firewallUsed,true);

  const blocked=loginFixture(t,{unlock:true,passiveOnly:false,post:{body:{ymd:'2026-11-01',extra:1}}});
  const resBlocked=await recoverPiggoSpaLogin(blocked.args);
  assert.equal(resBlocked.dailyCheckin.failureCode,'submission_outcome_unknown');
  assert.equal(resBlocked.dailyCheckin.checkinStage,'post_blocked');
  assert.equal(resBlocked.dailyCheckin.firewallUsed,false);

  const dirty=loginHelperOutcome(JSON.stringify({
    origin:'https://piggo.me',status:'logged_in',
    dailyCheckin:{origin:'https://piggo.me',accountKey:'site-default',profileBinding:'a'.repeat(64),nativeGate:true,
      status:'needs_attention',failureCode:'submission_outcome_unknown',submissionAttempted:true,
      checkinStage:'PRIVATE STAGE',checkinHttpStatus:999,firewallUsed:'yes'},
  }));
  assert.equal(dirty.dailyCheckin.checkinStage,undefined);
  assert.equal(dirty.dailyCheckin.checkinHttpStatus,undefined);
  assert.equal(dirty.dailyCheckin.firewallUsed,undefined);
});

test('Recover-NativeLogin finally cleanup guards HasExited and matches exact --user-data-dir profile',()=>{
  const source=fs.readFileSync(new URL('../scripts/Recover-NativeLogin.ps1',import.meta.url),'utf8');
  const finallyBlock=source.slice(source.lastIndexOf('finally {'));
  assert.match(finallyBlock,/-not \$process\.HasExited/);
  assert.match(finallyBlock,/try\s*\{[\s\S]*CloseMainWindow\(\)[\s\S]*\}\s*catch\s*\{\}/);
  assert.match(finallyBlock,/if\s*\(\$targets\.Count -gt 0\)/);
  assert.doesNotMatch(source,/CommandLine -like "\*\$profilePath\*"/);
  assert.match(source,/function Test-ChromeProcessUsesProfile/);
  assert.match(source,/\[regex\]::Escape/);
});

test('installPiggoCalendarFirewall absorbs close-race route/WebSocket rejections and fails closed on frame errors',async t=>{
  const f=fixture(t);
  let routeHandler,wsHandler;
  const context={
    route:async(_pattern,handler)=>{routeHandler=handler;},
    routeWebSocket:async(_pattern,handler)=>{wsHandler=handler;},
    unroute:async()=>{throw new Error('Target page, context or browser has been closed');},
  };
  const firewall=await installPiggoCalendarFirewall(context,{clock:f.clock,allowAuthLanding:true});
  let aborted=0,continued=0;
  await routeHandler({
    request:()=>({url:()=>'https://foreign.example/x',method:()=>'GET'}),
    abort:async()=>{aborted++;throw new Error('Target page, context or browser has been closed');},
    continue:async()=>{continued++;},
  });
  assert.equal(aborted,1);assert.equal(continued,0);

  // Throwing request.frame() on authLanding must fail closed (abort, never continue or reject).
  aborted=0;continued=0;
  await routeHandler({
    request:()=>({url:()=>'https://piggo.me/',method:()=>'GET',isNavigationRequest:()=>true,resourceType:()=>'document',
      frame:()=>{throw new Error('Frame for this navigation request is not available');}}),
    abort:async()=>{aborted++;},
    continue:async()=>{continued++;},
  });
  assert.equal(aborted,1);assert.equal(continued,0);

  let wsClosed=0;
  await wsHandler({close:async()=>{wsClosed++;throw new Error('Target closed');}});
  assert.equal(wsClosed,1);
  await firewall.dispose();

  // If routeWebSocket fails during install, the HTTP route must be rolled back.
  let rolledBack=false;
  const brokenContext={
    route:async()=>{},
    routeWebSocket:async()=>{throw new Error('ws install failed');},
    unroute:async()=>{rolledBack=true;},
  };
  await assert.rejects(()=>installPiggoCalendarFirewall(brokenContext,{clock:f.clock}),/ws install failed/);
  assert.equal(rolledBack,true);
});

test('loginHelperOutcome projects only fixed sanitized helperStage and bounded helperExitCode',()=>{
  const ok=loginHelperOutcome(JSON.stringify({
    origin:'https://piggo.me',status:'failed',helperStage:'piggo_helper_nonzero',helperExitCode:1,
  }));
  assert.equal(ok.status,'failed');
  assert.equal(ok.helperStage,'piggo_helper_nonzero');
  assert.equal(ok.helperExitCode,1);

  const dirty=loginHelperOutcome(JSON.stringify({
    origin:'https://piggo.me',status:'failed',helperStage:'unlisted_custom_stage',helperExitCode:9999999999999,
  }));
  assert.equal(dirty.helperStage,undefined);
  assert.equal(dirty.helperExitCode,undefined);

  const loggedIn=loginHelperOutcome(JSON.stringify({
    origin:'https://piggo.me',status:'logged_in',helperExitCode:0,
  }));
  assert.equal(loggedIn.helperExitCode,undefined);
});

test('Recover-NativeLogin enforces UTF-8 stdio encoding so odd-byte Chinese JSON survives CP936 consoles',()=>{
  const source=fs.readFileSync(new URL('../scripts/Recover-NativeLogin.ps1',import.meta.url),'utf8');
  assert.match(source,/\$start\.StandardOutputEncoding\s*=\s*\[System\.Text\.UTF8Encoding\]::new\(\$false\)/);
  assert.match(source,/\$start\.StandardErrorEncoding\s*=\s*\[System\.Text\.UTF8Encoding\]::new\(\$false\)/);
  assert.match(source,/\[Console\]::OutputEncoding\s*=\s*\$utf8NoBom/);
  assert.match(source,/\$OutputEncoding\s*=\s*\$utf8NoBom/);
});

test('submitPiggoCalendar verifies compact code=0 POST responses via read-only calendar readback while rejecting non-zero codes',async t=>{
  const compact=loginFixture(t,{unlock:true,passiveOnly:false,post:{data:{code:0,msg:'ok',data:{bonus:10}}}});
  const compactResult=await recoverPiggoSpaLogin(compact.args);
  assert.equal(compactResult.status,'logged_in');
  assert.equal(compactResult.dailyCheckin.status,'signed');
  assert.equal(compactResult.dailyCheckin.confirmationState,'confirmed');
  assert.equal(compact.f.posts.length,1);

  const rejected=loginFixture(t,{unlock:true,passiveOnly:false,post:{data:{code:40001,msg:'failed',data:null}}});
  const rejectedResult=await recoverPiggoSpaLogin(rejected.args);
  assert.equal(rejectedResult.status,'logged_in');
  assert.equal(rejectedResult.dailyCheckin.failureCode,'submission_outcome_unknown');
  assert.equal(rejectedResult.dailyCheckin.checkinStage,'post_body_status');
  assert.equal(rejectedResult.dailyCheckin.checkinHttpStatus,200);
  assert.equal(rejectedResult.dailyCheckin.checkinApiCode,40001);
  assert.equal(rejected.f.posts.length,1);

  const stillUnsigned=loginFixture(t,{unlock:true,passiveOnly:false,post:{data:calendarData('today')}});
  const unsignedResult=await recoverPiggoSpaLogin(stillUnsigned.args);
  assert.equal(unsignedResult.status,'logged_in');
  assert.equal(unsignedResult.dailyCheckin.failureCode,'submission_outcome_unknown');
  assert.equal(unsignedResult.dailyCheckin.checkinStage,'post_body_status');
});

test('PigGo HTTP 422 extracts sanitized site_captcha, wiki_unread gate and numeric codes without leaking raw messages',async t=>{
  const captcha=loginFixture(t,{
    unlock:true,passiveOnly:false,
    post:{options:{status:422},data:{code:422,msg:'private captcha detail',data:{site_captcha:true}}},
  });
  const captchaRes=await recoverPiggoSpaLogin(captcha.args);
  assert.equal(captchaRes.status,'logged_in');
  assert.equal(captchaRes.dailyCheckin.status,'needs_attention');
  assert.equal(captchaRes.dailyCheckin.failureCode,'submission_outcome_unknown');
  assert.equal(captchaRes.dailyCheckin.checkinStage,'post_http_status');
  assert.equal(captchaRes.dailyCheckin.checkinHttpStatus,422);
  assert.equal(captchaRes.dailyCheckin.checkinApiCode,422);
  assert.equal(captchaRes.dailyCheckin.checkinSiteCaptcha,true);
  assert.match(captchaRes.dailyCheckin.reason,/人机验证/);
  assert.doesNotMatch(JSON.stringify(captchaRes),/private captcha detail/);
  const captchaOut=loginHelperOutcome(JSON.stringify(captchaRes));
  assert.equal(captchaOut.dailyCheckin.checkinSiteCaptcha,true);
  assert.equal(captchaOut.dailyCheckin.checkinApiCode,422);
  assert.match(captchaOut.dailyCheckin.reason,/人机验证/);

  const wikiUnread=loginFixture(t,{
    unlock:true,passiveOnly:false,
    post:{options:{status:422},data:{code:422,msg:'private wiki title',data:{code:'wiki_unread',wiki_gate:{slug:'rules-general'}}}},
  });
  const wikiRes=await recoverPiggoSpaLogin(wikiUnread.args);
  assert.equal(wikiRes.status,'logged_in');
  assert.equal(wikiRes.dailyCheckin.status,'needs_attention');
  assert.equal(wikiRes.dailyCheckin.failureCode,'notice_acknowledgement_required');
  assert.equal(wikiRes.dailyCheckin.checkinStage,'post_http_status');
  assert.equal(wikiRes.dailyCheckin.checkinHttpStatus,422);
  assert.equal(wikiRes.dailyCheckin.checkinApiCode,422);
  assert.equal(wikiRes.dailyCheckin.checkinErrorTag,'wiki_unread');
  assert.doesNotMatch(JSON.stringify(wikiRes),/private wiki title/);
  const wikiOut=loginHelperOutcome(JSON.stringify(wikiRes));
  assert.equal(wikiOut.dailyCheckin.failureCode,'notice_acknowledgement_required');
  assert.equal(wikiOut.dailyCheckin.checkinErrorTag,'wiki_unread');
  assert.equal(wikiOut.dailyCheckin.checkinApiCode,422);

  const captchaOverGate=loginFixture(t,{
    unlock:true,passiveOnly:false,
    post:{options:{status:422},data:{code:'notice_unread',site_captcha:true,msg:'人机验证失败'}},
  });
  const captchaOverGateRes=await recoverPiggoSpaLogin(captchaOverGate.args);
  assert.equal(captchaOverGateRes.dailyCheckin.failureCode,'submission_outcome_unknown');
  assert.equal(captchaOverGateRes.dailyCheckin.checkinSiteCaptcha,true);
  assert.equal(captchaOverGateRes.dailyCheckin.checkinErrorTag,'notice_unread');
  assert.match(captchaOverGateRes.dailyCheckin.reason,/人机验证/);

  const bodyNotice=loginFixture(t,{
    unlock:true,passiveOnly:false,
    post:{options:{status:200},data:{code:'notice_unread',msg:'unread notice',data:null}},
  });
  const bodyNoticeRes=await recoverPiggoSpaLogin(bodyNotice.args);
  assert.equal(bodyNoticeRes.dailyCheckin.failureCode,'notice_acknowledgement_required');
  assert.equal(bodyNoticeRes.dailyCheckin.checkinStage,'post_body_status');
  assert.equal(bodyNoticeRes.dailyCheckin.checkinErrorTag,'notice_unread');

  const dirty=loginHelperOutcome(JSON.stringify({
    origin:'https://piggo.me',status:'logged_in',
    dailyCheckin:{
      origin:'https://piggo.me',accountKey:'site-default',profileBinding:'a'.repeat(64),nativeGate:true,
      status:'needs_attention',failureCode:'submission_outcome_unknown',submissionAttempted:true,
      checkinApiCode:1e12,checkinErrorTag:'User123Bad',checkinSiteCaptcha:'true',
      checkinBlockedPaths:['/v1/web/auth/ws-ticket','/v1/web/users/12345','/other/path','/v1/web/auth/ws-ticket'],
    },
  }));
  assert.equal(dirty.dailyCheckin.checkinApiCode,undefined);
  assert.equal(dirty.dailyCheckin.checkinErrorTag,undefined);
  assert.equal(dirty.dailyCheckin.checkinSiteCaptcha,undefined);
  assert.deepEqual(dirty.dailyCheckin.checkinBlockedPaths,['/v1/web/auth/ws-ticket']);
});

test('installPiggoCalendarFirewall records only sanitized same-origin /v1/web alpha paths',async t=>{
  const f=fixture(t);
  let routeHandler;
  const context={
    route:async(_pattern,handler)=>{routeHandler=handler;},
    routeWebSocket:async()=>{},
    unroute:async()=>{},
  };
  const firewall=await installPiggoCalendarFirewall(context,{clock:f.clock});
  const call=async(url,method='GET')=>{
    await routeHandler({
      request:()=>({url:()=>url,method:()=>method,isNavigationRequest:()=>false,resourceType:()=>'fetch',postDataJSON:()=>null}),
      abort:async()=>{},
      continue:async()=>{},
    });
  };
  await call('https://piggo.me/v1/web/auth/ws-ticket');
  await call('https://piggo.me/v1/web/users/998877');
  await call('https://evil.example/v1/web/secret');
  await call('https://piggo.me/v1/web/calendar/extra','POST');
  await call('https://piggo.me/v1/web/auth/ws-ticket');
  assert.deepEqual(firewall.blockedApiPaths,['/v1/web/auth/ws-ticket','/v1/web/calendar/extra']);
});
