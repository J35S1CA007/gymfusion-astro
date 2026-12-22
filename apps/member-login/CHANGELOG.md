# Changelog

## 2026-12-22 — local cutover pause

Temporary fail-closed credential/reset/issuance pause, lifted only with CREDENTIAL_CUTOVER_STATE=OPEN. Preserve sign-in/session/logout handling. Block Graph issuance before network access. No production activation.

Scoped local UAT successor: while the pause remains closed, only the exact signed C0 account-provisioning POST and exact Password Setup redemption POST may pass the route gate. They require current signed C0 eligibility with an active tester run and a server-side check for the approved synthetic email; recovery and reset issuance remain paused. Production activation is not authorized.

## 2026-12-22 — isolated tester signature diagnostic and Part 2 forwarding

Added the missing exact Part 2 API service-binding route so `/api/eoi/part-2` reaches the authenticated Member Portal handler. Existing tester checks and the general maintenance pause remain fail-closed.

## 2026-12-22 — tester-only portal access during maintenance

While the global cutover pause is closed, C0 portal reads, EOI Parts 2–4 submissions, and Supporting Evidence operations require the signed C0 eligibility response to report both a required and active tester run. Missing or inactive authority is denied before data reads or writes; normal behavior is unchanged when the pause is explicitly open.

Restricted Test 01 run duration is being aligned to a maximum of 24 hours in Wix C0. Member Login and Portal continue to rely on each current signed C0 eligibility read for active/revoked/expired authority; ordinary sessions and Password Setup expiry remain unchanged.
