const form = document.querySelector("#activation-form");
const input = document.querySelector("#activation-code");
const button = form?.querySelector("button[type=submit]");
const statusEl = document.querySelector("#activation-status");
const continueLink = document.querySelector("#continue-link");

form?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const activationCode = String(input?.value || "").trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(activationCode)) {
    if (statusEl) statusEl.textContent = "Enter the one-time code provided by the Studio Manager.";
    input?.focus();
    return;
  }
  if (input) input.value = "";
  if (button) button.disabled = true;
  if (statusEl) statusEl.textContent = "Activating this browser…";
  try {
    const response = await fetch("/api/tester/activate", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ activationCode }),
    });
    if (!response.ok) throw new Error("ACTIVATION_FAILED");
    if (statusEl) statusEl.textContent = "This browser is activated for the authorised test run.";
    if (continueLink) continueLink.hidden = false;
  } catch {
    if (statusEl) statusEl.textContent = "Activation could not be confirmed. Contact the Studio Manager before trying again.";
    if (button) button.disabled = false;
  }
});
