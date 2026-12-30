import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chips, dynamoStore } from '../history.mjs';

const record = (name, visits, at, lat = 48.2) => ({ name, detail: `${name} street`, lat, lon: 16.3 + at / 1000, visits, at });

test('offers the two latest places, then the two most visited of the rest', () => {
  const records = [record('old-favourite', 9, 1), record('second-favourite', 5, 2), record('once', 1, 3), record('latest-but-one', 1, 4), record('latest', 7, 5)];
  assert.deepEqual(
    chips(records, []).map((p) => [p.name, p.kind]),
    [['latest', 'recent'], ['latest-but-one', 'recent'], ['old-favourite', 'frequent'], ['second-favourite', 'frequent']],
  );
});

test('leaves out Home and places nothing is left of', () => {
  const home = { name: 'Home', lat: 48.2, lon: 16.301 };
  const records = [record('near home', 3, 1), record('forgotten', 0, 2), record('kept', 1, 3)];
  assert.deepEqual(chips(records, [home]).map((p) => p.name), ['kept']);
});

test('returns only what the app needs of a place', () => {
  const stored = { ...record('a', 2, 7), before: 1 };
  assert.deepEqual(chips([stored], [])[0], { name: 'a', detail: 'a street', lat: stored.lat, lon: stored.lon, kind: 'recent' });
});

const fakeDb = (answers = {}) => {
  const calls = [];
  const send = async (command, input) => {
    calls.push({ command, input });
    const answer = answers[command];
    if (answer instanceof Error) throw answer;
    return answer ?? {};
  };
  return { send, calls };
};
const place = { name: 'Hofburg', detail: 'Burgring', lat: 48.206251, lon: 16.362604 };

test('a visit counts up in one update and keeps the time before it', async () => {
  const db = fakeDb();
  await dynamoStore(db.send, 'places').visit(place, 1000);
  const [{ command, input }] = db.calls;
  assert.equal(command, 'UpdateItem');
  assert.equal(input.TableName, 'places');
  assert.deepEqual(input.Key, { id: { S: '48.2063,16.3626' } });
  assert.match(input.UpdateExpression, /#before = if_not_exists\(#at, :at\), #at = :at.* ADD #visits :one/);
  assert.deepEqual(input.ExpressionAttributeValues[':at'], { N: '1000' });
  assert.deepEqual(input.ExpressionAttributeValues[':name'], { S: 'Hofburg' });
});

test('forgetting takes one visit back, and a place never stored is no error', async () => {
  const db = fakeDb();
  await dynamoStore(db.send, 'places').forget(place);
  assert.match(db.calls[0].input.UpdateExpression, /#at = #before ADD #visits :minus/);
  // taking the same visit back twice must not go below nothing
  assert.equal(db.calls[0].input.ConditionExpression, 'attribute_exists(#id) AND #visits > :zero');
  assert.deepEqual(db.calls[0].input.ExpressionAttributeValues[':zero'], { N: '0' });
  const missing = Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' });
  await dynamoStore(fakeDb({ UpdateItem: missing }).send, 'places').forget(place);
});

test('lists what is stored', async () => {
  const db = fakeDb({
    Scan: { Items: [{ id: { S: 'x' }, name: { S: 'Hofburg' }, detail: { S: 'Burgring' }, lat: { N: '48.2' }, lon: { N: '16.3' }, visits: { N: '2' }, at: { N: '5' }, before: { N: '1' } }] },
  });
  assert.deepEqual(await dynamoStore(db.send, 'places').list(), [{ name: 'Hofburg', detail: 'Burgring', lat: 48.2, lon: 16.3, visits: 2, at: 5 }]);
  // it is read right after a write, which must be in it
  assert.equal(db.calls[0].input.ConsistentRead, true);
});
