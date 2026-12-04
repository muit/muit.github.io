/**
 * Theming.
 *
 * Supports the preferred color scheme of the operation system as well as
 * the theme choice of the user.
 *
 */
const themeToggle = document.querySelector(".theme-toggle");
const chosenTheme = window.localStorage && window.localStorage.getItem("theme");
const chosenThemeIsDark = chosenTheme == "dark";
const chosenThemeIsLight = chosenTheme == "light";

// Detect the color scheme the operating system prefers.
function detectOSColorTheme() {
  if (chosenThemeIsDark) {
    document.documentElement.setAttribute("data-theme", "dark");
  } else if (chosenThemeIsLight) {
    document.documentElement.setAttribute("data-theme", "light");
  } else if (window.matchMedia("(prefers-color-scheme: dark)").matches) {
    document.documentElement.setAttribute("data-theme", "dark");
  } else {
    document.documentElement.setAttribute("data-theme", "light");
  }
}

// Switch the theme.
function switchTheme(e) {
  if (chosenThemeIsDark) {
    localStorage.setItem("theme", "light");
  } else if (chosenThemeIsLight) {
    localStorage.setItem("theme", "dark");
  } else {
    if (document.documentElement.getAttribute("data-theme") == "dark") {
      localStorage.setItem("theme", "light");
    } else {
      localStorage.setItem("theme", "dark");
    }
  }

  detectOSColorTheme();
  window.location.reload();
}

// Scroll-aware header: hide on scroll down, show on scroll up.
const header = document.querySelector(".header");
const autoHideMenu =
  document.querySelector('meta[name="auto-hide-menu"]')?.content !== "false";

if (header) {
  const root = document.documentElement;
  const height = () => header.offsetHeight || 64;
  const setHeight = () =>
    root.style.setProperty("--header-height", `${height()}px`);

  setHeight();
  addEventListener("resize", setHeight);
  addEventListener("load", setHeight);

  if (autoHideMenu) {
    let lastY = scrollY;
    let lastTime = performance.now();
    let speed = 0;
    let direction = 0;
    let offset = 0;
    let timer;
    let frame = 0;
    let touching = false;
    let queued = false;

    const apply = (value) => {
      offset = Math.max(-height(), Math.min(0, value));
      header.style.transform = offset ? `translate3d(0, ${offset}px, 0)` : "";
    };

    const stop = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
    };

    const settle = () => {
      const h = height();
      if (scrollY <= h) {
        apply(0);
        return;
      }
      if (offset <= -h || offset >= 0) return;

      const target = direction > 0 ? -h : 0;
      const distance = Math.abs(target - offset);
      const matches =
        (target === 0 && direction < 0) || (target === -h && direction > 0);
      const v0 = matches ? speed : 0;
      const duration = Math.max(
        120,
        Math.min(500, distance / Math.max(v0, 0.05) / 2)
      );
      const p0 = Math.min(0.9, (v0 * duration) / distance);
      const start = offset;
      const started = performance.now();

      stop();
      const step = (now) => {
        if (scrollY <= h) {
          apply(0);
          frame = 0;
          return;
        }

        const t = Math.min(1, (now - started) / duration);
        const eased = p0 * t + (1 - p0) * t * t;
        apply(start + (target - start) * eased);

        if (t < 1) {
          frame = requestAnimationFrame(step);
        } else {
          apply(target);
          frame = 0;
        }
      };
      frame = requestAnimationFrame(step);
    };

    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(settle, 140);
    };

    addEventListener(
      "scroll",
      () => {
        if (!queued) {
          queued = true;
          requestAnimationFrame(() => {
            const y = Math.max(0, scrollY);
            const delta = y - lastY;
            const elapsed = Math.max(
              1,
              Math.min(50, performance.now() - lastTime)
            );

            stop();
            direction = Math.sign(delta);
            speed = Math.abs(delta) / elapsed;
            lastY = y;
            lastTime = performance.now();
            apply(y <= height() ? 0 : offset - delta);
            queued = false;
          });
        }
        if (!touching) schedule();
      },
      { passive: true }
    );

    addEventListener(
      "touchstart",
      () => {
        touching = true;
        stop();
        clearTimeout(timer);
      },
      { passive: true }
    );

    const release = () => {
      touching = false;
      schedule();
    };

    addEventListener("touchend", release, { passive: true });
    addEventListener("touchcancel", release, { passive: true });
  }
}

// Native share when the browser supports it.
const nativeShare = document.querySelector(".share-native");
if (nativeShare && navigator.share) {
  nativeShare.hidden = false;
  nativeShare.addEventListener("click", async (event) => {
    event.preventDefault();
    try {
      await navigator.share({
        title: document.title,
        url: window.location.href,
      });
    } catch (error) {
      // The user dismissed the share sheet.
    }
  });
}

// Discord has no web share intent: copy the URL, then open Discord.
document.querySelectorAll("[data-share-url]").forEach((link) => {
  link.addEventListener("click", () => {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(link.dataset.shareUrl).catch(() => {});
    }
  });
});

// Event listener
if (themeToggle) {
  themeToggle.addEventListener("click", switchTheme, false);
  window
    .matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", (e) => e.matches && detectOSColorTheme());
  window
    .matchMedia("(prefers-color-scheme: light)")
    .addEventListener("change", (e) => e.matches && detectOSColorTheme());

  detectOSColorTheme();
} else {
  localStorage.removeItem("theme");
}
