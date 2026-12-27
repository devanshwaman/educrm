# EduCRM security note

**Goal:** a counsellor can do the whole job without ever holding a student's number.

| Threat | Control |
|---|---|
| Logging in from home | Every staff request must come from the office subnet |
| Personal laptop in the office | Device must be approved; it signs every request with a non-extractable ECDSA key |
| Stolen or guessed password | Two-step sign-in (authenticator app); scrypt hashes; 5 wrong tries lock the account; 20-minute idle sign-out |
| Stolen session, replayed request | Token is bound to the device key; one-time nonce and 2-minute time window |
| Copying numbers to a phone | Masked on the server; full values are never sent to a browser |
| Moving a student to a personal phone | Numbers, emails, UPI and chat links are blocked, also when spelled in words, written in Indian-language digits or split across messages; incoming ones are hidden |
| Guessing hidden digits by searching | Ten phone or email searches in ten minutes, then an alert |
| Bulk export, scraping | No export function (lists can be imported, never taken out); over 60 different profiles an hour locks a counsellor |
| Snooping on colleagues' leads | Own students (team lead: own team), checked on the server |
| Stolen database file or backup | Phone, email and messages encrypted (AES-256-GCM); key kept apart from backups |
| Insider editing or deleting the log | Every view and change is hash-chained and the latest hash is signed outside the database |
| Stranger posing as a student | Web chat opens only after a one-time code; public forms cannot add a contact to an existing record |
| Forged provider messages | Webhooks must carry a valid HMAC signature |
| Script injection, data sent out by the page | Text is never rendered as HTML; content security policy allows this server only |
| Supply chain | No third-party packages or CDN |

**What leaves the office.** Stored data does not. A WhatsApp, SMS, email or call cannot reach a student without
handing the destination and content to a provider. One gateway does that and lists each hand-off under
"What left the office". Web chat and walk-ins are served by the office server; video is peer to peer.

**DPDP readiness.** Consent recorded at capture; STOP or withdrawal blocks outreach; under-18 applicants are blocked until
guardian consent is recorded (the stricter path; confirm any education exemption with counsel); erasure on request.
The audit log helps investigate and report a breach. This is design support, not a certificate of compliance.

**Honest limits.** A screen can still be photographed (names visible, numbers not; a watermark names the user). Copy and
right-click blocking are deterrents only. A determined person can still encode a number in ways a filter will miss.
The web enquiry form does not verify the numbers or emails typed into it. Someone holding both the server and its key can read the data and rewrite
the log, so restrict that access, encrypt the disk and copy the latest hash off-site. The hosted demo simulates the
network check and providers, auto-approves devices and skips two-step sign-in for its shared accounts.
