import { getCanonicalVehicleName } from './fleet-data.js';

export function inspectionRepairs(responses = []) {
  return Object.values(responses || {}).filter(row => row?.status === 'needsRepair').map(row => {
    const missing = Object.values(row.missingItems || {});
    return missing.length ? `${row.question}: missing ${missing.join(', ')}` : row.question;
  });
}

// The pending copy and the published rows use the same Firebase push ID.
export function activityRows(entry) {
  const { comment, ...history } = entry;
  const rows = { vehicleLogs: history };
  const common = { timestamp: entry.timestamp, userEmail: entry.userEmail };
  if (entry.action === 'checklistCompleted') {
    rows.checklistLogs = {
      ...common, repairItems: inspectionRepairs(entry.checklistResponses),
      checklistItemCount: entry.checklistItemCount || 0
    };
  }
  if (entry.action === 'signedIn' && comment) {
    rows.maintenanceLogs = { ...common, comment };
  }
  return rows;
}

export function includePendingActivity(path, published, vehicles) {
  const logs = { ...published };
  for (const [vehicle, state] of Object.entries(vehicles || {})) {
    if (!state?.pendingActivity) continue;
    let entries;
    for (const [id, activity] of Object.entries(state.pendingActivity)) {
      const row = activityRows(activity)[path];
      if (row && !logs[vehicle]?.[id]) {
        entries ??= { ...logs[vehicle] };
        entries[id] = row;
      }
    }
    if (entries) logs[vehicle] = entries;
  }
  return logs;
}

function repairKey(vehicle, email, items) {
  return JSON.stringify([getCanonicalVehicleName(vehicle), String(email || '').trim().toLowerCase(),
    Object.values(items || {}).map(item => String(item).trim()).sort()]);
}

// Older phones wrote a repair report followed by the completed inspection under
// different IDs. Keep the report's ID so links from existing alerts still work.
const LEGACY_REPORT_PAIR_MS = 5 * 60 * 1000;

export function checklistHistory(reports, activity) {
  const inspections = {};
  const unpaired = new Map();
  for (const [vehicle, entries] of Object.entries(reports || {})) {
    inspections[vehicle] = { ...entries };
    for (const [id, row] of Object.entries(entries)) {
      if (!row || row.checklistItemCount != null || !row.repairItems) continue;
      const key = repairKey(vehicle, row.userEmail, row.repairItems);
      if (!unpaired.has(key)) unpaired.set(key, []);
      unpaired.get(key).push(row.timestamp);
    }
  }
  for (const group of unpaired.values()) group.sort((a, b) => b - a);
  const lastBoundary = new Map();
  const history = Object.entries(activity || {}).flatMap(([vehicle, entries]) =>
    Object.entries(entries).map(([id, row]) => ({ vehicle, id, row }))
  ).filter(({ row }) => row && ['keyPickedUp', 'testKeyAutoPickedUp', 'checklistCompleted', 'signedOut'].includes(row.action))
    .sort((a, b) => a.row.timestamp - b.row.timestamp);
  for (const { vehicle, id, row } of history) {
    const trip = getCanonicalVehicleName(vehicle);
    const since = lastBoundary.get(trip);
    lastBoundary.set(trip, row.timestamp);
    if (row.action !== 'checklistCompleted' && !(row.action === 'signedOut' && (row.checklistCompleted || row.checklistResponses))) continue;
    const entries = inspections[vehicle] ||= {};
    if (entries[id]) continue;
    const repairItems = inspectionRepairs(row.checklistResponses);
    const group = unpaired.get(repairKey(vehicle, row.userEmail, repairItems));
    const earliest = Math.max(since || 0, row.timestamp - LEGACY_REPORT_PAIR_MS);
    const match = group?.findIndex(time => time <= row.timestamp && time >= earliest);
    if (match >= 0) {
      group.splice(match, 1);
      continue;
    }
    entries[id] = {
      timestamp: row.timestamp, userEmail: row.userEmail, repairItems,
      checklistItemCount: Object.values(row.checklistResponses || {}).length
    };
  }
  return inspections;
}
