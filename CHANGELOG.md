# Changelog

## Unreleased

## 0.9.1 - 2026-12-26

- Make first-run library setup more reliable. Keep the saved library-root filter
  during overlapping requests, let Escape close the idle dialog, and preserve
  the form when a save times out. Retain browser diagnostics on setup failures.
- Speed up audio intelligence by decoding eligible tracks once for all analysis
  windows. Longer tracks still use the existing loader. Keep the TensorFlow
  model and analysis profile unchanged so existing results remain reusable.
- Start loading album thumbnails as soon as the album list is ready on artist
  pages, without waiting for artist details and playback statistics.

## 0.9.0 - 2026-12-22

- Buffer the next queued track before it starts and retain the previous track for
  quicker navigation. Start manual switches as soon as enough audio is available.
- Add opt-in gapless playback for compatible PCM WAV, FLAC, and MP3 tracks in
  albums and playlists. Decode short batches ahead of playback and use supported
  MP3 gapless metadata to trim encoder delay and padding. Fall back to regular
  streaming on unsupported files or slow starts.
- Wait for the final decoded batch before scheduling the next track, and reclaim
  canceled decoder workers even when startup stalls. Verify gapless transitions
  and fast manual fallback in Firefox and Chromium.

## 0.8.0 - 2026-12-21

- Shuffle the tracks within an album or playlist, independently of random catalog
  selection. Repeating a shuffled album or playlist shuffles each pass again.
- Keep playing the playlist when Shuffle is enabled during a pending random
  track handoff and the playlist still has tracks left.
- Preserve manual queue moves when turning Shuffle off, while restoring the
  original relative order of the other upcoming tracks, even after a refresh.

## 0.7.1 - 2026-12-21

- Supersede the unpublished 0.7.0 candidate without rewriting its tag. Make the
  packaged upgrade test run the legacy fixture scan without a shared-cache
  startup race.
- Add Repeat for tracks, albums, and playlists, and explain playback modes and
  visualization with tooltips in the player settings.
- Add Wikipedia artist biographies and album descriptions to the player Info
  panel and the album and artist detail pages. Summaries load in the background,
  share a cache, prefer the app's language, and fall back to English. Longer
  excerpts can be expanded, and each includes a source link and license.
- Use MusicBrainz for structured artist and album details. Pace every MusicBrainz
  request, including fallback searches, and honor the provider cooldown instead
  of keeping throttled lookups in the longer generic error cache.
- Remove obsolete Last.fm metadata lookups and their old cache entries on
  upgrade. Last.fm authorization, scrobbling, and delivery history are unchanged.
- Upgrade frontend development and packaged builds to Node.js 24 LTS, state
  management to Pinia 4, linting to ESLint 10, and frontend tests to Vitest 5.
  Upgrade backend tests to PHPUnit 13 and simplify the frontend build script.
- Add README screenshots of album browsing, album details, and track details
  with the Info panel open.

## 0.7.0 - 2026-12-20

- Unpublished candidate. The packaged upgrade test failed during startup of its
  legacy fixture; 0.7.1 includes all of its changes.
- Add Wikipedia artist biographies and album descriptions to the player Info
  panel and the album and artist detail pages. Summaries load in the background,
  share a cache, prefer the app's language, and fall back to English. Longer
  excerpts can be expanded, and each includes a source link and license.
- Use MusicBrainz for structured artist and album details. Pace every MusicBrainz
  request, including fallback searches, and honor the provider cooldown instead
  of keeping throttled lookups in the longer generic error cache.
- Remove obsolete Last.fm metadata lookups and their old cache entries on
  upgrade. Last.fm authorization, scrobbling, and delivery history are unchanged.
- Upgrade frontend development and packaged builds to Node.js 24 LTS, state
  management to Pinia 4, linting to ESLint 10, and frontend tests to Vitest 5.
  Upgrade backend tests to PHPUnit 13 and simplify the frontend build script.
- Add README screenshots of album browsing, album details, and track details
  with the Info panel open.

## 0.6.0 - 2026-12-19

- Suggest existing purchase stores when adding or editing an album copy, while
  allowing new stores to be entered. Migrate existing purchase sources to shared
  store records and merge names that differ only by case or surrounding spaces.
- Refresh PHP and frontend dependencies within their current major versions,
  including Laravel, API Platform, getID3, Vue, Vuetify, and DOMPurify.
- Add searchable favorites with catalog ordering, compact album ratings, and
  album thumbnails across track browsing, playlists, history, and track details.
- Load history tabs on demand, render rows in batches, and use consistent
  pagination across all three tabs.
- Add keyboard and touch reordering menus for playlists and the queue while
  retaining drag-and-drop. Add a skip link and respect reduced-motion preferences
  in playlist jumps, assistant scrolling, and the player's seek-loading indicator.
- Keep playlist navigation from being interrupted by pending searches, ignore
  stale favorites responses, and clarify the album playlist export path.
- Retry transient audio-file open failures during metadata edits without
  retrying writes, and report when a file remains busy.

## 0.5.2 - 2026-11-02

- Supersede the unpublished 0.5.0 and 0.5.1 candidates without rewriting their tags.
  Make packaged playback assertions target the visible accessible track link
  rather than also matching a hidden responsive copy of the title.
- Correct portable archive auditing so backup implementation classes are not
  mistaken for private backup files, while rejecting actual private storage.
  Exclude all backend runtime storage, local packaged secrets, and downloaded
  analysis models from Docker build contexts.

- Include the previously unpublished 0.4.0 work: Linux/macOS portable packaging,
  optional packaged Audio Intelligence, recent playlist destinations, and player
  position and volume fixes. Apple-silicon hardware verification remains pending.
- Add half-star album and track ratings with optional, disabled-by-default MP3
  tag synchronization, compact responsive controls, and protected managed tags.
- Add normalized record labels and catalogue numbers with embedded-tag import,
  album editing, provider suggestions, provenance, and label-filtered playback.
  Share exact MusicBrainz release selection across labels, musicians, and album
  information, and show release track counts when choosing an edition.
- Create and restore checksummed backups from Settings with queued progress,
  confirmation, maintenance mode, safety backups, and rollback on restore failure.
- Improve metadata editing for case-only artist corrections, inconsistent album
  tags, custom-tag value separation, publisher verification, and managed-tag
  removal protection.
- Show catalog added/updated dates, album first-played dates, artist origin, and
  clearer encoding information, including historical LAME preset labels.
- Improve random-album selection and playback recovery, preserve search focus
  when restoring filters, and show progressive album artwork loading with a
  bottom progress bar. Enlarged artwork has a grayscale background.
- Speed up large-catalog search and relationship lookups with improved query
  plans, a covering index, and more frequent PostgreSQL table maintenance.
- Fix add-to-playlist dialogs inside playlists, isolate list/detail loading,
  ignore stale detail responses, and show loading instead of a premature
  playlist-not-found message.
- Recover queue workers and the scheduler after temporary PostgreSQL outages or
  Docker Desktop restarts. Detach native supervision from the launching
  terminal, bound Docker health checks, and respect intentional manual shutdown.
- Update Audio Intelligence for newer CUDA hardware, retain CPU compatibility,
  persist benchmark tuning, expose the selected configuration, and improve
  analysis startup and resume behavior.
- Recognize complete secondary ID3 blocks without importing their older values
  or reporting their bytes as unexplained garbage. Preserve raw diagnostics and
  warnings for genuinely malformed regions; scans never remove source bytes.
  Correct UTF-16 rating decoding without guessing unsupported rating scales.
- Refactor frontend detail, player, and settings workflows into focused shared
  components and composables, with expanded regression coverage and Windows
  background-service recovery checks in the release workflow.

## 0.5.1 - 2026-11-02

- Unpublished candidate with corrected packaged playback selectors. Archive
  auditing incorrectly classified backup source code as private data;
  superseded by 0.5.2.

## 0.5.0 - 2026-11-02

- Unpublished release candidate. Application validation passed, but packaged
  playback verification found ambiguous responsive-title test selectors.
  Superseded by 0.5.1, which includes all of its features and fixes.

## 0.4.0 - 2026-08-17

- Allow album playlist exports to use either the album folder or any configured
  playlist export folder, with shared portable path handling.
- Add disabled-by-default packaged Audio Intelligence setup with CPU and
  explicit CUDA analyzer builds, a reviewed read-only model mount, queued
  health checks, and Docker access isolated to the dedicated analysis worker.
- Begin Linux and macOS packaged support with a shared tested configuration
  core, a POSIX lifecycle and folder launcher, Linux-safe host ownership,
  native-Linux Ollama routing, compatible checksummed backup/restore, guided
  Audio Intelligence setup, native picker fallbacks, POSIX smoke coverage, an
  explicit support matrix, and verified TAR release artifacts alongside the
  Windows ZIP.
- Restore the saved playback position reliably after a browser refresh and
  prevent repeated player collapse and expansion from stacking Web Audio output
  routes and increasing the audible volume.
- Show the five most recently used playlist destinations as browser-local quick
  choices in the add-to-playlist dialog.
- Normalize historical LAME extreme-preset strings with additional encoder
  options to the familiar `V0` quality label.
- Replace user-specific PHP executable paths in repository instructions with a
  portable WinGet lookup based on Windows environment variables.

## 0.3.0 - 2026-08-16

- Add explicit Collection Assistant playback previews for similar-track
  requests, with verified catalog tracks and confirmation before replacing or
  extending the browser queue.
- Add a comprehensive project README covering Sonotheque's features,
  technology stack, setup paths, security scope, and AI-assisted development.
- Refresh supported backend and frontend dependencies, including Laravel, API
  Platform, Vue, Vuetify, Vue Router, Vite, Vitest, Tiptap, and development
  tooling, with clean npm and Composer security audits.
- Raise the frontend development requirement to Node.js 22.18 to match the
  updated toolchain while keeping packaged builds on the rolling Node 22 image.
- Document the development-to-master release workflow and require release
  notes for each published version.
- Update packaged and upgrade browser verification to start the split default,
  scan, and analysis queue workers used by the current runtime.

## 0.2.0 - 2026-08-16

- Add optional per-root filesystem monitoring with consolidated activity logs,
  targeted reconciliation scans, serialized dispatch, and durable watcher
  state transitions.
- Add resilient single-pass scan discovery manifests, versioned metadata
  import checkpoints, and a one-time restartable fingerprint baseline for
  reliable external move detection without slowing routine scans.
- Add M3U/M3U8 playlist import, configurable export destinations, and optional
  asynchronous playlist-file synchronization that mirrors playlist folders.
- Add owned-copy records and exact Discogs release matching with cached edition
  details and artwork.
- Add disabled-by-default local audio intelligence with resumable collection
  analysis, similarity review, CPU/CUDA benchmarking, and reusable
  content-addressed analysis artifacts.
- Complete Audio Intelligence with pgvector similarity search, transparent
  refinement and personalization, reversible playlist ordering, safe model
  profile cutover, and collection analysis independent from validation tools.
- Add an optional Ollama-powered collection assistant with fast catalog and
  listening-statistics tools, conversation context, and audio-similarity
  recommendations.
- Add musician credits sourced from MusicBrainz and Discogs, including a
  musician catalog, album associations, resumable backfill, ambiguity review,
  manual corrections, and coverage reporting.
- Add a root-scoped folder view with lazy directory navigation, virtualized
  large-folder rendering, file/folder playback and playlist actions, and safe
  subtree rescans.
- Correctly verify UTF-16 ID3 comments and normalize legacy numeric genre
  references during metadata editing and scans, with parser-version invalidation
  so the next scan refreshes affected unchanged files once.
- Show track playlist memberships and navigate directly to the matching playlist item.
- Improve playlist workflows with drag-edge scrolling, reliable navigation to
  newly added tracks, searchable add dialogs, and playlist playback insights.
- Normalize non-standard little-endian ID3 play counters during statistics import.
- Exclude global popularity fields that are ambiguously tagged as personal play counts.
- Clarify LAN admin-token verification and the server-token recovery workflow.
- Add persisted sorting controls for album, track, and grouped playlist views.
- Improve large-catalog search responsiveness with indexed prefix/trigram
  lookups, optimized pagination totals, and cancellable debounced searches.
- Rename internal runtime, database, and interface identifiers from the generic
  music-library name to Sonotheque.
- Preserve expected authorization status codes during Windows LAN startup
  verification.

## 0.1.0 - 2026-07-13

Initial portable release candidate with:

- local library scanning and metadata management;
- artist, album, track, genre, favorites, history, and playlist views;
- browser playback, queue management, and visualization;
- playback statistics and optional metadata synchronization;
- Last.fm, MusicBrainz, and lyrics enrichment;
- Docker-based local and LAN runtime modes;
- guided multi-folder host mounts with stable container paths;
- guided first-run setup, health diagnostics, backup, and restore tooling;
- reproducible tag-driven GitHub Release builds with tests and checksum audits.
