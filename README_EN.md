# Lab Specimen Flow & Result Delivery System

> Feed the lab's instrument export sheets or front-end machine messages in, and the console tells you for every specimen **which step it is stuck at, how long it has waited, and how many times it was retried**; failed write-backs retry on their own, and one finished round exports a 《Specimen Flow Anomaly List》 whose every row links back to the source text.

## What It Is & Who It Is For

Lab Specimen Flow is a resident desktop service for hospital laboratories. It takes over the whole path from specimen receipt to result delivery into the LIS: every specimen becomes one run, every step carries three timestamps, failed write-backs retry themselves, critical values are held until a second person signs, and a write-back only counts once the LIS returns a receipt number. It serves the lab technical lead during the morning delivery peak, the QC officer preparing the weekly quality review, the clinical liaison officer waiting on critical-value sign-off, and the hospital IT interface engineer onboarding a new analyzer model.

## Core Capabilities

- **One message in, one run out** — HL7 `ORU^R01` payloads, instrument export files, read-only HIS queries and a read-only HIS database view all normalize into the same internal structure, so no analyzer needs its own one-off script.
- **Every anomaly links back to the source text** — each verdict carries a field-position and line-number anchor (e.g. `OBX-11 = F`, line 7) that can be pasted straight to the vendor engineer.
- **Failed write-backs retry themselves** — a misconfiguration is not retried, service errors back off and retry, and exhausted retries move to "awaiting manual handling" with the original response preserved; it never fakes a local success.
- **Critical values wait for a signature** — a critical-value specimen enters "critical value pending confirmation" and is not delivered even once until two people have verified and signed it.
- **Idempotent write-back** — re-delivering the same result, or delivering it again after a restart, still produces exactly one write-back, so the LIS never shows the same result twice.
- **Artifacts carry no patient detail** — lists, handover summaries, logs and audit records all pass through a field whitelist; no name, admission number or ID card number reaches disk.

## Quick Start

```bash
cd lab-specimen-flow
npm install
cp .env.example .env          # fill in the LIS / HIS endpoints and credentials
npm run dev                   # starts the whole stack: main process + vite + Electron
```

Then open the desktop window. The main screen shows, for every specimen in the batch, its current step, waiting time and retry count; the drawers cover the anomaly list, the critical-value hold queue and the handover summary draft. For the workstation-installation path (offline installer, capture-port allow-listing, `--doctor` self-check) see [`docs/install.md`](docs/install.md). The full command list, configuration keys, error-and-degradation tables, the acceptance checklist and the real captured screenshots live in the Chinese README.

## Repository Layout

```
lab-specimen-flow/
├── src/             # adapters, binding, adjudication, critical values, engine, queue, outbound, model, export, CLI, Electron main process + UI
├── tests/           # hand-labelled gold set, four-shape conformance, integration, stress and unit tests
├── docs/            # interface specs, architecture, CLI reference, examples, design docs, concepts and screenshots
├── scripts/         # build, benchmark, corpus generation and screenshot capture scripts
├── design-system/   # design tokens
├── assets/          # application and tray icons
├── reports/         # gold matrix, benchmark, scale and soak reports (checked in)
└── package.json / tsconfig.json / vite.config.ts / vitest.config.ts / .env.example
```

Full documentation: see README.md (Chinese)

---

## Follow Us

Scan the QR code to follow our official account for updates and community access:

![Follow Us](qrcode.jpg)