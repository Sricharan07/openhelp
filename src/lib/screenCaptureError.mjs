// src/lib/screenCaptureError.mjs
//
// ipcRenderer.invoke rejects with "Error invoking remote method '<channel>': <Name>: <message>".
// Electron formats it the same on macOS and Windows. Strip that wrapper so the
// overlay shows the main-process reason ("Screen capture timed out.") itself.

/**
 * @param {unknown} error
 * @returns {string}
 */
export function screenCaptureFailureReason(error) {
  return (error instanceof Error ? error.message : 'Screen capture failed')
    .replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '');
}
