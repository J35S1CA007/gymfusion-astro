# Changelog

## 2026-12-22 — local cutover pause

Temporary fail-closed credential/reset/issuance pause, lifted only with CREDENTIAL_CUTOVER_STATE=OPEN. Preserve sign-in/session/logout handling. Block Graph issuance before network access. No production activation.

Scoped local UAT successor: while the pause remains closed, only the exact signed C0 account-provisioning POST and exact Password Setup redemption POST may pass the route gate. They require current signed C0 eligibility with an active tester run and a server-side check for the approved synthetic email; recovery and reset issuance remain paused. Production activation is not authorized.
