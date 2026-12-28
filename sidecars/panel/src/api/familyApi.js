/**
 * @fileoverview Team / Family Board transport API (`familyApi.js`).
 */

import { callSidecarApiWithCompatibility } from '../core/httpClient.js';

export function requestFamilyBoard(
  { period = 'today', groupId = '', refresh = false } = {},
  context
) {
  const qs = new URLSearchParams();
  if (period) qs.set('period', String(period));
  if (groupId) qs.set('groupId', String(groupId));
  if (refresh) qs.set('refresh', '1');
  const query = qs.toString();
  const path = query ? `/api/family?${query}` : '/api/family';
  return callSidecarApiWithCompatibility(path, {
    method: 'GET',
    compatibilityBody: {
      __familyAction: 'get',
      payload: {
        period: String(period || 'today'),
        groupId: String(groupId || ''),
        refresh: Boolean(refresh),
      },
    },
    context,
    businessResult: true,
  });
}

export function postFamilyAction(payload = {}, context) {
  const body = payload && typeof payload === 'object' ? { ...payload } : {};
  const action = String(body.action || '').trim();
  return callSidecarApiWithCompatibility('/api/family', {
    method: 'POST',
    body,
    compatibilityBody: {
      __familyAction: action,
      payload: body,
    },
    context,
    businessResult: true,
  });
}
