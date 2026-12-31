import { randomUUID } from 'node:crypto';
import { after } from 'next/server.js';
import { getSolapiConfig } from './solapiAdapter.js';
import { buildRows, isId } from './messageHistoryCore.js';
import { scopeRows, saveRows } from './messageHistoryStore.js';

// Never await history in a sender, never retry a send. Errors contain no payload or phone.
export function observeHistory(db, payload, result = {}, request, authoritative = false) {
  try {
    if (!db || !payload || payload.isTest || payload.actualSend === false ||
        /^template-test:/.test(payload.idempotencyKey || '')) return;
    const context = payload.historyContext || historyContext(request, payload);
    const record = async () => {
      try {
        const rows = buildRows(payload, result, {
          attempt:isId(context.attempt) ? context.attempt : randomUUID(),
          source:context.source, templateId:result.requestBodyPreview
            ? getSolapiConfig(payload.reportType, payload.noticeCategory).templateId : null,
        });
        const scoped = await scopeRows(db, rows, {...payload, historyContext:context});
        await saveRows(db, scoped, !authoritative);
      } catch { console.warn('[message-history] audit write unavailable'); }
    };
    try { after(record); } catch { void record(); }
  } catch { console.warn('[message-history] audit unavailable'); }
}

export function historyContext(request, payload) {
  try {
    const automatic = /^https?:\/\/internal[/:]/.test(request?.url || '') ||
      /예약|자동/.test(payload.requestedBy || '');
    return { attempt:randomUUID(), cohort:request?.headers?.get?.('x-beyond-cohort-id') || null,
      source:payload.metadata?.sourceType || (automatic ? 'scheduled' : 'manual') };
  } catch { return {}; }
}

export function observeBlocked(db, request, payload, message, duplicate = false) {
  observeHistory(db, payload, { ok:false, status:'failed', duplicate, message }, request);
}

// Keep the original sender's return value and exceptions. A late webhook can
// replace its own transport-unknown row, without re-dispatching the message.
export async function trackedWebhook(db, request, payload, dispatch) {
  const outbound = {...payload, historyContext:historyContext(request, payload)};
  try {
    const result = await dispatch(outbound);
    const raw = result?.raw || result?.body || result?.response;
    if (!raw?.historyObserved) {
      observeHistory(db, outbound, raw && typeof raw === 'object' ? raw : result, request);
    }
    return result;
  } catch (error) {
    observeHistory(db, outbound, {errorCode:'WEBHOOK_REQUEST_ERROR', message:'발송 서버 응답 미확인'}, request);
    throw error;
  }
}
