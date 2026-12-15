# Changelog

Releases up to 0.2.4 were not documented retroactively. This changelog starts with the next release.

Add one `## X.Y.Z` section per release, without a `v` prefix, containing user-facing changes only. The release workflow publishes that section as the GitHub Release notes and fails if the section is missing or empty.

## 0.2.5

### Fixed

- `view.performance.lcp`, `view.performance.fcp` and `view.first_render_detail` could be reported as an epoch timestamp instead of a duration, which showed up as page LCP/FCP values of billions of seconds. This happened when a page produced more than one LCP candidate, or when a paint had no preceding first render. These values are now always measured from the page's first render, and a value that cannot be measured is omitted.
