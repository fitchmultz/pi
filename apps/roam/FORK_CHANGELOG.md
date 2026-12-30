# Fitch Pi changelog

## [Unreleased]

### Added

- Support resumable chunked composer uploads up to 2 GiB (with single-PUT kept for files up to 16 MiB) and activity-based idle deadlines for large streaming media mentions.

### Fixed

- Add bottom breathing room between the transcript and composer when the dock bar is empty, separate idle timestamps from `BG: N` counts in the coding rail, and replace native `title` tooltips on chrome and pane controls with fast styled Elanor tooltips that stay suppressed while menus or popovers are open.
- Keep swarm tile headings on one line, show the session title once in tablet drawer layouts, group phone session actions beside the account, and align Profile rows across the Settings pane.
- Give rail rows, pane controls, settings rows, and other primary controls at least 44 CSS pixels of touch area on coarse-pointer screens, including unfolded foldables, without changing mouse and trackpad layouts.
