import test from 'node:test';
import assert from 'node:assert/strict';
import { refreshGatewayGrant, renewalPolicy } from '../src/gateway-grant.js';
import { ServiceError } from '../src/types.js';

const legacy = { subject:'a', sealed:'fixture', expires:86400000 };
const current = { subject:'a', sealed:'fixture', renewal:renewalPolicy };
const identify = async () => 'owner';
const refresh = async () => 'synthetic';

test('gateway: legacy requires explicit verified upgrade; renewable refreshes on demand after 24 h', async () => {
    let writes=0, calls=0;
    const migrate=async () => { writes++; };
    await refreshGatewayGrant(legacy,'a','owner',refresh,identify,undefined,()=>0);
    await refreshGatewayGrant(legacy,'a','owner',refresh,identify,migrate,()=>1);
    assert.equal(writes,1);
    for(const days of [1,2,30,365]) {
        const result=await refreshGatewayGrant(current,'a','owner',async () => String(++calls),identify,migrate,()=>days*86400000);
        assert.equal(result,String(calls));
    }
    assert.deepEqual([writes,calls],[1,4]);
});

test('gateway: never revive expired or malformed grants or migrate across accounts', async () => {
    const unexpected=async ():Promise<never> => assert.fail('unexpected call');
    for(const invalid of [undefined,legacy,{...current,subject:'b'},{...current,expires:0},
        {...current,renewal:undefined},{...current,renewal:'unknown'}]) {
        await assert.rejects(refreshGatewayGrant(invalid,'a','owner',unexpected,identify,unexpected,()=>legacy.expires),
            /lab_consent_required/);
    }
    await assert.rejects(refreshGatewayGrant(legacy,'a','other',refresh,identify,unexpected,()=>0),/google_identity_unavailable/);
    let now=0;
    await assert.rejects(refreshGatewayGrant(legacy,'a','owner',refresh,identify,unexpected,()=>now++*legacy.expires),
        /lab_consent_required/);
    await assert.rejects(refreshGatewayGrant(current,'a','owner',async () => {
        throw new ServiceError('reauthorization_required');
    },unexpected,unexpected),/reauthorization_required/);
});
