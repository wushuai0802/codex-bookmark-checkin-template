import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ORIGIN='https://piggo.me';
const day=value=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai'}).format(new Date(value));
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));

// Retain the authentication journal and historical step-up records for the SPA replay guard.
export function readRecoveryState(root){
  const file=path.join(root,'data/bitwarden/recovery-state.json');
  if(!fs.existsSync(file))return {schemaVersion:1,attempts:[]};
  const value=read(file);
  if(value?.schemaVersion!==1||!Array.isArray(value.attempts)||value.attempts.length>4096||
    value.attempts.some(entry=>entry?.origin!==ORIGIN||entry.accountKey!=='site-default'||
      !/^[a-f0-9]{64}$/.test(entry.profileBinding??'')||!['pending','accepted','rejected','unknown'].includes(entry.state)||
      !Number.isFinite(Date.parse(entry.attemptedAt??''))||entry.businessDate!==day(entry.attemptedAt)||
      entry.phase!==undefined&&!['stepup','password_login'].includes(entry.phase)))throw Error('state');
  // Project only the non-secret fields, even if another writer added content.
  return {schemaVersion:1,attempts:value.attempts.map(entry=>({origin:entry.origin,accountKey:entry.accountKey,
    profileBinding:entry.profileBinding,businessDate:entry.businessDate,state:entry.state,attemptedAt:entry.attemptedAt,
    ...(entry.phase?{phase:entry.phase}:{}),
    ...(['password_login','idle_unlock'].includes(entry.recoveryMode)?{recoveryMode:entry.recoveryMode}:{}),
    ...(/^(?:unlock_)?(?:fill|click|login_response|login_response_freshness|login_http_status|post_login_form|post_login_readback|post_login_binding|post_login_receipt|accepted)$/.test(entry.stage??'')?{stage:entry.stage}:{}),
    ...(Number.isFinite(Date.parse(entry.finishedAt??''))?{finishedAt:entry.finishedAt}:{}),
    ...(['authentication_accepted','authentication_rejected','authentication_unknown','authentication_redirected',
      'authentication_http_error','authentication_response_invalid'].includes(entry.reason)?{reason:entry.reason}:{})}))};
}

export function attemptedToday(state,binding,businessDate,phase='stepup'){
  return state.attempts.some(entry=>entry.origin===ORIGIN&&entry.accountKey===binding.accountKey&&
    entry.profileBinding===binding.profileBinding&&entry.businessDate===businessDate&&(entry.phase??'stepup')===phase);
}

export function writeRecoveryState(root,state){
  const file=path.join(root,'data/bitwarden/recovery-state.json'),temp=file+'.'+crypto.randomUUID()+'.tmp';
  fs.mkdirSync(path.dirname(file),{recursive:true});
  try{fs.writeFileSync(temp,JSON.stringify(state,null,2),{mode:0o600});fs.renameSync(temp,file);}
  finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
}

export function piggoPasswordLoginEnabled(config,origin=ORIGIN){
  const opt=config?.nativePtTwoFactorRecovery?.[origin];
  return origin===ORIGIN&&opt?.enabled===true&&opt.reviewed===true&&opt.provider==='bitwarden'&&opt.allowPasswordLogin===true;
}

export async function guardHddolbyPasswordAutofill(page,origin){
  if(origin!=='https://www.uhddolby.com')throw Error('Password autofill origin rejected');
  await page.route('**/*',async route=>{
    const request=route.request();let target;try{target=new URL(request.url());}catch{return route.abort('blockedbyclient');}
    if(target.origin===origin&&(!['GET','HEAD'].includes(request.method())||
      ['/takelogin.php','/attendance.php'].includes(target.pathname)))return route.abort('blockedbyclient');
    return route.continue();
  });
}
