<img src="assets/icons/png/icon_128x128.png" width="72" height="72" alt="">

# OpenHelp

OpenHelp is a desktop meeting assistant for macOS and Windows. It transcribes
microphone and system audio, creates searchable meeting notes, and answers
questions using context you choose to share.

[Download OpenHelp](https://openhelp.vibefail.wtf/) or see [GitHub Releases](https://github.com/Sricharan07/openhelp/releases).
The pilot offers a personal invite on first launch. Choose Continue without
an invite to use local models or your own providers instead. The Mac
installers are signed and notarized. The Windows installer is unsigned.
Verify checksums before installing.

From version 0.2.0 the app updates itself. It downloads a new version in the
background, never during a session, and the next launch is the new version.

Use local speech recognition and Ollama, or connect your own model and
transcription providers. The desktop client does not require an OpenHelp account.

## Run from source

Use Node.js 22.6 or newer with npm, stable Rust and Cargo, and Python 3 for
native dependency builds. Install Xcode Command Line Tools on macOS or Visual
Studio Build Tools with Desktop development with C++ on Windows.

```sh
git clone https://github.com/Sricharan07/openhelp.git
cd openhelp
npm ci
npm run build:native
npm start
```

The first install downloads Electron and local model assets. Allow several GB
of free disk space. In Settings, select a transcription engine under Audio
and a model under AI Providers. Grant microphone and screen recording access
only for features you use.

## Privacy and integrations

- Get permission from meeting participants before capturing or sharing content.
- Meeting history is stored in the OpenHelp app data directory. A cloud
  provider can receive audio, transcripts, images or document excerpts,
  depending on the selected features. Use local providers for sensitive sessions.
- The optional [browser companion](openhelp-browser/) can send page content
  to the desktop client. Review its browser permissions before loading it.
- The optional [self-hosted backend](backend/) provides invite-only chat and
  live transcription. It does not include a calendar proxy. Source builds
  default to no service. Set `OPENHELP_API_URL` only to a server you trust.
  Pilot releases use openhelp.vibefail.wtf for invited users. They send
  managed chat to Anthropic or OpenAI and managed audio to ElevenLabs.
  See [.env.example](.env.example).
- Keep API keys, local profiles, recordings and unsanitized logs out of Git
  and issue reports.

## Development

| Command | Purpose |
| --- | --- |
| `npm run build` | Type-check and build the React renderer |
| `npm run typecheck:electron` | Check the main process and preload |
| `npm run build:electron` | Bundle the Electron code and workers |
| `npm run test:lib` | Run renderer utility tests |
| `npm run test:openhelp` | Check the app identity, provider routing and privacy defaults |
| `npm run test:electron` | Bundle Electron and run the service and audio tests |
| `npm run app:build` | Package the desktop client locally |

### Release a new version

Every installed copy moves to the newest GitHub release by itself, so test
before publishing. Never embed invites, signing keys or provider secrets.

1. Set the version in `package.json` with `npm version --no-git-tag-version`,
   and push.
2. Run the Build OpenHelp pilot workflow. It packages Mac arm64, Mac x64 and
   Windows x64 on native runners, and lets the Windows app update itself.
3. On a Mac with the Developer ID certificate, download the results into one
   folder, then sign, notarize and pack the Mac apps. Apple's notary service
   needs an App Store Connect team key with the Developer role:

```sh
export APPLE_API_KEY=~/.appstoreconnect/private_keys/AuthKey_KEYID.p8
export APPLE_API_KEY_ID=KEYID APPLE_API_ISSUER=ISSUER_ID
gh run download RUN_ID --dir installers && mv installers/*/* installers/
node scripts/release-mac.mjs installers
```

4. Create the release with every file in that folder. It must be the latest
   release, not a prerelease, or installed copies will not find it:

```sh
gh release create v1.2.3 installers/OpenHelp-* installers/latest*.yml installers/SHA256SUMS.txt --latest
```

Use synthetic examples for regression tests. Do not contribute real meeting
transcripts, profiles, documents, voice samples or credentials.

## License

OpenHelp is licensed under the [Apache License, Version 2.0](LICENSE).
Third-party libraries, [Inter](src/font/Inter-4.1/LICENSE.txt),
[provider artwork](src/assets/provider-logos/README.md) and separately
downloaded models retain their respective terms.
