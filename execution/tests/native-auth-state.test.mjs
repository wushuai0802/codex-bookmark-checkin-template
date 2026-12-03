import assert from 'node:assert/strict';
import test from 'node:test';
import {piggoPasswordLoginEnabled,guardHddolbyPasswordAutofill} from '../src/native-pt-two-factor.mjs';

test('the SPA parent login still requires the exact PigGo private opt-in',()=>{
  const origin='https://piggo.me',opt={enabled:true,reviewed:true,provider:'bitwarden',allowPasswordLogin:true};
  const config={nativePtTwoFactorRecovery:{[origin]:opt}};
  assert.equal(piggoPasswordLoginEnabled(config,origin),true);
  assert.equal(piggoPasswordLoginEnabled(config,'https://other.example'),false);
  for(const change of [{enabled:false},{reviewed:false},{provider:'other'},{allowPasswordLogin:false}])
    assert.equal(piggoPasswordLoginEnabled({nativePtTwoFactorRecovery:{[origin]:{...opt,...change}}}),false);
});

test('HDDolby autofill cannot submit login or attendance before its consumer takes ownership',async()=>{
  const origin='https://www.uhddolby.com';let handler;
  const page={route:async(_pattern,route)=>{handler=route;}};
  await guardHddolbyPasswordAutofill(page,origin);
  for(const [method,url,allowed] of [['POST',origin+'/takelogin.php',false],['GET',origin+'/takelogin.php',false],
    ['GET',origin+'/attendance.php',false],['POST',origin+'/other',false],['GET',origin+'/index.php',true],
    ['GET',origin+'/login.php',true],['HEAD',origin+'/login.php',true],['GET','https://static.example/asset.js',true]]){
    let continued=false,aborted=false;
    await handler({request:()=>({url:()=>url,method:()=>method}),continue:async()=>{continued=true;},abort:async()=>{aborted=true;}});
    assert.equal(continued,allowed);assert.equal(aborted,!allowed);
  }
  for(const origin of ['https://piggo.me','https://other.example',undefined])
    await assert.rejects(()=>guardHddolbyPasswordAutofill(page,origin),/origin rejected/);
});
