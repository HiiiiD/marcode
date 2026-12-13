const EDITABLE = 'input, textarea, [contenteditable=""], [contenteditable="true"]';

/**
 * VS Code gives every webview a native Cut/Copy/Paste menu, all or nothing. Keep it
 * in editable fields only; over a read-only selection, hide it and expose the text as
 * `webviewSection: 'selection'` so the contributed `marcode.copySelection` item shows
 * alone. VS Code reads `data-vscode-context` in its own bubble-phase listener, so this
 * capture-phase one updates `<body>` first.
 */
export function installContextMenuPolicy(): void {
  window.addEventListener(
    'contextmenu',
    (e) => {
      const target = e.target instanceof Element ? e.target : null;
      const editable = target !== null && target.closest(EDITABLE) !== null;
      const selectedText = window.getSelection()?.toString() ?? '';
      const context = editable
        ? { preventDefaultContextMenuItems: false }
        : selectedText.trim() !== ''
          ? { preventDefaultContextMenuItems: true, webviewSection: 'selection', selectedText }
          : { preventDefaultContextMenuItems: true };
      document.body.dataset.vscodeContext = JSON.stringify(context);
    },
    true,
  );
}
