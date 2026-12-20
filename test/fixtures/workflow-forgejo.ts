// The scripted px bundle substitutes only the REST transport. Keep production
// PR discovery, pagination, request construction and response handling.
import assert from 'node:assert/strict';
import { forgejoApiFixture, forgejoAsyncApiFixture } from './forgejo-api.js';
import { publishedRevision } from './handoffs-transport.js';
import { consume } from './workflow-calls.js';

const respond: Parameters<typeof forgejoApiFixture>[0] = (method, route, token, body) => {
  const response = consume(`Forgejo ${method} ${route}`, call => {
    assert.ok('forgejo' in call, 'expected an agent launch');
    assert.equal(method + ' ' + route, call.forgejo);
    if (call.token) { assert.equal(token, call.token); }
    assert.deepEqual(body, publishedRevision(call.body));
    const statusCode = call.status;
    return { statusCode, data: publishedRevision(call.reply), disconnected: call.disconnectAfterAcceptance };
  });
  const { statusCode, data, disconnected } = response;
  if (disconnected) { throw new Error('Connection closed after acceptance'); }
  return { ok: statusCode >= 200 && statusCode < 300, statusCode, status: 0, data };
};

export const forgejoApi = forgejoApiFixture(respond);
export const forgejoApiAsync = forgejoAsyncApiFixture(respond);
