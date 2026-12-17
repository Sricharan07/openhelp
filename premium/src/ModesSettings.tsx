export { default, default as ModesSettings } from '../../src/components/settings/ModesSettings';

// Keep the display calculation independently safe for older consumers whose
// backend omitted content from an upload response.
export const referenceFileSizeKb = (file: { content?: string }): string =>
  (((file.content?.length ?? 0) / 1000)).toFixed(1);
