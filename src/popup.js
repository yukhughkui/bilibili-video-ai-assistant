(function () {
  'use strict';

  const root = document.getElementById('app');
  const quick = globalThis.VSA_QUICK_SETTINGS;
  if (!root || !quick) return;

  quick.mount(root, {
    mode: 'popup',
    onClose: () => window.close()
  });
})();
