// Where the family has asked to go: one DynamoDB item per place, shared by every phone.
const RECENT = 2;
const FREQUENT = 2;

const near = (a, b) => Math.abs(a.lat - b.lat) < 0.0005 && Math.abs(a.lon - b.lon) < 0.0005;
export const isOneOf = (place, others) => others.some((other) => near(place, other));

// The two latest places, then the two most visited of the rest. `exclude` is what the app shows anyway (Home).
export function chips(records, exclude) {
  const pool = records.filter((record) => record.visits > 0 && !isOneOf(record, exclude));
  const recent = [...pool].sort((a, b) => b.at - a.at).slice(0, RECENT);
  const frequent = pool
    .filter((record) => !recent.includes(record))
    .sort((a, b) => b.visits - a.visits || b.at - a.at)
    .slice(0, FREQUENT);
  const view = (kind) => ({ name, detail, lat, lon }) => ({ name, detail, lat, lon, kind });
  return [...recent.map(view('recent')), ...frequent.map(view('frequent'))];
}

const key = ({ lat, lon }) => ({ id: { S: `${lat.toFixed(4)},${lon.toFixed(4)}` } });
const number = (value) => ({ N: String(value) });

// `send(command, input)` runs one DynamoDB command.
export function dynamoStore(send, table) {
  return {
    async list() {
      const { Items = [] } = await send('Scan', { TableName: table, ConsistentRead: true }); // the visit just written must be in it
      return Items.map((item) => ({
        name: item.name.S,
        detail: item.detail.S,
        lat: Number(item.lat.N),
        lon: Number(item.lon.N),
        visits: Number(item.visits.N),
        at: Number(item.at.N),
      }));
    },
    async visit({ name, detail = '', lat, lon }, at) {
      await send('UpdateItem', {
        TableName: table,
        Key: key({ lat, lon }),
        UpdateExpression: 'SET #name = :name, #detail = :detail, #lat = :lat, #lon = :lon, #before = if_not_exists(#at, :at), #at = :at ADD #visits :one',
        ExpressionAttributeNames: { '#name': 'name', '#detail': 'detail', '#lat': 'lat', '#lon': 'lon', '#before': 'before', '#at': 'at', '#visits': 'visits' },
        ExpressionAttributeValues: { ':name': { S: name }, ':detail': { S: detail }, ':lat': number(lat), ':lon': number(lon), ':at': number(at), ':one': number(1) },
      });
    },
    // a candidate shown first and then rejected was not a visit
    async forget(place) {
      try {
        await send('UpdateItem', {
          TableName: table,
          Key: key(place),
          UpdateExpression: 'SET #at = #before ADD #visits :minus',
          ConditionExpression: 'attribute_exists(#id) AND #visits > :zero',
          ExpressionAttributeNames: { '#id': 'id', '#at': 'at', '#before': 'before', '#visits': 'visits' },
          ExpressionAttributeValues: { ':minus': number(-1), ':zero': number(0) },
        });
      } catch (error) {
        if (error.name !== 'ConditionalCheckFailedException') throw error;
      }
    },
  };
}
