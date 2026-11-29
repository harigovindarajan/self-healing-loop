# Fault modules (labelled-corpus harvesting)

Each module's default export is a page hook, `(page, testInfo) => Promise<void>`, that the reference
suite runs before every test when `PAGE_HOOK=<module>` is set (monkeytype-e2e's fixtures). Each one
reproduces ONE failure class against the live site, so the failures it causes carry a known bucket:

| Module                | Bucket          | What it does                                                         |
| --------------------- | --------------- | -------------------------------------------------------------------- |
| `slow-words.mts`       | timing-flake    | The word list answers 20s late on the first attempt only             |
| `words-503.mts`        | environment     | The word list request fails with a 503                               |
| `words-tampered.mts`   | data            | The word list arrives empty, so the app rejects it (integrity check) |
| `title-regression.mts` | real-regression | The page title loses the product name                                |
| `restart-noop.mts`     | real-regression | The restart button stops restarting                                  |
| `numbers-broken.mts`   | real-regression | The "numbers" modifier renders no digits                             |
| `words-off-by-one.mts` | real-regression | A word-count test renders one word too few                           |

`scripts/harvest-corpus.mts` runs the suite under each fault (and under each catalog drift for
`locator-drift`) and writes the failures as labelled GATE-1 fixtures. In-page code is passed as source
strings, never functions: under tsx a serialised function gains `__name()` calls the browser lacks.
