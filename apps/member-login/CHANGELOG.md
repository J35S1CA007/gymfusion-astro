# Changelog

## 2026-12-22 — local cutover pause

Temporary fail-closed credential/reset/issuance pause, lifted only with CREDENTIAL_CUTOVER_STATE=OPEN. Preserve sign-in/session/logout handling. Block Graph issuance before network access. No production activation.

Scoped local UAT successor: while the pause remains closed, only the exact signed C0 account-provisioning POST and exact Password Setup redemption POST may pass the route gate. They require current signed C0 eligibility with an active tester run and a server-side check for the approved synthetic email; recovery and reset issuance remain paused. Production activation is not authorized.

## 2026-12-22 — isolated tester signature diagnostic and Part 2 forwarding

Split the read-only tester signing compatibility check onto its own exact POST route, separate from D1 nonce-writing claims. Added the missing exact Part 2 API service-binding route so `/api/eoi/part-2` reaches the authenticated Member Portal handler. Existing tester checks and the general maintenance pause remain fail-closed.
