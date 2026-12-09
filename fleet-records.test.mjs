import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { activityRows, checklistHistory, includePendingActivity } from './fleet-records.js';

const store = { vehicles: { van: { status: 'available', keyStatus: 'atFrontDesk' } } };
const copy = value => structuredClone(value);
const snapshot = value => ({ exists: () => value != null, val: () => copy(value) });
let serial = 0;
let failPublication = false;
let rejectTransition = false;

function put(root, path, value) {
  const parts = path.split('/');
  let cursor = root;
  for (const part of parts.slice(0, -1)) cursor = cursor[part] ||= {};
  if (value === null) delete cursor[parts.at(-1)];
  else cursor[parts.at(-1)] = copy(value);
}

globalThis.firebase = {
  ref: (_db, path = '') => path,
  push: () => ({ key: 'event-' + ++serial }),
  get: async path => snapshot(path.split('/').reduce((value, part) => value?.[part], store)),
  runTransaction: async (path, change) => {
    if (rejectTransition) throw Error('Write refused');
    change(null);
    const before = path.split('/').reduce((value, part) => value?.[part], store);
    const after = change(copy(before));
    if (after === undefined) return { committed: false, snapshot: snapshot(before) };
    put(store, path, after);
    return { committed: true, snapshot: snapshot(after) };
  },
  update: async (_root, updates) => {
    if (failPublication) throw Error('Publication interrupted');
    for (const [path, value] of Object.entries(updates)) put(store, path, value);
  }
};
async function shim(name, workflowUrl) {
  const source = (await readFile(new URL(name, import.meta.url), 'utf8'))
    .replace(/import \{ ([^\n]+) \} from 'https:[^']+';/, 'const { $1 } = globalThis.firebase;')
    .replaceAll('./fleet-workflow.js?activity=1', workflowUrl || '')
    .replaceAll('./fleet-records.js', new URL('./fleet-records.js', import.meta.url).href)
    .replaceAll('./fleet-alerts.js', new URL('./fleet-alerts.js', import.meta.url).href);
  return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
}
const api = await import(await shim('./fleet-activity.js', await shim('./fleet-workflow.js')));
const driver = 'driver@example.test';
const rival = 'another@example.test';
const responses = [{ question: 'Brakes', status: 'functional' }];
const logs = () => Object.values(store.vehicleLogs?.van || {});
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

const competing = await Promise.allSettled([driver, rival].map(email => api.claimKey({}, 'van', email)));
assert.deepEqual(competing.map(result => result.status), ['fulfilled', 'rejected']);
assert.equal(store.vehicles.van.keyHeldBy, driver);
assert.equal(logs().filter(row => row.action === 'keyPickedUp').length, 1);
await api.completeChecklist({}, 'van', driver, responses);
assert.equal(Object.keys(store.checklistLogs.van).length, 1);
assert.deepEqual(store.fleetAlerts || {}, {});

rejectTransition = true;
await assert.rejects(api.signOutVehicle({}, 'van', driver), /Write refused/);
assert.equal(store.vehicles.van.status, 'available');
assert.equal(logs().some(row => row.action === 'signedOut'), false);
rejectTransition = false;

failPublication = true;
const results = await Promise.allSettled([driver, driver, rival].map(email => api.signOutVehicle({}, 'van', email)));
assert.equal(results[0].value.outcome, 'signedOut');
assert.equal(results[1].value.outcome, 'alreadySignedOut');
assert.equal(results[2].status, 'rejected');
await nextTurn();
const pending = Object.entries(store.vehicles.van.pendingActivity);
assert.equal(pending.length, 1);
const [id, event] = pending[0];
assert.equal(store.vehicles.van.status, 'signedOut');
assert.equal(event.action, 'signedOut');
assert.equal(event.userEmail, driver);
assert.equal(logs().some(row => row.action === 'signedOut'), false);
const visible = includePendingActivity('vehicleLogs', store.vehicleLogs, store.vehicles);
assert.deepEqual(visible.van[id], event);
failPublication = false;
await Promise.all([api.publishActivity({}, 'van', id, event), api.publishActivity({}, 'van', id, event)]);
assert.deepEqual(store.vehicleLogs.van[id], event);
assert.equal(Object.keys(store.vehicles.van.pendingActivity).length, 0);
assert.equal(logs().filter(row => row.action === 'signedOut').length, 1);

await api.returnVehicle({}, 'van', driver, 'Check windshield');
await api.returnKey({}, 'van', driver);
assert.equal(Object.values(store.maintenanceLogs.van)[0].comment, 'Check windshield');
assert.equal(Object.values(store.fleetAlerts)[0].type, 'maintenance');
assert.equal(logs().length, 5);

const repair = { question: 'Supplies', status: 'needsRepair', missingItems: ['Oil'] };
const oldReport = { userEmail: driver, timestamp: 100, repairItems: ['Supplies: missing Oil'] };
const oldTrip = { userEmail: driver, timestamp: 110, action: 'signedOut', checklistCompleted: true, checklistResponses: [repair] };
const newId = 'linked';
const newTrip = { ...oldTrip, action: 'checklistCompleted', timestamp: 121, checklistItemCount: 1 };
const historical = checklistHistory({
  van: { report: oldReport, standalone: { ...oldReport, timestamp: 140 }, [newId]: activityRows(newTrip).checklistLogs }
}, { van: { trip: oldTrip, [newId]: newTrip, clean: { ...oldTrip, timestamp: 130, checklistResponses: responses },
  signOutOnly: { action: 'signedOut' } } });
assert.deepEqual(Object.keys(historical.van).sort(), ['clean', 'linked', 'report', 'standalone']);
assert.deepEqual(historical.van.report.repairItems, ['Supplies: missing Oil']);
assert.equal(historical.van.clean.checklistItemCount, 1);
const separateTrips = checklistHistory({ van: { older: oldReport } }, {
  van: { later: { ...oldTrip, timestamp: oldReport.timestamp + 24 * 60 * 60 * 1000 } }
});
assert.deepEqual(Object.keys(separateTrips.van).sort(), ['later', 'older']);
console.log('Fleet activity, interrupted publication, concurrency and historical checklist tests passed.');
