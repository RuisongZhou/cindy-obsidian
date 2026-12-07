// A prewarmed sidebar can exist beside the visible one. Start the workbench
// only when its document is shown, without holding up the visible sidebar.
function startWhenVisible() {
  if (document.hidden) return;
  document.removeEventListener('visibilitychange', startWhenVisible);
  void import('./local-workbench.js');
}

document.addEventListener('visibilitychange', startWhenVisible);
startWhenVisible();
