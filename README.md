# Seek Freeze Fix for d Anime Store

[日本語](README.ja.md)

[Install the extension from Firefox Browser Add-ons](https://addons.mozilla.org/firefox/addon/d-anime-store-seek-freeze-fix/)

Seek Freeze Fix for d Anime Store addresses a Firefox problem in which an
accurate seek can immediately show a still frame several seconds later while
audio and `currentTime` continue from the requested position. The video remains
temporarily frozen until the logical clock catches up.

The extension repairs the incorrect fragmented-MP4 sample-dependency metadata
before Firefox indexes a matching Media Source Extensions append. It does not
change the requested seek time. The repair is narrowly scoped to known encrypted
H.264 packaging on d Anime Store, and inputs that fail its repair-specific
conditions pass through unchanged.

Japanese is the extension's primary and fallback locale. Firefox displays the
English name and description when its interface uses an English locale.

English is the primary language for repository development and issue
discussion. Reports and contributions in Japanese are also welcome.

This is an independent community project. It is not affiliated with, endorsed
by, or supported by NTT DOCOMO, d Anime Store, Mozilla, or their affiliates.
Its warm-toned D, play symbol, seek bar, and sparkle are original project
artwork. The palette and playback motif signal its purpose on d Anime Store
without reproducing or adapting the service's logo, wordmark, app icon,
characters, or visual assets.

## Privacy and permissions

The extension:

- sends no data off the device and retains none persistently;
- has no background script, remote requests, analytics, or persistent storage;
- inspects the current player route and only the structural MP4 metadata needed
  for the repair;
- does not inspect DOM text, cookies, account data, DRM licenses, or license
  traffic;
- does not transmit diagnostics;
- does not modify or retain media or encryption payloads; and
- keeps limited counters, decisions, timestamps, and the current player route
  in page memory for local troubleshooting.

Manifest V2 requires an origin-wide host permission for
`https://animestore.docomo.ne.jp/*`. The content-script matches and a second
runtime guard restrict execution to the site's desktop player routes. Review
[`extension/manifest.json`](extension/manifest.json) and
[`extension/rap-fix.js`](extension/rap-fix.js) for the complete behavior.

The repair has to run in the page's `MAIN` JavaScript world before the player
creates its media objects. As a result, the d Anime Store page can detect or
interfere with the injected wrappers and the in-memory diagnostic object. That
object contains only the current route, timestamps, counters, bounded errors,
and repair decisions; it does not grant the page any extension API or expose
cookies, credentials, or browser-profile data.

## Safety boundary

To decide whether a repair is safe, the extension validates the relevant MP4
box structure, selected encrypted AVC sample entry, protection scheme, AVC
configuration record, track identity, defective default flags, and one of two
known fragment layouts. This is not a complete MP4 validator. Inputs that fail
any repair-specific invariant pass through unchanged, while Firefox remains
responsible for validating the rest of the media and encryption metadata.

For an accepted fragment, the extension restores the non-sync default already
declared by the representation's initialization segment while preserving an
explicit sync first sample. The transformation is length-preserving and is
checked again before the append reaches Firefox. Clear AVC, AVC3, HEVC, AV1,
WebM, audio, unexpected encryption layouts, and changed packaging are not
rewritten.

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

Temporary add-ons disappear when Firefox exits. Removing the add-on cannot undo
main-world wrappers in a page that is already open, so reload or close existing
player pages after installation, disabling, or removal. Persistent installation
on normal Firefox release builds requires a Mozilla-signed package.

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
Packaging verifies that the archive contains exactly the readable, unbundled
`manifest.json`, `rap-fix.js`, Japanese and English locale catalogs, original
SVG artwork, six exact-size PNG icon renditions, and `LICENSE`, and that every
packaged file matches the working-tree source.

The tests construct synthetic ISO BMFF data in memory. No captured media,
account data, browser profile, site response, or investigation artifact is
included in this repository.

## Reporting problems safely

Use the bug-report form and include only the requested sanitized fields. Do not
upload browser profiles, cookies, credentials, page captures, full URLs, media
segments, manifests, HAR files, DRM or license traffic, PSSH data, or raw browser
logs. Review diagnostic objects before sharing them and omit `scope` and
`installedAt`.

## License

Source code and the original icon artwork are available under the
[Mozilla Public License 2.0](LICENSE).

This project was developed with AI assistance under human direction and review.
The maintainer remains responsible for the published code and artwork.
