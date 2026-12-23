// Runs before the first paint, so the page never flashes in the wrong theme.
(function () {
  let saved = null;
  try { saved = localStorage.getItem("trove_theme"); } catch (_) {}
  const dark = saved ? saved === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.classList.toggle("dark", dark);
  document.querySelector('meta[name="theme-color"]').content = dark ? "#0e1116" : "#fbf9f6";
})();
