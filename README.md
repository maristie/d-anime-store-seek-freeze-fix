# Seek Freeze Fix for d Anime Store

[日本語](README.ja.md)

[Install the extension from Firefox Browser Add-ons](https://addons.mozilla.org/firefox/addon/d-anime-store-seek-freeze-fix/)

This extension fixes a Firefox issue where seeking on d Anime Store can show a
future frame and temporarily freeze the video while audio continues normally.
It corrects faulty fragmented-MP4 metadata before Firefox processes it, without
changing the requested seek time. Only known encrypted H.264 layouts are
repaired; anything else passes through unchanged.

The extension defaults to Japanese and displays English when Firefox uses an
English locale. English is the primary language for repository development, but
reports and contributions in Japanese are welcome.

This is an independent community project. It is not affiliated with, endorsed
by, or supported by NTT DOCOMO, d Anime Store, Mozilla, or their affiliates.
The extension icon is original artwork and does not reproduce or adapt official
branding or assets.

## Privacy and permissions

The extension:

- sends no data and stores nothing persistently;
- has no background script, remote requests, analytics, or persistent storage;
- inspects only the player route and MP4 metadata needed for the repair;
- does not inspect page text, cookies, account data, DRM licenses, or license
  traffic;
- does not modify or store media or encryption payloads; and
- keeps limited troubleshooting data in page memory, such as counters,
  timestamps, and repair decisions.

Manifest V2 requires an origin-wide host permission for
`https://animestore.docomo.ne.jp/*`. The content-script matches and a second
runtime guard restrict execution to the site's desktop player routes. Review
[`extension/manifest.json`](extension/manifest.json) and
[`extension/rap-fix.js`](extension/rap-fix.js) for the complete behavior.

The repair runs in the page's `MAIN` JavaScript world before the player creates
its media objects. The page can therefore detect or interfere with the repair
and its in-memory diagnostics. Those diagnostics expose no extension API,
cookies, credentials, or browser-profile data.

## Safety boundary

Before making a repair, the extension checks the relevant MP4 structure,
encrypted AVC configuration, track identity, defective flags, and one of two
known fragment layouts. It is not a complete MP4 validator. If any required
check fails, the input passes through unchanged and Firefox performs its normal
validation.

For an accepted fragment, the extension restores the initialization segment's
non-sync default while keeping the first sample explicitly marked as sync. The
result is the same length and is checked again before reaching Firefox. Other
codecs, audio, clear video, and unknown or changed layouts are not rewritten.

Initialization state and diagnostic counters are committed only after Firefox
accepts the append and `SourceBuffer` emits `update`. An `error` or `abort`
discards the pending decision.

This extension is a compatibility workaround, not a DRM bypass. It does not
decrypt content or change entitlement checks.

## Temporary installation

The extension targets desktop Firefox 140 or newer on Windows, macOS, and
Linux. Firefox for Android is not currently supported because the extension is
scoped to the desktop player routes.

1. Open `about:debugging#/runtime/this-firefox` in Firefox 140 or newer.
2. Select **Load Temporary Add-on**.
3. Select `extension/manifest.json` from this repository.
4. Open or reload a d Anime Store player page.

Temporary add-ons disappear when Firefox exits. Reload or close existing player
pages after installing, disabling, or removing the extension. Persistent
installation on standard Firefox builds requires a Mozilla-signed package.

## Build and test

Requirements:

- Node.js 20 or newer
- npm

Run:

```sh
npm ci
npm test
npm run package
```

The unsigned package is written to `dist/d-anime-store-seek-freeze-fix.xpi`.
Packaging verifies the archive contents and confirms that every packaged file
matches the working-tree source.

The tests construct synthetic ISO BMFF data in memory. No captured media,
account data, browser profile, site response, or investigation artifact is
included in this repository.

## Reporting problems safely

Use the bug-report form and include only the requested sanitized fields. Never
upload profiles, cookies, credentials, page captures, full URLs, media files,
manifests, HAR files, DRM or license traffic, PSSH data, or raw browser logs.
Review diagnostics before sharing them and omit `scope` and `installedAt`.

## License

Source code and the original icon artwork are available under the
[Mozilla Public License 2.0](LICENSE).

This project was developed with AI assistance under human direction and review.
The maintainer remains responsible for the published code and artwork.
