# OpenHelp Companion

Optional Manifest V3 extension for Chromium browsers. It sends tab context to
the paired OpenHelp desktop app on loopback. The app can include that context
in a request to the AI provider you select.

## Install from source

From the OpenHelp repository root:

```sh
cd openhelp-browser
npm ci
npm run build
```

1. In Chrome, open `chrome://extensions` and enable Developer mode.
2. Choose **Load unpacked** and select the generated `openhelp-browser/dist` directory.
3. In OpenHelp Settings, choose **Connect browser extension**.
4. Within 60 seconds, open the companion toolbar popup and choose **Connect**.

The unpacked development build requests access to HTTP and HTTPS sites.
Use a separate browser profile for testing. Review the
[pairing and capture protocol](CONTRACT.md) before use.

Run `npm test` from this directory to test the extension. The source is
covered by the repository's [Apache-2.0 license](../LICENSE).
