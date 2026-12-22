import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mustPauseRequest, isCutoverPaused, cutoverPauseResponse } from '../src/lib/cutover-pause.ts';
for (const host of ['https://portal.gymfusion.com.au','https://alternate.workers.dev','https://internal']) {
  test(`credential/issuance denial across ingress ${host}`, () => {
    for (const path of ['/api/auth/recovery','/api/auth/password-setup/redeem','/api/auth/password-setup/redeem/','/api/auth/password%2Dsetup/redeem','/api/internal/c0/account-provisioning','/api/internal/c0/account-provisioning/','/api/internal/c0/account-provisioning/other','/api/auth/better/reset-password/token','/api/auth/better/change-password','/api/auth/better/set-password','/api/auth/better/request-password-reset','/api/auth/better/send-verification-email','/api/auth/better/unknown','/api/auth/%72ecovery','/api//auth/recovery/']) {
      for (const method of ['GET','POST','PUT','PATCH','DELETE']) {
        const scopedTesterRoute = method === 'POST' && (path === '/api/auth/password-setup/redeem' || path === '/api/internal/c0/account-provisioning');
        assert.equal(mustPauseRequest(new Request(host+path,{method}),undefined),!scopedTesterRoute,`${method} ${path}`);
      }
      assert.equal(mustPauseRequest(new Request(host+path,{method:'POST'}),'OPEN'),false);
    }
  });
}
test('fail closed for absent, malformed and unexpected configuration',()=>{
 for (const value of [undefined,null,'','open','PAUSED',true,{}]) assert.equal(isCutoverPaused(value),true);
 assert.equal(isCutoverPaused('OPEN'),false);
});
test('preserve normal sign-in, session reads, logout and Portal navigation',()=>{
 for (const [path,method] of [['/api/auth/login','POST'],['/api/auth/session','GET'],['/api/auth/logout','POST'],['/api/auth/better/sign-in/email','POST'],['/api/auth/better/get-session','GET'],['/api/auth/better/sign-out','POST'],['/dashboard','GET']]) assert.equal(mustPauseRequest(new Request('https://local'+path,{method}),undefined),false);
});
test('unsupported methods on Better Auth exceptions fail closed',()=>{
 assert.equal(mustPauseRequest(new Request('https://local/api/auth/better/sign-in/email',{method:'GET'}),undefined),true);
});
test('only exact POST tester provisioning and setup redemption pass the route gate',()=>{
 for (const path of ['/api/internal/c0/account-provisioning','/api/auth/password-setup/redeem']) {
  assert.equal(mustPauseRequest(new Request('https://local'+path,{method:'POST'}),'PAUSED'),false);
  for (const method of ['GET','PUT','PATCH','DELETE']) assert.equal(mustPauseRequest(new Request('https://local'+path,{method}),'PAUSED'),true);
 }
 for (const path of ['/api/internal/c0/account-provisioning/extra','/api/auth/password-setup/recovery']) assert.equal(mustPauseRequest(new Request('https://local'+path,{method:'POST'}),'PAUSED'),true);
});
test('generic response does not set cookies or invalidate sessions',async()=>{
 const r=cutoverPauseResponse();assert.equal(r.status,503);assert.equal(r.headers.get('set-cookie'),null);assert.equal(r.headers.get('cache-control'),'no-store');assert.deepEqual(await r.json(),{ok:false,code:'TEMPORARILY_UNAVAILABLE'});
});
