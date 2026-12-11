# Sync protocol (v1)

Account sync is **local-first** and **end-to-end encrypted**. Every device keeps
the full data; a small relay server only stores and forwards encrypted change
batches. Any client (this Node app, a future React Native / Swift / Kotlin app,
a browser) can implement it with standard primitives: HTTPS + JSON,
PBKDF2-SHA256, HKDF-SHA256, AES-256-GCM, gzip. Reference code:
`src/sync/crypto.js` (crypto), `src/sync/engine.js` (client), `src/sync/relay.js` (relay).

## Keys

```
salt      = 16 random bytes (base64url), chosen at sign-up, stored on the relay
kdf       = { alg: "pbkdf2-sha256", iter: 600000 }
base      = PBKDF2-SHA256(NFC(password), salt, iter, 32 bytes)
authKey   = HKDF-SHA256(base, salt="", info="llmcc/auth/v1", 32)   → sent to the relay (base64url)
kek       = HKDF-SHA256(base, salt="", info="llmcc/kek/v1", 32)    → never leaves the device
masterKey = 32 random bytes, made once per account
wrappedKey = base64url( iv(12) | AES-256-GCM(kek, masterKey, aad="llmcc/mk/v1") | tag(16) )
```

The relay stores `sha256(authKey)` and `wrappedKey`. It cannot derive `kek`
or `masterKey`. A forgotten password cannot be recovered from the relay; each
device still has its own full copy.

## Blob (encrypted change batch)

```
blob = base64url( 0x01 | flags | iv(12) | AES-256-GCM(masterKey, payload, aad=accountId) | tag(16) )
flags bit 0 = payload is gzip
payload = JSON array of records
```

## Records

```json
{ "k": "room/r_abc/m/m_123", "t": "lz3k9x1a0.0000.d_device", "v": { ... } }
{ "k": "room/r_abc", "t": "...", "del": true }
```

`t` is a hybrid logical clock: `base36(ms, 9 chars) "." base36(counter, 4 chars) "." deviceId`.
Plain string comparison orders them. A device keeps the largest `t` it has
seen and always issues a larger one.

Merge rule: per key, the record with the larger `t` wins (last-writer-wins
map, a CRDT). Applying the same records in any order on any device gives the
same result.

| key | value |
|---|---|
| `room/<roomId>/f/<field>` | one room field (`title`, `topic`, `participants`, `mode`, …). Not `id`, `messages`, `updatedAt`. |
| `room/<roomId>/m/<messageId>` | one message object; `del` removes it. Messages are shown sorted by `createdAt`, then `id`. |
| `room/<roomId>` | `del: true` only — room deleted. Room records older than the tombstone are ignored. |
| `setting/<KEY>` | `OPENAI_BASE_URL`; API keys only when the user turns on "API 키도 동기화" on that device. Paths and local addresses never sync. |
| `image/<imageId>` | `{ mime, data(base64) }` — a pasted picture referenced by `message.images[].id`. |
| `session/<deviceId>/<hash>` | snapshot of a CLI / app session on that device: `{ source, title, project, startedAt, updatedAt, device, messageCount, truncated, messages:[{role, content, timestamp}] }`. Read-only on other devices. |

Clients must ignore keys they don't understand (forward compatibility).

## Relay HTTP API

All bodies JSON. Authenticated calls send `Authorization: Bearer <token>`.

| method | path | body / query | response |
|---|---|---|---|
| GET | `/v1/health` | | `{ ok, version }` |
| GET | `/v1/accounts/:username/salt` | | `{ salt, kdf }` (unknown names get a stable fake salt) |
| POST | `/v1/accounts` | `{ username, authKey, salt, kdf, wrappedKey, deviceName }` | `{ token, accountId, deviceId, wrappedKey, salt, kdf, keyEpoch }` |
| POST | `/v1/sessions` | `{ username, authKey, deviceName }` | same as above (each login = a new device) |
| DELETE | `/v1/sessions/current` | | log this device out |
| GET | `/v1/devices` | | `{ devices: [{ id, name, createdAt, lastSeenAt, current }] }` |
| DELETE | `/v1/devices/:id` | | revoke another device |
| POST | `/v1/account/password` | `{ authKey, newAuthKey, newSalt, newKdf, newWrappedKey }` | `{ keyEpoch, cursor }` — key rotation: clears the log, logs out other devices; the caller re-uploads everything under the new key |
| POST | `/v1/ops` | `{ keyEpoch, ops: [{ id, blob }] }` | `{ ops: [{ id, seq }], last }` — `id` is a client-chosen unique id, so retries are safe |
| GET | `/v1/ops?after=<seq>&wait=<0-30>` | | `{ ops: [{ seq, id, deviceId, blob, at }], last, more }` — with `wait`, long-polls until something new arrives |

Pull responses also carry `keyEpoch`; if it differs from the client's, the account key was rotated and the client must log in again. Push with an old `keyEpoch` returns 409.

Sign-up: the first account is open; later accounts must send `invite` matching the relay's `RELAY_INVITE`. Logins are throttled per account and per IP (429). `kdf.iter` must be ≥ 100000.

Usernames: lowercase `a-z 0-9 . _ @ + -`, 3–64 chars.

## Client security rules

- Refuse plain `http://` relays except loopback, private LAN, `.local`, Tailscale (`100.64.0.0/10`, `*.ts.net`).
- Refuse a salt response whose `kdf` is weaker than the client minimum (a hostile relay could otherwise make `authKey` cheap to brute-force).
- Do not trust the relay's `deviceId` label; skip own records by their clocks.
- Validate decrypted records: key shape, field names `^[A-Za-z][A-Za-z0-9_]*$`, message `id` matches the key, ignore clocks more than 24h in the future.
- Password: at least 10 characters.

## Client loop

1. Local change → compare with the last value sent for that key → new record with a fresh `t` → outbox (one entry per key, newest wins).
2. Push: encrypt outbox into blobs (≤ 2 MB each), `POST /v1/ops`, drop sent entries.
3. Pull: `GET /v1/ops?after=cursor`, skip own `deviceId`, decrypt, apply records whose `t` is larger than the local clock for that key, advance `cursor`.
4. Keep a long-poll open (`wait=25`) so changes from other devices appear within about a second.

A mobile app does the same with its own local database; the record keys and
values above are its data model.
