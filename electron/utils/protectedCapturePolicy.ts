// Can passive live-context capture leave OpenHelp's content-protected windows
// on screen instead of hiding them (the hide/restore made the overlay flash on
// every transcript segment)?
//
// macOS: setContentProtection sets NSWindowSharingNone, so the overlay is
// excluded from screen capture.
// Windows: Electron applies WDA_EXCLUDEFROMCAPTURE on Windows 10 2004
// (build 19041) and later, so captures show what is behind the overlay. Older
// builds only get WDA_MONITOR, which captures the overlay as a black box, so
// they keep hiding.
//
// Pure module: platform and release are injected so both branches are
// unit-testable from either OS (see __tests__/protectedCapturePolicy.test.mjs).

const WINDOWS_EXCLUDE_FROM_CAPTURE_BUILD = 19041;

export function protectedWindowsExcludedFromCapture(platform: NodeJS.Platform, osRelease: string): boolean {
  switch (platform) {
    case 'darwin':
      return true;
    case 'win32':
      // os.release() on Windows is "major.minor.build", e.g. "10.0.26100".
      return Number(osRelease.split('.')[2]) >= WINDOWS_EXCLUDE_FROM_CAPTURE_BUILD;
    default:
      return false;
  }
}
