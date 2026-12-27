# EduCRM

**Live demo:** https://educrm-o1aa.onrender.com/demo

An admissions CRM where student data stays in the office and every channel lands on one timeline.
Built for the NOVA '26 AI Hackathon (IIM Bangalore).
## Run it (2 minutes, no packages to install)

Needs Node.js 22.13 or newer.

```bash
node server.js --demo     # synthetic data: 120 students, 6 staff
# open http://localhost:3000          staff
# open http://localhost:3000/student  the student's side
node --test test/*.test.js            # 28 security and gateway tests
```

Demo accounts (password `Demo@2026`, test accounts only): `counsellor`, `lead`, `manager`.

## Three-minute tour for reviewers

Open `/demo`: the student's phone and the office CRM sit side by side.

1. Click **Enter as Counsellor** (this also registers the browser as an office PC).
2. On the phone, send an enquiry, a WhatsApp, an SMS and a web chat (with its one-time code).
3. In **Students**, search the name: one record, one timeline, number masked. Filter it by channel.
4. Call and video the student.
5. Open **Security lab** and try ten attacks. Sign in as Manager to see the alerts they raised.

## For the counsellor

- The queue puts the likeliest admissions first and says why (plain rules, no AI model).
- Replies in English or Hindi, with the student's name and course filled in; **Next** moves to the next person.
- Managers can import a lead list. Nothing can be exported.

## What is real and what is simulated

| Piece | Status |
|---|---|
| Web form, web chat with one-time code, walk-in, video (WebRTC) | Working |
| WhatsApp (Cloud API), email (SMTP) | Adapter written and tested against a local stand-in. Not yet run against the real service. Simulated in the demo |
| SMS, phone calls | Generic HTTP adapter for a vendor bridge. Simulated in the demo |
| Office network check, two-step sign-in, device approval | On in production. The demo simulates the network, skips two-step for its shared accounts and auto-approves devices |
| Data | 100% synthetic. Phone numbers start with 5, which no Indian mobile does |

## Architecture

![architecture](docs/architecture.png)

One Node.js process and one SQLite file on an office server. No third-party packages, no CDN, no AI service.

| File | Job |
|---|---|
| `server.js` | Routes and access checks |
| `lib/security.js` | Encryption, masking, contact filter, device signatures, two-step codes, network gate |
| `lib/crm.js` | Identity matching, allocation, channel gateway |
| `lib/providers.js` | The only code that sends anything outside |
| `lib/store.js` | Database and hash-chained audit log |
| `lib/seed.js` | Synthetic data seed |

## Production set-up

1. Copy `.env.example` to `.env`; set `OFFICE_CIDRS`, TLS files (browsers need HTTPS for device keys) and provider keys.
2. `node --env-file=.env server.js`. The first run prints an admin password and a one-time device code.
3. Register the manager's PC with the code. The first sign-in sets up the authenticator app. Approve other PCs from **Security**.
4. Expose only `/student`, `/student.js`, `/styles.css`, `/public/*`, `/gateway/*`, `/api/config` through your reverse proxy. Keep the rest on the LAN.
5. Nightly: `node scripts/backup.js /path/on/second/disk`.

WhatsApp: point the Meta webhook at `/gateway/whatsapp`. Free-text messages reach a student only within 24 hours of
their last message; outside that window Meta requires approved templates, which this build does not send yet.

## Not done yet

WhatsApp templates, DLT registration for SMS, inbound email, a TURN server for video across strict networks, load testing.

## Documents

[Security note](docs/SECURITY.md) · [Cost per seat](docs/COST.md) · [Cost sheet](docs/cost-per-seat.xlsx)

## AI tools used

Built with Claude (Anthropic) as the coding and writing assistant. The product itself calls no AI service.
