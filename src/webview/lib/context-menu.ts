const EDITABLE = 'input, textarea, [contenteditable=""], [contenteditable="true"]';

/**
 * VS Code gives every webview a native Cut/Copy/Paste menu. Keep it only where it
 * means something (an editable field, or over a text selection) and suppress it
 * elsewhere. VS Code reads `data-vscode-context` from the target's ancestors in its
 * own bubble-phase listener, so this capture-phase one updates `<body>` first.
 */
export function installContextMenuPolicy(): void {
  window.addEventListener(
    'contextmenu',
    (e) => {
      const target = e.target instanceof Element ? e.target : null;
      const editable = target !== null && target.closest(EDITABLE) !== null;
      const selected = (window.getSelection()?.toString().trim() ?? '') !== '';
      document.body.dataset.vscodeContext = JSON.stringify({
        preventDefaultContextMenuItems: !(editable || selected),
      });
    },
    true,
  );
}
