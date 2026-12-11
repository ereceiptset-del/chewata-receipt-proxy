// Chewata receipt proxy.
//
// Ethio Telecom serves telebirr receipt pages only to Ethiopian internet
// addresses, so the Cloud Function that verifies deposits (hosted in Europe)
// cannot read them itself. This tiny server runs on an Ethiopian host,
// fetches a receipt page when the function asks, and hands back the HTML.
// It does no parsing and keeps nothing: the verification rules live in one
// place, the Cloud Function.
//
//   POST /receipt  {"id":"DJG0V8449E"}   Authorization: Bearer <PROXY_SECRET>
//     200 {"found":true,"html":"…"} | {"found":false}
//     429 {"retryAfter":seconds}   Ethio Telecom allows 5 lookups a minute per address
//   POST /cbebirr  {"id":"DL951Y92I83","phone":"251931260592"}   same password
//     200 {"found":true,"pdf":"<base64>"} | {"found":false}
//     CBE Birr's receipt (cbepay1.cbe.com.et) is a PDF, given only to the wallet that received the money
//     (phone = that wallet); an unknown Txn ID or another wallet gets an empty web page: found false.
//   GET /health → {"ok":true}
//
// Environment: PROXY_SECRET or PROXY_KEY (required, 32+ characters), PORT (default 8080).
// No dependencies; Node 18 or newer.

import { createServer } from "node:http"
import { timingSafeEqual } from "node:crypto"

// PROXY_KEY is accepted too: some hosts withhold variables whose names contain "SECRET".
const SECRET = process.env.PROXY_SECRET || process.env.PROXY_KEY || ""
const PORT = Number(process.env.PORT ?? 8080)
const RECEIPT_URL = "https://transactioninfo.ethiotelecom.et/receipt/"
const NOT_FOUND_TEXT = "This request is not correct"

// Stay under Ethio Telecom's limit of 5 a minute, with one spare.
const MAX_PER_MINUTE = 4
const recent = []

// CBE Birr receipts (Chewata only). CBE states no limit; stay gentle. A receipt is about 0.5 MB.
const CBE_RECEIPT_URL = "https://cbepay1.cbe.com.et/aureceipt"
const CBE_MAX_PER_MINUTE = 12
const CBE_MAX_BYTES = 3_000_000
const cbeRecent = []

if (SECRET.length < 32) {
  console.error("PROXY_SECRET (or PROXY_KEY) must be set to at least 32 characters.")
  process.exit(1)
}

function authorized(req) {
  const given = Buffer.from(String(req.headers.authorization ?? "").replace(/^Bearer /, ""))
  const expected = Buffer.from(SECRET)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

function send(res, status, body, extra = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...extra })
  res.end(JSON.stringify(body))
}

async function readJson(req) {
  let raw = ""
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 1024) throw new Error("Body too large")
  }
  return JSON.parse(raw || "{}")
}

/** Seconds until another lookup is allowed, or 0 when one is allowed now (and counts it). */
function takeSlot(now, list = recent, max = MAX_PER_MINUTE) {
  while (list.length && now - list[0] >= 60_000) list.shift()
  if (list.length >= max) return Math.ceil((60_000 - (now - list[0])) / 1000)
  list.push(now)
  return 0
}

async function fetchReceipt(id, timeoutMs) {
  const res = await fetch(RECEIPT_URL + encodeURIComponent(id), {
    headers: { "user-agent": "Mozilla/5.0 (compatible; ChewataReceiptCheck/1.0)", accept: "text/html" },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`Ethio Telecom answered ${res.status}`)
  const html = await res.text()
  if (html.length < 2000 && html.includes(NOT_FOUND_TEXT)) return { found: false }
  return { found: true, html }
}

/**
 * Ethio Telecom answers most lookups in 1–2 s but stalls on about one in
 * four. A stalled lookup is abandoned after 8 s and tried once more, if the
 * per-minute allowance has room.
 */
async function lookup(id) {
  try {
    return await fetchReceipt(id, 8_000)
  } catch (err) {
    if (err.name !== "TimeoutError" || takeSlot(Date.now())) throw err
    return fetchReceipt(id, 10_000)
  }
}

/** CBE Birr's receipt PDF, or found false for CBE's empty page. */
async function fetchCbeReceipt(id, phone, timeoutMs) {
  const res = await fetch(`${CBE_RECEIPT_URL}?TID=${encodeURIComponent(id)}&PH=${encodeURIComponent(phone)}`, {
    headers: { "user-agent": "Mozilla/5.0 (compatible; ChewataReceiptCheck/1.0)", accept: "application/pdf,text/html" },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`CBE answered ${res.status}`)
  if (!String(res.headers.get("content-type") ?? "").includes("application/pdf")) {
    await res.body?.cancel()
    return { found: false }
  }
  const bytes = Buffer.from(await res.arrayBuffer())
  if (bytes.length > CBE_MAX_BYTES || !bytes.subarray(0, 1024).toString("latin1").includes("%PDF-")) throw new Error("CBE sent an unexpected file")
  return { found: true, pdf: bytes.toString("base64") }
}

/** CBE's site is slow at times (a receipt can take 20 s): one more try after a stall or a network error. */
async function lookupCbe(id, phone) {
  try {
    return await fetchCbeReceipt(id, phone, 20_000)
  } catch (err) {
    if (err.message.startsWith("CBE answered") || takeSlot(Date.now(), cbeRecent, CBE_MAX_PER_MINUTE)) throw err
    return fetchCbeReceipt(id, phone, 25_000)
  }
}

async function cbeBirr(req, res) {
  const { id, phone } = await readJson(req)
  if (typeof id !== "string" || !/^[A-Z0-9]{6,20}$/.test(id)) return send(res, 400, { error: "Invalid transaction id" })
  if (typeof phone !== "string" || !/^251[79]\d{8}$/.test(phone)) return send(res, 400, { error: "Invalid wallet phone" })
  const wait = takeSlot(Date.now(), cbeRecent, CBE_MAX_PER_MINUTE)
  if (wait) return send(res, 429, { retryAfter: wait }, { "retry-after": String(wait) })
  const started = Date.now()
  const result = await lookupCbe(id, phone)
  console.log(`${new Date().toISOString()} cbebirr ${id} ${result.found ? "found" : "not found"} ${Date.now() - started}ms`)
  return send(res, 200, result)
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/health") return send(res, 200, { ok: true })
    if (req.method !== "POST" || (req.url !== "/receipt" && req.url !== "/cbebirr")) return send(res, 404, { error: "Not found" })
    if (!authorized(req)) return send(res, 401, { error: "Unauthorized" })
    if (req.url === "/cbebirr") return await cbeBirr(req, res)

    const { id } = await readJson(req)
    if (typeof id !== "string" || !/^[A-Z0-9]{6,20}$/.test(id)) return send(res, 400, { error: "Invalid transaction id" })

    const wait = takeSlot(Date.now())
    if (wait) return send(res, 429, { retryAfter: wait }, { "retry-after": String(wait) })

    const started = Date.now()
    const result = await lookup(id)
    console.log(`${new Date().toISOString()} ${id} ${result.found ? "found" : "not found"} ${Date.now() - started}ms`)
    return send(res, 200, result)
  } catch (err) {
    console.error(`${new Date().toISOString()} error: ${err.message}`)
    return send(res, 502, { error: err.name === "TimeoutError" ? "The receipt site did not answer in time" : err.message })
  }
})

server.listen(PORT, () => console.log(`receipt proxy listening on ${PORT}`))
