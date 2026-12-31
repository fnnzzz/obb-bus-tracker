// POST endpoint of the trip planner: passphrase, then sentence -> destination and time -> journeys.
// Never log sentences, transcripts or coordinates.
import { createHash, timingSafeEqual } from 'node:crypto';
import { chips, dynamoStore, isOneOf } from './history.mjs';
import { ModelError, extractTrip, lookUp, transcribe } from './models.mjs';
import { findPlaces } from './places.mjs';
import { RoutingError, planBlocks } from './routes.mjs';
import { resolveWhen } from './when.mjs';

const MAX_BODY = 2 * 1024 * 1024;
const MIMES = ['audio/webm', 'audio/mp4', 'audio/mpeg', 'audio/wav', 'audio/ogg'];
const STATUS = { bad_request: 400, auth: 401, budget: 402, no_place: 404, busy: 429, routing: 502, not_configured: 503 };

class TripError extends Error {
  constructor(code, heard) {
    super(code);
    this.code = code;
    this.heard = heard;
  }
}

const reply = (statusCode, body) => ({ statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const digest = (value) => createHash('sha256').update(String(value)).digest();

const isPoint = (p) =>
  typeof p?.lat === 'number' && typeof p?.lon === 'number' && p.lat >= 46.5 && p.lat <= 49.1 && p.lon >= 14.5 && p.lon <= 17.2;
const isPlace = (p) => isPoint(p) && typeof p.name === 'string' && p.name.length > 0 && p.name.length <= 100;

function readRequest(event) {
  if (event.requestContext?.http?.method !== 'POST') throw new TripError('bad_request');
  const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : event.body ?? '';
  if (Buffer.byteLength(raw) > MAX_BODY) throw new TripError('bad_request');
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new TripError('bad_request');
  }
  const { audio, mime, text, to, when, from, places = [], list, remember, instead } = body ?? {};
  const fixed = Array.isArray(places) && places.length <= 20 && places.every(isPlace);
  if (list === true && fixed) return { list, places };
  const type = typeof mime === 'string' ? mime.split(';')[0].trim().toLowerCase() : '';
  const valid =
    isPoint(from) &&
    fixed &&
    (instead === undefined || isPlace(instead)) &&
    (to === undefined || isPlace(to)) &&
    (text === undefined || (typeof text === 'string' && text.length <= 300)) &&
    (audio === undefined || (typeof audio === 'string' && MIMES.includes(type))) &&
    (to !== undefined || audio !== undefined || Boolean(text?.trim()));
  if (!valid) throw new TripError('bad_request');
  return { audio, type, text: text?.trim(), to, when, from, places, remember: remember === true, instead };
}

async function hear({ audio, type }, fetch, { openaiKey, groqKey }) {
  // speech needs both: without the model, a transcribed sentence cannot be turned into a place
  if (!openaiKey || !groqKey) throw new TripError('not_configured');
  try {
    return (await transcribe(fetch, groqKey, Buffer.from(audio, 'base64'), type)).slice(0, 300);
  } catch (error) {
    console.warn('transcription failed:', error?.reason ?? error?.name);
    throw new TripError(error instanceof ModelError && error.kind === 'budget' ? 'budget' : 'busy');
  }
}

// null means the model could not be used; quota and rate limits are reported instead.
async function understand(heard, { fetch, key, now, places }) {
  if (!key) return null;
  try {
    const said = await extractTrip(fetch, key, heard, { now, savedNames: places.map((p) => p.name) });
    if (!said) console.warn('model unusable:', 'no destination in its answer');
    return said;
  } catch (error) {
    console.warn('model unusable:', error?.reason ?? error?.name);
    if (error instanceof ModelError && error.kind !== 'failed') throw new TripError(error.kind, heard);
    return null;
  }
}

// The function has 40 seconds: later than this there is no time left for the web (10), its address (3), the routes (8) and the places (2).
const ONLINE_BEFORE_MS = 14000;

// What the map does not know, such as an event or a nickname. Never worth more than "not found".
async function findOnline(heard, place, { fetch, keys, now, started, onlineBeforeMs }) {
  if (Date.now() - started > onlineBeforeMs) {
    console.warn('web search skipped: too late');
    return [];
  }
  try {
    const online = await lookUp(fetch, keys.openaiKey, heard, place, now);
    if (!online) return [];
    const [spot] = await findPlaces(fetch, online.address, { deadlineMs: 3000 });
    return spot ? [{ ...spot, name: online.name.trim().slice(0, 100), detail: online.address.trim().slice(0, 200) }] : [];
  } catch (error) {
    console.warn('web search failed:', error?.reason ?? error?.name);
    return [];
  }
}

async function offer(store, { places, remember, instead }, destination, now) {
  if (instead) await store.forget(instead);
  if (remember && !isOneOf(destination, places)) await store.visit(destination, now.getTime());
  return chips(await store.list(), places);
}

// The places to offer next time. Never worth failing or holding up an answer for.
async function history({ store, storeTimeoutMs, now }, request, destination) {
  if (!store) return null;
  let timer;
  try {
    const late = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('slow')), storeTimeoutMs);
    });
    return await Promise.race([offer(store, request, destination, now), late]);
  } catch (error) {
    console.error('history failed:', error?.name);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function plan(request, context) {
  const { fetch, keys, now } = context;
  const { from, places } = request;
  let destination = request.to;
  let others = [];
  let heard = null;
  let timeUnderstood = true;
  let resolved;

  if (destination) {
    resolved = request.when ? resolveWhen(request.when, now) : { when: null };
  } else {
    heard = request.audio !== undefined ? await hear(request, fetch, keys) : request.text;
    if (!heard) throw new TripError('no_place', heard);
    const said = await understand(heard, { fetch, key: keys.openaiKey, now, places });
    // what was said counts first, then the time chosen in the app
    const timed = said?.time || said?.date ? said : request.when;
    timeUnderstood = Boolean(said || request.when);
    resolved = timed ? resolveWhen(timed, now) : { when: null };
    destination = places.find((p) => p.name === said?.savedPlace);
    if (!destination) {
      let found = await findPlaces(fetch, said?.place || heard).catch(() => {
        throw new TripError('routing', heard);
      });
      if (!found.length && said) found = await findOnline(heard, said.place, context);
      if (!found.length) throw new TripError('no_place', heard);
      [destination, ...others] = found;
    }
  }

  const { when, passed } = resolved;
  const blocks = await planBlocks({ fetch, from, to: destination, when, now }).catch((error) => {
    throw error instanceof RoutingError ? new TripError('routing', heard ?? undefined) : error;
  });
  const offered = await history(context, request, destination);
  return { heard, destination, others, when, timeUnderstood, notice: passed ? 'time_passed' : null, blocks, places: offered };
}

export function createHandler({ fetch, readSecrets, store, storeTimeoutMs = 2000, onlineBeforeMs = ONLINE_BEFORE_MS, now = () => new Date() }) {
  return async (event) => {
    const started = Date.now();
    let request;
    try {
      const { passphrase, ...keys } = await readSecrets();
      if (!passphrase) throw new TripError('not_configured');
      if (!timingSafeEqual(digest(event.headers?.['x-passphrase'] ?? ''), digest(passphrase))) throw new TripError('auth');
      request = readRequest(event);
      const context = { fetch, keys, store, storeTimeoutMs, onlineBeforeMs, now: now(), started };
      if (request.list) return reply(200, { places: await history(context, request, null) });
      return reply(200, await plan(request, context));
    } catch (error) {
      if (error instanceof TripError) {
        // why, and how long it took: never what was said or where
        const input = !request ? 'unread' : request.list ? 'list' : request.to ? 'to' : request.audio !== undefined ? 'audio' : 'text';
        if (error.code !== 'auth') console.warn('trip refused', JSON.stringify({ code: error.code, input, ms: Date.now() - started }));
        return reply(STATUS[error.code], { error: error.code, ...(error.heard !== undefined && { heard: error.heard }) });
      }
      console.error('trip failed:', error?.name);
      return reply(500, { error: 'failed' });
    }
  };
}

const SECRETS_TTL_MS = 5 * 60000;
let cached;

async function readFromParameterStore() {
  if (cached && Date.now() - cached.at < SECRETS_TTL_MS) return cached.value;
  const { SSMClient, GetParameterCommand } = await import('@aws-sdk/client-ssm'); // part of the Lambda runtime
  const client = new SSMClient({});
  const read = async (Name) => {
    try {
      const result = await client.send(new GetParameterCommand({ Name, WithDecryption: true }));
      return result.Parameter.Value.trim();
    } catch (error) {
      if (error.name === 'ParameterNotFound') return null;
      throw error;
    }
  };
  const value = {
    passphrase: await read(process.env.PASSPHRASE_PARAM),
    openaiKey: await read(process.env.OPENAI_KEY_PARAM),
    groqKey: await read(process.env.GROQ_KEY_PARAM),
  };
  if (value.passphrase && value.openaiKey && value.groqKey) cached = { at: Date.now(), value };
  return value;
}

// loaded at start-up, so that a cold start does not spend the time allowed for the table
const dynamoSdk = process.env.PLACES_TABLE ? import('@aws-sdk/client-dynamodb') : null; // part of the Lambda runtime
let database;
async function dynamo(command, input) {
  const sdk = await dynamoSdk;
  database ??= new sdk.DynamoDBClient({});
  return database.send(new sdk[`${command}Command`](input));
}

export const handler = createHandler({
  fetch: (...args) => fetch(...args),
  readSecrets: readFromParameterStore,
  store: process.env.PLACES_TABLE ? dynamoStore(dynamo, process.env.PLACES_TABLE) : undefined,
});
