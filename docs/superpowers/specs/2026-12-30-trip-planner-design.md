# Voice trip planner: design (2026-12-30)

## Intent
When the owner and their family go somewhere (cinema and the like), they currently work out by hand whether to take bus, tram or train, how many changes and how long the waits are. They want to say where they are going and see the options for now, in 30 minutes and in an hour. Budget for the whole solution: at most 2 USD a month (1 USD until 2026-12-31).

Non-goals: conversation or spoken answers, turn-by-turn navigation, notifications, tuning walking preferences.

## Approaches
- **A (chosen):** hold-to-talk or type, a small model extracts destination and time, an official routing engine computes the journeys. Place chips skip the model.
- B: buttons with fixed places only, no model. Free, but no voice.
- C: realtime voice assistant. Does not fit the budget.

The model never computes routes. It only turns a sentence into `{place, savedPlace, date, time, mode}`. The app sends only Home as a named place, so a spoken place is never silently swapped for an earlier one of a similar name.

## UI
A third tab, **Trip**, in the existing React app.
- Existing behaviour must not disturb it: Trip is never stored as the start tab, the location-based tab switch (including the one after 30 minutes in the background) is skipped while on Trip, and results survive switching tabs.
- A large mic button, a text field (shows what was heard; editable and resendable), and place chips: **Home** (built in), the 2 latest places and the 2 most visited of the rest, shared by all phones. Chips send `to`, so they need no OpenAI key.
- Typing suggests up to 4 **stops**, never addresses: a number in the text switches the suggestions off. They come from a list in the app (`src/stops.json`, about 2000 stops, written by `scripts/stops.mjs` from the city's open data plus the stations around Vienna), so nothing is sent while typing. They lie over the page, change nothing in the field, and the Go key always sends what was typed. A tap on one asks for that stop right away, without the model.
- Result: the matched destination (name + street) with up to two other candidates as "not this one?" chips; then blocks **Now**, **In 30 min**, **In 1 h**, each with up to 2 journeys: leave and arrive time, total minutes, changes, walking minutes, line badges in order, cancelled legs marked. Tapping a journey shows its legs with delays. A journey that has left (its first ride, not the walk to the stop) disappears, unless its card is open. Once some have left and 3 or fewer remain, or when the phone is unlocked and the answer is over 30 s old, a trip from home is asked for again quietly: never while a card is open, something is typed, recorded or chosen, or somebody may be walking to a stop. Cancelled journeys never take the two slots; an empty block says "no connection found". A block with the same journeys as the previous one says "same as above" and still shows its best journey. If one query fails, the other blocks are shown.
- With a said time there is one block, labelled with what was understood: "Arrive by 19:00, today" or "Leave at 19:00, tomorrow". If the model could not be used, the result says "time not understood, showing from now".
- Places are remembered by the backend, not by hand (owner's decision): a new question (voice, typed, chip, another candidate) counts a visit, a refresh or origin switch does not, and picking another candidate takes back the visit of the one shown first. The last list is kept on the phone only to show before the server answers.
- The best journey of a block is the earliest arrival; one arriving at most 3 minutes later with less time on the way wins. Cards also show minutes spent waiting.
- Everything that sends a request (origin switch, chips, Refresh, other candidates, mic) is disabled while one runs, and each answer keeps the origin it was computed from. A position outside the accepted area counts as no position.
- Origin: home unless "Here" is chosen. The tap on "Here" asks for the position at once (up to 30 s, somebody is reading the permission question) and a found one is good for 60 s, so one tap brings one question. Without a position the switch goes back to Home and says so.
- Time: "When" opens a sheet with three snapping wheels (day, hour, minutes in steps of 15) and "Leave at" / "Arrive by"; it starts at the next quarter of an hour in Vienna time and refuses a time that has passed. The chosen time goes with every question until it is cleared. A time said in the sentence wins, and then the row goes back to "Now". Choosing or clearing a time asks again for the trip on screen. The iPhone's own time input is not used because it ignores the 15 minute step.

### Mic button
States: idle, requesting, recording, sending.
- Press and hold records; releasing stops and sends.
- Release before 0.4 s = tap mode: recording starts when the stream arrives (the pending request is kept) and the next tap stops it; a second tap while still requesting cancels.
- Release after 0.4 s while still requesting (first use shows the permission prompt): stop the tracks and show "hold again".
- The button says "speak now" only once the recorder has started; the 0.5 s minimum and 30 s cap count from there.
- `pointercancel`, lost pointer capture and page hiding stop the recording and discard it.
- Selection, callout and touch gestures are disabled on the button. Clips under 0.5 s are discarded; tracks are always stopped. Permission denied: a "microphone blocked, type instead" note. No `MediaRecorder`: button hidden. Typing always works.

## Backend
A separate Lambda (`TripFunction`, Node 24, 40 s, 256 MB, reserved concurrency 2) with its own Function URL; the timetable function is not touched. CORS: origin from the SAM parameter `SiteOrigin` (the site's CloudFront address, set in `samconfig.toml`), method `POST`, headers `content-type` and `x-passphrase`.

Request (`POST` JSON): `{ audio?, mime?, text?, to?: {name,lat,lon}, when?: {date,time,mode}, from: {lat,lon}, places?: [{name,lat,lon}], remember?: true, instead?: {name,lat,lon} }`, or `{ list: true, places? }` for the chips alone.
Response: `{ heard, destination, others, when, timeUnderstood, notice, blocks: [{label, journeys, failed}], places }`; `{ places }` for a list request. `places` is `[{name,detail,lat,lon,kind}]`, or null when the store could not be read, which never fails the answer. `places` in the request are those the app shows anyway: they are neither remembered nor listed.
The client stores `when` from the response and resends it with `to` (another candidate) or with a changed origin, so a said time is never lost.

1. Check the passphrase first (constant time), before any parsing or upstream call; SSM values are cached per instance; a missing passphrase fails closed (`not_configured`). Reject bodies over 2 MB, MIME types other than `audio/webm`, `audio/mp4`, `audio/mpeg`, `audio/wav`, `audio/ogg` (codec suffix ignored), text over 300 characters, more than 20 places, coordinates outside a box around eastern Austria.
2. `audio` -> Groq `/openai/v1/audio/transcriptions`, model `whisper-large-v3`, language `uk` (owner's decisions: this provider, and speech is always Ukrainian). Groq has two Whisper models; this is the more accurate one (word error rate 10.3 % against 12 % for `whisper-large-v3-turbo`). A `prompt` with a dozen Vienna names in Cyrillic makes it write names the way the model can read them.
3. Text -> OpenAI Responses API, model `gpt-5.6-luna`, JSON schema output. The prompt carries the current Vienna date and time and the saved place **names** only. `savedPlace` is accepted only if it equals a supplied name. The sentence is Ukrainian with German names, which Whisper writes in Cyrillic, sometimes misheard; typed text may also be German or English. `place` comes back spelled as on a Vienna map (German, Latin script), while `heard` keeps the original. Take the first output that parses and validates; otherwise use the whole sentence as `place` and set `timeUnderstood: false`. A quota error here or in transcription is not such a failure: it returns `budget` with `heard`.
4. Time rules (Europe/Vienna), enforced in code, not left to the prompt:
   - no time, or today without a time -> the three blocks;
   - time without a date -> the next occurrence (today, or tomorrow if already past);
   - a said date (and time) already past -> the three blocks, labelled "that time has passed";
   - a future date without a time -> one block `depart` 12:00, labelled so.
   Mode: `depart` when the sentence is about setting off ("leave at", "go at", "in 20 minutes"); `arrive` for any other clock time ("be there by 19:00", "cinema at 19:00"). Relative offsets are computed from the current time given in the prompt.
5. Destination: `to`, else the saved place, else Nominatim (bounded to Vienna and surrounding towns, `User-Agent: obb-trip-planner`, one request a second, with the landmark fallback below, all within 9 s), else the Wiener Linien stop finder. Up to 3 candidates, names cut to 100 characters; route to the first. Nothing found -> `no_place`.
   - **Times without morning or evening.** The model only reports that neither was said (`dayHalf: unsaid`); `resolveWhen` takes the next of the two readings, never one before 05:00. Asked to do it itself, the model was wrong about one time in six. On 40 test phrases low effort read one time wrong ("завтра о пів на десяту" as the evening) and never failed; medium read all right but ran into the 8 s timeout once, so low stays.
   - **Web lookup.** When the map finds nothing for a place the model understood (an exhibition, a musical, a nickname), the same model is asked once more with OpenAI's `web_search` tool for the name and street address of the place or venue, and the map is asked for that address. Only the sentence and the place are sent. It adds 3 to 7 seconds, costs about 1.2 cents, happens only within the first 14 seconds of a request, and any failure means "not found" as before.
6. Routing: Wiener Linien `XML_TRIP_REQUEST2`, `outputFormat=rapidJSON`, coordinate origin and destination, `useRealtime=1`, `itdDate`, `itdTime`, `itdTripDateTimeDepArr=dep|arr`. No time: three parallel queries (now, +30, +60). In `depart` mode drop journeys leaving before the block time. In `arrive` mode run in parallel: arrive-by the target, arrive-by 30 min before it, and (target today only) depart-now. Merge, drop duplicates, keep journeys that arrive at or before the target (the engine also returns later ones) and have not left yet, latest departure first. "Cannot make 19:00, leaving now you arrive HH:mm" is shown only when the depart-now query succeeded and its earliest non-cancelled arrival is after the target; any other empty result is "no journey found arriving by 19:00". Upstream URLs are built with `URLSearchParams`. Normalise to `{departAt, arriveAt, minutes, changes, walkMinutes, cancelled, legs:[{kind, line, from, to, departAt, arriveAt, delayMin}]}`; times are shown in Europe/Vienna.
   - **Regional buses.** The engine does not know the buses 253, 255 and 259 from Rodaun and Kaiser-Franz-Josef-Straße to Liesing. When the start is within a 10 minute walk of one of these stops, `regional.mjs` reads them from the ÖBB station board (`stboard.exe`, any date, real-time) and joins each to the engine's journeys from the station Liesing (`type_origin=stop`), both in real time. These journeys compete with the engine's own under the same rules. If the board or the extra query fails, the answer is the engine's alone. Not covered: the way back home by these buses.
   - **Risky changes** (the owner's rule): 0 or 1 minute to change is a risk, 2 or more are fine. It holds for every change of every journey (`changes.mjs`; minutes from arriving to leaving; a walk listed between two rides does not count, the way inside a station does) and for the train buttons on the departures tabs. A risky journey is never the best one while a safe one exists; it takes the second place when it would otherwise be the best. The card says "Risky change: 1 min at Liesing", the legs show the minutes of each change, and the comparison says "risky change" when nothing safe is left.
   - **Home** is routed from a point about 30 m west of the one that chooses the tab: the engine puts the latter on a street without a way to the stop next to it and adds an 8 minute walk.

Timeouts: transcription 10 s, model 8 s, place search 9 s in total, routing 8 s each; client 45 s (worst case on the server is 10 + 8 + 9 + 8 + 2 for the places = 37 s, routing queries being parallel). Errors are `{ error: code, heard? }` (`heard` is kept so it can be corrected): `auth`, `no_place`, `budget` (only OpenAI quota error codes, such as the project hard limit or exhausted credit, and Groq's `blocked_api_access`; an ordinary rate limit is `busy`), `routing`, `bad_request`, `not_configured` (secrets missing), `failed` (anything unforeseen, status 500).

## Places
DynamoDB table (on demand), one item per place keyed by coordinates: name, street, visits, time of the last and the previous visit. One `UpdateItem` per new question, one consistent `Scan` per request, at most 2 s for the lot. The table is retained if the stack drops it, but a later deploy creates a new empty one rather than taking it back. The function may only scan and update that table.

## Tracing failures
A refused request logs its code, the kind of input and the time taken; an unusable model or failed transcription logs a status or error name. Never what was said, heard or where. In the app: an unknown failure shows its HTTP status, and "no connection" and "took too long" are told apart.

## Secrets, abuse and cost
- SSM Parameter Store SecureString: `/obb/openai-api-key`, `/obb/groq-api-key`, `/obb/trip-passphrase`; the function may read only these three. Neither is logged or returned. The passphrase is generated by a command (20+ random characters, no invented words), read by the owner with one `aws ssm get-parameter` command, typed once on the phone, kept in localStorage (printable ASCII only, as it travels in a header). Function log retention 14 days.
- Spending stop, set by the owner: a project **hard limit** of 2 USD (the owner allowed 2 on 2026-12-31; the setting itself is theirs to change) ("Enforce a hard limit"; OpenAI docs say requests then get 429) and prepaid credit with auto-recharge off. Place chips keep working when it trips.
- Who sees what: Groq gets the audio (by default it keeps customer data only for abuse monitoring, up to 30 days); OpenAI gets the sentence and the word Home (no coordinates), and its web search the same sentence when a place is looked up; Nominatim gets the place name; Wiener Linien gets origin and destination coordinates; the places asked for (name, street, coordinates) are stored in the owner's AWS account.
- Do not log transcripts, sentences or coordinates.
- Estimate at 100 requests a month: transcription about 0.03 USD (Groq, 0.111 USD per audio hour, at least 10 s per request; free on the free tier), Luna about 0.07 USD (0.20/1.20 USD per 1M tokens), web lookups about 0.012 USD each (0.01 for the search, the rest for what it reads), so a dozen a month is about 0.15 USD, AWS within the free tier (DynamoDB at this volume costs well under 0.01 USD).

## Rollout
Backend first (only with the owner's go-ahead), then its URL goes into the frontend; the Trip tab is hidden while no URL is configured. Home works before the OpenAI key exists, so routing can be checked first.

`samconfig.toml` carries `SiteOrigin` (the site's CloudFront address), so a plain `sam deploy` keeps the planner.

After the deploy, check: the alarms Application Insights may add for the new resources (cost); a POST without the passphrase returns the app's own 401 (a 403 from AWS means the Function URL lacks a permission), and a question shows up in the list request (the DynamoDB expressions are only tested against a fake).

## Verified on live services (2026-12-30)
- HTTPS (needed for the microphone): the site bucket is private and only a CloudFront distribution may read it, and the app already relies on geolocation.
- Arrive-by queries work (`itdDate`, `itdTime`, `itdTripDateTimeDepArr=arr`) but can return arrivals later than asked (19:08 for 19:00).
- rapidJSON trip request with a coordinate origin returns U-Bahn, tram, bus, S-Bahn and walking legs with planned and estimated UTC times.
- Nominatim does not understand "brand + square" in one query, so the landmark is searched first and the brand around it; a stop finder match must contain every word of the request. The Wiener Linien stop finder knows stops but not venues ("Apollo Kino" resolved to a street in another town). Nominatim resolved four cinema and mall names correctly.

## Not verified
- Luna was called live on 2026-12-30 with five test sentences (Ukrainian, Russian): all parsed correctly, 0.8 to 2.6 s, about 315 input and 35 to 100 output tokens each. Groq and Luna were then run end to end on three synthetic Ukrainian clips (mp4 and webm): all routed correctly, 2.6 to 4.7 s in total. Still to check: real voices from an iPhone and an Android phone.
- Terms of the Wiener Linien routing endpoint (their open data page lists routing). Attribution for Wiener Linien and OpenStreetMap is shown under results.

## Testing
Backend handler with injected `fetch`, secret reader and clock: auth, request validation, model-failure fallback, `to` skips the model, which journey is best, which places are offered and what is sent to DynamoDB, `when` echo and reuse, past-time rollover, today without a time, a past date, all three arrive-by outcomes, partial routing failure, budget vs busy, trip normalisation from a recorded response. Frontend: passphrase prompt, place chips from the server, `when` resent with another candidate, result rendering, errors, mic states with a mocked `MediaRecorder` and a delayed `getUserMedia` (release before and after the stream, tap and hold), no tab switch while on Trip.
