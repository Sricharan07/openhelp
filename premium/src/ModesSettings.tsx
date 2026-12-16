import React from 'react';

// Compatibility source for open-source builds where the full premium
// settings surface is not present. Keep the loader acyclic and render nothing
// rather than importing the public shim back through src/premium.
export const ModesSettings: React.FC = () => null;
export default ModesSettings;

// Keep the display calculation independently safe for older consumers whose
// backend omitted content from an upload response.
export const referenceFileSizeKb = (file: { content?: string }): string =>
  (((file.content?.length ?? 0) / 1000)).toFixed(1);
