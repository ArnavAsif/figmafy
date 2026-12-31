# Release version

For each user-facing update, increment the patch version once (1.8.1 to 1.8.2, then 1.8.3). Keep root and workspace package versions, package-lock.json, the Chrome manifest, APP_VERSION and release assertions in sync. Preserve historical test names and the independent schema version. Rebuild and verify the extension and plugin.

# Fixed layouts stay fixed

For each fix of how a captured page looks, add its smallest reproduction as a cell in `tests/visual/pages/`. Before a release, run `npm run build:extension` and `npm run test:visual`; every cell must match the browser.
