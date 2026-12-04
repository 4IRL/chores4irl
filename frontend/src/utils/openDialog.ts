// Every modal in the app is conditionally mounted in a portal and carries
// role="dialog" aria-modal="true", so a matching node in the DOM means a modal is open.
export function isModalDialogOpen(): boolean {
  return document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
}
