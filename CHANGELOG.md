# Changelog

Releases up to 0.2.4 were not documented retroactively. This changelog starts with the next release.

Add one `## X.Y.Z` section per release, without a `v` prefix, containing user-facing changes only. The release workflow publishes that section as the GitHub Release notes and fails if the section is missing or empty.

## 0.3.1

### Fixed

- Periodic telemetry flush now runs on a fixed 15-second interval from the first queued message instead of resetting the timer on every new message. Previously, periodic page updates could keep the timer from firing until the batch hit its message/byte limit or the mini program moved to the background, risking data loss on short visits.
- Exit flushes (`onAppHide`) now persist failed payloads to local storage when the request fails with a retryable error (network failure, 408, 429, or 5xx) so they are delivered on the next launch.
- Event serialization no longer invokes `toJSON()` on primitive values, preventing host overrides on `Number/String/Boolean.prototype.toJSON` from mutating reported attributes.
- `startPage()` now ignores non-string page names instead of emitting malformed view names.

## 0.3.0

### Added

- `addError(error, context?)` takes a second argument with extra attributes for the error event. They are merged into the event's `context` over the global context set with `setGlobalContext`, and win on conflicting keys. The object is copied at the call, so later changes to it are not reported. Circular references, BigInt values and functions are turned into readable strings instead of dropping the event. Calls made before `init` keep their context.
- When `error` is an `Error` instance, including a subclass, its `name` is reported as `error.type`. Set `this.name` in a subclass's constructor, otherwise the type is `Error`. Strings and other values carry no type; a value that is neither a string nor an `Error`, including a plain object with a `message`, is serialized into the message as `Provided ...`.

### Changed

- A failure inside an SDK method no longer throws into your code. Like the browser SDK, the error is logged with `console.error` and the call returns `undefined`.
- For an `Error` whose `message`, `stack` or `name` is not a string, that property is ignored: the message becomes `Empty message` and no type is reported. Before, a non-string message without a stack made `addError` throw.
- The earlier form `addError(message, 'custom', stack?)` still works. An `Error` passed in that form now also reports `error.type`.

## 0.2.5

### Fixed

- `view.performance.lcp`, `view.performance.fcp` and `view.first_render_detail` could be reported as an epoch timestamp instead of a duration, which showed up as page LCP/FCP values of billions of seconds. This happened when a page produced more than one LCP candidate, or when a paint had no preceding first render. These values are now always measured from the page's first render, and a value that cannot be measured is omitted.
