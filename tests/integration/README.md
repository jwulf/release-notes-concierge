# Integration tests

Integration tests live here.

Feature sub-issues (#2-#5) add their own integration tests as
`tests/integration/<name>.test.ts`. They are run with:

```bash
node --experimental-strip-types --test tests/integration/*.test.ts
```
