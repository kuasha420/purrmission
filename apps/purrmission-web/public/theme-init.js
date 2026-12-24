(function () {
  try {
    var stored = localStorage.getItem('purrmission-theme');
    var theme = stored === 'light' || stored === 'dark' || stored === 'system' ? stored : 'dark';
    document.documentElement.dataset.theme = theme;
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.setAttribute('content', theme === 'system' ? 'light dark' : theme);
    }
  } catch (_) {
    document.documentElement.dataset.theme = 'dark';
  }
})();
