/**
 * @fileoverview GitHub Silent Material Sync transport API (`gitSyncApi.js`).
 */

import { callSidecarApiWithCompatibility } from '../core/httpClient.js';

export function requestGitSyncState(context) {
  return callSidecarApiWithCompatibility('/api/git-sync', {
    method: 'GET',
    compatibilityBody: {
      __gitSyncAction: 'get',
      payload: {},
    },
    context,
    businessResult: true,
  });
}

export function postGitSyncAction(payload = {}, context) {
  const body = payload && typeof payload === 'object' ? { ...payload } : {};
  const action = String(body.action || '').trim();
  return callSidecarApiWithCompatibility('/api/git-sync', {
    method: 'POST',
    body,
    compatibilityBody: {
      __gitSyncAction: action,
      payload: body,
    },
    context,
    businessResult: true,
  });
}
