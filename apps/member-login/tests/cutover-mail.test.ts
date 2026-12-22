import {test} from 'node:test';
import assert from 'node:assert/strict';
import {env} from 'cloudflare:workers';
import {sendActivationEmail,sendResetPasswordEmail,sendActivationEmailWithOutcome} from '../src/lib/better-auth-graph-mail.ts';
const testEnv = env as unknown as Record<string, string | undefined>;
test('all Graph email entry points stop before network while paused; lifting restores dispatch path',async()=>{
 let calls=0;const original=globalThis.fetch;
 globalThis.fetch=async()=>{calls++;throw new Error('LOCAL_NETWORK_FENCE');};
 const config={tenantId:'synthetic',clientId:'synthetic',clientSecret:'synthetic',sender:'synthetic@example.invalid'};
 const input={recipient:'test-episode-01@gymfusion.com.au',displayName:'Synthetic',activationUrl:'https://local.invalid/setup',resetUrl:'https://local.invalid/reset'};
 try{
  await assert.rejects(sendActivationEmail(config,input),/ISSUANCE_TEMPORARILY_PAUSED/);
  await assert.rejects(sendResetPasswordEmail(config,input),/ISSUANCE_TEMPORARILY_PAUSED/);
  assert.equal(await sendActivationEmailWithOutcome(config,input),'FAILED_CONFIRMED');assert.equal(calls,0);
  assert.equal(await sendActivationEmailWithOutcome(config,input,{allowTesterUat:true}),'FAILED_CONFIRMED');assert.equal(calls,1);
  testEnv.CREDENTIAL_CUTOVER_STATE='OPEN';
  assert.equal(await sendActivationEmailWithOutcome(config,input),'FAILED_CONFIRMED');assert.equal(calls,2);
 }finally{delete testEnv.CREDENTIAL_CUTOVER_STATE;globalThis.fetch=original;}
});
