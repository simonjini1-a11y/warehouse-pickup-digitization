# Warehouse Pickup Digitization (sample)

A Node.js kiosk that replaces a paper sign-out sheet for warehouse goods pickup with a scan-sign-and-sync digital workflow.

## Overview

A Node.js kiosk that replaced a paper sign-out sheet for goods picked up at the warehouse service window: scan the invoice/delivery-note barcode, enter the courier's details, capture a signature on a tablet, and the system generates a signed PDF confirmation, validates the document against SAP Business One, and files the PDF automatically through the company's document-management system.

This is a **clean-room recreation** of a system I designed and built end-to-end for a real warehouse operation. Server names, file paths, company names, and branding below are fictional; the architecture, the integration approach, and the specific technical problems solved are real.

*A Hebrew-language write-up with more background and detail is available in [SUMMARY.he.md](SUMMARY.he.md).*

## Architecture

![Architecture diagram](architecture.png)

barcode scan (`code39-reader.js`) -> SAP B1 document check -> courier details -> tablet signature -> signed PDF (`generate-pdf.js`) -> SAP attachment + document-filing watched folder (`server.js`)

1. **Scan** - the courier (or the counter clerk, for self-pickup) scans the Code 39 barcode already printed on the invoice or delivery note.
2. **Lookup** - the kiosk validates the document against SAP Business One's Service Layer (not just that it exists - also that it isn't cancelled and hasn't already been picked up).
3. **Courier details** - name, phone, and shipping company. Returning couriers are recognized by phone number so they don't retype their details every pickup.
4. **Signature** - captured directly on the tablet's touchscreen.
5. **PDF generation** - a signed confirmation PDF is built natively, with an embedded Hebrew font and the same Code 39 barcode redrawn on the document.
6. **Dual sync** - the PDF is pushed to SAP B1 (as a document attachment via the Service Layer API) and dropped into a watched folder for the company's existing document-filing software, which picks it up and auto-indexes it by barcode.

## Key features (what's production-grade here)

- **No browser in the PDF pipeline.** The original approach used headless Chrome to render and print the confirmation PDF. That worked, but the warehouse PC's endpoint-security software intermittently killed the headless Chrome process, silently dropping confirmations. I replaced it with `pdf-lib`, drawing the PDF directly (text, lines, boxes, barcode, embedded signature image) with no browser process involved at all - the failure mode disappeared because its cause did too.
- **A from-scratch Code 39 decoder** (`code39-reader.js`), written because the tablet's fixed-focus camera and variable counter lighting made generic "point a library at a `<video>` element" barcode scanners unreliable in practice. It does grayscale + unsharp masking to recover edge contrast, local adaptive thresholding so a shadow across half the label doesn't break the whole scan, and sweeps several scan angles since the barcode is rarely held perfectly level.
- **A subtle RTL rendering bug, found and fixed.** Drawing a line of text that mixes Hebrew letters and digit runs in a single `pdf-lib` draw call scrambled the digit run's internal order (e.g. an invoice number would come out reversed) even though the Hebrew around it rendered correctly. The fix splits each line into alternating Hebrew/digit tokens and draws each token separately, positioned right-to-left in its original logical order - `generate-pdf.js`'s `splitForRTLDrawing` / `drawRTLLine`.
- **Idempotent, auditable sync.** Every pickup is written to an append-only log before any external system is touched. SAP sync and document-filing sync are retried independently and automatically (a cron-style retry sweep) if either system was briefly unavailable, without re-processing pickups that already succeeded.
- **A watchdog** (`watchdog.ps1`) runs as a scheduled task on the kiosk PC, since the PC sits unattended in the service window - it checks whether the server is listening on its port and restarts it if a crash was ever not immediately noticed.

## Tech stack

Node.js (>=16), `pdf-lib` and `@pdf-lib/fontkit` for native PDF generation with embedded Hebrew fonts, a hand-written Code 39 barcode decoder, Node's built-in test runner, and a PowerShell watchdog script for unattended kiosk operation.

## Run it

```bash
npm install
for f in *.js test/*.js; do node --check "$f"; done   # syntax check
npm test                  # node --test: unit tests for the RTL text splitter
# A NotoSansHebrew.ttf (and optionally -Regular/-Bold variants) must sit
# next to server.js for PDF generation to work - not included in this repo.
node generate-pdf.js      # standalone self-test: builds test-output.pdf
cp .env.example .env      # then fill in LOG_PASSWORD, KIOSK_KEY, SAP_USERNAME, SAP_PASSWORD
node --env-file=.env server.js   # Node 20.6+; or export the variables and run `node server.js`
```

The server starts on :3000. Credentials are read only from environment variables (documented in [.env.example](.env.example)); if `LOG_PASSWORD` or `KIOSK_KEY` is empty, the server prints a warning and keeps that entry point locked.

Open `http://localhost:3000/tablet?key=<KIOSK_KEY>` on a tablet for the scan/sign flow, and `http://localhost:3000/log` for the pickup log (password-protected).

## What this is not

This is a demonstration of the architecture and the specific problems it solves, not the production source. It does not connect to a real SAP B1 instance, does not contain real server names, file paths, customer data, or courier company names, and the SAP/document-filing sync in this version is stubbed for demonstration (`SKIP_SAP_LOOKUP`).

## License

All rights reserved — see [LICENSE](LICENSE). This is a public portfolio demo; viewing is welcome, but reuse requires permission.
