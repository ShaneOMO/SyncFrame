(function () {
  try {
    if (localStorage.getItem("syncframe-theme") === "light") {
      document.documentElement.classList.remove("dark");
    }
  } catch (_) {}
})();
