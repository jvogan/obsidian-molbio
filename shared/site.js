// Screenshot viewer and video behavior for the MolBio site.
(function () {
  "use strict";

  // Open a full-size screenshot in a dialog when its button is pressed.
  var dialog = document.querySelector("dialog.lightbox");
  if (dialog && typeof dialog.showModal === "function") {
    var img = dialog.querySelector("img");
    document.querySelectorAll(".shot button[data-full]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        img.src = btn.getAttribute("data-full");
        img.alt = btn.querySelector("img").alt;
        dialog.showModal();
      });
    });
    dialog.addEventListener("click", function (e) {
      if (e.target === dialog) dialog.close();
    });
  }

  // Theme switch: flips between Obsidian-style dark and light, and remembers the choice.
  var root = document.documentElement;
  var themeBtn = document.querySelector("button.theme");
  function current() {
    return root.dataset.theme || (window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  }
  function label() {
    var next = current() === "dark" ? "light" : "dark";
    themeBtn.textContent = next === "light" ? "Light mode" : "Dark mode";
    themeBtn.setAttribute("aria-label", "Switch to " + next + " mode");
  }
  if (themeBtn) {
    label();
    themeBtn.addEventListener("click", function () {
      root.dataset.theme = current() === "dark" ? "light" : "dark";
      try { localStorage.setItem("molbio-theme", root.dataset.theme); } catch (e) {}
      label();
    });
  }

  // Videos loop silently. With reduced motion, they stop on the poster and show controls.
  var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  document.querySelectorAll("video[data-loop]").forEach(function (v) {
    if (reduce) {
      v.removeAttribute("autoplay");
      v.pause();
      v.controls = true;
      return;
    }
    if ("IntersectionObserver" in window) {
      new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) v.play().catch(function () {});
          else v.pause();
        });
      }, { threshold: 0.25 }).observe(v);
    }
  });
})();
