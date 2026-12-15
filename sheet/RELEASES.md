# Engine releases

One section per engine release id (`engine` in `dist/contract.json`:
`chiselkit-sheet-` and the `engine-core` version), newest first. `Values`
compares a release's values with the release before it.

## chiselkit-sheet-0.2.0

Values: unchanged

- M12 (production polish): `fork`, `stats`, `digest` at a past transaction,
  `diffLimit`, `importCsv`, import and workbook limits (`ImportTooLarge`,
  `WorkbookTooLarge`) and a time zone per workbook. Every workbook is `UTC`
  unless it sets a zone, so existing workbooks keep their values.
- M12 cold open: snapshots carry the workbook's values, and a cold open
  replays the rows after the newest snapshot without evaluating, then
  evaluates once; a result that does not reproduce the recorded digest falls
  back to the full replay.
- M11: structure, tabs, names, number formats and display, change data,
  undo, `revertTo`, `changesSince` and the agent reads.
- M10: the hosted `Sheets` Worker, one SQLite Durable Object per workbook.

Journal compatibility is forward only. A release replays every row an
earlier release wrote, but not rows from a later one: M10 cannot replay
M11's version 2 rows (structural and ordered entries) and neither M10 nor
M11 can replay M12's version 3 rows (`importCsv`, whose file is stored
beside the row), a load in a time zone other than UTC, or the base of a
workbook made by `fork`. Snapshots written by M12 carry the workbook as
.xlsx, which M10 cannot restore (M10 then replays from the base). Rolling
back past M12 is therefore safe only for workbooks that were not forked and
never used `importCsv`, `setTimeZone` or a `timeZone` at load; roll forward
instead.
