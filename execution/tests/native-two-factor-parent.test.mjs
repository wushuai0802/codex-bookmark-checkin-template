import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

// Run the actual early parent gate with synthetic receipts and command traps.
// No browser, private configuration, vault or site request is used.
const scripts=fileURLToPath(new URL('../scripts/',import.meta.url));
const quote=value=>String(value).replaceAll("'","''");
const shells=process.platform==='win32'?['powershell.exe','pwsh.exe']:['pwsh'];

function run(shell,extra){
  const command=[
    "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'",
    "$tokens=$null;$errors=$null",
    "$ast=[Management.Automation.Language.Parser]::ParseFile('"+quote(path.join(scripts,'Prepare-NativeWafSession.ps1'))+"',[ref]$tokens,[ref]$errors)",
    "if($errors.Count){throw 'Parent syntax invalid'}",
    "$branch=@($ast.FindAll({param($node)$node -is [Management.Automation.Language.ForEachStatementAst] -and",
    " $node.Extent.Text.StartsWith('foreach ($candidate in $items)')},$true))",
    "if($branch.Count -ne 1){throw 'Actual early candidate gate missing'}",
    "foreach($fnName in @('Get-PiggoLoginRequiredResult','Test-PiggoPasswordRecoveryReady','Test-PiggoSameDaySubmittedIntent','Get-DailyOpenGateDecision','Get-PiggoEligibilityHandoff')){",
    " $fn=$ast.FindAll({param($node)$node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $fnName},$true)[0]",
    " if($null -eq $fn){throw ('Missing helper '+$fnName)}",
    " . ([scriptblock]::Create($fn.Extent.Text))",
    "}",
    "$root='fixture-root';$profile='fixture-profile';$mainFallbackByOrigin=@{}",
    "$config=[pscustomobject]@{powershellExecutable='Invoke-ForbiddenProbe'};$node='Invoke-ForbiddenProbe'",
    "function Invoke-ForbiddenProbe {$script:probes++;throw 'Unexpected native probe'}",
    "function Initialize-NativePtGuard {param($Root,$Origin,$Url,$ProfilePath,[switch]$MainProfile)",
    " $script:inspects++;if($script:inspects -eq 1){return $script:initialUnknown};return $script:afterDecision}",
    "function Invoke-MainChromeReadOnlyFallbackResult {param($Origin,$TimeoutSeconds,$UseMain)",
    " $script:reads++;return $script:readback}",
    "function Register-NativePtReadback {param($Result)$script:registers++;return $script:registration}",
    "function Reset-Fixture([string]$Origin){",
    " $script:origin=$Origin;$script:url=$Origin+'/attendance.php'",
    " $script:inspects=0;$script:reads=0;$script:registers=0;$script:probes=0",
    " $script:eligibleItems=@();$script:preflightResults=@()",
    " $script:items=@([pscustomobject]@{url=$url;action='checkin';profilePath=$profile;waitSeconds=35})",
    " $script:initialUnknown=[pscustomobject]@{status='needs_attention';failureCode='submission_outcome_unknown';",
    "  submissionAttempted=$true;profileBinding=('a'*64);accountKey='site-default'}",
    " $script:NativePtGuard=@{profileBinding=('a'*64);accountKey='site-default'}",
    " $script:afterDecision=$script:initialUnknown",
    " $script:readback=[pscustomobject]@{status='needs_attention';failureCode='two_factor_required';submissionAttempted=$false}",
    " $script:registration=[pscustomobject]@{allow=$true;receiptAccepted=$true}",
    "}",
    extra,
  ].join('\n');
  return JSON.parse(execFileSync(shell,['-NoProfile','-NonInteractive','-EncodedCommand',
    Buffer.from(command,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true,timeout:15000}).trim());
}

for(const shell of shells)test('an unknown intent never starts a secondary PHP probe or authentication ('+shell+')',()=>{
  const rows=run(shell,[
    "$rows=@(foreach($site in @('https://piggo.me','https://hhanclub.net','https://www.uhddolby.com')){",
    " Reset-Fixture $site",
    " . ([scriptblock]::Create($branch[0].Extent.Text))",
    " [pscustomobject]@{eligible=$eligibleItems.Count;results=@($preflightResults);reads=$reads;probes=$probes;registers=$registers;inspects=$inspects}",
    "});ConvertTo-Json -InputObject $rows -Depth 7 -Compress",
  ].join('\n'));
  for(const row of rows){
    assert.equal(row.eligible,0);assert.equal(row.results.length,1);assert.equal(row.reads,1);
    assert.equal(row.probes,0);assert.equal(row.registers,0);assert.equal(row.inspects,1);
    assert.equal(row.results[0].failureCode,'submission_outcome_unknown');
    assert.equal(row.results[0].submissionAttempted,true);
  }
});

for(const shell of shells)test('the early gate still requires registered passive proof and the normal guard decision ('+shell+')',()=>{
  const rows=run(shell,[
    "$rows=@(foreach($case in @('unsigned','signed','save_denied','inspect_unknown')){",
    " Reset-Fixture 'https://piggo.me'",
    " $script:readback=[pscustomobject]@{url=$origin+'/calendar';status='not_signed';submissionAttempted=$false;",
    "  accountKey='site-default';profileBinding=('a'*64);evidence=[pscustomobject]@{authoritative=$true};readbackReceipt=[pscustomobject]@{}}",
    " $script:afterDecision=$null",
    " if($case -eq 'signed'){",
    "  $readback.status='already_signed';$script:afterDecision=[pscustomobject]@{status='already_signed';submissionAttempted=$false;evidence=$readback.evidence}",
    " }",
    " if($case -eq 'save_denied'){$registration.allow=$false;$registration.receiptAccepted=$false}",
    " if($case -eq 'inspect_unknown'){$script:afterDecision=$script:initialUnknown}",
    " . ([scriptblock]::Create($branch[0].Extent.Text))",
    " [pscustomobject]@{case=$case;eligible=$eligibleItems.Count;results=@($preflightResults);probes=$probes;registers=$registers;inspects=$inspects}",
    "});ConvertTo-Json -InputObject $rows -Depth 7 -Compress",
  ].join('\n'));
  for(const row of rows){
    assert.equal(row.probes,0);assert.equal(row.registers,1);
    if(row.case==='unsigned'){assert.equal(row.eligible,1);assert.equal(row.results.length,0);}
    else if(row.case==='signed'){
      assert.equal(row.eligible,0);assert.equal(row.results[0].status,'already_signed');
      assert.equal(row.results[0].submissionAttempted,false);
    }else{
      assert.equal(row.eligible,0);assert.equal(row.results[0].failureCode,'submission_outcome_unknown');
      assert.equal(row.results[0].submissionAttempted,true);
    }
    assert.equal(row.inspects,row.case==='save_denied'?1:2);
  }
});
