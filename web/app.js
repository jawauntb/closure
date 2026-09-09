(function () {
  "use strict";

  /* ---------------------------------------------------------------------
   * Theme toggle — persisted in localStorage, respects prefers-color-scheme
   * as the default, manual override wins via data-theme on <html>.
   * ------------------------------------------------------------------- */
  var root = document.documentElement;
  var themeToggle = document.getElementById("themeToggle");
  var STORAGE_KEY = "closure-theme";

  function getStoredTheme() {
    try {
      return window.localStorage.getItem(STORAGE_KEY);
    } catch (err) {
      return null;
    }
  }

  function storeTheme(value) {
    try {
      window.localStorage.setItem(STORAGE_KEY, value);
    } catch (err) {
      /* localStorage unavailable (private mode, blocked) — theme just won't persist */
    }
  }

  function systemPrefersDark() {
    try {
      return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    } catch (err) {
      return true;
    }
  }

  function applyTheme(theme) {
    if (theme === "light" || theme === "dark") {
      root.setAttribute("data-theme", theme);
    } else {
      root.removeAttribute("data-theme");
    }
    if (themeToggle) {
      var effectiveDark = theme === "dark" || (theme !== "light" && systemPrefersDark());
      themeToggle.setAttribute("aria-pressed", String(effectiveDark));
      themeToggle.setAttribute(
        "aria-label",
        effectiveDark ? "Switch to light theme" : "Switch to dark theme"
      );
    }
  }

  var stored = getStoredTheme();
  applyTheme(stored);

  if (themeToggle) {
    themeToggle.addEventListener("click", function () {
      var current = root.getAttribute("data-theme");
      var currentlyDark = current === "dark" || (!current && systemPrefersDark());
      var next = currentlyDark ? "light" : "dark";
      applyTheme(next);
      storeTheme(next);
    });
  }

  /* ---------------------------------------------------------------------
   * Mobile nav toggle
   * ------------------------------------------------------------------- */
  var navToggle = document.getElementById("navToggle");
  var navLinks = document.getElementById("navLinks");

  if (navToggle && navLinks) {
    navToggle.addEventListener("click", function () {
      var isOpen = navLinks.classList.toggle("mobile-open");
      navToggle.setAttribute("aria-expanded", String(isOpen));
    });

    navLinks.querySelectorAll("a").forEach(function (link) {
      link.addEventListener("click", function () {
        navLinks.classList.remove("mobile-open");
        navToggle.setAttribute("aria-expanded", "false");
      });
    });
  }

  /* ---------------------------------------------------------------------
   * Copy-to-clipboard — install pill + MCP config snippet
   * ------------------------------------------------------------------- */
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    // Fallback for browsers without the async Clipboard API.
    return new Promise(function (resolve, reject) {
      try {
        var textarea = document.createElement("textarea");
        textarea.value = text;
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.appendChild(textarea);
        textarea.focus();
        textarea.select();
        var ok = document.execCommand("copy");
        document.body.removeChild(textarea);
        ok ? resolve() : reject(new Error("execCommand copy failed"));
      } catch (err) {
        reject(err);
      }
    });
  }

  document.querySelectorAll("[data-copy-target]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      var targetId = btn.getAttribute("data-copy-target");
      var target = document.getElementById(targetId);
      if (!target) return;
      var text = target.textContent.replace(/ /g, " ").trim();

      copyText(text)
        .then(function () {
          var label = btn.querySelector(".copy-label");
          var originalLabel = label ? label.textContent : null;
          var originalText = btn.textContent;
          btn.classList.add("copied");
          if (label) {
            label.textContent = "Copied";
          } else {
            btn.textContent = "copied";
          }
          window.setTimeout(function () {
            btn.classList.remove("copied");
            if (label && originalLabel !== null) {
              label.textContent = originalLabel;
            } else if (!label) {
              btn.textContent = originalText;
            }
          }, 1600);
        })
        .catch(function () {
          /* Clipboard unavailable — silently ignore, the text is still visible/selectable */
        });
    });
  });

  /* ---------------------------------------------------------------------
   * FAQ accordion
   * ------------------------------------------------------------------- */
  document.querySelectorAll(".faq-item").forEach(function (item) {
    var question = item.querySelector(".faq-question");
    if (!question) return;
    question.addEventListener("click", function () {
      var isOpen = item.getAttribute("data-open") === "true";
      // Close siblings for a classic single-open accordion feel, optional but tidy.
      item.closest(".faq").querySelectorAll(".faq-item").forEach(function (sibling) {
        if (sibling !== item) {
          sibling.setAttribute("data-open", "false");
          var q = sibling.querySelector(".faq-question");
          if (q) q.setAttribute("aria-expanded", "false");
        }
      });
      item.setAttribute("data-open", String(!isOpen));
      question.setAttribute("aria-expanded", String(!isOpen));
    });
  });

  /* ---------------------------------------------------------------------
   * Scroll reveal
   * ------------------------------------------------------------------- */
  var revealEls = document.querySelectorAll(".reveal");
  if ("IntersectionObserver" in window && revealEls.length) {
    var observer = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.12, rootMargin: "0px 0px -60px 0px" }
    );
    revealEls.forEach(function (el) {
      observer.observe(el);
    });
  } else {
    revealEls.forEach(function (el) {
      el.classList.add("is-visible");
    });
  }

  /* ---------------------------------------------------------------------
   * Checkout button — POST /api/checkout, expect { url }, redirect there.
   * Falls back to #waitlist / mailto if the endpoint 404s or errors.
   * ------------------------------------------------------------------- */
  var checkoutBtns = document.querySelectorAll("[data-checkout-plan]");
  var FALLBACK_HASH = "#waitlist";
  var FALLBACK_MAILTO = "mailto:hello@closure.sh?subject=Closure%20Pro%20waitlist";

  function fallbackToWaitlist() {
    var target = document.getElementById("waitlist");
    if (target) {
      window.location.hash = FALLBACK_HASH;
      target.scrollIntoView({ behavior: "smooth", block: "center" });
    } else {
      window.location.href = FALLBACK_MAILTO;
    }
  }

  checkoutBtns.forEach(function (btn) {
    btn.addEventListener("click", function () {
      if (btn.dataset.state === "loading") return;
      btn.dataset.state = "loading";
      var originalText = btn.textContent;
      var plan = btn.getAttribute("data-checkout-plan") || "pro-monthly";
      var tier = plan === "pro-lifetime" ? "lifetime" : "monthly";
      btn.textContent = "Redirecting…";
      btn.disabled = true;

      fetch("/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tier: tier }),
      })
        .then(function (res) {
          if (!res.ok) throw new Error("checkout endpoint returned " + res.status);
          return res.json();
        })
        .then(function (data) {
          if (data && data.url) {
            window.location.href = data.url;
          } else {
            throw new Error("checkout response missing url");
          }
        })
        .catch(function () {
          btn.textContent = originalText;
          btn.disabled = false;
          btn.dataset.state = "idle";
          fallbackToWaitlist();
        });
    });
  });

  /* ---------------------------------------------------------------------
   * Footer year
   * ------------------------------------------------------------------- */
  var yearEl = document.getElementById("year");
  if (yearEl) {
    yearEl.textContent = String(new Date().getFullYear());
  }
})();
