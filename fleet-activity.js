import { ref, push, update, runTransaction } from 'https://www.gstatic.com/firebasejs/10.12.5/firebase-database.js';
import * as workflow from './fleet-workflow.js?activity=1';
import { activityRows } from './fleet-records.js';
import { FLEET_ALERT_TYPE } from './fleet-alerts.js';

export { WORKFLOW_STAGE, getVehicleState } from './fleet-workflow.js?activity=1';

const publishing = new Map();

export function publishActivity(db, vehicle, id, entry) {
  const key = `${vehicle}/${id}`;
  if (publishing.has(key)) return publishing.get(key);
  const task = copyActivity(db, vehicle, id, entry).catch(error => {
    console.warn('Vehicle activity is saved and awaiting publication.', vehicle, id, error.message);
  }).finally(() => publishing.delete(key));
  publishing.set(key, task);
  return task;
}

async function copyActivity(db, vehicle, id, entry) {
  const rows = activityRows(entry);
  const writes = { [`vehicles/${vehicle}/pendingActivity/${id}`]: null };
  for (const [path, row] of Object.entries(rows)) writes[`${path}/${vehicle}/${id}`] = row;
  const repairs = rows.checklistLogs?.repairItems || [];
  if (repairs.length || rows.maintenanceLogs) {
    writes[`fleetAlerts/${id}`] = {
      type: repairs.length ? FLEET_ALERT_TYPE.CHECKLIST : FLEET_ALERT_TYPE.MAINTENANCE,
      logId: id, vehicle, userEmail: entry.userEmail, timestamp: entry.timestamp,
      summary: repairs.length ? repairs.join(', ') : entry.comment
    };
  }
  // Copy the event and remove its pending copy in one acknowledged write. A
  // disconnected client can retry the same IDs without duplicating any rows.
  await update(ref(db), writes);
}

function recordTransition(db, vehicle, userEmail, action, details = {}) {
  const id = push(ref(db, `vehicleLogs/${vehicle}`)).key;
  let timestamp;
  return async (vehicleRef, transition) => {
    const result = await runTransaction(vehicleRef, current => {
      const next = transition(current);
      if (!next || next === current) return next;
      timestamp ??= Date.now();
      const entry = {
        ...details, action, timestamp, userEmail,
        keyHeldBy: next.keyHeldBy || null, keyStatus: next.keyStatus, workflowStage: next.workflowStage
      };
      return { ...next, pendingActivity: { ...next.pendingActivity, [id]: entry } };
    }, { applyLocally: false });
    if (result.committed) {
      for (const [key, entry] of Object.entries(result.snapshot.val()?.pendingActivity || {})) {
        void publishActivity(db, vehicle, key, entry);
      }
    }
    return result;
  };
}

export function claimKey(db, vehicle, email, source = 'pinkNfc') {
  const action = source === 'testNfc' ? 'testKeyAutoPickedUp' : 'keyPickedUp';
  return workflow.claimKey(db, vehicle, email, source, recordTransition(db, vehicle, email, action, { source }));
}

export function completeChecklist(db, vehicle, email, checklistResponses) {
  const details = { checklistResponses, checklistItemCount: checklistResponses.length };
  return workflow.completeChecklist(db, vehicle, email, recordTransition(db, vehicle, email, 'checklistCompleted', details));
}

export function signOutVehicle(db, vehicle, email) {
  return workflow.signOutVehicle(db, vehicle, email, recordTransition(db, vehicle, email, 'signedOut', { source: 'greenNfc' }));
}

export function returnVehicle(db, vehicle, email, comment) {
  return workflow.returnVehicle(db, vehicle, email, Boolean(comment),
    recordTransition(db, vehicle, email, 'signedIn', comment ? { comment } : {}));
}

export function returnKey(db, vehicle, email, options = {}) {
  const action = options.allowUnused ? 'keyReturnedUnused' : 'keyReturned';
  return workflow.returnKey(db, vehicle, email, options,
    recordTransition(db, vehicle, email, action, { source: options.source || 'pinkNfc' }));
}
