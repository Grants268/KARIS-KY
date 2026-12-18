# Backend logging

The Node API (`server.js`) and Python API (`server.py`) write one structured
application log record for each escrow-summary request. Each record is a
single-line JSON object:

```json
{"timestamp":"2026-01-02T03:04:05.000Z","level":"info","event":"escrow.summary","escrow_id":"C...","status":200}
```

`timestamp` is UTC in RFC 3339 format. `level` is `info` for successful
responses, `warn` for client errors, and `error` for server errors. `event`
identifies the handler operation, `escrow_id` is the contract ID from the
request path (also populated for invalid IDs), and `status` is the HTTP status
returned by the handler. Records are written to the process's standard log
output; no external sink is configured.

Run the Node API tests with `npm test` from this directory. Run the Python
backend tests from the repository root with `python -m pytest backend/tests`.

# Investor-history cursor pagination contract

The investor-history endpoint (`GET /escrow/{escrow_id}/investor/{investor}/history`)
and the aggregate endpoints that derive from it use a single, stable cursor
pagination contract. This contract is frozen by compatibility tests; see
[Compatibility tests](#compatibility-tests) below.

## Cursor format

A cursor is an **opaque token** to clients. Clients must treat it as an
uninterpreted string and pass it back verbatim in the `cursor` query
parameter. Its internal structure is documented here for backend maintainers
and for the compatibility tests, but it is not part of the public API surface.

- **Encoding**: the cursor is the base64url encoding (RFC 4648 §5, no padding)
  of a compact UTF-8 JSON object.
- **Payload**: the JSON object contains exactly two fields:

  ```json
  {"k":"<ordering key>","t":"<tie-breaker>"}
  ```

  - `k` is the **ordering key** of the last item on the previous page. For
    investor history this is the event's ledger sequence (an integer encoded as
    a decimal string).
  - `t` is the **tie-breaker** for items that share the same ordering key. For
    investor history this is the event's stable identifier (the contract event
    index, encoded as a decimal string).

- **Ordering direction**: results are returned in **descending** order of the
  ordering key `k` (newest first), with ties broken by **descending** order of
  the tie-breaker `t`. The pair `(k, t)` is therefore a total order over
  investor-history items.
- **Keyset semantics**: a page request with `cursor` returns items strictly
  *after* the cursor position in the ordering above — i.e. items whose
  `(k, t)` is lexicographically less than the cursor's `(k, t)` when compared
  as `(numeric k, numeric t)` pairs. The cursor item itself is never repeated.
- **Page size**: `limit` bounds the number of items per page. The server may
  return fewer items than `limit` on the final page. A page is the final page
  when `next_cursor` is `null`.

## Stability guarantees under concurrent writes

The cursor is a **keyset** cursor, not an offset cursor, so it is stable under
concurrent fundings and other writes:

- **No skipped or duplicated items**: because paging resumes strictly after
  the `(k, t)` position of the last returned item, items appended by concurrent
  writes (which receive higher ordering keys) do not shift the position of
  already-returned items. A client walking pages will not see an item twice and
  will not skip an item that existed at the time its page was requested.
- **New items are not retroactively inserted**: items created after a client
  has started paging appear only if they sort before the client's current
  cursor position; items that sort after the cursor are not surfaced mid-walk.
  Clients that need a consistent snapshot should record the first page's
  `next_cursor` and stop when they reach it or when `next_cursor` is `null`.
- **Ordering is immutable**: the ordering key and tie-breaker of an existing
  item never change, so a cursor remains valid for the lifetime of the data it
  references. Event ordering itself is out of scope for this contract and is
  not changed by it.
- **Invalid cursors**: a malformed or undecodable cursor is rejected with
  `400 Bad Request`; it is never silently ignored.

## Page response shape

Every paginated endpoint returns the same envelope:

```json
{
  "items": [ /* page items, in descending (k, t) order */ ],
  "next_cursor": "eyJrIjoiMTIzIiwidCI6IjQ1NiJ9",
  "has_more": true
}
```

- `items`: the page's items, ordered as described above. May be empty.
- `next_cursor`: the opaque cursor to pass as `cursor` for the next page, or
  `null` when there are no further items.
- `has_more`: `true` when `next_cursor` is non-null, `false` otherwise.

Aggregate endpoints (for example investor-history aggregates) reuse this same
envelope, the same cursor encoding, and the same ordering and tie-breaker
conventions; they differ only in the shape of the elements inside `items`.

## Compatibility tests

The cursor encoding and page shapes are frozen by compatibility tests in
`backend/tests`. These tests assert the exact base64url token produced for
known `(k, t)` pairs and the exact JSON shape of page responses. **Any change
to the cursor encoding, field names, ordering direction, or page envelope must
deliberately update these compatibility tests in the same change**; an
accidental format change will fail the suite.