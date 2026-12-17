// CarrierBots homepage: copy buttons, setup tabs, waitlist form. No tracking.
{
  const API = "https://api.carrierbots.com";

  for (const b of document.querySelectorAll("button.copy")) {
    b.addEventListener("click", async () => {
      const text = document.getElementById(b.dataset.copy)?.textContent ?? "";
      try {
        await navigator.clipboard.writeText(text);
        b.textContent = "Copied";
      } catch {
        b.textContent = "Select and copy";
      }
      setTimeout(() => (b.textContent = "Copy"), 1800);
    });
  }

  const tabs = [...document.querySelectorAll('[role="tab"]')];
  const show = (t) => {
    for (const x of tabs) {
      const on = x === t;
      x.setAttribute("aria-selected", String(on));
      x.tabIndex = on ? 0 : -1;
      document.getElementById(x.getAttribute("aria-controls")).hidden = !on;
    }
  };
  tabs.forEach((t, i) => {
    t.addEventListener("click", () => show(t));
    t.addEventListener("keydown", (e) => {
      const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
      if (!d) return;
      const n = tabs[(i + d + tabs.length) % tabs.length];
      show(n);
      n.focus();
    });
  });
  // Open the tab for the visitor's app if they came from a link like #setup-cursor.
  const fromHash = () => {
    const pick = { "setup-claude-code": "t-code", "setup-claude-desktop": "t-desk", "setup-cursor": "t-cursor", "setup-vscode": "t-vsc" }[location.hash.slice(1)];
    if (pick) {
      show(document.getElementById(pick));
      document.getElementById("setup").scrollIntoView();
    }
  };
  fromHash();
  addEventListener("hashchange", fromHash);

  const form = document.getElementById("wl");
  if (form) {
  const msg = document.getElementById("wl-msg");
  const input = document.getElementById("wl-email");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = input.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      msg.textContent = "That doesn't look like an email address.";
      input.focus();
      return;
    }
    if (!location.hostname.endsWith("carrierbots.com")) {
      msg.textContent = "This is a preview. The waitlist works on carrierbots.com.";
      return;
    }
    const btn = form.querySelector("button");
    btn.disabled = true;
    msg.textContent = "Saving…";
    try {
      const res = await fetch(`${API}/v0/waitlist`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      });
      if (res.ok) {
        msg.textContent = "You're on the list. We'll email your invite when a spot opens.";
        form.reset();
      } else if (res.status === 429) {
        msg.textContent = "Lots of sign-ups right now. Please try again tomorrow.";
      } else {
        msg.textContent = "That didn't work. Please check the address and try again.";
      }
    } catch {
      msg.textContent = "We couldn't reach the server. Please try again in a bit.";
    } finally {
      btn.disabled = false;
    }
  });
  }
}
